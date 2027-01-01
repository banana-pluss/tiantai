import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { DuelService } from "../src/duel-preheat.js";
import { TerritoryRunner } from "../src/territory.js";
import { statusDelta } from "../src/dashboard.js";
import { chinaDateKey } from "../src/utils.js";

test("server restores per-account territory labels and daily scores before the first patrol", async t => {
  const day = chinaDateKey();
  const records = new Map();
  // Simulate the two independent MySQL documents. No object survives the restart by reference.
  const doc = key => ({
    readDocument: async fallback => records.has(key) ? JSON.parse(records.get(key)) : fallback,
    writeDocument: async value => records.set(key, JSON.stringify(value)),
  });
  const storage = {
    document: (id, kind) => doc(id + "/" + kind),
    globalDoc: key => doc("settings/" + key),
  };
  const sample = nickname => ({
    day,
    enemies: {42: {state:"ready",input:{defender:{user_id:42,nickname,private:"hidden"}}}},
    scores: {42: {engineVersion:"duel-engine-v2:fixture",trials:1000,wins:625,draws:0}},
  });
  await storage.globalDoc("duel").writeDocument({version:1,accounts:{a:sample("旧昵称"),b:sample("乙的快照")}});
  const start = async () => {
    const accounts = await Promise.all(["a","b"].map(async id => {
      const store = new Store(storage.document(id,"state"),console);
      await store.init();
      t.after(()=>store.dispose());
      return {id,store};
    }));
    const duel = await new DuelService({accounts,storage,timer:false}).init();
    t.after(()=>duel.stop());
    const runner = new TerritoryRunner({
      store:accounts[0].store, logger:{info(){},warn(){},debug(){},error(){}},
      config:{autoRegister:false,restEnabled:false,readGapMs:0,maps:[{name:"开心小镇",slug:"happy_town"}]},
      api:{nowMs:Date.now,async get(path){
        if(path.endsWith("/maps")) return {maps:[],attacksRemaining:3};
        if(path.endsWith("/my")) return {mine:[]};
        if(path.endsWith("/map/happy_town")) return {slots:[
          {id:1,name:"市集",occupier:{userId:42,nickname:"巡检昵称",private:"hidden"}},
        ]};
        return {};
      }},
    });
    runner.setDuel(duel,"a");
    duel.registerTerritory("a",runner);
    return {duel,runner};
  };
  const first=await start();
  const before=statusDelta({duel:first.duel.view("a")},new URLSearchParams());
  assert.equal(before.duel.rows[0].nickname,"旧昵称");
  await first.runner.runOnce();
  assert.equal(first.runner.lastError,"");
  await first.duel.stop();
  await first.runner.store.flush();
  first.runner.store.dispose();
  assert.ok(!records.get("a/state").includes("hidden"));

  const {duel,runner}=await start();
  assert.equal(runner.lastOverview,null);
  const after=statusDelta({duel:duel.view("a")},new URLSearchParams({duelTag:before.tags.duel}));
  const row=after.duel.rows[0];
  assert.equal(row.rate,0.625);
  assert.equal(row.nickname,"巡检昵称");
  assert.deepEqual(row.locations,["开心小镇 · 市集"]);
  assert.ok(!JSON.stringify(after).includes("hidden"));
  assert.equal(duel.view("b").rows[0].nickname,"乙的快照");
  assert.equal(duel.view("b").rows[0].locations,undefined);
  duel.registerTerritory("a",null);
  assert.deepEqual(duel.view("a").rows[0],row);
});
