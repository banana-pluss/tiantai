import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createTradePool } from "./net-client.js";
import { pacerFor } from "./pacer.js";
import { saveSection } from "./store.js";
import { mayManageAccount as owns, managesAllAccounts } from "./dashboard.js";
import { check, idOf, inventoryView, marketClient, MarketError, newListing, stockFor, validatePair } from "./gang-market.js";

const minute = 60_000;
const ownerOf = a => a.owner || "";

function terms(body) {
  const { itemType, itemId, quantity, price } = body;
  check(typeof itemType === "string" && itemType && typeof itemId === "string" && idOf(itemId), "请选择物品");
  check(Number.isInteger(quantity) && quantity >= 1 && quantity <= 100000, "数量须为 1 至 100000 的整数");
  check(Number.isInteger(price) && price >= 1 && price <= 1000000, "帮贡单价须为 1 至 1000000 的整数");
  return { itemType, itemId, quantity, price, total: quantity * price };
}

function participant(a, user) {
  return { a, userId: user.id, owner: ownerOf(a), username: a.username, api: a.api };
}

function checkRole(account, shop) {
  check(account.gameUserId == null || idOf(account.gameUserId) === shop.userId, "官网角色与天台登录信息不一致");
}

export function gangTradeService(accounts, users, pacers, { now = Date.now, blocked = () => false,
  wait = (ms, signal) => sleep(ms, undefined, { signal }) } = {}) {
  const busy = new Set(), jobs = new Set(), previews = new Map(), active = new Map();
  const unsaved = new WeakMap();
  const shutdown = new AbortController();
  let stopped = false;

  function available(a) {
    const owner = a?.owner && users.findById(a.owner);
    return !!(a && accounts.includes(a) && a.mode === "ready" && a.enabled !== false &&
      !a.changing && !a.savingExit && a.api && a.username && (!a.owner || (owner && owner.enabled !== false)));
  }

  function guard(p) {
    const { a, userId, owner, username, api } = p;
    check(owns(users.findById(userId), a) && owner === ownerOf(a) && available(a) &&
      username === a.username && api === a.api, "账号或权限已变化，请重新选择");
    check(!blocked(a), "账号正在操作共享仓库或执行紫府悟道，请稍后重试");
  }

  function actor(user, id) {
    const a = accounts.find(account => account.id === id);
    check(owns(user, a), "账号不存在或无权操作");
    return participant(a, user);
  }

  function locked(people, work) {
    for (const p of people) {
      guard(p);
      check(!busy.has(p.a), "账号正在进行帮派交易，请勿重复操作");
    }
    check(new Set(people.map(p => p.a)).size === people.length, "请选择不同的买卖账号");
    const pools = people.map(() => createTradePool());
    const clients = people.map((p, i) => {
      const pacer = pacerFor(pacers, p.a);
      return marketClient(p.api, pacer, pools[i], () => {
        guard(p);
        check(pacerFor(pacers, p.a) === pacer, "网络出口已变化，请重新检查");
      });
    });
    for (const p of people) busy.add(p.a);
    const job = Promise.resolve().then(() => work(...clients)).finally(() => {
      for (const pool of pools) pool.close();
      for (const p of people) busy.delete(p.a);
      jobs.delete(job);
    });
    jobs.add(job);
    return job;
  }

  function records(a) {
    const data = a.store.get("gangTrade");
    if (!data || data.identity !== a.username || data.owner !== ownerOf(a)) return [];
    return data.records.map(row => {
      if (row.status !== "running") return row;
      const receipt = unsaved.get(a);
      if (receipt?.id === row.id) return receipt;
      return active.get(row.id) || { ...row, status: "review", message: "服务中断，请先到官网核对挂单和成交记录" };
    });
  }

  function save(a, record) {
    const history = records(a).filter(row => row.id !== record.id);
    return saveSection(a.store, "gangTrade", { identity: a.username, owner: ownerOf(a),
      records: [{ ...record }, ...history].slice(0, 10) });
  }

  function clearForSale(seller) {
    check(!records(seller.a).some(row => row.status === "review"), "该卖家有待核对的交易，请先查看官网记录");
  }

  function visibleTrade(user, { buyerOwner, buyerRole, ...row }) {
    // Account slots can be reused after deletion or ownership changes.
    const buyer = accounts.find(a => a.id === row.buyerId);
    if (owns(user, buyer) && buyerOwner === ownerOf(buyer) && buyerRole === idOf(buyer.gameUserId)) return row;
    return { ...row, buyerId: "—", buyerName: "其他账号", balance: null };
  }

  function view(user) {
    const mine = accounts.filter(a => owns(user, a));
    const trades = mine.flatMap(records).map(row => visibleTrade(user, row)).sort((a,b) => b.updatedAt - a.updatedAt);
    return { serverTime: now(), accounts: mine.map(a => ({ id: a.id, name: a.name, ready: available(a),
      ownerName: managesAllAccounts(user) ? users.findById(a.owner)?.username || "未分配" : undefined,
      busy: busy.has(a) || !!blocked(a) })), trades };
  }

  // These requests run before listing and warm both participants' HTTPS connections.
  async function inspect(s, b, order, sellerAccount, buyerAccount) {
    const [seller, buyer, items] = await Promise.all([s.shop(), b.shop(), s.sellable()]);
    validatePair(seller, buyer, order);
    checkRole(sellerAccount, seller);
    checkRole(buyerAccount, buyer);
    const item = stockFor(items, order);
    return { seller, buyer, item };
  }

  async function prepare(user, body) {
    const seller = actor(user, body.sellerId), buyer = actor(user, body.buyerId);
    const spec = terms(body);
    clearForSale(seller);
    return locked([seller, buyer], async (s,b) => {
      const info = await inspect(s,b,spec,seller.a,buyer.a);
      guard(seller);
      guard(buyer);
      const ts = now();
      const trade = { ...spec, id: randomUUID(), sellerId: seller.a.id, buyerId: buyer.a.id,
        sellerName: seller.a.name, buyerName: buyer.a.name, name: info.item.name, gangId: idOf(info.seller.gangId),
        balance: info.buyer.balance, status: "ready", message: "预检通过，请核对后确认",
        updatedAt: ts, expiresAt: ts + 2 * minute, listingId: null, gapMs: null };
      for (const [key, other] of previews) {
        if (other.seller.a === seller.a || other.trade.expiresAt <= ts) previews.delete(key);
      }
      previews.set(trade.id, { seller, buyer, trade, sellerRole: info.seller.userId, buyerRole: info.buyer.userId });
      return { trade: { ...trade } };
    });
  }

  async function withdraw(s, seller, trade, gangId, listingId, reason, finish) {
    // Never repeat a submitted write. If our shared exit is cooling down,
    // wait for the first permitted send instead of losing the cancellation.
    const pacer = pacerFor(pacers, seller.a);
    while (pacer.leftMs() > 0) {
      const left = pacer.leftMs();
      trade.cancelAt = now() + left;
      finish("running", reason + "，卖家出口限流，挂单仍可能被购买");
      try { await wait(Math.min(left, minute), shutdown.signal); }
      catch { return finish("review", reason + "，下架请求未发出，请立即到官网检查并下架余货"); }
      finally { delete trade.cancelAt; }
    }
    try {
      finish("running", reason + "，正在下架剩余物品");
      await s.cancel(trade, gangId, listingId);
      finish("cancelled", reason + "，已下架剩余物品，请核对是否有其他人成交");
    } catch (error) {
      const state = error instanceof MarketError
        ? (error.uncertain ? "下架结果未确认" : "官网拒绝下架")
        : "下架请求未发出（" + error.message + "）";
      finish("review", reason + "，" + state + "，请立即到官网检查并下架余货");
    }
  }

  async function exchange(ticket, s, b) {
    const { trade, seller, buyer } = ticket;
    const info = await inspect(s,b,trade,seller.a,buyer.a);
    check(info.seller.userId === ticket.sellerRole && info.buyer.userId === ticket.buyerRole &&
      idOf(info.seller.gangId) === trade.gangId, "游戏角色或帮派已变化，请重新预检");
    guard(seller);
    guard(buyer);
    check(!stopped && now() < trade.expiresAt, "预检已失效，请重新预检");
    const a = seller.a, gangId = info.seller.gangId;
    const before = new Set([...info.seller.listings, ...info.buyer.listings].map(row => idOf(row.id)));
    const finish = (status, message) => Object.assign(trade, { status, message, updatedAt: now() });
    trade.balance = info.buyer.balance;
    trade.buyerOwner = buyer.owner;
    trade.buyerRole = ticket.buyerRole;
    finish("running", "已预检，准备上架");
    // Persist intent before listing. No storage writes or browser round trips between list and buy.
    active.set(trade.id, trade);
    try { await save(a, trade); }
    catch {
      active.delete(trade.id);
      throw Error("无法保存交易记录，未上架");
    }
    let listed = false;
    try {
      guard(buyer);
      check(!stopped && now() < trade.expiresAt, "预检已失效，未上架");
      check(!pacerFor(pacers, buyer.a).leftMs(), "买家出口限流，未上架");
      const response = await s.list(trade, gangId, info.item.itemId);
      const received = now();
      listed = true;
      finish("running", "上架成功，正在核对挂单");
      const { id: listingId, balance } = await newListing(response, info.seller, info.buyer, trade, b, before);
      trade.listingId = idOf(listingId);
      try {
        check(balance >= trade.total, "买家可用帮贡不足或无法确认");
        finish("running", "正在购买这笔挂单");
        await b.buy(trade, info.buyer.gangId, listingId, () => {
          trade.gapMs = Math.max(0, now() - received);
        });
        finish("success", "买家已购入 " + trade.quantity + " 件，共 " + trade.total + " 帮贡");
      } catch (error) {
        if (error.uncertain) {
          finish("review", "购买结果未确认，请核对双方成交记录和在售物品，未重复购买");
        } else {
          await withdraw(s, seller, trade, gangId, listingId, error.message, finish);
        }
      }
    } catch (error) {
      const review = listed || (error instanceof MarketError && error.uncertain);
      finish(review ? "review" : "failed", error.message + (review ? "，请立即核对在售物品和成交记录" : "，未成交"));
    } finally {
      try {
        await save(a, trade);
      } catch {
        finish("review", "交易结果保存失败，请先到官网核对挂单和成交记录");
        unsaved.set(a, trade);
      } finally {
        active.delete(trade.id);
      }
    }
    const text = trade.name + " × " + trade.quantity + " · " + trade.message;
    for (const p of [seller, buyer]) p.a.logger?.[trade.status === "success" ? "info" : "warn"]?.("gangTrade", text);
    return { trade: visibleTrade(users.findById(seller.userId), trade) };
  }

  async function operate(user, body) {
    check(!stopped && user?.id && user.enabled !== false, "服务或账号不可用");
    check(body && typeof body === "object", "请提供交易信息");
    if (body.action === "inventory") {
      const seller = actor(user, body.sellerId);
      return locked([seller], async s => {
        const [shop, items] = await Promise.all([s.shop(), s.sellable()]);
        guard(seller);
        checkRole(seller.a, shop);
        check(shop.canList, "卖家没有帮派上架权限");
        return { items: inventoryView(items), gangId: idOf(shop.gangId) };
      });
    }
    if (body.action === "prepare") return prepare(user, body);
    check(body.confirm === true, "请先确认操作");
    if (body.action === "resolve") {
      for (const a of accounts) {
        if (!owns(user,a)) continue;
        const row = records(a).find(r => r.id === body.id && r.status === "review");
        if (!row) continue;
        return locked([participant(a,user)], async () => {
          const trade = { ...row, status: "resolved", message: "已人工核对官网记录", updatedAt: now() };
          await save(a, trade);
          unsaved.delete(a);
          return { trade: visibleTrade(user,trade) };
        });
      }
      throw Error("找不到待核对的交易");
    }
    check(body.action === "execute", "无效的帮派交易操作");
    const ticket = previews.get(body.id);
    check(ticket?.seller.userId === user.id && ticket.trade.expiresAt > now(), "预检已失效，请重新预检");
    clearForSale(ticket.seller);
    previews.delete(body.id);
    return locked([ticket.seller,ticket.buyer], (s,b) => exchange(ticket,s,b));
  }

  return { view, operate, busy, async stop() {
    stopped = true;
    shutdown.abort();
    previews.clear();
    await Promise.allSettled([...jobs]);
  } };
}
