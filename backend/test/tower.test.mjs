import {test} from "node:test";
import assert from "node:assert/strict";
import {towerService} from "../src/tower.js";
import {Pacer} from "../src/pacer.js";
import {Dashboard} from "../src/dashboard.js";
import {SESSION_COOKIE} from "../src/sessions.js";
import {Readable} from "node:stream";

const plan={enabled:true,time:"08:00",floor:32};
const ok=data=>({success:true,data});
const result={atkWon:true,resultType:"胜利",atkRemainingHp:5,defRemainingHp:0};
function mock(options={}){
  let clock=Date.parse("2026-12-26T08:00:00+08:00"),free=options.free??2;
  const state={},log=[],reads=[],writes=[],storage=[],errors=[];
  const owner={enabled:true};
  const a={name:"测试",id:"a",owner:"p",username:"one",mode:"ready",
    logger:{info(){},warn(...args){errors.push(args);}},
    store:{get:k=>state[k],update:f=>f(state),async flush(){
      if(options.failSave?.(state.tower))throw Error("disk");
      storage.push(structuredClone(state.tower));
    }},
    api:{
      async get(path){
        reads.push(path);
        assert.equal(path,"/qpet/tower/status");
        return ok({maxFloor:50,clearedFloor:40,remainingFreeCount:free,reviveCount:7,...options.data});
      },
      async post(path,body,config){
        options.beforePost?.();
        assert.equal(config.retries,0);
        assert.equal(storage.at(-1).pending.before,free);
        writes.push([path,body]);log.push(path);
        if(path==="/qpet/tower/prepare"){
          assert.deepEqual(body,{floor:options.floor??32,useRevive:false});
          return ok({floor:body.floor,seed:1,battleToken:"temporary",attacker:{},defender:{}});
        }
        assert.equal(path,"/qpet/tower/settle");
        assert.deepEqual(body,{...result,battleToken:"temporary",clientRequestId:"qpet-tower-settle:"+state.tower.pending.id});
        free--;
        if(options.drop)throw Error("response lost");
        return ok({floor:options.floor??32,won:true,expGained:47,remainingFreeCount:free,...options.settled});
      }
    }
  };
  const pacer=new Pacer({readGapMs:0,maxWritesPerMinute:options.budget??100});
  const engine=async()=>{
    if(options.noEngine)throw Error("calculator");
    return async battle=>{
      assert.equal(battle.seed,1);log.push("calculate");
      return {...result,...options.outcome};
    };
  };
  const create=()=>towerService([a],{findById:()=>owner},pacer,{now:()=>clock,engine,timer:false,
    blocked:options.blocked,reserve:options.reserve});
  const service=create();
  return {service,a,owner,create,state,log,reads,writes,storage,errors,pacer,
    advance:ms=>clock+=ms,view:()=>service.view(a),set:async(patch={})=>service.operate(a,"configure",{...plan,...patch}),
    op:(action,params={})=>service.operate(a,action,{floor:32,...params})};
}

test("daily tower checks Beijing time, advances the exact selected floor and stops at zero",async()=>{
  const f=mock();
  await f.service.tick();
  assert.equal(f.reads.length,0);
  f.advance(-1000);
  await f.set();
  await f.service.tick();
  assert.equal(f.reads.length,0);
  f.advance(1000);
  await f.service.tick();
  assert.deepEqual(f.log,["/qpet/tower/prepare","calculate","/qpet/tower/settle"]);
  assert.equal(f.view().played,1);
  assert.equal(f.view().free,1);
  assert.equal(f.view().pending,null);
  await f.service.tick();
  assert.equal(f.writes.length,2);
  f.advance(15000);
  await f.service.tick();
  assert.equal(f.view().wins,2);
  assert.equal(f.view().exp,94);
  assert.equal(f.view().free,0);
  f.advance(600000);
  await f.service.tick();
  assert.equal(f.reads.length,2);
  assert.equal(f.writes.length,4);
  assert.ok(!JSON.stringify(f.storage).includes("temporary"));
  assert.notEqual(f.writes[1][1].clientRequestId,f.writes[3][1].clientRequestId);
  f.advance(86400000);
  assert.equal(f.view().played,0);
  await f.service.tick();
  assert.equal(f.reads.length,3);
  assert.equal(f.writes.length,4);
});

test("classic tower starts on floor one for a new character and keeps the selected floor after defeat",async()=>{
  const f=mock({floor:1,data:{maxFloor:0,clearedFloor:0},settled:{won:false,expGained:0}});
  await f.set({floor:1});
  await f.service.tick();
  assert.match(f.view().message,/战败/);
  f.advance(15000);
  await f.service.tick();
  assert.equal(f.view().wins,0);
  assert.equal(f.view().played,2);
  assert.equal(f.view().exp,0);
  assert.equal(f.view().free,0);
  assert.deepEqual(f.writes.filter(([p])=>p.endsWith("/prepare")).map(([,body])=>body.floor),[1,1]);
});

test("query and manual challenge do not silently enable the schedule or buy attempts",async()=>{
  const f=mock({free:1,settled:{remainingFreeCount:undefined}});
  await f.set({enabled:false});
  await f.op("refresh");
  assert.equal(f.writes.length,0);
  await f.op("run");
  assert.equal(f.reads.length,3);
  assert.equal(f.view().enabled,false);
  await f.op("run");
  assert.equal(f.writes.length,2);
  assert.match(f.view().message,/用完/);
});

test("reject invalid floor, time or stale manual request and ignore disabled owners",async()=>{
  const f=mock();
  for(const floor of [0,1.5,51,"5",null])await assert.rejects(f.set({floor}),/楼层|层/);
  await assert.rejects(f.set({time:"24:00"}),/时间/);
  await f.set();
  await assert.rejects(f.op("run",{floor:31}),/楼层/);
  f.owner.enabled=false;
  await f.service.tick();
  assert.equal(f.reads.length,0);
  await assert.rejects(f.op("run"),/启用/);
});

for(const [name,options] of [
  ["no free attempt",{free:0}],["ambiguous status",{data:{remainingFreeCount:null}}],
  ["missing floor limit",{data:{maxFloor:null}}],
  ["floor out of range",{data:{maxFloor:10}}],["one write left",{budget:1}],["unavailable calculator",{noEngine:true}],
  ["storage failure before prepare",{failSave:s=>!!s.pending}]
])test("tower refuses to submit with "+name,async()=>{
  const f=mock(options);
  await f.set();
  await f.service.tick();
  assert.equal(f.writes.length,0);
});

for(const [name,options] of [
  ["failed to persist settlement",{failSave:s=>s.played===1&&!s.pending}],
  ["settlement reply lost",{drop:true}],["count mismatch",{settled:{remainingFreeCount:0}}],
  ["invalid battle data",{outcome:{atkRemainingHp:NaN}}],["unexpected revive",{settled:{usedRevive:true}}]
])test("uncertain tower result blocks repeats across restarts: "+name,async()=>{
  const f=mock(options);
  await f.set();
  await f.service.tick();
  const record=f.view().pending;
  assert.ok(record);
  assert.match(f.view().message,/核对/);
  assert.equal(f.writes.length,options.outcome?1:2);
  f.advance(86400000);
  const next=f.create();
  const attempts=f.writes.length;
  await next.tick();
  await assert.rejects(next.operate(f.a,"run",{floor:32}),/核对/);
  await next.operate(f.a,"refresh");
  assert.equal(next.view(f.a).pending.id,record.id);
  await assert.rejects(next.operate(f.a,"resolve",{confirm:true,pendingId:"wrong"}),/核对/);
  await next.operate(f.a,"resolve",{confirm:true,pendingId:record.id});
  assert.equal(next.view(f.a).pending,null);
  assert.equal(next.view(f.a).enabled,false);
  assert.equal(f.writes.length,attempts);
});

test("failed configuration cannot turn on automation in memory",async()=>{
  const f=mock({failSave:s=>s.enabled});
  await assert.rejects(f.set(),/disk/);
  assert.equal(f.view().enabled,false);
  await f.service.tick();
  assert.equal(f.reads.length,0);
  await f.set({enabled:false});
  await assert.rejects(f.set({floor:15}),/disk/);
  assert.equal(f.view().floor,32);
  assert.equal(f.view().enabled,false);
});

test("active tower job cannot race manual requests or start if owner changed during query",async()=>{
  const f=mock();
  await f.set();
  const job=f.service.tick();
  await assert.rejects(f.op("run"),/正在处理/);
  f.owner.enabled=false;
  await job;
  assert.equal(f.writes.length,0);
  assert.equal(f.view().busy,false);
});

test("tower jobs wait while an account is being changed or removed",async()=>{
  const f=mock();
  await f.set();
  for(const flag of ["savingExit","changing"]){
    f.a[flag]=true;
    await f.service.tick();
    await assert.rejects(f.op("run"),/正在更新/);
    await assert.rejects(f.set(),/正在更新/);
    f.a[flag]=false;
  }
  assert.equal(f.reads.length,0);
  await f.service.tick();
  assert.equal(f.writes.length,2);
});

test("room reservations protect the whole fight and release even if the settlement is lost",async()=>{
  for(const drop of [false,true]){
    let held=true;
    const f=mock({drop,blocked:()=>held,beforePost:()=>assert.ok(held),
      reserve:()=>{assert.ok(!held);held=true;return ()=>{held=false;};}});
    await f.set();
    await f.service.tick();
    await assert.rejects(f.op("run"),/其他战斗/);
    assert.equal(f.reads.length,0);
    held=false;
    await f.service.tick();
    assert.equal(f.writes.length,2);
    assert.equal(held,false);
    assert.equal(!!f.view().pending,drop);
  }
});

test("disabled schedule stays off after restart and account state is scoped by login",async()=>{
  const f=mock();
  await f.set({enabled:false,time:"00:00"});
  const next=f.create();
  assert.equal(next.view(f.a).floor,32);
  await next.tick();
  assert.equal(f.reads.length,0);
  f.a.username="two";
  assert.equal(next.view(f.a).floor,1);
  await next.stop();
  await assert.rejects(next.operate(f.a,"run",{floor:1}),/暂停/);
});

test("tower dashboard isolates accounts, denies internal actions, and enforces read-only preview",async()=>{
  const f=mock();
  const panel=new Dashboard({accounts:[f.a,{...f.a,id:"b",owner:"q"}],
    users:{findById:id=>({id,role:"user",enabled:true})},accountManager:{tower:f.service}});
  const cookie=SESSION_COOKIE+"="+panel.sessions.create("p");
  async function call(query="",body,headers={cookie}){
    const request=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
    Object.assign(request,{method:body?"POST":"GET",url:"/api/tower"+query,headers});
    const result={};
    await panel.handle(request,{writeHead(status){result.status=status;},end(data){result.data=JSON.parse(data);}});
    return result;
  }
  assert.equal((await call("",undefined,{})).status,401);
  const rows=(await call()).data.rows;
  assert.deepEqual(rows.map(a=>a.id),["a"]);
  assert.ok(!("username" in rows[0]));
  const config={action:"configure",...plan};
  assert.equal((await call("?account=b",config)).status,404);
  assert.equal((await call("",config)).status,404);
  assert.equal((await call("?account=a",{action:"auto"})).status,400);
  assert.equal(f.view().enabled,false);
  assert.equal((await call("?account=a",config)).data.row.floor,32);
  panel.preview=true;
  assert.equal((await call()).status,200);
  assert.equal((await call("?account=a",{action:"run",floor:32})).status,403);
  assert.equal(f.reads.length,0);
});
