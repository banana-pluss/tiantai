// Verified territory battle input adapter.
//
// Field map was validated on 2026-12-25 with the operator's captured direct attack on
// dragon_peak (acc "小白" vs "狐灵灵"): passing the territory/prepare `data` object to the
// pinned official executeBattle with its returned seed reproduced the server settle result
// exactly (winner=win, atkHp=5, defHp=0, 6 rounds, identical 1493-char battleLog).
//
// This module only reshapes a `territory/prepare` response already obtained by the caller.
// It never calls the game API and does not make `prepare` read-only: territory/prepare is a
// real attack step that consumes stamina and reserves the battle. Do not use it for daily
// read-only prefetch of opponents.

export const TERRITORY_BATTLE_KEYS = Object.freeze([
  "marriageContext", "defMarriageContext",
  "mentorContext", "gangContext", "defGangContext", "defMentorContext",
  "atkEquipCtx", "defEquipCtx", "classRaw", "realmCtx", "maxRounds",
]);

function plain(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function checkFighter(side, label) {
  if (!plain(side)) throw Error(`战斗准备缺少${label}快照`);
  if (!Number.isSafeInteger(side.user_id)) throw Error(`${label}角色 ID 异常`);
  for (const key of ["max_hp", "str_attr", "agi_attr", "spd_attr"]) {
    if (!Number.isFinite(side[key])) throw Error(`${label}属性不完整: ${key}`);
  }
  if (side.max_hp <= 0) throw Error(`${label}生命值异常`);
}

/**
 * Build the exact `executeBattle` input for a direct territory attack from a
 * `GET/POST` territory/prepare payload's `data` object (not the whole HTTP envelope).
 *
 * - Keeps all battle-affecting fields verbatim (weapons, skills, meridian, mercenarySnapshot
 *   per fighter; marriage/mentor/gang/equip/class contexts per pair).
 * - Drops transport/accounting fields: battleToken, staminaCost, remainingStamina, mapName,
 *   slotName and isEmpty. They do not affect the calculation.
 * - Forces isPVE:false and meridianScene:"pvp_territory".
 * - Refuses empty-slot responses, non-territory scenes, invalid seeds or incomplete fighters;
 *   it never tries to guess missing contexts (a partial input produces a misleading rate).
 */
export function territoryBattleInput(prepareData) {
  if (!plain(prepareData)) throw Error("战斗准备响应异常");
  if (prepareData.isEmpty === true) throw Error("该格为空地，无需模拟对战");
  if (prepareData.meridianScene !== "pvp_territory")
    throw Error("不是抢地盘场景，未构造模拟输入");
  const seed = Number(prepareData.seed);
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xFFFFFFFF)
    throw Error("战斗准备缺少有效 seed");
  checkFighter(prepareData.attacker, "攻方");
  checkFighter(prepareData.defender, "守方");
  if (prepareData.attacker.user_id === prepareData.defender.user_id)
    throw Error("攻守角色相同，不能模拟");
  const input = {
    isPVE: false,
    meridianScene: "pvp_territory",
    seed,
    attacker: structuredClone(prepareData.attacker),
    defender: structuredClone(prepareData.defender),
  };
  for (const key of TERRITORY_BATTLE_KEYS) {
    if (prepareData[key] !== undefined) input[key] = structuredClone(prepareData[key]);
  }
  return input;
}
