import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TerritoryRunner } from "../src/territory.js";
import { DuelService } from "../src/duel-preheat.js";

async function fixture(t, power = 1) {
  const baseDir = await mkdtemp(path.join(tmpdir(), "tiantai-self-"));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const f = { now: Date.parse("2026-12-28T12:00:00+08:00"), power, equipment: 1,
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
        if (f.simFail) throw Error("simulation unavailable");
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

test("600 minute default, same stats reuse scores, changed stats wait for a candidate across restart",async t=>{
  const f=await fixture(t);
  const original=f.now;
  assert.equal(f.service.getControl("a").refreshMinutes,600);
  f.now+=600*60000-1;
  await f.tick();
  assert.deepEqual(f.requests,[21,22]);
  f.now++;
  await f.tick();
  assert.equal(f.status().updatedAt,f.now);
  await f.tick();
  assert.equal(f.requests.length,3);
  assert.equal(f.simulations.length,2);
  assert.equal(f.service.rate("a",21),0.1);
  await f.service.setControl({customRefresh:true,refreshMinutes:1},"a");
  f.targets=[];
  f.power=5;
  f.opponent=50;
  f.now+=60000;
  await f.tick();
  assert.equal(f.requests.length,4);
  assert.equal(f.service.rate("a",21),null);
  await f.service.stop();
  await f.start();
  await f.tick();
  assert.equal(f.simulations.length,2);
  assert.equal(f.service.rate("a",21),null);
  assert.equal(f.service.view("a").rows.every(r=>r.stale&&r.rate===0.1),true);
  f.targets=[21];
  await f.tick();
  assert.equal(f.simulations.length,3);
  assert.equal(f.requests.length,4);
  assert.equal(f.service.rate("a",21),0.5);
  assert.equal(f.service.rate("a",22),null);
  const row=f.service.view("a").rows.find(r=>r.enemyId==="21");
  assert.equal(row.snapshotAt,original);
  assert.equal(row.simulatedAt,f.now);
  assert.equal(f.simulations[2].defender.str_attr,10);
  assert.equal(f.simulations[2].defEquipCtx.grade,10);
  f.targets=[];
  f.now+=86400000;
  await f.tick();
  assert.equal(f.status().updatedAt,0);
  assert.equal(f.requests.length,4);
  assert.equal(f.service.rate("a",21),null);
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
  assert.equal(f.simulations.length,2);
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
  assert.equal(f.service.rate("a",21),null);
  assert.equal(f.requests.length,3);
  f.power=7;
  await f.service.refreshSelf("a");
  release();
  await Promise.all([...f.service.pending]);
  assert.equal(f.service.rate("a",23),null);
  assert.equal(f.service.selfVersion("a"),2);
  f.targets=[];
  for(let i=0;i<3;i++) await f.tick();
  assert.equal(f.simulations.length,3);
  f.targets=[23];
  await f.tick();
  assert.equal(f.service.rate("a",23),0.7);
  assert.equal(f.requests.length,4);
});

test("legacy mixed attacker snapshots migrate to the latest one without any prepare",async t=>{
  const f=await fixture(t);
  const data=JSON.parse(await readFile(f.file,"utf8"));
  const a=data.accounts.a;
  delete a.selfHash; delete a.selfTarget; delete a.selfAt; delete a.selfSide;
  for(const score of Object.values(a.scores)) delete score.selfHash;
  a.replay={version:3,total:2,pending:["21","22"]};
  a.enemies["21"].input.attacker.str_attr=2;
  a.enemies["21"].fetchedAt--;
  await writeFile(f.file,JSON.stringify(data));
  await f.start();
  assert.equal(f.service.rate("a",21),null);
  assert.equal(f.service.rate("a",22),0.1);
  f.targets=[];
  await f.tick();
  assert.equal(f.simulations.length,2);
  f.targets=[21];
  await f.tick();
  assert.equal(f.simulations.length,3);
  assert.equal(f.requests.length,2);
  assert.equal(f.service.rate("a",21),0.1);
});

test("manual refresh with identical stats leaves all scores and timestamps intact",async t=>{
  const f=await fixture(t);
  const s=f.service;
  const rows=s.view("a").rows;
  f.now+=2000;
  await Promise.all([s.refreshSelf("a"),s.refreshSelf("a")]);
  assert.deepEqual(f.requests,[21,22,22]);
  await f.tick();
  await f.tick();
  assert.deepEqual(s.view("a").rows,rows);
  assert.equal(s.rate("a",21),0.1);
  assert.equal(f.simulations.length,2);
  assert.equal(f.status().updatedAt,f.now);
});

test("a due refresh uses one new opponent and does not resimulate unrelated cached enemies",async t=>{
  const f=await fixture(t);
  f.targets=[23];
  f.now+=600*60000;
  f.power=8;
  await f.tick();
  await f.tick();
  assert.deepEqual(f.requests,[21,22,23]);
  assert.equal(f.simulations.length,3);
  assert.equal(f.service.rate("a",21),null);
  assert.equal(f.service.rate("a",23),0.8);
});

test("refresh is scoped to one account and never retries missing opponent samples",async t=>{
  const f=await fixture(t);
  const s=f.service;
  s.accounts.push({id:"b",api:s.accounts[0].api});
  await s.daily.evaluate("b",21);
  const other=s.view("b").rows;
  f.targets=[23];
  f.fail=true;
  await f.tick();
  assert.equal(s.view("a").rows.find(r=>r.enemyId==="23").state,"failed");
  f.fail=false;
  f.now+=1000;
  const count=f.requests.length;
  f.power=4;
  await s.refreshSelf("a");
  assert.equal(s.rate("a",21),null);
  assert.equal(s.selfVersion("a"),1);
  assert.equal(s.selfVersion("b"),0);
  await f.tick();
  await f.tick();
  assert.deepEqual(s.view("b").rows,other);
  assert.equal(f.requests.length,count+1);
  assert.equal(s.view("a").rows.find(r=>r.enemyId==="23").state,"failed");
  assert.equal(f.simulations.length,3);
});

for (const lottery of [false,true]) test("30% to 55% with a 50% gate after manual refresh, lottery="+lottery,async t=>{
  const f=await fixture(t,3);
  const s=f.service,api=s.accounts[0].api;
  const writes=[];
  const state={territory:{attackedSlots:[],pendingRounds:{},lastRegisterAtByRound:{},lastFetchAt:{},
    slotBackoffUntil:{},stats:{attacks:0,settles:0,refills:0,registers:0},results:[]}};
  const slot={id:10,name:"A",canAttack:true,coinsPerHour:100,occupier:{userId:21}};
  if(lottery)slot.contest={id:123};
  api.nowMs=()=>f.now;
  const get=api.get;
  api.get=async path=>{
    if(path.endsWith("/maps"))return {maps:[],attacksRemaining:3};
    if(path.endsWith("/my"))return {mine:[]};
    if(path.endsWith("/map/a"))return {id:"a",slots:[slot]};
    if(path.endsWith("/logs"))return {logs:[]};
    return get(path);
  };
  api.request=async(_method,path)=>{
    writes.push(path.split("/").at(-1));
    return lottery?{status:"registered"}:{result:"lose"};
  };
  const runner=new TerritoryRunner({api,logger:{debug(){},info(){},warn(){},error(){}},
    store:{get:k=>state[k],update:fn=>fn(state),flush:async()=>{}},
    config:{maps:["a"],duelFilterEnabled:true,duelMinRate:50,readGapMs:0,writeGapMs:0,restEnabled:false}});
  runner.setDuel(s,"a");
  s.registerTerritory("a",runner);
  const patrol=async()=>{state.territory.lastFetchAt.a=0;await runner.runOnce();assert.equal(runner.lastError,"");};
  assert.equal(s.rate("a",21),0.3);
  await patrol();
  assert.deepEqual(writes,[]);
  f.now+=3600000;
  f.power=5.5;
  await s.refreshSelf("a");
  await f.tick();
  assert.equal(f.simulations.length,2,"old map cache must not trigger work");
  assert.equal(s.rate("a",21),null);
  slot.coinsPerHour=20;
  await patrol();
  await f.tick();
  assert.equal(f.simulations.length,2,"contribution gate still applies");
  slot.coinsPerHour=100;
  await patrol();
  assert.deepEqual(writes,[]);
  await f.tick();
  await f.tick();
  assert.equal(f.simulations.length,3);
  assert.equal(s.rate("a",21),0.55);
  assert.equal(s.rate("a",22),null);
  assert.deepEqual(f.requests,[21,22,22]);
  await patrol();
  assert.deepEqual(writes,[lottery?"register":"prepare"]);
});

test("an old winning estimate cannot authorize an attack when the weaker loadout needs a retry", async t=>{
  const f=await fixture(t,8);
  f.targets=[21];
  f.power=2;
  await f.service.refreshSelf("a");
  f.simFail=true;
  await f.tick();
  assert.equal(f.service.rate("a",21),null);
  const old=f.service.view("a").rows.find(row=>row.enemyId==="21");
  assert.equal(old.stale,true);
  assert.equal(old.rate,0.8);
  f.simFail=false;
  await f.tick();
  assert.equal(f.service.rate("a",21),0.2);
  assert.equal(f.requests.length,3);
});
