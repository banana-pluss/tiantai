import { test } from "node:test";
import assert from "node:assert/strict";
import { runInsight, rewardTypes } from "../src/insight-daily.js";

const root = "/qpet/mercenaries";
const member = (id, quality = "normal", other = {}) => ({
  id, typeId: "linghu", quality, locked: false, equipped: false, training: null,
  level: 1, insight: 2, ...other,
});

function fixture(free = 0) {
  const data = {
    unlocked: true, version: 11, capacity: 20, mercenaries: [], cultivationSlots: Array(6).fill(null),
    pendingDrop: null, catalog: Object.keys(rewardTypes).map(id => ({id})),
    contribution: 45,
    tree: { freeRemaining: free, freeDailyLimit: 200, contributionCost:100, remainingChops: 999, dailyLimit: 999,
      chopCount: 0, pityAvailable: 0, pityProgress: 32, pityLimit: 10000 },
  };
  const writes = [], updates = [], state = {};
  const ctx = {
    state, options: {rewardType: ""},
    async get(path) {
      assert.equal(path, root);
      return structuredClone(data);
    },
    async post(path, body) {
      assert.equal(body.expectedVersion, data.version);
      const action = path.slice(root.length + 1);
      writes.push({action, body});
      data.version++;
      switch (action) {
        case "chop": {
          const n = ctx.completed?.(body.times) ?? body.times;
          const free = Math.min(n,data.tree.freeRemaining);
          const spend = free === n ? 0 : (n-free)*data.tree.contributionCost;
          assert.ok([1,10,50].includes(body.times));
          assert.ok(spend <= data.contribution && n <= (data.tree.remainingChops ?? data.tree.dailyLimit - data.tree.chopCount));
          assert.equal(body.stopOnDrop, false);
          data.tree.freeRemaining -= free;
          data.contribution -= spend;
          if (data.tree.remainingChops != null) data.tree.remainingChops -= n;
          data.tree.chopCount += n;
          data.lastChop = {requested:body.times, completed:n, freeCompleted:free, contributionSpent:spend, drops:[]};
          break;
        }
        case "dismantle":
          assert.equal(body.mercenaryId, null);
          assert.equal(body.confirmConsume, true);
          data.mercenaries = data.mercenaries.filter(m => !body.materialIds.includes(m.id));
          break;
        case "claim-drop":
          assert.ok(data.pendingDrop);
          data.mercenaries.push(data.pendingDrop);
          data.pendingDrop = null;
          break;
        case "claim-welfare":
        case "claim-pity":
          if (action === "claim-pity") data.tree.pityAvailable--;
          else data.welfare.claimed = true;
          data.mercenaries.push(member("reward-" + data.version, "exceptional", {typeId: body.typeId}));
          break;
        default: assert.fail("unexpected action " + action);
      }
      ctx.afterWrite?.(action, body);
      return structuredClone(data);
    },
    progress(row) { updates.push(row); },
    async set(patch) { Object.assign(state, patch); },
  };
  return {data, writes, updates, state, ctx, run: () => runInsight(ctx), actions: () => writes.map(w => w.action)};
}

test("free rolls use only the website's 50/10/1 sizes and carry each new account version", async () => {
  const f = fixture(63);
  const result = await f.run();
  assert.equal(result.done, true);
  assert.deepEqual(f.writes.map(w => w.body.times), [50,10,1,1,1]);
  assert.equal(f.data.contribution, 45);
  assert.equal(f.updates.at(-1).free, 0);
  assert.equal(f.updates.at(-1).limit, 200);
  await f.run();
  assert.equal(f.writes.length, 5);
});

test("the daily cap applies even with extra contribution, and talismans are never used", async () => {
  const f = fixture(200);
  f.data.contribution = 12345;
  f.data.tree.insightTalisman = {quantity: 10};
  f.data.tree.remainingChops = 12;
  assert.equal((await f.run()).done, true);
  assert.deepEqual(f.writes.map(w => w.body.times), [10,1,1]);
  const g = fixture();
  g.data.tree.insightTalisman = {quantity: 15};
  assert.equal((await g.run()).done, true);
  assert.deepEqual(g.writes, []);
});

test("200 free attempts are followed by all affordable rolls, leaving the fractional balance intact", async()=>{
  const f=fixture(200);
  f.data.contribution=12345;
  assert.equal((await f.run()).done,true);
  assert.equal(f.data.tree.chopCount,323);
  assert.equal(f.data.contribution,45);
  assert.equal(f.state.spent,12300);
  assert.equal(f.updates[0].available,323);
  assert.equal(f.updates.at(-1).available,0);
  assert.equal(f.updates.at(-1).completed,323);
  assert.deepEqual(f.writes.map(w=>w.body.times),[50,50,50,50,50,50,10,10,1,1,1]);
});

test("a mixed 50-roll batch consumes free attempts first, then stops at the live cap", async()=>{
  const f=fixture(8);
  Object.assign(f.data.tree,{dailyLimit:314,chopCount:264,contributionCost:37});
  delete f.data.tree.remainingChops;
  f.data.contribution=5000;
  const result=await f.run();
  assert.ok(result.done);
  assert.match(result.message,/上限/);
  assert.equal(f.data.tree.chopCount,314);
  assert.equal(f.data.contribution,5000-42*37);
  assert.deepEqual(f.writes.map(w=>w.body.times),[50]);
});

test("zero free attempts still uses existing contribution and verifies partial completions", async()=>{
  const f=fixture();
  f.data.contribution=5042;
  f.data.tree.insightTalisman={quantity:8,used:0};
  f.ctx.completed=times=>times===50?39:times;
  assert.equal((await f.run()).done,true);
  assert.deepEqual(f.writes.map(w=>w.body.times),[50,10,1]);
  assert.equal(f.data.tree.chopCount,50);
  assert.equal(f.data.contribution,42);
  assert.equal(f.state.spent,5000);
  assert.deepEqual(f.data.tree.insightTalisman,{quantity:8,used:0});
  assert.ok(f.actions().every(a=>a==="chop"));
});

test("newly credited welfare is reflected in the next available count, with no offering",async()=>{
  const f=fixture();
  f.ctx.options.rewardType="linghu";
  f.data.welfare={claimed:false};
  f.ctx.afterWrite=action=>{if(action==="claim-welfare")f.data.contribution+=200;};
  assert.equal((await f.run()).done,true);
  assert.deepEqual(f.actions(),["claim-welfare","chop","chop"]);
  assert.equal(f.data.contribution,45);
});

test("unverified costs, day caps and conflicting paid receipts never allow another payment",async()=>{
  for (const change of [
    d=>{delete d.tree.contributionCost;}, d=>{d.tree.contributionCost=0;},
    d=>{delete d.tree.remainingChops;delete d.tree.dailyLimit;},
  ]){
    const f=fixture();
    f.data.contribution=10000;
    change(f.data);
    assert.equal((await f.run()).done,false);
    assert.deepEqual(f.writes,[]);
  }
  for(const change of [
    d=>{d.contribution--;}, d=>{d.lastChop.contributionSpent--;}, d=>{d.lastChop.freeCompleted++;},
    d=>{d.tree.chopCount--;}, d=>{d.tree.remainingChops--;}, d=>{d.lastChop.completed=0;},
  ]){
    const f=fixture();
    f.data.contribution=10000;
    f.ctx.afterWrite=()=>change(f.data);
    assert.equal((await f.run()).done,false);
    assert.deepEqual(f.actions(),["chop"]);
  }
});

test("only unlocked available non-gold members including valuable ones are dismantled", async () => {
  const f = fixture();
  f.data.cultivationSlots = [null, "6", null, null, null, null];
  f.data.mercenaries = [member("1"), member(2, "good", {insight: 10, level: 20}), member(3, "excellent"),
    member(4, "exceptional"), member(5, "good", {equipped: true}), member(6),
    member(7, "normal", {locked: true}), member(8, "excellent", {training: {endsAt: 10}}),
    member(9, "future"), member(10, "normal", {locked: undefined})];
  const result = await f.run();
  assert.equal(result.done, true);
  assert.deepEqual(f.actions(), ["dismantle"]);
  assert.deepEqual(f.writes[0].body.materialIds, ["1",2,3]);
  assert.equal(f.writes[0].body.confirmValuable, true);
  assert.equal(f.state.dismantled, 3);
  assert.deepEqual(f.data.mercenaries.map(m => m.id), [4,5,6,7,8,9,10]);
  assert.match(f.updates.at(-1).detail, /金色 1/);
});

test("keeps new gold drops, frees a full roster, claims pending and resumes free rolls", async () => {
  const f = fixture(11);
  f.data.capacity = 3;
  f.data.mercenaries = [member(1, "exceptional"), member(2, "good")];
  f.ctx.afterWrite = action => {
    if (action !== "chop") return;
    if (f.data.tree.freeRemaining) {
      f.data.mercenaries.push(member(3));
      f.data.pendingDrop = member(4, "exceptional");
    } else f.data.mercenaries.push(member(5, "excellent"));
  };
  assert.equal((await f.run()).done, true);
  assert.deepEqual(f.actions(), ["chop","dismantle","claim-drop","chop","dismantle"]);
  assert.deepEqual(f.data.mercenaries.map(m => m.id), [1,4]);
  assert.equal(f.state.claimed, 3); // two direct drops and one held for collection
  assert.equal(f.state.dismantled, 3);
});

test("a full gold or protected roster with a pending reward blocks further spending", async () => {
  const f = fixture(10);
  f.data.capacity = 2;
  f.data.mercenaries = [member(1, "exceptional"), member(2, "normal", {locked: true})];
  f.data.pendingDrop = member(3);
  const result = await f.run();
  assert.equal(result.done, false);
  assert.match(result.message, /已满/);
  assert.deepEqual(f.writes, []);
});

test("welfare and accumulated pity require an explicit choice also in the live catalog", async () => {
  for (const rewardType of ["", "not-a-member", "toString", "linghu", "zhaomin"]) {
    const f = fixture(1);
    f.ctx.options.rewardType = rewardType;
    f.data.catalog = [{id: "zhaomin"}];
    f.data.welfare = {claimed: false};
    f.data.tree.pityAvailable = 2;
    const result = await f.run();
    assert.equal(result.done, true);
    if (rewardType === "zhaomin") {
      assert.deepEqual(f.actions(), ["chop","claim-welfare","claim-pity","claim-pity"]);
      assert.ok(f.writes.slice(1).every(w => w.body.typeId === "zhaomin"));
      assert.equal(f.state.claimed, 3);
      assert.equal(f.data.mercenaries.length, 3);
    } else {
      assert.deepEqual(f.actions(), ["chop"]);
      assert.match(result.message, /自选/);
    }
  }
});

test("read-only refresh never claims, rolls or dismantles even with all options configured", async () => {
  const f = fixture(50);
  f.ctx.refresh = true;
  f.ctx.options.rewardType = "linghu";
  f.data.tree.pityAvailable = 1;
  f.data.pendingDrop = member(3);
  f.data.mercenaries = [member(1), member(2, "exceptional")];
  await f.run();
  assert.deepEqual(f.writes, []);
  assert.equal(f.updates[0].count, 2);
  assert.match(f.updates[0].detail, /待领/);
});

test("unknown versions, conflicting material ids, missing quotas and incomplete slots stop before writes", async () => {
  for (const change of [
    d => {d.unlocked = false;}, d => {delete d.version;}, d => {delete d.tree.freeRemaining;},
    d => {d.tree.freeRemaining = -1;}, d => {d.tree.freeRemaining = "50";},
    d => {d.cultivationSlots = [{}];}, d => {delete d.cultivationSlots;},
    d => {d.mercenaries.push(member("1", "exceptional"));}, d => {d.pendingDrop = member(1);},
  ]) {
    const f = fixture(50);
    f.data.mercenaries = [member(1)];
    change(f.data);
    assert.equal((await f.run()).done, false);
    assert.deepEqual(f.writes, []);
  }
});

test("stale replies, partial material consumption or any inconsistent paid receipt stop the loop", async () => {
  for (const change of [
    d => {d.version--;}, d => {d.tree.freeRemaining = 100;},
    d => {d.lastChop.freeCompleted = 49;}, d => {d.lastChop.contributionSpent = 1;}, d => {d.contribution--;},
  ]) {
    const f = fixture(100);
    f.ctx.afterWrite = () => change(f.data);
    assert.equal((await f.run()).done, false);
    assert.deepEqual(f.actions(), ["chop"]);
  }
  const f = fixture();
  f.data.mercenaries = [member(1), member(2, "exceptional")];
  f.ctx.afterWrite = () => f.data.mercenaries.push(member(1));
  assert.equal((await f.run()).done, false);
  assert.deepEqual(f.actions(), ["dismantle"]);
  assert.equal(f.state.dismantled, undefined);
});

test("a gold drop reported as non-gold in the new roster is never dismantled", async () => {
  for (const pending of [false, true]) {
    const f = fixture(pending ? 0 : 1);
    const gold = member(12, "exceptional");
    if (pending) f.data.pendingDrop = gold;
    f.ctx.afterWrite = () => {
      if (!pending) f.data.lastChop.drops = [gold];
      f.data.mercenaries = [member(12, "good")];
    };
    assert.equal((await f.run()).done, false);
    assert.deepEqual(f.actions(), [pending ? "claim-drop" : "chop"]);
  }
});

test("a lost reply propagates to the scheduler without retrying the write", async () => {
  const f = fixture(100);
  f.ctx.afterWrite = () => { throw Error("lost reply"); };
  await assert.rejects(f.run(), /lost reply/);
  assert.deepEqual(f.actions(), ["chop"]);
});
