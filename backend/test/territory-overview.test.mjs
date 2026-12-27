import {test} from "node:test";
import assert from "node:assert/strict";
import {TerritoryRunner} from "../src/territory.js";
import {Dashboard} from "../src/dashboard.js";

function fixture(personal, attacksRemaining = 0) {
  const state = {territory:{stats:{}, pendingRounds:{}, attackedSlots:[]}};
  const reads = [];
  const runner = new TerritoryRunner({
    config:{restEnabled:false},
    store:{get:key=>state[key],update:fn=>fn(state)},
    logger:{warn(){},info(){},debug(){},error(){}},
    pacer:{leftMs:()=>0,paced:(_,work)=>work()},
    api:{nowMs:Date.now, get:async path=>{
      reads.push(path);
      if (path.endsWith("/maps")) return {maps:[{id:22,name:"阳光海岸"}],attacksRemaining};
      if (path.endsWith("/my")) return personal;
      return {logs:[]};
    }},
  });
  return {runner, reads, state};
}

test("holdings use the last personal read, keep every plot and expose only display fields", async()=>{
  const {runner,reads,state} = fixture({data:{mine:[
    {mapId:"cloud_city",slotName:"云端市集",coinsPerHour:"120",token:"private"},
    {map_id:22,slot_name:"珊瑚湾",contribution_per_hour:0},
    {map:{name:"开心小镇"},slot:{name:"钟楼"}},
  ]}},5);
  assert.equal(runner.getStatus().holdings,null);
  await runner.runOnce();
  const detail = runner.getStatus();
  assert.deepEqual(detail.holdings.plots,[
    {mapName:"云端之城",slotName:"云端市集",perHour:120},
    {mapName:"阳光海岸",slotName:"珊瑚湾",perHour:0},
    {mapName:"开心小镇",slotName:"钟楼",perHour:null},
  ]);
  assert.equal(detail.attacksRemaining,5);
  assert.equal(detail.holdings.stale,false);
  assert.ok(!JSON.stringify(detail).includes("private"));
  await runner.runOnce();
  assert.equal(runner.getStatus().holdings.checkedAt,detail.holdings.checkedAt);
  assert.equal(reads.length,3);
  state.territory.attacksRemainingDate="2001-01-01";
  assert.equal(runner.getStatus().attacksRemaining,null);
});

test("distinguish a confirmed empty list, zero attacks, and missing or invalid personal data", async()=>{
  for (const personal of [{list:[]},{data:{data:[]}},{mine:[]}]){
    const {runner}=fixture(personal);
    await runner.runOnce();
    assert.deepEqual(runner.getStatus().holdings.plots,[]);
    assert.equal(runner.getStatus().attacksRemaining,0);
  }
  for (const personal of [null,{}, {mine:[{}]}, {success:false,data:{list:[]}}, {error:"failed",data:{mine:[]}}]){
    const {runner}=fixture(personal);
    await runner.runOnce();
    assert.equal(runner.getStatus().holdings,null);
  }
});

test("a direct list of owned plots pauses writes and preheat just like a named list",async()=>{
  const owned=[{map_id:22,slot_name:"珊瑚湾"}];
  for(const personal of [owned,{data:owned},{data:{data:owned}},{mine:owned}]){
    const {runner,reads}=fixture(personal,5);
    runner.applyControl({autoRegister:true,skipAttackWhenHasTerritory:true});
    await runner.runOnce();
    assert.equal(runner.lastError,"");
    assert.equal(runner.getStatus().summary,"已有地盘：阳光海岸 - 珊瑚湾");
    assert.deepEqual(runner.lastOverview.mineList,owned);
    assert.equal(reads.length,3);
    assert.deepEqual(runner.duelTargets(),[]);
  }
});

test("a failed read is not a loss and a confirmed loss makes one alert and one historical event",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const payload={mine:[{slotId:1,mapId:"happy_town",coinsPerHour:120}]};
  const {runner,state}=fixture(payload,5);
  const alerts=[];
  runner.notifier={landLoss:places=>alerts.push(places)};
  runner.applyControl({autoRegister:false});
  state.territory.lastFetchAt={};
  runner.pacer.resetRateLimit=()=>{};
  await runner.runOnce();
  t.mock.timers.tick(16000);
  payload.success=false;
  await runner.runOnce();
  assert.deepEqual(alerts,[]);
  t.mock.timers.tick(16000);
  payload.success=true;
  payload.mine=[];
  await runner.runOnce();
  t.mock.timers.tick(16000);
  await runner.runOnce();
  assert.deepEqual(alerts,["开心小镇 · 地块 #1"]);
  assert.equal(state.territory.history.length,1);
  assert.equal(state.territory.history[0].status,"地盘丢失");
});

test("account shortcuts respect ownership, account state and stale personal data",async()=>{
  const {runner}=fixture({data:[{map_id:"happy_town",slotId:9}]});
  await runner.runOnce();
  const acct=(owner,mode)=>({owner,id:owner+mode,getStatus:()=>({mode,jobs:[{name:"territory",detail:runner.getStatus()}]})});
  const dashboard=new Dashboard({accounts:[acct("u","ready"),acct("other","ready"),acct("u","disabled")]});
  const view=()=>dashboard.overviewPayload({id:"u",role:"user"}).accounts.map(a=>a.territoryHeld);
  assert.deepEqual(view(),["开心小镇 · 地块 #9",""]);
  const accounts=dashboard.overviewPayload({id:"u",role:"user"}).accounts;
  assert.deepEqual(accounts.map(a=>a.territoryHoldings),[runner.getStatus().holdings,null]);
  assert.deepEqual(accounts.map(a=>a.attacksRemaining),[runner.getStatus().attacksRemaining,null]);
  runner.holdings.checkedAt-=120000;
  assert.equal(runner.getStatus().holdings.stale,true);
  assert.deepEqual(view(),["",""]);
});
