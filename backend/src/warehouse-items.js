// UI selections are group ids. Only a fresh inventory supplies the wire ids and quantities.
export const beadGroups = [
  { id: "bead", name: "魂珠", group: "魂珠" },
  { id: "bead-fragment", name: "魂珠碎片", group: "魂珠" },
];

const categories = new Map(Object.entries({
  chest: "宝箱", consumable: "消耗品", material: "材料", shard: "碎片",
  outfit: "时装", skill_book: "技能书", weapon_book: "武器书",
}));

// The inventory page has separate rules for trading and warehouse deposits.
// In particular, some non-auctionable items can still go in the warehouse.
const warehouseOnly = new Set([
  "consumable:doushen_tower_token", "consumable:enhance_scroll_12",
  "chest:duanwu_penguin_bundle", "chest:mid_autumn_penguin_bundle",
  "chest:forge_stone_box_30000", "chest:abyss_ticket_box_2000",
  "chest:christmas_dragon_bronze_bundle", "chest:christmas_dragon_bead_bundle",
]);
const tradableExceptions = new Set([
  "material:forge_stone", "consumable:revive", "chest:chest_bronze", "consumable:flower",
]);
const unavailable = new Set([
  "class_change_book_shop", "epic_soul", "primordial_soul", "primordial_weapon_box",
  "tower_doushen_energy", "luke_energy", "furnace_core_ash", "furnace_assist_coin",
  "class_change_book", "class_change_book_7d", "reopen_era_compensation_box",
  "duanti_pill", "class_change_book_signin_bound", "skill_forget_book_signin_bound",
  "invite_epic_armor_upgrade", "level_85_epic_select_box_signin_bound", "level_5_bead_select_box",
  "christmas_level_pill", "christmas_duanti_voucher", "christmas_transmission_talisman",
  "christmas_insight_talisman", "christmas_dragon_farm_bundle",
]);

function exclusionReason(item, shared) {
  const { item_type: type, item_id: id, metadata: meta = {} } = item;
  const key = type + ":" + id;
  if (item.selfUseOnly || meta?.selfUseOnly) return "仅限自用";
  if (item.bound || item.is_bound || meta?.bound || meta?.isBound) return "物品已绑定";
  if (item.warehouseable === false || meta?.warehouseable === false) return "禁止存入仓库";
  if (meta != null && typeof meta !== "object") return "物品信息不完整";
  if (key === "consumable:christmas_realm_reset") return shared.canDepositRealmReset === true ? "" : "未满足境界要求";
  if (unavailable.has(id) || type === "furnace_foil" || /^tower_wanling_[1-6]$/.test(id)) return "当前规则不支持存入";
  if (type === "outfit" && Number(item.quantity) !== 1) return "时装数量异常";
  if (id === "abyss_ticket" || warehouseOnly.has(key) || tradableExceptions.has(key)) return "";
  if (meta?.tradable === false) return "不可交易";
  if (meta?.auctionable === false) return "不可拍卖";
  return "";
}

function selection(item, key) {
  const { item_type: type, item_id: id } = item;
  const name = String(item.item_name || id).trim();
  if (type === "bead") {
    // The game also calls beads 灵核. Its canonical level 0 is a fragment.
    if (/_0+$/.test(id) || /碎片|fragment|shard/i.test(id + " " + name)) return beadGroups[1];
    return beadGroups[0];
  }
  if (type === "shard" && (/^bead[_-]/.test(id) || /魂珠|灵核/.test(name))) return beadGroups[1];
  return { id: key, name, group: categories.get(type) || "其他" };
}

function quantity(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function keyOf(item) {
  if (!item || typeof item.item_type !== "string" || !/^[a-z0-9_-]+$/i.test(item.item_type)) return null;
  const id = item.item_id;
  if (!(typeof id === "string" && id.trim()) && !Number.isSafeInteger(id)) return null;
  return item.item_type + ":" + id;
}

export function readInventory(bag, shared) {
  if (!Array.isArray(bag?.items) || !shared || typeof shared !== "object" || Array.isArray(shared) ||
      (shared.items != null && !Array.isArray(shared.items)) ||
      (shared.members != null && !Array.isArray(shared.members)))
    throw Error("背包或共享仓库信息不完整");
  for (const page of [bag, bag.pagination]) {
    if (page && (page.hasMore || page.totalPages > 1 || page.page > 1 ||
        page.total > bag.items.length || page.totalItems > bag.items.length)) throw Error("背包尚未完整加载");
  }
  const id = shared.warehouse?.id;
  if (id != null && typeof id !== "string" && !Number.isSafeInteger(id)) throw Error("仓库编号无效");
  const bound = id && id !== "0" && (!Array.isArray(shared.members) || shared.members.length > 0);
  const warehouseId = bound ? String(id) : null;
  const stored = new Map();
  for (const item of shared.items ?? []) {
    const key = keyOf(item);
    if (key) stored.set(key, (stored.get(key) || 0) + quantity(item.quantity));
  }

  const stacks = new Map(), counts = {}, excluded = [];
  for (const item of bag.items) {
    const key = keyOf(item);
    const available = quantity(item?.quantity);
    if (!available) continue;
    const reason = key ? exclusionReason(item, shared) : "物品标识不完整";
    if (reason) {
      excluded.push({ name: String(item.item_name || item.item_id || "未知物品"), quantity: available, reason });
      continue;
    }
    const group = selection(item, key);
    const stack = stacks.get(key) ?? {
      key, type: item.item_type, id: item.item_id, name: String(item.item_name || item.item_id),
      group, quantity: 0,
    };
    const total = (counts[group.id] || 0) + available;
    if (!Number.isSafeInteger(total)) throw Error("背包数量异常，请刷新后重试");
    counts[group.id] = total;
    stack.quantity += available;
    stacks.set(key, stack);
  }
  return { warehouseId, stacks, counts, excluded, stored, capacity: quantity(shared.warehouse?.itemCapacity) };
}
