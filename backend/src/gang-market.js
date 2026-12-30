import { randomUUID } from "node:crypto";
import { isRateLimitError, isSecurityVerificationError } from "./utils.js";

const root = "/qpet/social/gang/shop";
const labels = { "": "查询帮派拍卖行", sellable: "查询可上架物品", list: "帮派上架", buy: "帮派购买", cancel: "帮派下架" };

export function check(value, message) {
  if (!value) throw Error(message);
}

// Keep the original number/string for requests. Compare ids in a single representation.
export function idOf(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && value !== "0" && value.length <= 200 && value.trim() === value) return value;
  return "";
}

function amount(value) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : -1;
}

export function matchingItem(row, order) {
  return row?.itemType === order.itemType && idOf(row.itemId) === order.itemId;
}

function canSell(item) {
  return item && typeof item.itemType === "string" && item.itemType.length > 0 && idOf(item.itemId) &&
    typeof item.name === "string" && item.name.trim() && amount(item.quantity) > 0 && !item.restricted;
}

export function inventoryView(items) {
  return items.map(item => ({ itemType: item.itemType, itemId: idOf(item.itemId), name: item.name,
    quantity: amount(item.quantity) }));
}

export function stockFor(items, order) {
  const matches = items.filter(item => matchingItem(item, order));
  check(matches.length === 1, "官网可上架清单中没有唯一匹配的物品，请重新选择");
  const item = matches[0];
  check(amount(item.quantity) >= order.quantity, "卖家库存不足，请刷新物品清单");
  check(!order.name || item.name === order.name, "物品已发生变化，请重新选择");
  return item;
}

// Only explicit rejections are safe to handle as failures. A connection reset
// or an unreadable response could come after the server committed a write.
export class MarketError extends Error {
  constructor(message, uncertain) {
    super(message);
    this.uncertain = uncertain;
  }
}

function requestId() {
  return "qpet-gang-shop:" + Date.now() + ":" + randomUUID().slice(0, 8);
}

// A purchase reports the quantity bought. Cancellation may return a smaller
// remaining quantity if another member already bought part of the listing.
function verifyReceipt(action, data, order, listingId, clientRequestId) {
  if (!data) return;
  if ((data.listingId != null && idOf(data.listingId) !== idOf(listingId)) ||
      (data.gangId != null && idOf(data.gangId) !== order.gangId) ||
      (data.clientRequestId != null && data.clientRequestId !== clientRequestId) ||
      (action === "buy" && ((data.quantity != null && amount(data.quantity) !== order.quantity) ||
        (data.price != null && amount(data.price) !== order.price)))) {
    throw new MarketError(labels[action] + "回执与确认内容不一致", true);
  }
}

export function marketClient(api, pacer, tradePool, guard) {
  async function call(action, body, onTradeSend) {
    guard();
    const label = labels[action];
    const left = pacer.leftMs();
    check(!left, "官网限流中，剩余 " + Math.ceil(left / 1000) + " 秒");
    const path = root + (action ? "/" + action : "");
    const options = { label, retries: 0, timeoutMs: 6000, tradePool, onTradeSend };
    try {
      const reply = body ? await api.post(path, body, options) : await api.get(path, {}, options);
      if (reply?.success === true) return reply.data;
      if (reply?.success === false) throw Object.assign(Error(reply.message || label + "失败"), { status: 200, payload: reply });
      throw Error("官网响应不完整");
    } catch (error) {
      const status = error?.status;
      const rejected = (status >= 200 && status < 300 && error?.payload?.success === false) ||
        (status >= 400 && status < 500 && status !== 408);
      let message = label + (rejected ? "被官网拒绝" : "未得到官网确认");
      if (status === 401 || status === 403 || isSecurityVerificationError(error)) {
        message = label + "需要重新登录或完成验证";
      } else if (isRateLimitError(error)) {
        pacer.noteRateLimit(error.retryAfterMs, { concurrent: true });
        message = label + "遇到官网限流";
      } else if (rejected && /帮贡不足|余额不足/.test(error.message)) message = "可用帮贡不足";
      else if (rejected && /售罄|下架|不存在|库存不足|已售/.test(error.message)) message = "挂单已变化，可能已被其他成员购买";
      throw new MarketError(message, !rejected);
    }
  }

  return {
    async shop() {
      const data = await call("");
      check(idOf(data?.gangId) && idOf(data?.userId) && Array.isArray(data.listings) &&
        data.listings.every(r => idOf(r?.id)), "帮派拍卖行信息不完整，请确认已加入帮派");
      return { gangId: data.gangId, userId: idOf(data.userId), canList: data.canList === true || data.canList === 1,
        balance: amount(data.balance), listings: data.listings };
    },
    async sellable() {
      const items = await call("sellable");
      check(Array.isArray(items), "可上架物品信息不完整");
      return items.filter(canSell);
    },
    async list(order, gangId, itemId) {
      const clientRequestId = requestId();
      const result = await call("list", { gangId, itemType: order.itemType, itemId, quantity: order.quantity,
        price: order.price, clientRequestId });
      return { result, clientRequestId };
    },
    async buy(order, gangId, listingId, onTradeSend) {
      const clientRequestId = requestId();
      const data = await call("buy", { gangId, listingId, quantity: order.quantity, price: order.price,
        clientRequestId }, onTradeSend);
      verifyReceipt("buy", data, order, listingId, clientRequestId);
    },
    async cancel(order, gangId, listingId) {
      const clientRequestId = requestId();
      const data = await call("cancel", { gangId, listingId, clientRequestId });
      verifyReceipt("cancel", data, order, listingId, clientRequestId);
    },
  };
}

export function validatePair(seller, buyer, order) {
  check(seller.canList, "卖家没有帮派上架权限");
  check(idOf(seller.gangId) === idOf(buyer.gangId), "买卖双方必须在同一帮派");
  check(seller.userId !== buyer.userId, "买卖双方必须是不同的游戏账号");
  check(buyer.balance >= 0, "无法确认买家的可用帮贡");
  check(buyer.balance >= order.total, "买家帮贡不足，需要 " + order.total + " 帮贡");
}

function checkListing(details, seller, order, clientRequestId) {
  if (!details) return;
  check((details.gangId == null || idOf(details.gangId) === order.gangId) &&
    (details.sellerId == null || idOf(details.sellerId) === seller.userId) &&
    (details.clientRequestId == null || details.clientRequestId === clientRequestId) &&
    (details.itemType == null || details.itemType === order.itemType) &&
    (details.itemId == null || idOf(details.itemId) === order.itemId) &&
    (details.price == null || amount(details.price) === order.price) &&
    (details.quantity == null || amount(details.quantity) === order.quantity) &&
    !details.restricted, "挂单与确认内容不一致");
}

// Use the id returned for this exact creation. A generic "id" might identify
// another resource, so it cannot authorize a purchase on its own.
export async function newListing({ result, clientRequestId }, seller, buyer, order, buyerClient, before) {
  const listing = result?.listing;
  checkListing(result, seller, order, clientRequestId);
  checkListing(listing, seller, order, clientRequestId);
  const id = result?.listingId ?? listing?.id;
  if (id != null) {
    check(idOf(id) && !before.has(idOf(id)) && (listing?.id == null || idOf(id) === idOf(listing.id)),
      "官网返回的挂单编号异常");
    return { id, balance: buyer.balance };
  }

  // Some versions acknowledge the creation without echoing a listing id.
  // One fresh buyer-side snapshot must identify one unique, newly visible listing.
  const latest = await buyerClient.shop();
  check(latest.userId === buyer.userId && idOf(latest.gangId) === order.gangId, "买家身份或帮派已变化");
  const fresh = latest.listings.filter(r => !before.has(idOf(r.id)) && idOf(r.sellerId) === seller.userId &&
    matchingItem(r, order) && amount(r.price) === order.price);
  check(fresh.length === 1, "无法唯一确认新挂单，可能已被其他成员购买");
  const row = fresh[0];
  checkListing(row, seller, order, clientRequestId);
  check(amount(row.quantity) === order.quantity, "无法确认挂单数量");
  return { id: row.id, balance: latest.balance };
}
