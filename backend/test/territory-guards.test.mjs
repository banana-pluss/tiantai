import assert from "node:assert/strict";
import {test} from "node:test";
import {TerritoryRunner} from "../src/territory.js";
import {Pacer,PacerPool} from "../src/pacer.js";
import {chinaDateKey} from "../src/utils.js";
import {reportsForDay} from "../src/territory-history.js";

const direct=id=>({id,name:"plot-"+id,canAttack:true,occupier:{userId:id+100}});
const lottery=id=>({...direct(id),contest:{id:"r"+id}});
function fixture({config={},slots=[direct(1),direct(2)],limit=8,pacer,remaining=3,
    personal={mine:[]},prepare,settle,round,supply,target=0,stamina=0,pendingRounds={},pendingAttack}={}){
  const state={territory:{attackedSlots:[],pendingRounds,pendingAttack,lastRegisterAtByRound:{},lastFetchAt:{},
    slotBackoffUntil:{},stats:{attacks:0,settles:0,refills:0,registers:0},results:[]}};
  let now=Date.now();
  const reads=[],writes=[],saves=[],uses=[];
  const store={get:k=>state[k],update:fn=>fn(state),flush:async()=>{saves.push(structuredClone(state.territory));}};
  const logger={debug(){},warn(){},info(){},error(){}};
  const api={nowMs:()=>now,async get(path){
    reads.push(path);
    if(path.endsWith("/maps"))return {maps:[],attacksRemaining:remaining};
    if(path.endsWith("/my"))return typeof personal==="function"?personal():personal;
    if(path.endsWith("/map/a"))return {id:"a",slots};
    if(path.includes("/round/"))return round(path.split("/").at(-1));
    if(path.endsWith("/character"))return {stamina,max_stamina:300};
    if(path.endsWith("/stamina-supply"))return {items:supply};
    if(path.endsWith("/logs"))return {logs:[]};
    throw Error("Unexpected read "+path);
  },async request(method,path,{body}){
    const op=path.split("/").at(-1);
    writes.push(op);
    if(op==="prepare")return prepare?prepare(body):{battleToken:"ephemeral"};
    if(op==="settle")return settle?settle(body):{data:{result:"lose"}};
    if(op==="register"){
      if(stamina<target)throw Object.assign(Error(`体力不足（当前：${stamina}，需要：${target}）`),{status:400});
      return {status:"registered"};
    }
    throw Error("Unexpected write "+path);
  },async post(path,{itemId,quantity}){
    uses.push([itemId,quantity]);
    stamina+=({stamina_bread:10,stamina_small:20,stamina_medium:50})[itemId]*quantity;
  }};
  const runner=new TerritoryRunner({api,store,logger,pacer:pacer??new Pacer({readGapMs:0,maxWritesPerMinute:limit}),
    config:{restEnabled:false,readGapMs:0,writeGapMs:0,maps:["a"],...config}});
  return {runner,reads,writes,saves,store,state:state.territory,uses,advance:ms=>{now+=ms;}};
}

test("reserve both prepare and settle on both budgets before attacking",async()=>{
  for(const options of [{limit:1},{config:{maxWritesPerMinute:1}}]){
    const f=fixture(options);
    await f.runner.runOnce();
    assert.deepEqual(f.writes,[]);
    assert.ok(f.runner.writeBudget.canWrite());
    assert.ok(f.runner.pacer.canWrite());
    assert.equal(f.state.pendingAttack,undefined);
  }
  const global=new Pacer({maxWritesPerMinute:8});
  for(let i=0;i<7;i++)global.takeWrite();
  const f=fixture({pacer:global});
  await f.runner.runOnce();
  assert.deepEqual(f.writes,[]);
  assert.ok(global.canWrite(1));
  assert.ok(f.runner.writeBudget.canWrite(8));
});

test("a mid-battle exit change charges only the remaining settlement to the new exit",async()=>{
  const pool=new PacerPool({readGapMs:0,maxWritesPerMinute:2});
  const f=fixture({pacer:pool,slots:[direct(1)],prepare:()=>{
    f.runner.api.network={bindIp:"192.0.2.1"};
    return {battleToken:"ephemeral"};
  }});
  const first=f.runner.pacer;
  await f.runner.runOnce();
  assert.deepEqual(f.writes,["prepare","settle"]);
  assert.notEqual(f.runner.pacer,first);
  assert.equal(first.writeStatus().remaining,1);
  assert.equal(f.runner.pacer.writeStatus().remaining,1);
  assert.equal(f.runner.writeBudget.writeStatus().remaining,6);
});

test("an exit change while storing a battle cannot borrow another exit's reservation",async()=>{
  const pool=new PacerPool({readGapMs:0,maxWritesPerMinute:2});
  const f=fixture({pacer:pool,slots:[direct(1)]});
  const network={bindIp:"192.0.2.2"};
  pool.forAccount({network}).takeWrite();
  const first=f.runner.pacer;
  f.store.flush=async()=>{if(f.state.pendingAttack)f.runner.api.network=network;};
  await f.runner.runOnce();
  assert.deepEqual(f.writes,[]);
  assert.ok(first.canWrite(2)&&f.runner.writeBudget.canWrite(8));
  assert.equal(f.runner.pacer.writeStatus().remaining,1);
  assert.equal(f.state.pendingAttack,undefined);
});

test("a late 429 cools down the exit used for the request only",async()=>{
  const pool=new PacerPool({readGapMs:0,now:()=>1000});
  const f=fixture({pacer:pool,prepare:()=>{
    f.runner.api.network={bindIp:"192.0.2.3"};
    throw Object.assign(Error("rate limit"),{status:429,retryAfterMs:75000});
  },slots:[direct(1)]});
  const first=f.runner.pacer;
  await f.runner.runOnce();
  assert.deepEqual(f.writes,["prepare"]);
  assert.equal(first.leftMs(),75000);
  assert.equal(f.runner.pacer.leftMs(),0);
});

test("reserved settlement survives concurrent jobs; an empty plot releases unused budget",async()=>{
  const pacer=new Pacer({maxWritesPerMinute:2});
  const other=fixture({pacer});
  const f=fixture({pacer,prepare:async()=>{
    await other.runner.runOnce();
    return {battleToken:"ephemeral"};
  }});
  await f.runner.runOnce();
  assert.deepEqual(f.writes,["prepare","settle"]);
  assert.deepEqual(other.writes,[]);
  assert.ok(!pacer.canWrite());
  assert.ok(f.saves[0].pendingAttack);
  assert.ok(!f.saves.at(-1).pendingAttack);
  assert.ok(!JSON.stringify(f.saves).includes("ephemeral"));
  const empty=fixture({limit:2,config:{maxWritesPerMinute:2},prepare:()=>({isEmpty:true})});
  await empty.runner.runOnce();
  assert.deepEqual(empty.writes,["prepare"]);
  assert.ok(empty.runner.pacer.canWrite()&&empty.runner.writeBudget.canWrite());
});

test("storage outage before a write cannot leave an unsubmitted battle or round waiting for review",async()=>{
  for(const slot of [direct(1),lottery(1)]){
    const f=fixture({slots:[slot]});
    f.store.flush=async()=>{throw Error("storage unavailable");};
    await f.runner.runOnce();
    assert.deepEqual(f.writes,[]);
    assert.deepEqual(f.state.pendingRounds,{});
    assert.equal(f.runner.getControl().attackReview,null);
    assert.ok(f.runner.pacer.canWrite(8)&&f.runner.writeBudget.canWrite(8));
    assert.match(f.runner.getStatus().error,/storage unavailable/);
  }
});

test("uncertain responses stay pending across restart and require exact acknowledgement",async()=>{
  for(const options of [
    {settle:()=>{throw Error("timeout");}},
    {settle:()=>({data:{success:false,result:"win"}})},
    {settle:()=>({data:{}})},
    {prepare:()=>{throw Error("timeout");}},
  ]){
    const f=fixture(options);
    await f.runner.runOnce();
    assert.equal(f.writes.filter(x=>x==="prepare").length,1);
    const pending=f.saves.at(-1).pendingAttack;
    assert.equal(f.runner.getControl().attackReview.id,pending.id);
    const next=fixture({pendingAttack:pending,personal:{mine:[{mapName:"a"}]}});
    await next.runner.runOnce();
    assert.deepEqual(next.writes,[]);
    await assert.rejects(next.runner.acknowledgeAttack("wrong"),/待核对/);
    const flush=next.store.flush;
    next.store.flush=async()=>{throw Error("write failure");};
    await assert.rejects(next.runner.acknowledgeAttack(pending.id),/write failure/);
    assert.equal(next.state.pendingAttack.id,pending.id);
    assert.equal(next.state.results.length,0);
    next.store.flush=flush;
    await next.runner.acknowledgeAttack(pending.id);
    assert.equal(next.runner.getControl().attackReview,null);
    await next.runner.runOnce();
    assert.ok(next.reads.includes("/qpet/territory/my"));
    assert.deepEqual(next.writes,[]);
  }
});

test("stop after gaining territory, spending last attempt or pausing mid-prepare",async()=>{
  const won=fixture({settle:()=>({result:"win"})});
  const spent=fixture({remaining:1});
  const paused=fixture({prepare:()=>{
    paused.runner.applyControl({autoRegister:false});
    return {battleToken:"ephemeral"};
  }});
  for(const f of [won,spent,paused]){
    await f.runner.runOnce();
    assert.deepEqual(f.writes,["prepare","settle"]);
    assert.equal(f.state.stats.settles,1);
  }
  assert.equal(spent.runner.getStatus().attacksRemaining,0);
  assert.equal(won.runner.getStatus().attacksRemaining,2);
  const keep=fixture({config:{skipAttackWhenHasTerritory:false},settle:()=>({result:"win"})});
  await keep.runner.runOnce();
  assert.deepEqual(keep.writes,["prepare","settle","prepare","settle"]);
});

const held={data:{mine:[{mapName:"a",slotName:"owned"}]}};
test("a plot acquired during the scan blocks both new registration and direct prepare",async()=>{
  for(const slot of [lottery(1),direct(1)]){
    let checks=0;
    const f=fixture({slots:[slot,lottery(2)],personal:()=>++checks===1?{mine:[]}:held});
    await f.runner.runOnce();
    assert.deepEqual(f.writes,[]);
    assert.equal(checks,2);
    assert.equal(f.runner.getStatus().holdings.plots[0].slotName,"owned");
    assert.match(f.runner.lastSummary,/已有地盘/);
    assert.equal(f.runner.skips.budget,0);
    assert.equal(f.state.pendingAttack,undefined);
    assert.deepEqual(f.state.pendingRounds,{});
    assert.deepEqual(f.saves.at(-1).pendingRounds,{});
    assert.ok(f.runner.pacer.canWrite(8)&&f.runner.writeBudget.canWrite(8));
    await f.runner.runOnce();
    assert.equal(checks,2,"reuse the positive personal read during patrol");
  }
});

test("each queued registration checks ownership again, unless the guard is disabled",async()=>{
  for(const enabled of [true,false]){
    const f=fixture({config:{skipAttackWhenHasTerritory:enabled},slots:[lottery(1),lottery(2)],
      personal:()=>f.writes.length?held:{mine:[]}});
    await f.runner.runOnce();
    assert.deepEqual(f.writes,enabled?["register"]:["register","register"]);
    assert.deepEqual(Object.keys(f.state.pendingRounds),enabled?["r1"]:["r1","r2"]);
    assert.equal(f.reads.filter(p=>p.endsWith("/my")).length,enabled?3:1);
  }
});

test("an unconfirmed final personal read cancels the queue instead of using cached empty data",async()=>{
  for(const read of [()=>{throw Error("timeout");},()=>({success:false,mine:[]}),()=>({mine:[{}]})]){
    let checks=0;
    const f=fixture({slots:[lottery(1),direct(2)],personal:()=>++checks===1?{mine:[]}:read()});
    await f.runner.runOnce();
    assert.deepEqual(f.writes,[]);
    assert.equal(f.runner.getStatus().holdings,null);
    assert.match(f.runner.lastSummary,/未确认/);
    assert.deepEqual(f.state.pendingRounds,{});
    assert.deepEqual(f.runner.duelTargets(),[]);
  }
});

test("ownership is rechecked before spending supplies and before retrying registration",async()=>{
  for(const afterUse of [false,true]){
    const f=fixture({slots:[lottery(1)],target:20,supply:{stamina_small:{quantity:1}},
      personal:()=>(afterUse?f.uses.length:f.writes.length)?held:{mine:[]}});
    await f.runner.runOnce();
    assert.deepEqual(f.writes,["register"]);
    assert.equal(f.uses.length,Number(afterUse));
    assert.deepEqual(f.state.pendingRounds,{});
    assert.match(f.runner.lastSummary,/已有地盘/);
    assert.match(f.state.results[0].detail,/体力不足.*已有地盘/);
  }
});

test("urgent reads share the same clock and cannot starve ordinary reads",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  const pacer=new Pacer(),starts=[];
  const read=(id,gap,urgent=false)=>pacer.paced(gap,()=>starts.push([id,Date.now()]),{urgent});
  await read("first",0);
  const work=[read("a",1000),read("b",1000)];
  t.mock.timers.tick(500);
  work.push(read("u1",2000,true),read("u2",2000,true));
  for(const ms of [1500,1000,2000,1000]){
    t.mock.timers.tick(ms);
    await new Promise(resolve=>setImmediate(resolve));
  }
  await Promise.all(work);
  assert.deepEqual(starts,[["first",0],["u1",2000],["a",3000],["u2",5000],["b",6000]]);
});

test("a short registration window gets a fresh check at the next shared read interval",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.parse("2026-12-29T12:00:00+08:00")});
  const pacer=new Pacer(),slot=lottery(1),backlog=[],starts=[];
  const f=fixture({pacer,config:{readGapMs:2000},slots:[slot]});
  f.runner.api.nowMs=Date.now;
  const get=f.runner.api.get;
  let mapAt,delay;
  f.runner.api.get=async path=>{
    const result=await get(path);
    if(path.endsWith("/map/a")){
      mapAt=Date.now();
      slot.contest.closesAt=mapAt+5000;
      for(let i=0;i<5;i++)backlog.push(pacer.paced(2000,()=>starts.push([i,Date.now()-mapAt])));
    }
    if(path.endsWith("/my")&&mapAt)delay=Date.now()-mapAt;
    return result;
  };
  const run=f.runner.runOnce();
  for(let i=0;i<15;i++){
    await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(2000);
  }
  await run;
  await Promise.all(backlog);
  assert.equal(delay,2000,f.runner.lastSummary);
  assert.deepEqual(f.writes,["register"]);
  assert.deepEqual(starts,[[0,4000],[1,6000],[2,8000],[3,10000],[4,12000]]);
});

test("one expired round does not abort other open targets or consume a write",async()=>{
  let checks=0;
  const slots=[lottery(1),lottery(2)];
  const f=fixture({slots,config:{maxWritesPerTick:1},personal:()=>{
    if(++checks===2)f.advance(6000);
    return {mine:[]};
  }});
  slots[0].contest.closesAt=f.runner.nowMs()+5000;
  slots[1].contest.closesAt=f.runner.nowMs()+20000;
  await f.runner.runOnce();
  assert.deepEqual(f.writes,["register"]);
  assert.deepEqual(Object.keys(f.state.pendingRounds),["r2"]);
  assert.deepEqual(Object.keys(f.state.lastRegisterAtByRound),["r2"]);
  assert.equal(f.runner.skips.expired,1);
  assert.equal(f.runner.skips.budget,0);
  assert.match(f.runner.lastSummary,/报名窗口已截止 1/);
});

test("new ownership still stops the entire queue when a round expires during the check",async()=>{
  let checks=0;
  const slots=[lottery(1),lottery(2)];
  const f=fixture({slots,personal:()=>{
    if(++checks!==2)return {mine:[]};
    f.advance(6000);
    return held;
  }});
  slots[0].contest.closesAt=f.runner.nowMs()+5000;
  await f.runner.runOnce();
  assert.match(f.runner.lastSummary,/已有地盘/);
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.state.pendingRounds,{});
});

test("a deadline reached during refill skips the item and counts the initial write",async()=>{
  const slots=[lottery(1),lottery(2)];
  const f=fixture({slots,target:20,config:{maxWritesPerTick:1},supply:{stamina_small:{quantity:1}},
    personal:()=>{if(f.writes.length)f.advance(6000);return {mine:[]};}});
  slots[0].contest.closesAt=f.runner.nowMs()+5000;
  await f.runner.runOnce();
  assert.deepEqual(f.uses,[]);
  assert.deepEqual(f.writes,["register"]);
  assert.deepEqual(f.state.pendingRounds,{});
  assert.equal(f.runner.skips.expired,1);
  assert.equal(f.runner.skips.budget,1);
  assert.equal(f.state.results[0].status,"报名失败（体力不足）");
  assert.match(f.state.results[0].detail,/需要：20.*截止/);
});

function upcoming({delay=30000,rate=0.53,config={},...options}={}) {
  const slots=[lottery(1),lottery(2)];
  const f=fixture({slots,stamina:24,target:25,supply:{stamina_bread:{quantity:2}},
    config:{duelFilterEnabled:true,duelMinRate:53,contributionMin:60,detailTtlMs:60000,...config},...options});
  for(const slot of slots){
    slot.coinsPerHour=60;
    slot.contest.opensAt=f.runner.nowMs()+delay;
    slot.contest.closesAt=slot.contest.opensAt+5000;
  }
  const duel={enabled:true,rate:()=>rate};
  f.runner.setDuel(duel,"acc1");
  return {...f,slots,duel};
}

test("30s lead refreshes a cached map, tops up only once and registers only on opening",async()=>{
  const f=upcoming({delay:31000});
  await f.runner.runOnce();
  assert.ok(!f.reads.includes("/qpet/character"));
  f.advance(1000);
  await f.runner.runOnce();
  assert.deepEqual(f.uses,[["stamina_bread",1]]);
  assert.equal(f.state.stats.refills,1);
  assert.equal(f.state.stats.registers,0);
  assert.deepEqual(f.state.pendingRounds,{});
  assert.deepEqual(f.state.results,[]);
  assert.equal(f.runner.pacer.canWrite(7),true);
  f.advance(28000);
  await f.runner.runOnce();
  assert.equal(f.reads.filter(p=>p.endsWith("/character")).length,2);
  assert.deepEqual(f.writes,[]);
  f.slots[1].occupier.userId=999;
  f.duel.rate=(_,id)=>id==="999"?0.38:0.875;
  f.advance(2000);
  await f.runner.runOnce();
  assert.deepEqual(f.writes,["register"]);
  assert.deepEqual(Object.keys(f.state.pendingRounds),["r1"]);
  assert.equal(f.uses.length,1);
});

test("advance supply requires a current passing lottery opponent and all patrol gates",async()=>{
  for(const options of [{rate:null},{rate:0.529},{remaining:0},{config:{autoRegister:false}},
    {config:{supplyEnabled:false}},{config:{duelFilterEnabled:false}},{config:{contributionMin:61}},
    {personal:held,config:{skipAttackWhenHasTerritory:false}},
    {config:{restEnabled:true,openHourStart:0,openHourEnd:24}}]){
    const f=upcoming(options);
    await f.runner.runOnce();
    assert.equal(f.runner.lastError,"");
    assert.ok(!f.reads.includes("/qpet/character"),JSON.stringify(options));
    assert.deepEqual(f.uses,[]);
    assert.deepEqual(f.writes,[]);
  }
  for(const mode of ["disabled","mine","pending","direct","registered","attacked"]){
    const f=upcoming();
    if(mode==="disabled")f.duel.enabled=false;
    for(const slot of f.slots){
      if(mode==="mine")slot.isMine=true;
      if(mode==="pending")f.state.pendingRounds[slot.contest.id]={at:Date.now()};
      if(mode==="direct"){slot.canAttack=false;slot.attackOpensAt=slot.contest.opensAt;delete slot.contest;}
      if(mode==="registered")slot.contest.myRegistration={status:"registered",roundId:slot.contest.id};
      if(mode==="attacked")slot.attackedTodayByMe=true;
    }
    await f.runner.runOnce();
    assert.equal(f.runner.lastError,"");
    assert.ok(!f.reads.includes("/qpet/character"),mode);
    assert.deepEqual(f.uses,[]);
  }
});

test("advance supply rechecks ownership, expiry, switches and the live rate before consuming",async()=>{
  for(const mode of ["held","opened","paused","below","unknown"]){
    let checks=0;
    const f=upcoming({config:{skipAttackWhenHasTerritory:false},personal:()=>{
      if(++checks===2){
        if(mode==="held")return held;
        if(mode==="unknown")return {};
        if(mode==="paused")f.runner.applyControl({supplyEnabled:false});
        if(mode==="opened")f.advance(30000);
        if(mode==="below")f.duel.rate=()=>0.52;
      }
      return {mine:[]};
    }});
    await f.runner.runOnce();
    assert.equal(checks,2);
    assert.deepEqual(f.uses,[],mode);
    assert.deepEqual(f.writes,[]);
    assert.ok(f.runner.pacer.canWrite(8));
  }
});

test("no advance spend when stamina is sufficient, stock exhausted or writes unavailable",async()=>{
  for(const options of [{stamina:25},{limit:1},{config:{maxWritesPerMinute:1}},
    {supply:{stamina_bread:{quantity:1,dailyRemaining:0}}}]){
    const f=upcoming(options);
    await f.runner.runOnce();
    assert.equal(f.runner.lastError,"");
    assert.deepEqual(f.uses,[]);
    assert.deepEqual(f.writes,[]);
    if(options.stamina)assert.ok(!f.reads.includes("/qpet/stamina-supply"));
  }
});

test("passing the rate gate keeps the 24/25 rejection and recovers on the next five-second window",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.parse("2027-01-01T21:55:10+08:00")});
  const slot=lottery(1);
  const f=fixture({slots:[slot],target:25,stamina:24,supply:{stamina_bread:{quantity:1}},
    config:{duelFilterEnabled:true,duelMinRate:53,smartOrder:true,readGapMs:2000,writeGapMs:2000}});
  f.runner.api.nowMs=Date.now;
  f.runner.setDuel({enabled:true,rate:()=>0.875},"acc1");
  const get=f.runner.api.get;
  f.runner.api.get=async path=>{
    const result=await get(path);
    if(path.endsWith("/map/a"))Object.assign(slot.contest,{opensAt:Date.now(),closesAt:Date.now()+5000});
    return result;
  };
  const tick=async()=>{
    const run=f.runner.runOnce();
    for(let i=0;i<12;i++){
      await new Promise(resolve=>setImmediate(resolve));
      t.mock.timers.tick(2000);
    }
    await run;
    assert.equal(f.runner.lastError,"");
  };
  await tick();
  assert.deepEqual(f.writes,["register"]);
  assert.deepEqual(f.uses,[]);
  assert.deepEqual(f.state.pendingRounds,{});
  assert.equal(f.state.stats.registers,0);
  assert.equal(f.runner.skips.stamina,1);
  const [report]=reportsForDay(f.saves.at(-1),chinaDateKey());
  assert.equal(report.status,"报名失败（体力不足）");
  assert.match(report.detail,/当前：24，需要：25.*截止/);
  assert.equal(report.final,true);
  assert.equal(report.tone,"warning");
  slot.contest.id="next";
  await tick();
  assert.deepEqual(f.writes,["register","register"]);
  assert.deepEqual(f.uses,[["stamina_bread",1]]);
  assert.deepEqual(Object.keys(f.state.pendingRounds),["next"]);
  assert.equal(f.state.stats.registers,1);
  assert.equal(f.state.results.length,1);
  assert.match(f.state.results[0].status,/报名成功/);
  assert.equal(f.state.results[0].steps.length,2);
  assert.deepEqual(reportsForDay(f.state,chinaDateKey()).map(r=>r.roundId),["next","r1"]);
});

test("expired queued and rechecked candidates are reported as unsent without carrying old rank",async()=>{
  const slots=[lottery(1),lottery(2),lottery(3)];
  let checks=0;
  const f=fixture({slots,personal:()=>{if(++checks===2)f.advance(6000);return {mine:[]};}});
  f.runner.setDuel({enabled:true,rate:(_,id)=>id==="103"?0.38:0.53},"acc1");
  f.runner.applyControl({duelFilterEnabled:true,duelMinRate:53});
  for(const slot of slots)slot.contest.closesAt=f.runner.nowMs()+5000;
  f.state.results.push({key:"a|plot-2",slotName:"plot-2",at:Date.now()-1000,rank:1,roundId:"old"});
  await f.runner.runOnce();
  assert.equal(f.runner.skips.rate,1);
  assert.equal(f.runner.skips.expired,2);
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.state.pendingRounds,{});
  assert.equal(f.state.results.length,2);
  for(const r of f.state.results){
    assert.match(r.status,/未报名.*截止/);
    assert.equal(r.rank,null);
    assert.equal(r.final,true);
  }
  assert.match(f.state.results.find(r=>r.roundId==="r2").detail,/排队/);
});

test("a previous shortage never authorizes supplies after opt-out, lost ownership check or insufficient budget",async()=>{
  for(const reason of ["disabled","held","quota","stale"]){
    const slot=lottery(1);
    const f=fixture({slots:[slot],target:25,stamina:24,supply:{stamina_bread:{quantity:1}},
      personal:()=>{
        if(f.writes.length && slot.contest.id==="r1")f.advance(6000);
        if(slot.contest.id==="next" && reason==="held")return held;
        return {mine:[]};
      }});
    slot.contest.closesAt=f.runner.nowMs()+5000;
    await f.runner.runOnce();
    assert.deepEqual(f.uses,[]);
    if(reason==="disabled")f.runner.applyControl({supplyEnabled:false});
    if(reason==="quota")f.runner.applyControl({maxWritesPerMinute:2});
    if(reason==="stale")f.advance(601000);
    slot.contest={id:"next",opensAt:f.runner.nowMs(),closesAt:f.runner.nowMs()+5000};
    if(reason==="stale")f.runner.api.request=async()=>{f.writes.push("register");return {status:"registered"};};
    await f.runner.runOnce();
    assert.deepEqual(f.uses,[],reason);
    assert.equal(f.writes.length,reason==="held"?1:2,reason);
  }
});

test("the extra personal read must not push a registration past closing time",async()=>{
  let checks=0;
  const slot=lottery(1);
  const f=fixture({slots:[slot],personal:()=>{if(++checks===2)f.advance(6000);return {mine:[]};}});
  slot.contest.closesAt=f.runner.nowMs()+5000;
  await f.runner.runOnce();
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.state.pendingRounds,{});
});

test("a winning pending round blocks new requests while the personal list catches up",async()=>{
  const f=fixture({slots:[lottery(2)],pendingRounds:{r1:{slotId:1,at:Date.now()-5000,day:chinaDateKey()}},
    round:()=>({registration:{status:"occupy"}})});
  await f.runner.runOnce();
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.state.pendingRounds,{});
});

test("fresh map ownership vetoes another plot even if the personal list is behind",async()=>{
  for(const marker of [{isMine:true},{is_mine:true},{occupier:{isMine:true}}]){
    const f=fixture({slots:[{...direct(1),...marker},lottery(2)]});
    await f.runner.runOnce();
    assert.deepEqual(f.writes,[]);
    assert.match(f.runner.lastSummary,/已有地盘/);
  }
});

test("a confirmed empty list after the sync delay allows patrol to resume",async()=>{
  const f=fixture({slots:[lottery(2)],pendingRounds:{r1:{slotId:1,at:Date.now()-5000,day:chinaDateKey()}},
    round:()=>({registration:{status:"win"}})});
  await f.runner.runOnce();
  assert.deepEqual(f.writes,[]);
  f.advance(16000);
  await f.runner.runOnce();
  assert.deepEqual(f.writes,["register"]);
});

test("a lower server quota takes precedence over a stale overview",async()=>{
  for(const f of [
    fixture({settle:()=>({data:{result:"lose",attacksRemaining:0}})}),
    fixture({prepare:()=>({result:"lose",attacks_remaining:"0"})}),
    fixture({prepare:()=>({battleToken:"ephemeral",attacksLeft:0})}),
  ]){
    await f.runner.runOnce();
    assert.equal(f.writes.filter(op=>op==="prepare").length,1);
    assert.equal(f.runner.getStatus().attacksRemaining,0);
    assert.equal(f.state.pendingAttack,undefined);
    assert.deepEqual(f.runner.duelTargets(),[]);
  }
});

test("an overview read across midnight cannot pause the following day",async()=>{
  const f=fixture({remaining:0,personal:()=>{f.advance(86_400_000);return {mine:[]};}});
  await f.runner.runOnce();
  assert.equal(f.runner.getStatus().attacksRemaining,null);
  assert.equal(f.state.attacksRemainingDate,undefined);
});

test("unknown holdings or invalid quota cannot authorize a new attack",async()=>{
  for(const options of [{personal:()=>{throw Error("timeout");}},{personal:{}},{personal:{success:false,mine:[]}},
     {remaining:null},{remaining:true},{remaining:""},{remaining:-1},{remaining:1.5}]){
    const f=fixture(options);
    await f.runner.runOnce();
    assert.deepEqual(f.writes,[]);
    assert.deepEqual(f.runner.duelTargets(),[]);
  }
});

test("refill plans must fit both the number of requests and remaining daily doses",async()=>{
  const options={slots:[lottery(1)],config:{supplyMaxAttempts:1}};
  const mixed={stamina_small:{quantity:1,dailyRemaining:1},stamina_bread:{quantity:1}};
  const two=fixture({...options,supply:mixed,target:30});
  const one=fixture({...options,supply:{stamina_small:{quantity:6,dailyRemaining:1}},target:40});
  for(const f of [two,one]){
    await f.runner.runOnce();
    assert.deepEqual(f.writes,["register"]);
    assert.deepEqual(f.uses,[]);
  }
  const single=fixture({...options,supply:{...mixed,stamina_medium:{quantity:1}},target:30});
  await single.runner.runOnce();
  assert.deepEqual(single.writes,["register","register"]);
  assert.deepEqual(single.uses,[["stamina_medium",1]]);
  const grouped=fixture({...options,supply:{stamina_small:{quantity:4,dailyRemaining:2}},target:40});
  await grouped.runner.runOnce();
  assert.deepEqual(grouped.uses,[["stamina_small",2]]);
});

test("potion use and re-registration reserve both budgets before consuming inventory",async()=>{
  const options={slots:[lottery(1)],target:20,supply:{stamina_small:{quantity:1,dailyRemaining:1}}};
  for(const limits of [{limit:1},{limit:2},{config:{maxWritesPerMinute:2}}]){
    const f=fixture({...options,...limits});
    await f.runner.runOnce();
    assert.deepEqual(f.uses,[]);
    assert.deepEqual(f.writes,["register"]);
    assert.deepEqual(f.state.pendingRounds,{});
    assert.deepEqual(f.saves.at(-1).pendingRounds,{});
  }
  const enough=fixture({...options,limit:3,config:{maxWritesPerMinute:3}});
  const use=enough.runner.api.post;
  enough.runner.api.post=async(...args)=>{
    assert.equal(enough.runner.pacer.canWrite(),false);
    assert.equal(enough.runner.writeBudget.canWrite(),false);
    await use(...args);
  };
  await enough.runner.runOnce();
  assert.deepEqual(enough.writes,["register","register"]);
  assert.deepEqual(enough.uses,[["stamina_small",1]]);
});

test("lost registration reply stays pending before and after a restart, including a refill retry",async()=>{
  for(const target of [0,20]){
    const slots=[lottery(1)];
    const f=fixture({slots,target,supply:{stamina_small:{quantity:1,dailyRemaining:1}}});
    const request=f.runner.api.request;
    f.runner.api.request=async(...args)=>{
      assert.ok(f.saves.at(-1).pendingRounds.r1);
      await request(...args);
      throw Error("network timeout");
    };
    await f.runner.runOnce();
    assert.deepEqual(f.writes,target?["register","register"]:["register"]);
    assert.equal(f.state.results[0].final,false);
    const {pendingRounds}=f.saves.at(-1);
    assert.equal(pendingRounds.r1.slotId,1);
    const next=fixture({slots,pendingRounds,round:()=>({registration:{status:"lose",roundId:"r1"}})});
    await next.runner.runOnce();
    assert.deepEqual(next.writes,[]);
    assert.ok(next.state.pendingRounds.r1);
    pendingRounds.r1.at-=5000;
    next.advance(5100);
    await next.runner.runOnce();
    assert.deepEqual(next.state.pendingRounds,{});
    assert.equal(next.state.results[0].final,true);
    assert.deepEqual(next.writes,[]);
  }
});

test("numeric pending rounds rotate; malformed and mismatched results remain pending",async()=>{
  const pendingRounds={};
  for(let n=1;n<=5;n++)pendingRounds[n]={at:Date.now()-5000,slotId:n,slotName:"p"+n};
  const f=fixture({remaining:0,pendingRounds,round:id=>{
    if(id==="1")throw Error("timeout");
    if(id==="2")return {data:{}};
    if(id==="3")return {status:"registering"};
    if(id==="4")return {registration:{status:"win",roundId:"5"}};
    return {data:{status:"finished",registration:{status:"lose",roundId:id}}};
  }});
  await f.runner.runOnce();
  assert.equal(Object.keys(f.state.pendingRounds).length,5);
  f.advance(5100);
  await f.runner.runOnce();
  assert.deepEqual(Object.keys(f.state.pendingRounds),["1","2","3","4"]);
  assert.equal(f.state.results.length,1);
  assert.equal(f.reads.filter(p=>p.includes("/round/"))[4],"/qpet/territory/round/5");
  assert.equal(f.reads.filter(p=>p.endsWith("/round/1")).length,1);
  assert.deepEqual(f.state.attackedSlots,["p5","slot:5"]);
});

test("late lottery settlement from yesterday must not block today's plot",async()=>{
  const yesterday=Date.now()-86_400_000;
  const pendingRounds={past:{mapName:"a",slotName:"same",slotId:3,at:yesterday},known:{slotId:4,at:Date.now()-5000,day:chinaDateKey(yesterday)}};
  const f=fixture({pendingRounds,remaining:0,round:()=>({registration:{status:"lose"}})});
  f.state.results.push({key:"a|same",at:Date.now(),mapName:"a",slotName:"same",roundId:"today",status:"报名成功"});
  await f.runner.runOnce();
  assert.deepEqual(f.state.pendingRounds,{});
  assert.deepEqual(f.state.attackedSlots,[]);
  assert.equal(f.state.results.length,3);
  assert.equal(f.state.results[0].roundId,"today");
  assert.equal(f.state.results[0].status,"报名成功");
  const past=f.state.results.find(r=>r.roundId==="past");
  assert.equal(past.day,chinaDateKey(yesterday));
  assert.equal(past.at,yesterday);
});

test("a self refresh during the final check cancels queued writes using pre-refresh rates",async()=>{
  for (const slot of [direct(1),lottery(1)]) {
    let version=1, reads=0;
    const f=fixture({slots:[slot],config:{duelFilterEnabled:true,duelMinRate:70},personal:()=>{
      if (++reads===2) version++;
      return {mine:[]};
    }});
    f.runner.setDuel({enabled:true,rate:()=>0.8,selfVersion:()=>version},"a");
    await f.runner.runOnce();
    assert.deepEqual(f.writes,[]);
    assert.deepEqual(f.state.pendingRounds,{});
    assert.equal(f.state.pendingAttack,undefined);
  }
});
