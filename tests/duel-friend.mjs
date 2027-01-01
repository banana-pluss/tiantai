// Friend-duel source + preheat service tests (Node 22+, no game network; friend prepare is faked).
// Usage: node tests/duel-friend.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { friendBattleInput, createFriendSource } from "../backend/src/duel-friend-source.js";
import { DuelService, orderByWinRate, collectCandidates, contributionOk } from "../backend/src/duel-preheat.js";

function prepareFixture(attackerId = 500, defenderId = 700, tamper = {}) {
  const fighter = (id, attack) => ({
    user_id: id, nickname: `p${id}`, level: 100, max_hp: 800, str_attr: 90, agi_attr: 60, spd_attr: 70,
    weapons: JSON.stringify([{ name: "木剑", enhance: 3, beads: [{ type: "教主", level: 5 }] }]),
    skills: JSON.stringify([{ name: "避重就轻", level: 5 }]),
    meridian: { version: "v1", combatVersion: "pvp-stats-v1", scene: "pvp_duel", slots: [{ id: "niou", level: 3 }] },
    mercenarySnapshot: { rulesVersion: "v2", combatVersion: "pvp-stats-v1", scene: "pvp_duel", typeId: "weixiaobao", effect: "seal", value: 1, thresholdBps: 100, quality: "good", insight: 1, level: 1, assist: { books: [{ id: "zhiming", level: 2 }] } },
    ...(attack ? {} : {}),
  });
  return {
    isPVE: false, meridianScene: "pvp_duel", battleToken: "secret-should-not-be-stored", seed: 111,
    attacker: fighter(attackerId, true), defender: fighter(defenderId, false),
    marriageContext: { intimacy: 9999, skillRate: 99 }, defMarriageContext: { intimacy: 1, skillRate: 1 },
    mentorContext: { masterLevel: 90 }, defMentorContext: { masterLevel: 80 }, gangContext: { weaponPct: 5 }, defGangContext: { weaponPct: 2 },
    atkEquipCtx: { weaponDmgPct: 4 }, defEquipCtx: { reductionPct: 3 }, classRaw: { classId: "berserker", isAwakened: true, allocations: [], isSecondAwakened: true },
    ...tamper,
  };
}

// ---- friend source input mapping ----
{
  const data = prepareFixture(500, 700);
  const raw = structuredClone(data);
  const input = friendBattleInput(data);
  assert.deepEqual(data, raw, "input builder must not mutate the response");
  assert.equal(input.isPVE, false);
  assert.equal(input.meridianScene, "pvp_duel");
  assert.equal(input.attacker.user_id, 500);
  assert.equal(input.defender.user_id, 700);
  assert.deepEqual(input.attacker.weapons, [{ name: "木剑", enhance: 3, beads: [{ type: "教主", level: 5 }] }]);
  assert.deepEqual(input.attacker.meridian, data.attacker.meridian);
  assert.deepEqual(input.attacker.mercenarySnapshot, data.attacker.mercenarySnapshot);
  assert.deepEqual(input.gangContext, data.gangContext);
  assert.deepEqual(input.defMentorContext, data.defMentorContext);
  assert.deepEqual(input.atkEquipCtx, data.atkEquipCtx);
  assert.deepEqual(input.defEquipCtx, data.defEquipCtx);
  assert.deepEqual(input.classRaw, data.classRaw);
  // Fixed marriage rule exactly like the userscript, overriding the response.
  assert.deepEqual(input.marriageContext, { intimacy: 5000, skillRate: 25 });
  assert.deepEqual(input.defMarriageContext, { intimacy: 5000, skillRate: 25 });
  assert.equal("battleToken" in input, false);
  assert.equal("seed" in input, false);
  console.log("PASS friend input keeps both fighters' full contexts and fixes marriage at 5000/25");
}
{
  assert.throws(() => friendBattleInput(prepareFixture(500, 700, { meridianScene: "pvp_territory" })), /好友乐斗/);
  assert.throws(() => friendBattleInput(prepareFixture(500, 700, { isPVE: true })), /好友乐斗/);
  assert.throws(() => friendBattleInput(prepareFixture(500, 700, { attacker: { ...prepareFixture().attacker, meridian: { scene: "pvp_territory" } } })), /紫府场景异常/);
  assert.throws(() => friendBattleInput(prepareFixture(500, 700, { defender: { ...prepareFixture().defender, mercenarySnapshot: { scene: "pvp_territory" } } })), /佣兵场景异常/);
  assert.throws(() => friendBattleInput(prepareFixture(500, 700, { defender: { ...prepareFixture().defender, max_hp: 0 } })), /属性不完整/);
  assert.throws(() => friendBattleInput(prepareFixture(500, 500)), /相同/);
  console.log("PASS non-duel scene, mismatched embedded scenes, bad stats and self-fight are rejected");
}

// ---- createFriendSource only calls battle/prepare, never settle ----
{
  const calls = [];
  const api = {
    post: async (endpoint, body, options) => { calls.push({ endpoint, body, options }); return { success: true, data: prepareFixture(500, 700) }; },
    get: async () => { throw Error("should not read"); },
  };
  let pled = 0;
  const source = createFriendSource({ api, pace: async () => { pled += 1; } });
  const input = await source.collect({ accountId: "acc1", enemyId: "700" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].endpoint, "/qpet/battle/prepare");
  assert.deepEqual(calls[0].body, { isNpc: false, targetUserId: 700 });
  assert.equal(pled, 1);
  assert.equal(input.attacker.user_id, 500);
  await assert.rejects(source.collect({ accountId: "acc1", enemyId: "abc" }), /userId/);
  await assert.rejects(source.collect({ accountId: "acc1", enemyId: "701" }), /守方与目标不符/);
  const failed = { post: async () => ({ success: false, message: "体力不足" }) };
  await assert.rejects(createFriendSource({ api: failed }).collect({ accountId: "acc1", enemyId: "700" }), /好友乐斗准备失败/);
  console.log("PASS friend source posts only battle/prepare with targetUserId and paces calls");
}

// ---- candidate gate: direct + lottery, mirrors territory gates ----
{
  const now = 1_800_000_000_000;
  const cfg = { contributionFilterEnabled: true, contributionMin: 90 };
  const mk = (id, extra = {}) => ({ id, name: `格${id}`, canAttack: true, attackedTodayByMe: false, coinsPerHour: 100, occupier: { userId: 1000 + id, nickname: `敌${id}` }, ...extra });
  const direct = { id: "happy_town", lottery: false, slots: [
    mk(1), mk(2, { canAttack: false }), mk(3, { attackedTodayByMe: true }), mk(4, { coinsPerHour: 50 }),
    mk(5, { occupier: null }), mk(6, { occupier: { userId: 42, nickname: "我" } }), mk(7, { occupier: { userId: 1007, isMine: true } }),
    mk(8, { canAttack: true, attackOpensAt: now + 60_000 }),
  ] };
  const got = collectCandidates({ detail: direct, cfg, userId: 42, now, attacked: [], lottery: false });
  assert.deepEqual(got.map((x) => x.slotId), [1, 8]);
  assert.equal(got[1].opensAt, now + 60_000);
  assert.equal(contributionOk({ coinsPerHour: 90 }, cfg), true);
  assert.equal(contributionOk({ coinsPerHour: 89 }, cfg), false);
  const stillOpen = { id: "nether_fortress", lottery: true, slots: [
    mk(11, { contest: { id: "r1", opensAt: now - 1, closesAt: now + 5000, myRegistration: null } }),
    mk(12, { contest: { id: "r2", opensAt: now - 1, closesAt: now - 1, myRegistration: null } }),
    mk(13, { contest: { id: "r3", opensAt: now - 1, closesAt: now + 5000, myRegistration: { roundId: "r3", status: "registered" } } }),
    mk(14, { canAttack: false, contest: { id: "r4", opensAt: now + 30_000, closesAt: now + 35_000, myRegistration: null } }),
  ] };
  const lot = collectCandidates({ detail: stillOpen, cfg, userId: 42, now, attacked: [], lottery: true });
  assert.deepEqual(lot.map((x) => x.slotId), [11, 14]);
  assert.equal(lot[1].opensAt, now + 30_000);
  console.log("PASS candidate gates cover direct attack and lottery registration windows");
}

// ---- ordering: ready rates descending, unknown keeps relative order ----
{
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e" }];
  const rates = { a: null, b: 0.4, c: 0.6, d: null, e: 0.6 };
  const ordered = orderByWinRate(items, (x) => rates[x.id]);
  assert.deepEqual(ordered.map((x) => x.id), ["c", "e", "b", "a", "d"]);
  assert.deepEqual(items.map((x) => x.id), ["a", "b", "c", "d", "e"], "input array must not be mutated");
  assert.deepEqual(orderByWinRate(items, () => null).map((x) => x.id), ["a", "b", "c", "d", "e"]);
  console.log("PASS stable ordering puts ready win rates first and preserves original order for unknowns/ties");
}

// ---- DuelService with fake friend API + fake engine: preheat once per opponent per day, shared across maps ----
const root = await mkdtemp(path.join(tmpdir(), "tiantai-duel-friend-"));
let clock = Date.parse("2026-12-26T12:00:00+08:00");
let prepareCalls = 0;
let simulateCalls = 0;
let engineFails = 0;
let rate = 0.5;
const api = {
  calls: [],
  async get(endpoint) { this.calls.push(`GET ${endpoint}`); return { data: { user_id: 42, stamina: 30 } }; },
  async post(endpoint, body) {
    this.calls.push(`POST ${endpoint}`);
    if (endpoint !== "/qpet/battle/prepare") throw Error("unexpected POST " + endpoint);
    prepareCalls += 1;
    return { success: true, data: prepareFixture(42 + 0, body.targetUserId) };
  },
};
let engine = async () => ({
  version: "duel-engine-v2:test", trials: 1000,
  simulate: async () => { simulateCalls += 1; if (engineFails > 0) { engineFails -= 1; throw Error("计算器故障"); } const wins = Math.round(rate * 1000); return { wins, draws: 0, trials: 1000, seed: 7 }; },
});
const work = [];
const acct = { id: "acc1", enabled: true, api };
acct.api = { calls: api.calls, async get(endpoint) { api.calls.push(`GET ${endpoint}`); return { data: { user_id: 42, stamina: 30 } }; }, async post(endpoint, body, options) { api.calls.push(`POST ${endpoint}`); if (endpoint !== "/qpet/battle/prepare") throw Error("unexpected POST " + endpoint); prepareCalls += 1; return { success: true, data: prepareFixture(42, body.targetUserId) }; } };
const pacer = { readGapMs: 0, paced: async (_gap, task) => task(), leftMs: () => 0 };
const duel = await new DuelService({
  accounts: [acct], pacer, baseDir: root, logger: () => {},
  config: { enabled: true, leadMinutes: 5, maxWorkers: 2, collectCandidates: () => work, tickMs: 60000 },
  engine: async () => engine(), timer: false, now: () => clock,
}).init();
duel.stopped = false;
await duel.tick();
assert.equal(prepareCalls, 0, "no candidates => no prepare calls");
work.push({ accountId: "acc1", enemyId: 9001, opensAt: clock + 6 * 60_000 });
await duel.tick();
assert.equal(prepareCalls, 0, "outside lead window => not preheated yet");
assert.equal(duel.rate("acc1", "9001"), null);
// inside lead window: preheat both direct-map enemy 9001 and lottery-map enemy 9002 (shared day cache)
work.length = 0;
work.push({ accountId: "acc1", enemyId: "9001", opensAt: clock + 120_000, mapId: "happy_town" }, { accountId: "acc1", enemyId: "9002", opensAt: clock + 60_000, mapId: "nether_fortress" });
rate = 0.4;
await duel.tick();
await Promise.all([...duel.pending]);
assert.equal(prepareCalls, 2, "one prepare per distinct opponent");
assert.equal(simulateCalls, 2);
assert.equal(duel.rate("acc1", "9001"), 0.4);
assert.equal(duel.rate("acc1", "9002"), 0.4);
// Same enemy on another map: cached, no new prepare or simulation.
work.length = 0;
rate = 0.3;
work.push({ accountId: "acc1", enemyId: "9001", opensAt: clock, mapId: "celestial_realm" });
await duel.tick();
await Promise.all([...duel.pending]);
assert.equal(prepareCalls, 2, "same-day cached enemy reused across maps without prepare");
assert.equal(simulateCalls, 2, "same-day ready score reused without recompute");
assert.equal(duel.rate("acc1", "9001"), 0.4);
// Ordering via service: ready higher rate first, pending keeps place after.
const ordered = duel.order("acc1", ["x", "9002", "9001", "y"], (v) => (/^\d+$/.test(v) ? v : null));
assert.deepEqual(ordered, ["9002", "9001", "x", "y"], "ties keep original candidate order and unknowns stay last");
// Only friend prepare was ever called (plus character GET for stamina); never any settle or territory endpoint.
assert.equal(api.calls.some((c) => /settle|territory\/prepare|territory\/register/.test(c)), false);
assert.equal(api.calls.some((c) => c === "POST /qpet/battle/prepare"), true);
console.log("PASS preheat only calls battle/prepare (+ character stamina), respects lead window, and shares cache across maps");

// Failure for one opponent is terminal that day and does not block another.
work.length = 0;
const failApi = { calls: [], async get() { return { data: { user_id: 42, stamina: 30 } }; }, async post(_e, body) { failApi.calls.push(body.targetUserId); if (body.targetUserId === 9003) return { success: false, message: "操作过于频繁" }; return { success: true, data: prepareFixture(42, body.targetUserId) }; } };
acct.api = failApi;
work.push({ accountId: "acc1", enemyId: "9003", opensAt: clock }, { accountId: "acc1", enemyId: "9004", opensAt: clock });
await duel.tick();
await Promise.all([...duel.pending]);
assert.equal(duel.view("acc1").rows.find((r) => r.enemyId === "9003").state, "failed");
const r9004 = duel.rate("acc1", "9004");
assert.equal(r9004, 0.3, "healthy opponent still ready with its own score");
const callsAfterFail = failApi.calls.length;
await duel.tick();
await Promise.all([...duel.pending]);
assert.equal(failApi.calls.length, callsAfterFail, "failed opponent is not retried the same day");
console.log("PASS failed opponent is terminal for the day, never blocks or falls back for others");

// Simulation failure: retriable locally without another prepare.
work.length = 0;
engineFails = 1;
work.push({ accountId: "acc1", enemyId: "9005", opensAt: clock });
await duel.tick();
await Promise.all([...duel.pending]);
assert.equal(failApi.calls.length, callsAfterFail + 1, "prepare once");
assert.equal(duel.view("acc1").rows.find((r) => r.enemyId === "9005").state, "failed");
work.length = 0;
work.push({ accountId: "acc1", enemyId: "9005", opensAt: clock });
await duel.tick();
await Promise.all([...duel.pending]);
assert.equal(failApi.calls.length, callsAfterFail + 1, "no second prepare after simulation failure");
assert.equal(duel.view("acc1").rows.find((r) => r.enemyId === "9005").state, "ready");
console.log("PASS simulation failure retries locally without re-preparing");

// Restart keeps today's records; cross-day forces a fresh prepare and drops yesterday.
const rowsBefore = duel.view("acc1").rows.length;
work.length = 0;
const duel2 = await new DuelService({ accounts: [acct], pacer, baseDir: root, logger: () => {}, config: { enabled: true, leadMinutes: 5 }, engine: async () => engine(), timer: false, now: () => clock }).init();
assert.equal(duel2.rate("acc1", "9001"), 0.4, "rate survives restart the same day");
assert.equal(duel2.view("acc1").rows.length, rowsBefore);
assert.equal(duel2.view("acc1").rows.find(row=>row.enemyId==="9001").nickname,"p9001");
assert.equal(prepareCalls, 2, "restart itself does not prepare");
clock += 24 * 3600 * 1000;
assert.equal(duel2.rate("acc1", "9001"), null, "yesterday's rate is not served on a new day");
assert.equal(duel2.view("acc1").rows.length, 0);
const before = failApi.calls.length;
work.length = 0;
const duel3 = await new DuelService({ accounts: [acct], pacer, baseDir: root, logger: () => {}, config: { enabled: true, leadMinutes: 5, collectCandidates: () => work }, engine: async () => engine(), timer: false, now: () => clock }).init();
duel3.stopped = false;
work.push({ accountId: "acc1", enemyId: "9001", opensAt: clock });
await duel3.tick();
await Promise.all([...duel3.pending]);
assert.equal(failApi.calls.length, before + 1, "new game day prepares again");
assert.equal(duel3.rate("acc1", "9001"), 0.3);
console.log("PASS same day survives restart; new day drops cache and prepares once again");

// Low stamina blocks friend prepare (mirrors script gate of >= 10 stamina).
const lowStamina = { calls: 0, async get() { return { data: { user_id: 42, stamina: 9 } }; }, async post() { lowStamina.calls += 1; return { success: true }; } };
await assert.rejects(duel.collectWithApi("acc1", "9010", lowStamina), /体力不足/);
assert.equal(lowStamina.calls, 0);
console.log("PASS stamina below 10 does not send battle/prepare");

// Control persistence: disabled by default; enable persists and re-reads across restarts.
const ctlFile = path.join(root, "duel-control.json");
const ctlCfg = { enabled: false, leadMinutes: 5, maxWorkers: 2 };
const service = await new DuelService({ accounts: [], pacer, baseDir: root, config: ctlCfg, controlFile: ctlFile, engine: async () => engine(), timer: false, now: () => clock }).init();
assert.equal(service.enabled, false);
assert.equal(service.rate("acc1", "9001"), null, "disabled service never orders by rate");
await service.setControl({ enabled: true, leadMinutes: 8 });
const again = await new DuelService({ accounts: [], pacer, baseDir: root, config: ctlCfg, controlFile: ctlFile, engine: async () => engine(), timer: false, now: () => clock }).init();
assert.equal(again.enabled, true);
assert.equal(again.leadMinutes, 8);
assert.deepEqual(again.getControl(), { enabled: true, leadMinutes: 8, maxWorkers: 2 });
console.log("PASS control defaults off, persists across restart, and disabled mode never sorts");

// Verify scheduling decisions, including the default-off case with a per-account override.
const calls = [];
let stamina = 9, cooldown = false, quota = 8;
const queued = [1, 2, 3, 4, 5].map(enemyId => ({ accountId: "a", enemyId, opensAt: clock }));
queued.unshift({accountId:"b", enemyId:6, opensAt:clock}, {accountId:"a", enemyId:1, opensAt:clock + 600_000});
const limitedApi = {
  get: async () => ({ data: { stamina, user_id: 42 } }),
  post: async (_, { targetUserId }) => {
    calls.push(targetUserId);
    if (targetUserId === 1) throw Error("准备失败");
    if (targetUserId === 2) throw Object.assign(Error("限频"), {status:429});
    return { success:true, data:prepareFixture(42, targetUserId) };
  },
};
const limited = await new DuelService({
  accounts: ["a","b"].map(id => ({id, api:limitedApi})), baseDir: path.join(root, "limited"),
  pacer: { ...pacer, maxWritesPerMinute:8, canWrite:n=>quota>=n, takeWrite:()=>quota--,
    leftMs:()=>cooldown?1000:0, noteRateLimit:()=>{cooldown=true;} },
  config: { enabled:false, maxWorkers:1, collectCandidates:()=>queued },
  timer:false, now:()=>clock, engine:async()=>engine(),
}).init();
async function step() { await limited.tick(); await Promise.all([...limited.pending]); }
await limited.setControl({enabled:true}, "a");
assert.equal(limited.view("b").enabled, false);
await step();
assert.equal(limited.view("a").rows.length, 0, "stamina gate cannot permanently fail an unsent request");
assert.match(limited.view("a").summary, /体力不足/);
stamina = 30;
clock += 31_000;
await step();
await step();
assert.deepEqual(calls,[1,2], "nearer map is considered and a failed opponent does not monopolize the queue");
assert.equal(cooldown,true);
await step();
assert.deepEqual(calls,[1,2]);
cooldown = false;
engineFails = 2;
await step();
await step();
await step();
assert.deepEqual(calls,[1,2,3,4], "repeated local errors back off without refetching or blocking others");
assert.equal(limited.view("a").rows.find(r=>r.enemyId==="3").retryable,true);
quota = 2;
clock += 16_000;
await step();
await step();
assert.equal(limited.rate("a",3), 0.3, "cached input retries locally even with no spare write budget");
assert.deepEqual(calls,[1,2,3,4]);
quota = 8;
await step();
assert.deepEqual(calls,[1,2,3,4,5]);
await limited.forgetAccount("a", true);
assert.equal(limited.view("a").enabled, false);
assert.deepEqual(limited.view("a").rows, []);
console.log("PASS worker fairness, rate limit, stamina recovery, account isolation and removal");

console.log("ALL duel-friend tests passed");
await rm(root, { recursive: true, force: true });
process.exit(0);
