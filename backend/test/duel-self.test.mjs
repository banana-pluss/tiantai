import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuelService } from "../src/duel-preheat.js";

async function fixture(t) {
  const baseDir = await mkdtemp(path.join(tmpdir(), "tiantai-self-"));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const f = { now: Date.parse("2026-12-28T12:00:00+08:00"), power: 1, equipment: 1,
    opponent: 10, requests: [], simulations: [], stamina: 20, open: true, targets: [21,22] };
  const fighter = (user_id, str_attr) => ({ user_id, str_attr, max_hp: 100, agi_attr: 1,
    spd_attr: 1, weapons: [], skills: [] });
  const api = {
    get: async () => ({ data: { stamina: f.stamina, user_id: 1 } }),
    post: async (url, body) => {
      assert.equal(url, "/qpet/battle/prepare");
      f.requests.push(body.targetUserId);
      if (f.fail) throw Error("offline");
      return { success: true, data: { isPVE: false, meridianScene: "pvp_duel",
        attacker: fighter(1,f.power), defender: fighter(body.targetUserId,f.opponent),
        atkEquipCtx: { grade: f.equipment }, defEquipCtx: { grade: f.opponent } } };
    },
  };
  const runner = { api, cfg: {}, canRefreshDuelSelf: () => f.open,
    duelTargets: () => f.targets.map(enemyId => ({ accountId: "a", enemyId, opensAt: 0 })) };
  f.start = async () => {
    const service = await new DuelService({ accounts: [{id:"a",api}], baseDir,
      timer:false, now:()=>f.now, config:{enabled:true,maxWorkers:1},
      pacer:{paced:(_ms,fn)=>fn(),leftMs:()=>0},
      engine:async()=>({ version:"duel-engine-v2:test", trials:1000, simulate:async input=>{
        f.simulations.push(input);
        if (f.gate) await f.gate;
        return { wins: input.attacker.str_attr * 100, draws:0, seed:1, trials:1000 };
      } }),
    }).init();
    service.registerTerritory("a",runner);
    await service.resume();
    f.service = service;
  };
  f.tick = async () => { await f.service.tick(); await Promise.allSettled([...f.service.pending]); };
  f.status = () => f.service.view("a").self;
  f.file = path.join(baseDir,"duel.json");
  await f.start();
  await f.tick();
  await f.tick();
  return f;
}

test("30 minute refresh only invalidates changed inputs, replays every cached opponent across restart", async t=>{
  const f=await fixture(t);
  const original=f.now;
  assert.deepEqual(f.requests,[21,22]);
  f.targets=[];
  f.opponent=50;
  f.now+=1800000-1;
  await f.tick();
  assert.equal(f.requests.length,2);
  f.now++;
  await f.tick();
  assert.equal(f.status().updatedAt,f.now);
  assert.equal(f.simulations.length,2);
  assert.equal(f.service.rate("a","21"),0.1);
  f.power=5;
  f.now+=1800000;
  await f.tick();
  assert.equal(f.requests.length,4);
  assert.equal(f.service.rate("a","21"),null);
  assert.equal(f.status().total,2);
  assert.equal(f.status().done,0);
  await f.tick();
  assert.equal(f.status().done,1);
  await f.service.stop();
  await f.start();
  await f.tick();
  assert.equal(f.status().done,2);
  assert.equal(f.requests.length,4);
  assert.equal(f.simulations.length,4);
  for (const row of f.service.view("a").rows) {
    assert.equal(row.snapshotAt,original);
    assert.equal(row.rate,0.5);
    const data=f.service.daily.storedInput("a",row.enemyId);
    assert.equal(data.defender.str_attr,10);
    assert.equal(data.defEquipCtx.grade,10);
  }
  f.now+=86400000;
  await f.tick();
  assert.equal(f.status().updatedAt,0);
  assert.equal(f.requests.length,4);
  assert.equal(f.service.rate("a","21"),null);
});

test("manual refresh coalesces and only changes attacker context; respects cooldown and custom minutes",async t=>{
  const f=await fixture(t);
  const s=f.service;
  await s.setControl({customRefresh:true,refreshMinutes:5},"a");
  f.now+=300000;
  f.open=false;
  await f.tick();
  assert.equal(f.requests.length,2);
  f.open=true;
  f.stamina=9;
  await f.tick();
  assert.equal(f.requests.length,2);
  assert.match(f.status().error,/体力/);
  f.now+=61000;
  f.stamina=30;
  f.equipment=3;
  await f.tick();
  assert.equal(f.requests.length,3);
  assert.equal(f.status().total,2);
  assert.equal(s.daily.storedInput("a",21).atkEquipCtx.grade,3);
  f.now+=100;
  f.power=6;
  await Promise.all([s.refreshSelf("a"),s.refreshSelf("a")]);
  assert.equal(f.requests.length,4);
  assert.equal(f.status().updatedAt,f.now);
  await f.tick();
  await f.tick();
  f.fail=true;
  f.now+=5000;
  await assert.rejects(s.refreshSelf("a"));
  assert.equal(s.rate("a","21"),0.6);
  assert.equal(f.status().updatedAt,f.now-5000);
  assert.ok(!JSON.stringify(s.view("a")).includes("atkEquipCtx"));
});

test("late worker cannot overwrite refreshed scores; new opponent supplies fresh attacker without extra fetch",async t=>{
  const f=await fixture(t);
  f.targets=[23];
  f.power=2;
  f.now+=1000;
  let release;
  f.gate=new Promise(resolve=>{release=resolve;});
  await f.service.tick();
  while(f.simulations.length<3) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.status().total,2);
  assert.equal(f.requests.length,3);
  f.power=7;
  await f.service.refreshSelf("a");
  release();
  await Promise.all([...f.service.pending]);
  assert.equal(f.service.rate("a",23),null);
  assert.equal(f.status().total,3);
  f.targets=[];
  for(let i=0;i<3;i++) await f.tick();
  assert.equal(f.service.rate("a",23),0.7);
  assert.equal(f.requests.length,4);
});

test("legacy mixed attacker snapshots migrate to the latest one without any prepare",async t=>{
  const f=await fixture(t);
  const data=JSON.parse(await readFile(f.file,"utf8"));
  const a=data.accounts.a;
  delete a.selfHash; delete a.selfTarget; delete a.selfAt;
  a.enemies["21"].input.attacker.str_attr=2;
  a.enemies["21"].fetchedAt--;
  await writeFile(f.file,JSON.stringify(data));
  await f.start();
  assert.equal(f.status().total,1);
  await f.tick();
  assert.equal(f.status().done,1);
  assert.equal(f.requests.length,2);
});
