// Friend-duel data source. Mirrors the official userscript (1.4.1) for obtaining full combat
// snapshots of a target userId via `POST /qpet/battle/prepare` and building the `executeBattle`
// input. It NEVER submits a battle: no `/qpet/battle/settle`, no territory prepare/settle.
// The caller owns rate limiting, daily claims and persistence.
import { chinaDateKey } from "./utils.js";

const DUEL_SCENE = "pvp_duel";
const MARRIAGE = Object.freeze({ intimacy: 5000, skillRate: 25 });

function decode(value, field) {
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch { throw Error(`${field}格式异常`); }
  }
  return value;
}

function array(value, field) {
  const data = decode(value, field);
  if (!Array.isArray(data)) throw Error(`${field}格式异常`);
  return data;
}

function plain(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isScene(value) {
  const scene = typeof value === "string" ? decode(value, "场景") : value;
  return plain(scene) && scene.scene === DUEL_SCENE;
}

/** Keep only engine inputs, like the userscript's extractSide. */
export function extractDuelSide(data, isAttack) {
  if (!plain(data) || data.isPVE !== false || data.meridianScene !== DUEL_SCENE)
    throw Error("不是好友乐斗场景，未保存配置");
  const raw = isAttack ? data.attacker : data.defender;
  const label = isAttack ? "攻方" : "守方";
  if (!plain(raw) || !Number.isSafeInteger(raw.user_id)) throw Error(`${label}角色 ID 异常`);
  const nickname = typeof raw.nickname === "string" && raw.nickname.trim() ? raw.nickname : `角色${raw.user_id}`;
  const { user_id, level, str_attr, agi_attr, spd_attr, max_hp } = raw;
  if (![max_hp, str_attr, agi_attr, spd_attr].every(Number.isFinite) || max_hp <= 0)
    throw Error(`${label}角色属性不完整`);
  const weapons = array(raw.weapons, "武器").map((w) => {
    if (typeof w === "string") return { name: w, enhance: 0, beads: [] };
    if (!plain(w) || !w.name) throw Error("武器不完整");
    const beads = array(w.beads ?? [], "魂珠");
    if (beads.some((b) => !b?.type || !Number.isInteger(b.level))) throw Error("武器或魂珠不完整");
    return { ...w, beads };
  });
  const fighter = { user_id, nickname, level, str_attr, agi_attr, spd_attr, max_hp, weapons, skills: array(raw.skills, "技能") };
  if (raw.meridian) {
    const m = decode(raw.meridian, "紫府");
    if (!plain(m) || m.scene !== DUEL_SCENE) throw Error("紫府场景异常");
    fighter.meridian = { ...m, slots: array(m.slots, "紫府") };
  }
  if (raw.mercenarySnapshot) {
    const m = decode(raw.mercenarySnapshot, "佣兵");
    if (!plain(m) || m.scene !== DUEL_SCENE) throw Error("佣兵场景异常");
    fighter.mercenarySnapshot = { ...m };
    if (m.assist) fighter.mercenarySnapshot.assist = { ...m.assist, books: array(m.assist.books, "天书") };
  }
  return {
    fighter,
    gang: (isAttack ? data.gangContext : data.defGangContext) ?? null,
    mentor: (isAttack ? data.mentorContext : data.defMentorContext) ?? null,
    equipment: (isAttack ? data.atkEquipCtx : data.defEquipCtx) ?? null,
    ...(isAttack ? { marriage: data.marriageContext ?? null, classRaw: data.classRaw ?? null, realm: data.realmCtx ?? null } : {}),
  };
}

/** Same fixed marriage rule as the userscript (both sides 5000 / 25%), pvp_duel scene. */
export function buildDuelInput(a, d) {
  return {
    isPVE: false, meridianScene: DUEL_SCENE, attacker: a.fighter, defender: d.fighter,
    gangContext: a.gang, defGangContext: d.gang, mentorContext: a.mentor, defMentorContext: d.mentor,
    atkEquipCtx: a.equipment, defEquipCtx: d.equipment,
    marriageContext: { ...MARRIAGE }, defMarriageContext: { ...MARRIAGE },
    classRaw: a.classRaw ?? null, realmCtx: a.realm ?? null,
  };
}

/** Normalize raw prepareBattle `data` into the engine input (favours script parity). */
export function friendBattleInput(data) {
  const a = extractDuelSide(data, true);
  const d = extractDuelSide(data, false);
  if (a.fighter.user_id === d.fighter.user_id) throw Error("攻守角色相同，不能模拟");
  return buildDuelInput(a, d);
}

/**
 * Create the source used by DuelDaily.
 * `api.prepareBattle` is only `POST /qpet/battle/prepare`; `pace()` must enforce spacing;
 * `beforeFetch(accountId)` may enforce stamina >= 10 and login state (mirrors script gate).
 */
export function createFriendSource({ api, pace, beforeFetch = null }) {
  async function collect({ accountId, enemyId }) {
    const target = Number(enemyId);
    if (!/^\d+$/.test(String(enemyId)) || !Number.isSafeInteger(target) || target <= 0) throw Error("对手 userId 不合法");
    if (beforeFetch) await beforeFetch(accountId);
    if (pace) await pace();
    const response = await api.post("/qpet/battle/prepare", { isNpc: false, targetUserId: Number(enemyId) }, { retries: 0, timeoutMs: 20000, label: "好友乐斗准备" });
    if (!response?.success || !response.data) throw Error("好友乐斗准备失败：" + String(response?.message || "未返回配置"));
    const input = friendBattleInput(response.data);
    if (input.defender.user_id !== target) throw Error("好友乐斗返回的守方与目标不符");
    return input;
  }
  return { collect };
}

/** Server-aligned game day key (China time); real reset moment must be confirmed later. */
export function duelDayKey(timestamp = Date.now()) {
  return chinaDateKey(timestamp);
}

export { DUEL_SCENE, MARRIAGE };
