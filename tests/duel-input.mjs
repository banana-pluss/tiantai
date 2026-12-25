// Tests for the verified territory battle input adapter.
// Usage: node tests/duel-input.mjs
// Real calibration (optional, when the capture analysis is present):
//   harness2 snapshot = har2-analysis/prepare-redacted.json (battleToken redacted/removed),
//   expected = har2-analysis/replay-result.json + replay.log.txt from the 2026-12-25 direct attack.
import assert from "node:assert/strict";
import fs from "node:fs";
import { territoryBattleInput } from "../backend/src/duel-input.js";

const fixture = (overrides = {}) => ({
  isEmpty: false,
  meridianScene: "pvp_territory",
  battleToken: "test-token-not-used",
  seed: 3994931832,
  staminaCost: 15,
  remainingStamina: 65,
  mapName: "龙脊山巅",
  slotName: "惊雷残桩",
  attacker: {
    user_id: 42986, nickname: "小白", level: 100,
    str_attr: 88, agi_attr: 52, spd_attr: 65, max_hp: 436,
    weapons: JSON.stringify([{ name: "短剑", enhance: 0 }]),
    skills: JSON.stringify([{ name: "天生大力", level: 5 }]),
    meridian: { version: "v1", combatVersion: "pvp-stats-v1", scene: "pvp_territory", slots: [] },
    mercenarySnapshot: { rulesVersion: "v2", scene: "pvp_territory", typeId: "weixiaobao", effect: "seal" },
  },
  defender: {
    user_id: 55942, nickname: "狐灵灵", level: 100,
    str_attr: 95, agi_attr: 71, spd_attr: 46, max_hp: 415,
    weapons: JSON.stringify([{ name: "充气锤子", enhance: 0 }]),
    skills: JSON.stringify([{ name: "避重就轻", level: 1 }]),
    meridian: { version: "v1", combatVersion: "pvp-stats-v1", scene: "pvp_territory", slots: [] },
    mercenarySnapshot: { rulesVersion: "v2", scene: "pvp_territory", typeId: "linghu", effect: "damage" },
  },
  marriageContext: { intimacy: 5034, skillRate: 25 },
  defMarriageContext: { intimacy: 956, skillRate: 5 },
  mentorContext: { masterLevel: 100 },
  gangContext: { weaponPct: 10, dodgePct: 5, hitPct: 5, critPct: 5 },
  defGangContext: { weaponPct: 5, dodgePct: 5, hitPct: 5, critPct: 5 },
  defMentorContext: { masterLevel: 80 },
  atkEquipCtx: { weaponDmgPct: 17 },
  defEquipCtx: { reductionPct: 5 },
  classRaw: { classId: "berserker", isAwakened: true, allocations: [], isSecondAwakened: true },
  ...overrides,
});

// 1. All battle fields carried verbatim; transport/accounting fields dropped.
const prepared = fixture();
const input = territoryBattleInput(prepared);
assert.equal(input.isPVE, false);
assert.equal(input.meridianScene, "pvp_territory");
assert.equal(input.seed, 3994931832);
assert.deepEqual(input.attacker, prepared.attacker);
assert.deepEqual(input.defender, prepared.defender);
for (const key of ["marriageContext", "defMarriageContext", "mentorContext", "gangContext", "defGangContext", "defMentorContext", "atkEquipCtx", "defEquipCtx", "classRaw"]) {
  assert.deepEqual(input[key], prepared[key], "context must be carried verbatim: " + key);
}
for (const key of ["battleToken", "staminaCost", "remainingStamina", "mapName", "slotName", "isEmpty"]) {
  assert.equal(key in input, false, "transport field must not leak into battle input: " + key);
}
console.log("PASS adapter maps every battle field verbatim and drops transport fields");

// 2. Pure: does not mutate the prepare payload and returns independent clones.
const before = JSON.stringify(prepared);
input.attacker.max_hp = 1;
assert.equal(prepared.attacker.max_hp, 436);
assert.equal(JSON.stringify(prepared), before);
assert.deepEqual(territoryBattleInput(prepared), territoryBattleInput(prepared));
console.log("PASS adapter is pure and deterministic on the same payload");

// 3. Empty slots have no battle; never fabricate one.
assert.throws(() => territoryBattleInput(fixture({ isEmpty: true })), /空地/);
console.log("PASS empty-slot response is rejected");

// 4. Wrong scene rejected.
assert.throws(() => territoryBattleInput(fixture({ meridianScene: "pvp_duel" })), /抢地盘/);
assert.throws(() => territoryBattleInput(fixture({ meridianScene: "pvp_arena" })), /抢地盘/);
assert.throws(() => territoryBattleInput(fixture({ meridianScene: undefined })), /抢地盘/);
console.log("PASS non-territory scenes are rejected");

// 5. Invalid seed rejected; seed 0 accepted (valid uint32).
assert.throws(() => territoryBattleInput(fixture({ seed: undefined })), /seed/);
assert.throws(() => territoryBattleInput(fixture({ seed: -1 })), /seed/);
assert.throws(() => territoryBattleInput(fixture({ seed: 0x100000000 })), /seed/);
assert.throws(() => territoryBattleInput(fixture({ seed: 1.5 })), /seed/);
assert.throws(() => territoryBattleInput(fixture({ seed: "abc" })), /seed/);
assert.equal(territoryBattleInput(fixture({ seed: 0 })).seed, 0);
console.log("PASS seed validation (boundaries, non-integers, missing)");

// 6. Incomplete fighter rejected instead of defaulting attributes.
assert.throws(() => territoryBattleInput(fixture({ attacker: null })), /攻方/);
assert.throws(() => territoryBattleInput(fixture({ defender: {} })), /守方/);
assert.throws(() => territoryBattleInput(fixture({ attacker: { ...fixture().attacker, max_hp: 0 } })), /攻方/);
assert.throws(() => territoryBattleInput(fixture({ defender: { ...fixture().defender, str_attr: undefined } })), /守方/);
assert.throws(() => territoryBattleInput(fixture({ defender: { ...fixture().defender, user_id: 42986 } })), /相同/);
assert.throws(() => territoryBattleInput(null), /异常/);
console.log("PASS incomplete fighters and self-attack are rejected");

// 7. Optional contexts are carried only when present; absence is not hidden.
assert.equal("realmCtx" in input, false);
const withRealm = territoryBattleInput(fixture({ realmCtx: { version: "v2", passives: {} }, maxRounds: 30 }));
assert.deepEqual(withRealm.realmCtx, { version: "v2", passives: {} });
assert.equal(withRealm.maxRounds, 30);
console.log("PASS optional realm/maxRounds contexts pass through unchanged");

// 8. Real calibration artifacts: adapter must rebuild the exact input that reproduced settle.
const dir = "D:/xhzl-scf/output/tiantai-duel-simulation/har2-analysis";
if (fs.existsSync(dir + "/prepare-redacted.json") && fs.existsSync(dir + "/replay-result.json") && fs.existsSync(dir + "/replay.log.txt")) {
  const body = JSON.parse(fs.readFileSync(dir + "/prepare-redacted.json", "utf8"));
  const data = body.data || body;
  const replay = JSON.parse(fs.readFileSync(dir + "/replay-result.json", "utf8"));
  const realInput = territoryBattleInput(data);
  assert.equal(replay.atkWon, true);
  assert.equal(realInput.seed, data.seed);
  assert.equal(realInput.attacker.user_id, 42986);
  assert.equal(realInput.defender.user_id, 55942);
  assert.equal(realInput.meridianScene, "pvp_territory");
  // The previously validated replay used the same mapping; check key parity against it.
  const validatedKeys = ["isPVE", "meridianScene", "seed", "attacker", "defender", "marriageContext", "defMarriageContext", "mentorContext", "gangContext", "defGangContext", "defMentorContext", "atkEquipCtx", "defEquipCtx", "classRaw"];
  for (const k of validatedKeys) assert.ok(k in realInput, "real calibration input must include " + k);
  assert.equal("battleToken" in realInput, false);
  console.log("PASS real captured direct-attack payload maps through adapter (seed=" + realInput.seed + ", settle=" + (replay.atkWon ? "win" : "lose") + ", logIdentical=" + replay.identicalLog + ")");
} else console.log("SKIP real calibration artifacts not present in this workspace");

console.log("ALL duel-input tests passed");
