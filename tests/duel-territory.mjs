// Duel integration with TerritoryRunner: candidates ordering only after gates, both map types,
// disabled = exact original order, unknown rates keep position; plus preheat candidate targets.
import assert from "node:assert/strict";
import { TerritoryRunner } from "../backend/src/territory.js";
import { DuelService, filterByWinRate, contributionOk, normalizeDuelMinRate } from "../backend/src/duel-preheat.js";

function makeRunner(cfg = {}) {
  const state = { territory: { attacksRemaining: 3, attackedSlots: [], slotBackoffUntil: {}, lastFetchAt: {}, pendingRounds: {}, results: [], lastRegisterAtByRound: {},
    errorStreak: 0, stats: { attacks: 0, registers: 0, settles: 0 } } };
  const store = { get: (k) => (k === "territory" ? state.territory : state), update: (fn) => fn(state), flush: async () => {} };
  const api = { nowMs: () => 1_800_000_000_000, get: async () => ({}), post: async () => ({}), request: async () => ({}) };
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  const pacer = { paced: async (_g, task) => task(), leftMs: () => 0, canWrite: () => true, takeWrite() {}, resetRateLimit() {} };
  const config = { enabled: true, autoRegister: false, restEnabled: false, contributionFilterEnabled: true, contributionMin: 90, skipAttackWhenHasTerritory: true, ...cfg };
  return new TerritoryRunner({ api, store, config, logger, pacer });
}

const now = 1_800_000_000_000;
const slot = (id, userId, extra = {}) => ({ id, name: `格${id}`, canAttack: true, attackedTodayByMe: false, coinsPerHour: 100, occupier: { userId, nickname: `敌${userId}` }, ...extra });

{
  const runner = makeRunner();
  // disabled/absent duel -> candidate order from #pickCandidates is returned unchanged.
  assert.deepEqual(runner.duelTargets(), []);
  runner.cfg.autoRegister = true;
  runner.lastDetail.set("happy_town", { id: "happy_town", lottery: false, slots: [slot(1, 101), slot(2, 102), slot(3, 103, { canAttack: false }), slot(4, 104, { attackedTodayByMe: true }), slot(5, 105, { coinsPerHour: 50 }), slot(6, 106, { occupier: null }), slot(7, 42), slot(8, 108, { is_mine: true })] });
  runner.lastDetail.set("nether_fortress", { id: "nether_fortress", lottery: true, slots: [
    { id: 11, name: "抽签格11", coinsPerHour: 100, occupier: { userId: 201, nickname: "敌201" }, contest: { id: "r11", opensAt: now + 60_000, closesAt: now + 65_000, myRegistration: null } },
    { id: 12, name: "抽签格12", coinsPerHour: 100, occupier: { userId: 202, nickname: "敌202" }, contest: { id: "r12", opensAt: now - 1000, closesAt: now - 1, myRegistration: null } },
    { id: 13, name: "抽签格13", coinsPerHour: 100, occupier: { userId: 203, nickname: "敌203" }, contest: { id: "r13", opensAt: now - 1000, closesAt: now + 5000, myRegistration: { roundId: "r13", status: "registered" } } },
    { id: 14, name: "抽签格14", coinsPerHour: 100, occupier: { userId: 204, nickname: "敌204" }, contest: { id: "r14", opensAt: now + 10_000, closesAt: now + 15_000, myRegistration: null } },
  ] });
  runner.lastOverview = { mineList: [], attacksRemaining: 3, userId: 42 };
  const targets = runner.duelTargets({ accountId: "acc1", now });
  const direct = targets.filter((t) => t.mapId === "happy_town").map((t) => t.slotId);
  const lottery = targets.filter((t) => t.mapId === "nether_fortress").map((t) => t.slotId);
  assert.deepEqual(direct, [1, 2], "direct candidates: only attackable, not attacked, contribution ok, not self/empty/mine");
  assert.deepEqual(lottery, [11, 14], "lottery candidates: only open/unregistered future windows, not closed or already registered");
  assert.equal(targets.every((t) => t.accountId === "acc1" && Number.isSafeInteger(t.enemyId) && (t.lottery ? t.opensAt > 0 : t.opensAt === 0)), true);
  assert.equal(targets.find((t) => t.slotId === 14).enemyId, 204);
  console.log("PASS duelTargets collects gated candidates for both direct and lottery maps");
}

{
  const runner = makeRunner();
  runner.cfg.autoRegister = true;
  runner.lastOverview = { mineList: [{ mapId: "nether_fortress", slotId: 60 }], attacksRemaining: 3, userId: 42 };
  runner.lastDetail.set("nether_fortress", { id: "nether_fortress", lottery: true, slots: [
    { id: 60, name: "我的", coinsPerHour: 100, occupier: { userId: 42 }, contest: { id: "r60", opensAt: now - 1, closesAt: now + 5000, myRegistration: null } },
    { id: 61, name: "别人的", coinsPerHour: 100, occupier: { userId: 999 }, contest: { id: "r61", opensAt: now + 2000, closesAt: now + 7000, myRegistration: null } },
  ] });
  // Already owns territory => skip attack when configured, no preheat at all.
  assert.deepEqual(runner.duelTargets({ now }), []);
  runner.cfg.skipAttackWhenHasTerritory = false;
  runner.lastOverview.userId = null;
  const got = runner.duelTargets({ now });
  assert.deepEqual(got.map((t) => t.enemyId), [999], "own occupied slot excluded even without known userId; others remain");
  console.log("PASS own occupied slot is excluded without relying on a known userId");
}

{
  const runner = makeRunner({ autoRegister: true });
  runner.lastOverview = { mineList: [], attacksRemaining: 3 };
  runner.lastDetail.set("happy_town", { slots: [
    slot(1, 101), slot(2, 102, { attacked_today_by_me: true }),
    slot(3, 103, { canAttack: false, attackOpensAt: now + 60_000 }),
    slot(4, 104, { contest: { id: "r4", opensAt: now + 5000, closesAt: now + 10000 } }),
  ] });
  assert.deepEqual(runner.duelTargets().map(t => [t.enemyId, t.lottery]), [[101, false], [103, false], [104, true]]);
  runner.applyControl({ restEnabled: true, openHourStart: 22, openHourEnd: 7 });
  assert.deepEqual(runner.duelTargets({ now: Date.parse("2026-12-26T23:00:00+08:00") }), []);
  runner.applyControl({ restEnabled: false, maps: [] });
  assert.deepEqual(runner.duelTargets(), []);
  console.log("PASS preheat follows each slot, selected maps and the rest window");
}

{
  // Win-rate filter behaves like contribution filter: switch + minimum percentage (0..100).
  const items = [{ id: "a", rate: 0.42 }, { id: "b", rate: 0.5 }, { id: "c", rate: 0.71 }, { id: "d", rate: null }];
  const rateOf = (x) => x.rate;
  // Disabled switch => exact original array, untouched.
  assert.deepEqual(filterByWinRate(items, { duelFilterEnabled: false, duelMinRate: 50 }, rateOf), items);
  assert.deepEqual(filterByWinRate(items, {}, rateOf), items);
  // Enabled at 50 => keeps >= 50 only; unknown rates are filtered out (like low contribution).
  assert.deepEqual(filterByWinRate(items, { duelFilterEnabled: true, duelMinRate: 50 }, rateOf).map((x) => x.id), ["b", "c"]);
  // Boundary: exactly equal to minimum is kept (>=), fractional min works.
  assert.deepEqual(filterByWinRate(items, { duelFilterEnabled: true, duelMinRate: 71 }, rateOf).map((x) => x.id), ["c"]);
  assert.deepEqual(filterByWinRate(items, { duelFilterEnabled: true, duelMinRate: 42 }, rateOf).map((x) => x.id), ["a", "b", "c"]);
  assert.deepEqual(filterByWinRate(items, { duelFilterEnabled: true, duelMinRate: 71.1 }, rateOf).map((x) => x.id), []);
  // 0 keeps every ready rate, still not unknown; 100 keeps only perfect records.
  assert.deepEqual(filterByWinRate(items, { duelFilterEnabled: true, duelMinRate: 0 }, rateOf).map((x) => x.id), ["a", "b", "c"]);
  assert.deepEqual(filterByWinRate([{ id: "p", rate: 1 }], { duelFilterEnabled: true, duelMinRate: 100 }, rateOf).map((x) => x.id), ["p"]);
  console.log("PASS win-rate filter: off = unchanged; on keeps ready rates >= minimum, drops unknown rates");
}

{
  // TerritoryRunner control persists/returns the new duel filter fields like contribution fields.
  const runner = makeRunner({ duelFilterEnabled: true, duelMinRate: 62.5 });
  const cfg = runner.getControl();
  assert.equal(cfg.duelFilterEnabled, true);
  assert.equal(cfg.duelMinRate, 62.5);
  assert.equal(cfg.contributionFilterEnabled, true);
  assert.equal(cfg.contributionMin, 90);
  // Defaults when absent: filter off, 50%.
  const defaults = makeRunner().getControl();
  assert.equal(defaults.duelFilterEnabled, false);
  assert.equal(defaults.duelMinRate, 50);
  runner.applyControl({ duelFilterEnabled: false, duelMinRate: 0 });
  assert.equal(runner.getControl().duelFilterEnabled, false);
  assert.equal(runner.getControl().duelMinRate, 0);
  // Contribution gate is unaffected by the new fields.
  assert.equal(contributionOk({ coinsPerHour: 100 }, runner.cfg), true);
  console.log("PASS territory control carries duelFilterEnabled/duelMinRate with defaults off/50 and does not disturb contribution gate");
}

{
  for (let wins = 0; wins <= 1000; wins++) {
    const cfg = { duelFilterEnabled: true, duelMinRate: wins / 10 };
    const items = [wins - 1, wins, wins + 1, null];
    assert.deepEqual(filterByWinRate(items, cfg, n => n === null ? null : n / 1000), wins === 1000 ? [wins] : [wins, wins + 1]);
  }
  assert.equal(normalizeDuelMinRate("62.5"), 62.5);
  assert.equal(normalizeDuelMinRate(""), 50);
  assert.equal(normalizeDuelMinRate(null, 70), 70);
  assert.equal(normalizeDuelMinRate(-1), 0);
  assert.equal(normalizeDuelMinRate(101), 100);
  console.log("PASS exact thresholds across all 1001 possible 1000-trial scores");
}

// Exercise the real runner, including its final write decisions. No live game requests.
async function runTerritory({ enabled = true, filter = true, lottery = false } = {}) {
  const runner = makeRunner({ autoRegister: true, duelFilterEnabled: filter, duelMinRate: 58,
    maps: [{ slug: "happy_town", name: "开心小镇" }], writeGapMs: 0, maxWritesPerTick: 10 });
  const rates = { 101: 0.58, 102: 0.579, 103: 0.85, 104: 0.85, 105: 1 };
  const reads = [], writes = [];
  runner.setDuel({ enabled, rate(account, id) {
    reads.push([account, id]);
    return rates[id] ?? null;
  } }, "acc1");
  const slots = [slot(1, 101), slot(2, 102), slot(3, 103), slot(4, 104),
    slot(5, 105, { coinsPerHour: 80 }), slot(6, 106), slot(7, 105, { attackedTodayByMe: true })];
  if (lottery) for (const s of slots) s.contest = { id: "r" + s.id, opensAt: now - 1, closesAt: now + 5000 };
  runner.api.get = async (path) => {
    if (path.endsWith("/maps")) return { data: { maps: [], attacksRemaining: 5 } };
    if (path.endsWith("/my")) return { mine: [] };
    if (path.endsWith("/map/happy_town")) return { data: { id: "happy_town", slots } };
    return {};
  };
  runner.api.request = async (method, path, { body }) => {
    writes.push([method, path, body.slotId]);
    return { data: lottery ? { status:"registered" } : { result:"lose" } };
  };
  await runner.runOnce();
  assert.equal(runner.lastError, "");
  assert(reads.every(([account]) => account === "acc1"));
  assert.equal(reads.length, enabled ? 5 : 0, "one lookup per eligible opponent");
  const expected = !enabled ? [1, 2, 3, 4, 6] : filter ? [3, 4, 1] : [3, 4, 1, 2, 6];
  const skipped=runner.getStatus().skips;
  assert.equal(skipped.rate,enabled&&filter?1:0);
  assert.equal(skipped.missing,enabled&&filter?1:0);
  assert.equal(skipped.contribution,1);
  const endpoint = lottery ? "/qpet/territory/register" : "/qpet/territory/prepare";
  assert.deepEqual(writes, expected.map(id => ["POST", endpoint, id]));
}
for (const lottery of [true, false]) {
  await runTerritory({ lottery });
  await runTerritory({ lottery, filter: false });
  await runTerritory({ lottery, enabled: false });
}
console.log("PASS actual direct and lottery writes respect gates, switches, threshold, ties and unknowns");

{
  // Run the runner -> preheat service -> daily cache -> runner path using a fake game.
  const runner = makeRunner({ autoRegister: true, duelFilterEnabled: true, duelMinRate: 58,
    maps: [{ slug: "happy_town", name: "开心小镇" }], writeGapMs: 0 });
  const slots = [slot(1, 101), slot(2, 102), slot(3, 103)];
  const writes = [], prepares = [];
  const fighter = user_id => ({ user_id, str_attr: 1, agi_attr: 1, spd_attr: 1, max_hp: 100, weapons: [], skills: [] });
  runner.api.get = async path => {
    if (path.endsWith("/maps")) return { data: { maps: [], attacksRemaining: 3 } };
    if (path.endsWith("/my")) return { mine: [] };
    if (path.endsWith("/map/happy_town")) return { data: { slots } };
    if (path.endsWith("/character")) return { data: { stamina: 20, user_id: 42 } };
    return {};
  };
  runner.api.post = async (path, {targetUserId}) => {
    assert.equal(path, "/qpet/battle/prepare");
    prepares.push(targetUserId);
    return { success: true, data: { isPVE: false, meridianScene: "pvp_duel", attacker: fighter(42), defender: fighter(targetUserId) } };
  };
  runner.api.request = async (_, path, {body}) => { writes.push([path, body.slotId]); return {result:"lose"}; };
  const duel = await new DuelService({
    accounts: [{id: "acc1", api: runner.api}], pacer: runner.pacer, timer: false, now: () => now,
    storage: { globalDoc: () => ({ readDocument: async () => null, writeDocument: async () => {} }) },
    engine: async () => ({version: "fixture", trials: 1000, simulate: async ({defender}) => ({
      wins: defender.user_id === 102 ? 579 : 580, draws: 0, trials: 1000, seed: 11,
    })}),
  }).init();
  runner.setDuel(duel, "acc1");
  duel.registerTerritory("acc1", runner);
  await duel.setControl({enabled:true}, "acc1");
  await runner.runOnce();
  assert.deepEqual(writes, []);
  await duel.tick();
  await Promise.all(duel.pending);
  assert.deepEqual(prepares, [101,102]);
  slots[0] = slot(1, 777); // a new occupant cannot inherit the former occupant's score
  slots[2] = slot(3, 101);
  runner.state.lastFetchAt.happy_town = 0;
  await runner.runOnce();
  assert.equal(runner.lastError, "");
  assert.deepEqual(writes, [["/qpet/territory/prepare",3]]);
  const opponent = duel.view("acc1").rows.find(r => String(r.enemyId) === "101");
  assert.equal(opponent.nickname, "敌101");
  assert.deepEqual(opponent.locations, ["开心小镇 · 格3"]);
  assert.equal(opponent.occupier, undefined);
  slots[2] = slot(3, 888);
  runner.state.lastFetchAt.happy_town = 0;
  await runner.runOnce();
  assert.deepEqual(duel.view("acc1").rows.find(r => String(r.enemyId) === "101").locations, ["开心小镇 · 格3"]);
  const restarted = makeRunner();
  const persisted = JSON.parse(JSON.stringify(runner.state));
  restarted.store.update(state=>{state.territory=persisted;});
  duel.registerTerritory("acc1",restarted);
  const restored=()=>duel.view("acc1").rows.find(r=>r.enemyId==="101");
  assert.equal(restored().nickname,"敌101");
  assert.deepEqual(restored().locations,["开心小镇 · 格3"]);
  assert.equal(restarted.lastOverview,null);
  assert.deepEqual(restarted.duelTargets(),[]);
  assert.deepEqual(prepares,[101,102]);
  restarted.api.nowMs=()=>now+86400000;
  assert.equal(restored().nickname,undefined);
  assert.equal(restored().locations,undefined);
  await duel.forgetAccount("acc1");
  assert.equal(restarted.state.opponentHistory,undefined);
  await duel.stop();
  console.log("PASS end-to-end preheat and filter follow the current occupant, not the slot id");
}
for (const [smartOrder,enabled,expected] of [[false,true,[1,2,5]], [true,true,[3,1,4]], [true,false,[1,2,3]]]) {
  const runner = makeRunner({autoRegister:true, maxDetailsPerTick:2, writeGapMs:0, maxWritesPerTick:3,
    maps:[{slug:"happy_town",name:"开心小镇"},{slug:"sunshine_beach",name:"阳光海岸"}]});
  assert.equal(runner.getControl().smartOrder,false);
  runner.applyControl({smartOrder});
  const rates = {101:0.95,103:0.7,104:1};
  const writes = [], reads = [];
  runner.setDuel({enabled,rate(_,id){reads.push(id);return rates[id]??null}}, "acc1");
  runner.api.get = async path => {
    if (path.endsWith("/maps")) return {maps:[],attacksRemaining:5};
    if (path.endsWith("/my")) return {mine:[]};
    if (path.endsWith("/map/happy_town")) return {slots:[slot(1,101),slot(2,102)]};
    if (path.endsWith("/map/sunshine_beach")) return {slots:[
      slot(3,103,{coinsPerHour:160}),slot(4,101),slot(5,104,{coinsPerHour:undefined})]};
    return {};
  };
  runner.api.request = async (_,path,{body})=>{writes.push(body.slotId);return {result:"lose"}};
  await runner.runOnce();
  assert.equal(runner.lastError,"");
  assert.deepEqual(writes,expected);
  assert.equal(reads.length,enabled?4:0);
  assert.deepEqual(runner.describeOpponents([{enemyId:"101"}])[0].locations,["开心小镇 · 格1","阳光海岸 · 格4"]);
}
console.log("ALL duel-territory tests passed");
