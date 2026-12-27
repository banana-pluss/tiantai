import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { Store } from "../backend/src/store.js";
import { ApiClient } from "../backend/src/api-client.js";
import { TerritoryRunner } from "../backend/src/territory.js";

const logger = { error() {}, debug() {}, info() {}, warn() {} };
async function fixture(t, pressure = () => false) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const writes = [];
  const file = { readDocument: async () => writes.at(-1), writeDocument: async doc => writes.push(doc) };
  const store = new Store(file, logger, { pressure });
  await store.init();
  t.after(() => store.dispose());
  return { store, writes, file };
}

test("continuous changes have a fixed deadline and unchanged data is skipped", async t => {
  const { store, writes, file } = await fixture(t);
  const api = new ApiClient({ store, logger });
  for (let i = 0; i < 30; ++i) {
    api.observeServerNow({ serverNow: Date.now()+500 });
    store.update(s => s.farm.stats.plants++);
    assert.equal(writes.length, 1);
    t.mock.timers.tick(1000);
  }
  await turn();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].farm.stats.plants, 30);
  assert.equal(writes[1].territory.clockOffsetMs, 0);
  assert(store.get("territory").clockOffsetMs > 0);
  store.update(s => { s.territory.errorStreak = 0; });
  await store.flush();
  await new Store(file, logger).init();
  assert.equal(writes.length, 2);
});

test("an ambiguous write is retried with the latest value even after reverting", async t => {
  const { store, writes, file } = await fixture(t);
  const original = file.writeDocument;
  file.writeDocument = async doc => {
    await original(doc);
    file.writeDocument = original;
    throw Error("lost reply");
  };
  store.update(s => s.territory.errorStreak++);
  await assert.rejects(store.flush(), /lost reply/);
  store.update(s => { s.territory.errorStreak = 0; });
  t.mock.timers.tick(30_000);
  await turn();
  assert.deepEqual(writes.map(s => s.territory.errorStreak), [0,1,0]);
});

test("critical flush is ordered, immutable and bypasses disk pressure", async t => {
  const { store, writes, file } = await fixture(t, () => true);
  store.update(s => s.farm.stats.plants++);
  t.mock.timers.tick(30_000);
  await turn();
  assert.equal(writes.length, 1);
  let resume;
  const wait = new Promise(resolve => { resume = resolve; });
  file.writeDocument = async doc => {
    if (doc.gangBoss.pending) await wait;
    writes.push(doc);
  };
  store.update(s => { s.gangBoss = { pending: { kind:"book" } }; });
  const first = store.flush();
  store.update(s => { s.gangBoss.pending = null; });
  const second = store.flush();
  await turn();
  assert.equal(writes.length, 1);
  resume();
  await Promise.all([first,second]);
  assert.equal(writes[1].gangBoss.pending.kind, "book");
  assert.equal(writes[2].gangBoss.pending, null);
  store.update(s => s.farm.stats.plants++);
  store.dispose();
  t.mock.timers.tick(300_000);
  await turn();
  assert.equal(writes.length, 3);
});

test("territory registration is durable before submission and settlement is immediate", async t => {
  const { store, writes } = await fixture(t);
  const api = {
    nowMs: Date.now,
    get: async path => {
      if (path.endsWith("/maps")) return { attacksRemaining: 2 };
      if (path.endsWith("/my")) return { mine: [] };
      if (path.endsWith("/map/a")) return { slots: [{id:1, name:"slot", contest:{id:"round"}}] };
      if (path.endsWith("/round/round")) return { status:"finished", registration:{status:"win"} };
      return {};
    },
    request: async () => {
      assert(writes.at(-1).territory.lastRegisterAtByRound.round);
      return {};
    },
  };
  const runner = new TerritoryRunner({ store, logger, api, config:{
    restEnabled:false, readGapMs:0, maps:["a"], writeGapMs:0
  }});
  await runner.runOnce();
  assert(writes.some(w => w.territory.pendingRounds.round));
  t.mock.timers.tick(5100);
  await runner.runOnce();
  assert(!writes.at(-1).territory.pendingRounds.round);
  assert(writes.at(-1).territory.results[0].final);
});

test("repeated scans, including expiry of the detail cache, do not write unchanged data", async t => {
  const { store, writes } = await fixture(t);
  const api = new ApiClient({store,logger});
  let calls = 0;
  api.get = async path => {
    calls++;
    api.observeServerNow({serverNow:Date.now()+calls});
    if (path.endsWith("/maps")) return { attacksRemaining: 3 };
    if (path.endsWith("/my")) return { mine: [] };
    if (path.endsWith("/map/a")) return { slots:[] };
    return {};
  };
  const runner = new TerritoryRunner({store,logger,api,config:{restEnabled:false,maps:["a"],readGapMs:0}});
  for(let i=0;i<120;i++) {
    await runner.runOnce();
    t.mock.timers.tick(1000);
  }
  await store.flush();
  assert(calls>20);
  assert.equal(writes.length,2); // initial state and first observed quota
  assert.equal(writes.at(-1).territory.attacksRemaining,3);
});

test("pressure cannot postpone a changed ordinary snapshot beyond five minutes", async t => {
  const { store, writes } = await fixture(t, () => true);
  store.update(s => s.farm.stats.plants++);
  for (let i=0;i<10;i++) t.mock.timers.tick(30_000);
  await turn();
  assert.equal(writes.length,2);
});
