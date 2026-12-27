import {test} from "node:test";
import assert from "node:assert/strict";
import {towerService} from "../src/tower.js";
import {Pacer} from "../src/pacer.js";
import {Dashboard} from "../src/dashboard.js";
import {SESSION_COOKIE} from "../src/sessions.js";
import {Readable} from "node:stream";

const plan={enabled:true,time:"08:00"};
const start={confirm:true,runId:null};
const root="/qpet/climb-tower",opening=[root+"/run/start",{}];
const day=86400000;
const ok=data=>({success:true,data:structuredClone(data)});
const live=(patch={})=>({runId:"r1",floor:51,auto:true,state:"active",score:0,...patch});
const defeated=(patch={})=>live({auto:false,state:"awaiting_revive",reviveRemaining:3,reviveCost:2,...patch});
const lose=({run})=>{
  Object.assign(run,defeated({floor:run.floor,runId:run.runId}));
  return ok({run,floor:run.floor,won:false});
};
const inventory="/qpet/inventory",tokenPath=inventory+"/use";
const allowToken={enabled:true,confirm:true};

function mock(options={}){
  let clock=Date.parse("2026-12-26T08:00:00+08:00");
  let pills=options.pills??3;
  const server={maxFloor:50,run:null,latestRun:null,
    challenges:{freeRemaining:1,freeTotal:1,paidRemaining:5,doushenTokenCount:3,doushenTokenUsed:0,doushenTokenDailyMax:1},
    runRewards:[{name:"private-rewards"}]};
  const state={},reads=[],writes=[],storage=[],pending=[],errors=[];
  const owner={enabled:true};
  const a={name:"测试",id:"a",owner:"p",username:"one",mode:"ready",
    logger:{info(){},warn(...args){errors.push(args);}},
    store:{get:k=>state[k],update:f=>f(state),async flush(){
      if(options.failSave?.(state.climbTower))throw Error("disk");
      storage.push(structuredClone(state.climbTower));
    }},
    api:{
      async get(path){
        reads.push(path);
        if(path===inventory){
          if(options.inventory)return options.inventory();
          const items=[{item_type:"consumable",item_id:"other",name:"还魂丹",quantity:999}];
          if(pills)items.push({item_type:"consumable",item_id:"revive",name:"还魂丹",quantity:pills});
          return ok({items});
        }
        assert.equal(path,root+"/status");
        return ok(server);
      },
      async post(path,body,config){
        writes.push([path,body]);
        pending.push(storage.at(-1)?.pending);
        options.beforePost?.();
        assert.equal(config.retries,0);
        const run=server.run;
        switch(path){
          case tokenPath:
            server.challenges.doushenTokenCount--;
            server.challenges.doushenTokenUsed++;
            server.challenges.freeRemaining++;
            server.challenges.freeTotal++;
            return ok({});
          case root+"/run/start":
            server.run=live({runId:server.latestRun?"r2":"r1"});
            server.challenges.freeRemaining--;
            if(options.drop==="start")throw Error("private-timeout");
            return ok({});
          case root+"/run/revive":
            pills-=run.reviveCost;
            run.reviveRemaining--;
            run.auto=options.autoAfterRevive??true;
            run.state="active";
            return ok({});
          case root+"/run/abandon":
            server.latestRun={runId:run.runId,endState:"abandoned",endFloor:run.floor,
              floorsCleared:run.floor-51,totalScore:run.score};
            server.run=null;
            return ok({});
          case root+"/run/auto":
            run.auto=body.auto;
            return ok({});
          case root+"/run/advance":{
            assert.deepEqual(body,{runId:run.runId,floor:run.floor});
            if(options.drop==="advance")throw Error("private-timeout");
            if(options.advance)return options.advance(server);
            const floor=run.floor++;
            run.score+=3;
            return ok({run,won:true,floor,battleLog:"private-battle"});
          }
          default:throw Error("Unexpected write "+path);
        }
      }
    }
  };
  const pacer=new Pacer({readGapMs:0,maxWritesPerMinute:options.budget??100,now:()=>clock});
  const create=()=>towerService([a],{findById:()=>owner},pacer,{now:()=>clock,timer:false,
    blocked:options.blocked,reserve:options.reserve});
  const service=create();
  const op=(action,params)=>service.operate(a,action,params);
  return {service,a,owner,create,state,server,reads,writes,pending,storage,errors,pacer,op,
    advance:ms=>clock+=ms,view:()=>service.view(a),set:(patch={})=>op("configure",{...plan,...patch}),
    tick:(ms=0)=>{clock+=ms;return service.tick();}};
}

for(const manual of [true,false])
test((manual?"manual":"scheduled")+" climbing ignores the local write cap for opening, pausing and resuming",async()=>{
  const f=mock({budget:1});
  f.pacer.takeWrite();
  if(manual)await f.op("run",start);
  else{
    await f.set();
    await f.tick();
  }
  const current={confirm:true,runId:"r1"};
  await f.op("pause",current);
  await f.op("run",current);
  await f.tick(1000);
  assert.deepEqual(f.writes,[opening,[root+"/run/auto",{auto:false}],
    [root+"/run/auto",{auto:true}],[root+"/run/advance",{runId:"r1",floor:51}]]);
  assert.equal(f.view().enabled,!manual);
  assert.equal(f.pacer.canWrite(),false);
  f.advance(59000);
  assert.equal(f.pacer.canWrite(),true);
});

test("manual start respects the website cooldown without consuming a free attempt",async()=>{
  const f=mock();
  f.pacer.noteRateLimit(12000);
  await assert.rejects(f.op("run",start),/官网|冷却|限流/);
  assert.equal(f.reads.length,0);
  assert.equal(f.writes.length,0);
  assert.equal(f.pacer.hits,1);
  f.advance(12000);
  await f.op("run",start);
  assert.deepEqual(f.writes,[opening]);
});

test("a rate-limited floor write waits for the server and reconciles before continuing",async()=>{
  const f=mock({advance:({run})=>{
    const floor=run.floor++;
    if(floor===51)throw Object.assign(Error("rate limit"),{status:429,retryAfterMs:17000});
    return ok({run,won:true,floor});
  }});
  await f.op("run",start);
  await f.tick(1000);
  assert.equal(f.view().pending.action,"advance");
  assert.equal(f.pacer.leftMs(),17000);
  const reads=f.reads.length;
  await f.tick(16999);
  assert.equal(f.reads.length,reads);
  await f.tick(1);
  assert.equal(f.view().pending,null);
  assert.equal(f.view().run.floor,52);
  assert.equal(f.writes.length,2);
  await f.tick(1000);
  assert.deepEqual(f.writes.slice(1).map(([,body])=>body.floor),[51,52]);
});

test("daily climb checks Beijing time, starts at 51 and advances without spending another attempt",async()=>{
  const f=mock();
  await f.tick();
  f.advance(-1000);
  await f.set();
  await f.tick();
  assert.equal(f.reads.length,0);
  await f.tick(1000);
  assert.deepEqual(f.writes,[opening]);
  assert.equal(f.reads.length,2);
  assert.equal(f.view().free,0);
  assert.equal(f.view().managed,true);
  assert.equal(f.view().run.floor,51);
  assert.equal(f.view().pending,null);
  await f.tick(1000);
  await f.tick(1000);
  assert.deepEqual(f.writes,[opening,[root+"/run/advance",{runId:"r1",floor:51}],
    [root+"/run/advance",{runId:"r1",floor:52}]]);
  assert.deepEqual(f.pending.map(p=>p.action),["start","advance","advance"]);
  assert.equal(f.view().run.floor,53);
  assert.equal(f.view().run.score,6);
  assert.doesNotMatch(JSON.stringify([f.storage,f.view()]),/private-/);
});

test("terminal run fetches final results and does not restart on the same Beijing day",async()=>{
  const f=mock({advance:server=>{
    server.latestRun={runId:"r1",endState:"completed",endFloor:51,floorsCleared:1,totalScore:7};
    const run={...server.run,state:"completed"};
    server.run=null;
    return ok({run,floor:51,won:true});
  }});
  await f.set();
  await f.tick();
  await f.tick(1000);
  assert.equal(f.view().managed,false);
  assert.equal(f.view().run,null);
  assert.equal(f.view().latest.totalScore,7);
  assert.equal(f.view().latest.endState,"completed");
  f.server.challenges.freeRemaining=1;
  await f.tick(3600000);
  await f.op("run",start);
  assert.equal(f.writes.length,2);
  await f.tick(day-3600000-1001);
  assert.equal(f.writes.length,2);
  await f.tick(1);
  assert.equal(f.writes.length,3);
  assert.deepEqual(f.writes.at(-1),opening);
});

test("manual climb survives a restart without enabling future daily starts",async()=>{
  const f=mock();
  await f.op("refresh");
  assert.equal(f.writes.length,0);
  await f.op("run",start);
  assert.equal(f.view().enabled,false);
  assert.equal(f.view().managed,true);
  const next=f.create();
  f.advance(1000);
  await next.tick();
  assert.equal(next.view(f.a).run.floor,52);
  assert.equal(next.view(f.a).enabled,false);
  assert.deepEqual(f.writes,[opening,[root+"/run/advance",{runId:"r1",floor:51}]]);
});

test("scheduled start never takes over a website run, explicit continuation works at zero free",async()=>{
  const f=mock();
  f.server.run=live({runId:123,floor:76});
  f.server.challenges.freeRemaining=0;
  await f.set();
  await f.tick();
  assert.equal(f.view().managed,false);
  assert.equal(f.view().run.id,"123");
  await f.op("run",{confirm:true,runId:"123"});
  assert.equal(f.view().managed,true);
  await f.set({enabled:false});
  await f.tick(1000);
  assert.deepEqual(f.writes,[[root+"/run/advance",{runId:123,floor:76}]]);
});

test("pausing persists locally, keeps the schedule and resumes only on confirmation",async()=>{
  const f=mock();
  const current={confirm:true,runId:"r1"};
  await f.set();
  await f.tick();
  await f.op("pause",current);
  assert.equal(f.view().managed,false);
  assert.equal(f.view().enabled,true);
  assert.equal(f.view().run.auto,false);
  await f.tick(600000);
  assert.deepEqual(f.writes,[opening,[root+"/run/auto",{auto:false}]]);
  await f.op("run",current);
  assert.equal(f.view().managed,true);
  assert.equal(f.view().run.auto,true);
  assert.deepEqual(f.writes.at(-1),[root+"/run/auto",{auto:true}]);
  await f.tick(1000);
  assert.equal(f.view().run.floor,52);
});

test("waiting and server cooldown defer the same floor until it is due",async()=>{
  const f=mock({advance:({run})=>{
    Object.assign(run,{state:"cooldown",remainingMs:5000});
    return ok({waiting:true,run});
  }});
  await f.op("run",start);
  await f.tick(1000);
  assert.equal(f.view().run.floor,51);
  assert.equal(f.view().pending,null);
  await f.tick(4999);
  assert.equal(f.writes.length,2);
  Object.assign(f.server.run,{state:"active",remainingMs:0});
  await f.tick(1);
  assert.deepEqual(f.writes,[opening,[root+"/run/advance",{runId:"r1",floor:51}],
    [root+"/run/advance",{runId:"r1",floor:51}]]);
});

test("refresh checks the inventory without acting and never resets the floor deadline",async()=>{
  const f=mock({pills:5});
  await f.op("run",start);
  f.advance(500);
  await f.op("refresh");
  assert.equal(f.view().pills,5);
  await f.tick(499);
  assert.deepEqual(f.writes,[opening]);
  await f.tick(1);
  assert.equal(f.view().run.floor,52);
});

test("a restarted climb escapes a repeated cooldown without skipping a floor",async()=>{
  let first=true;
  const f=mock({advance:({run})=>{
    const floor=run.floor++;
    if(first){
      first=false;
      Object.assign(run,{state:"cooldown",remainingMs:3000});
    }
    return ok({run,won:true,floor});
  }});
  await f.op("run",start);
  await f.tick(1000);
  assert.equal(f.view().run.floor,52);
  const next=f.create();
  f.advance(2999);
  await next.operate(f.a,"refresh");
  await next.tick();
  assert.equal(f.writes.length,2);
  f.advance(1);
  await next.tick();
  assert.equal(next.view(f.a).run.floor,53);
  assert.deepEqual(f.writes.at(-1),[root+"/run/advance",{runId:"r1",floor:52}]);
});

test("advance timeout is reconciled with the new floor before continuing",async()=>{
  const f=mock({advance:({run})=>{
    const floor=run.floor++;
    if(floor===51)throw Error("lost");
    return ok({run,won:true,floor});
  }});
  await f.op("run",start);
  await f.tick(1000);
  assert.equal(f.view().pending.action,"advance");
  f.advance(5000);
  const next=f.create();
  await next.tick();
  assert.equal(next.view(f.a).pending,null);
  assert.equal(next.view(f.a).run.floor,52);
  f.advance(1000);
  await next.tick();
  assert.deepEqual(f.writes.slice(1).map(([,body])=>body.floor),[51,52]);
});

test("an unacknowledged floor is retried only after two status checks, with a cap",async()=>{
  const f=mock({drop:"advance"});
  await f.op("run",start);
  await f.tick(1000);
  await f.tick(5000);
  assert.ok(f.view().pending);
  assert.equal(f.writes.length,2);
  await f.tick(9999);
  assert.ok(f.view().pending);
  await f.tick(1);
  assert.equal(f.view().pending,null);
  for(let i=0;i<12;i++)await f.tick(15000);
  assert.equal(f.writes.length,4);
  for(const write of f.writes.slice(1))assert.deepEqual(write,[root+"/run/advance",{runId:"r1",floor:51}]);
  assert.ok(f.view().pending);
  assert.equal(f.view().next,0);
});

test("an inventory outage is retried without abandoning or consuming anything twice",async()=>{
  let calls=0;
  const f=mock({inventory:()=>{
    if(++calls===1)throw Error("offline");
    return ok({items:[{item_id:"revive",item_type:"consumable",quantity:4}]});
  }});
  await f.op("run",start);
  f.server.run=defeated();
  await f.tick(1000);
  assert.equal(f.view().managed,true);
  await f.tick(15000);
  assert.deepEqual(f.writes,[opening,[root+"/run/revive",{}]]);
  assert.equal(f.view().pills,2);
});

test("a different run during the inventory read is never revived or abandoned",async()=>{
  for(const quantity of [0,4]){
    const f=mock({inventory:()=>{
      f.server.run=defeated({runId:"other"});
      return ok({items:[{item_id:"revive",item_type:"consumable",quantity}]});
    }});
    await f.op("run",start);
    f.server.run=defeated();
    await f.tick(1000);
    await f.tick(5000);
    assert.equal(f.view().managed,false);
    assert.deepEqual(f.writes,[opening]);
  }
});

test("an exhausted run is rechecked after saving the intent and before settlement",async()=>{
  const f=mock();
  await f.op("run",start);
  f.server.run=defeated({reviveRemaining:0});
  const get=f.a.api.get;
  f.a.api.get=path=>{
    if(f.state.climbTower.pending)f.server.run=live({runId:"new"});
    return get(path);
  };
  await f.tick(1000);
  assert.deepEqual(f.writes,[opening]);
  assert.equal(f.view().pending,null);
  assert.equal(f.view().run.id,"new");
  assert.equal(f.view().managed,false);
});

test("a failed final defeat check is retried as a read, without a phantom item write",async()=>{
  const f=mock();
  await f.op("run",start);
  f.server.run=defeated();
  const get=f.a.api.get;
  f.a.api.get=path=>{
    if(f.state.climbTower.pending)throw Error("offline");
    return get(path);
  };
  await f.tick(1000);
  assert.equal(f.view().pending,null);
  assert.equal(f.view().managed,true);
  assert.deepEqual(f.writes,[opening]);
  f.a.api.get=get;
  await f.tick(15000);
  assert.deepEqual(f.writes.at(-1),[root+"/run/revive",{}]);
});

for(const kind of ["revive","abandon","token"])
test("missing "+kind+" response is verified without replaying the write",async()=>{
  const f=mock({pills:kind==="revive"?2:0});
  const post=f.a.api.post;
  const path=kind==="token"?tokenPath:root+"/run/"+kind;
  f.a.api.post=async(...args)=>{
    const response=await post(...args);
    if(args[0]===path)throw Error("timeout");
    return response;
  };
  if(kind==="token"){
    f.server.challenges.freeRemaining=0;
    await f.op("token",allowToken);
    await f.set();
    await f.tick();
  }else{
    await f.op("run",start);
    f.server.run=defeated();
    await f.tick(1000);
  }
  assert.equal(f.view().pending.action,kind);
  await f.tick(5000);
  assert.equal(f.view().pending,null);
  await f.tick(1000);
  assert.equal(f.writes.filter(([p])=>p===path).length,1);
  if(kind==="abandon")assert.equal(f.view().managed,false);
  if(kind==="revive")assert.equal(f.view().run.floor,52);
  if(kind==="token")assert.equal(f.view().run.floor,51);
});

test("an extra start can be paused and resumed without activating a second token",async()=>{
  const f=mock();
  f.server.challenges.freeRemaining=0;
  await f.op("token",allowToken);
  await f.op("run",start);
  assert.equal(f.view().managed,true);
  assert.equal(f.view().run,null);
  await f.op("pause",start);
  await f.tick(5000);
  assert.equal(f.view().managed,false);
  assert.equal(f.writes.length,1);
  await f.op("run",start);
  assert.deepEqual(f.writes.map(([p])=>p),[tokenPath,opening[0]]);
});

test("a climb that ends after midnight leaves the next scheduled free start intact",async()=>{
  const f=mock({advance:server=>{
    const run={...server.run,state:"completed"};
    server.run=null;
    return ok({run,floor:51,won:true});
  }});
  f.advance(16*3600000-500);
  await f.set();
  await f.tick();
  f.server.challenges.freeRemaining=1;
  await f.tick(1000);
  assert.equal(f.view().managed,false);
  await f.tick(8*3600000-501);
  assert.equal(f.writes.length,2);
  await f.tick(1);
  assert.deepEqual(f.writes.at(-1),opening);
  assert.equal(f.writes.length,3);
});

test("managed defeat consumes the exact remaining pills and resumes a revived run",async()=>{
  const f=mock({advance:lose,pills:2,autoAfterRevive:false});
  await f.set();
  await f.tick();
  await f.tick(1000);
  assert.equal(f.view().run.state,"awaiting_revive");
  assert.equal(f.view().managed,true);
  await f.tick(5000);
  assert.ok(f.reads.includes(inventory));
  assert.equal(f.view().run.state,"active");
  assert.equal(f.view().managed,true);
  await f.tick(5000);
  assert.equal(f.view().run.auto,true);
  const step=[root+"/run/advance",{runId:"r1",floor:51}];
  assert.deepEqual(f.writes,[opening,step,[root+"/run/revive",{}],[root+"/run/auto",{auto:true}]]);
  await f.tick(5000);
  await f.tick(5000);
  assert.deepEqual(f.writes.slice(-2),[step,[root+"/run/abandon",{}]]);
  assert.equal(f.view().managed,false);
  assert.equal(f.view().latest.endState,"abandoned");
});

for(const [reason,pills,reviveRemaining] of [["no pills",0,3],["too few pills",1,3],["revival limit",10,0]])
test("managed climb settles after defeat with "+reason,async()=>{
  const f=mock({pills});
  await f.op("run",start);
  f.server.run=defeated({reviveRemaining,floor:56,score:15});
  await f.tick(5000);
  assert.deepEqual(f.writes,[opening,[root+"/run/abandon",{}]]);
  assert.equal(f.view().run,null);
  assert.equal(f.view().latest.endState,"abandoned");
  assert.equal(f.view().latest.totalScore,15);
  if(reviveRemaining)assert.equal(f.view().pills,pills);
  await f.tick(60000);
  assert.equal(f.writes.length,2);
});

for(const [reason,read] of [
  ["network error",()=>{throw Error("private-timeout");}],
  ["missing items",()=>ok({})],
  ["incomplete page",()=>ok({items:[],pagination:{hasMore:true}})],
  ["more pages",()=>ok({items:[],totalPages:2})],
  ["incomplete item list",()=>ok({items:[],pagination:{total:20}})],
  ["invalid quantity",()=>ok({items:[{item_type:"consumable",item_id:"revive",name:"还魂丹",quantity:null}]})]
])test("uncertain inventory never causes an irreversible action: "+reason,async()=>{
  const f=mock({advance:lose,inventory:read});
  await f.op("run",start);
  await f.tick(1000);
  await f.tick(5000);
  assert.ok(f.reads.includes(inventory));
  assert.deepEqual(f.writes,[opening,[root+"/run/advance",{runId:"r1",floor:51}]]);
  assert.equal(f.view().run.state,"awaiting_revive");
  assert.doesNotMatch(JSON.stringify([f.storage,f.errors]),/private-/);
});

test("an unmanaged defeat is left untouched until the player explicitly delegates the run",async()=>{
  const f=mock({pills:4});
  f.server.run=defeated();
  f.server.challenges.freeRemaining=0;
  await f.set();
  await f.tick();
  await f.tick(5000);
  assert.equal(f.writes.length,0);
  assert.equal(f.view().managed,false);
  await f.op("run",{confirm:true,runId:"r1"});
  if(!f.writes.length)await f.tick(5000);
  assert.deepEqual(f.writes,[[root+"/run/revive",{}]]);
  assert.equal(f.view().run.state,"active");
  assert.equal(f.view().managed,true);
});

test("token authorization defaults off and persists independently of the daily plan",async()=>{
  const f=mock();
  assert.equal(f.view().autoToken,false);
  await assert.rejects(f.op("token",{enabled:true}));
  await f.op("token",allowToken);
  assert.equal(f.create().view(f.a).autoToken,true);
  assert.equal(f.view().enabled,false);
  await f.tick();
  await f.op("refresh");
  assert.equal(f.view().tokenCount,3);
  assert.equal(f.view().tokenUsed,0);
  assert.equal(f.view().tokenDailyMax,1);
  await f.op("token",{enabled:false,confirm:true});
  assert.equal(f.view().autoToken,false);
  assert.equal(f.writes.length,0);
});

for(const manual of [false,true])
test((manual?"manual":"scheduled")+" climb uses one authorized token only after the free run settles",async()=>{
  const f=mock({advance:lose,pills:0});
  if(manual){
    await f.op("token",allowToken);
    await f.op("run",start);
  }else{
    await f.set({autoToken:true,confirm:true});
    await f.tick();
  }
  assert.deepEqual(f.writes,[opening]);
  await f.tick(5000);
  await f.tick(5000);
  assert.deepEqual(f.writes.at(-1),[root+"/run/abandon",{}]);
  await f.tick(5000);
  const [path,body]=f.writes.at(-1);
  assert.equal(path,tokenPath);
  assert.match(body.clientRequestId,/^qpet-tower-token:.+/);
  assert.deepEqual(body,{itemId:"doushen_tower_token",itemType:"consumable",quantity:1,
    clientRequestId:body.clientRequestId});
  assert.equal(f.view().tokenUsed,1);
  assert.equal(f.view().tokenCount,2);
  await f.tick(5000);
  assert.deepEqual(f.writes.at(-1),opening);
  assert.equal(f.view().run.id,"r2");
  assert.equal(f.view().managed,true);
  for(let n=0;n<4;n++)await f.tick(5000);
  assert.equal(f.writes.filter(([p])=>p===tokenPath).length,1);
  assert.equal(f.writes.filter(([p])=>p===opening[0]).length,2);
  assert.equal(f.view().managed,false);
  assert.equal(f.view().enabled,!manual);
});

for(const [reason,patch] of [
  ["none owned",{doushenTokenCount:0}],
  ["unknown token limit",{doushenTokenDailyMax:null}],
  ["unknown token usage",{doushenTokenUsed:null}],
  ["daily limit reached",{doushenTokenUsed:1}],
  ["missing free count",{freeRemaining:null}]
])test("a token is never consumed with "+reason,async()=>{
  const f=mock();
  Object.assign(f.server.challenges,{freeRemaining:0},patch);
  await f.set({autoToken:true,confirm:true});
  await f.tick();
  await f.tick(5000);
  assert.equal(f.writes.length,0);
});

test("revoking token permission before settlement prevents the extra run",async()=>{
  const f=mock({advance:lose,pills:0});
  await f.set({autoToken:true,confirm:true});
  await f.tick();
  await f.op("token",{enabled:false,confirm:true});
  for(let n=0;n<4;n++)await f.tick(5000);
  assert.equal(f.view().autoToken,false);
  assert.deepEqual(f.writes,[opening,[root+"/run/advance",{runId:"r1",floor:51}],[root+"/run/abandon",{}]]);
});

for(const [name,run] of [["website paused",live({auto:false})],["different run",live({runId:"r2"})],
  ["disappeared",null],["different defeated run",defeated({runId:"r2"})]])
test("automatic climb respects updated website state: "+name,async()=>{
  const f=mock();
  await f.set();
  await f.tick();
  f.server.run=run;
  await f.tick(1000);
  await f.tick(600000);
  assert.equal(f.view().managed,false);
  assert.deepEqual(f.writes,[opening]);
});

test("stale confirmations cannot start, resume or pause a different run",async()=>{
  for(const [action,runId,run] of [["run",null,live()],["run","r1",null],
    ["run","r1",live({runId:"r2",auto:false})],["pause","r1",live({runId:"r2"})]]){
    const f=mock();
    if(action==="pause")await f.op("run",start);
    f.server.run=run;
    const count=f.writes.length;
    await f.op(action,{confirm:true,runId});
    assert.match(f.view().message,/变化|刷新|确认/);
    assert.equal(f.writes.length,count);
    assert.equal(f.view().managed,false);
  }
});

test("refresh reflects website pause without advancing or resuming the run",async()=>{
  const f=mock();
  await f.op("run",start);
  f.server.run.auto=false;
  await f.op("refresh");
  assert.equal(f.view().managed,false);
  assert.equal(f.view().run.auto,false);
  await f.tick(60000);
  assert.deepEqual(f.writes,[opening]);
});

test("a local pause stops further steps even when the website is unreachable",async()=>{
  const f=mock();
  await f.set();
  await f.tick();
  const original=f.a.api.get;
  f.a.api.get=async()=>{throw Error("private-timeout");};
  await assert.rejects(f.op("pause",{confirm:true,runId:"r1"}),/暂停/);
  f.a.api.get=original;
  assert.equal(f.view().enabled,true);
  assert.equal(f.view().managed,false);
  assert.doesNotMatch(JSON.stringify([f.storage,f.errors]),/private-/);
  f.advance(7200000);
  await f.create().tick();
  assert.deepEqual(f.writes,[opening]);
});

test("an unchanged attempt count after opening blocks automatic continuation",async()=>{
  const f=mock({beforePost:()=>{f.server.challenges.freeRemaining++;}});
  await f.set();
  await f.tick();
  assert.equal(f.view().pending?.action,"start");
  await f.tick(day);
  assert.deepEqual(f.writes,[opening]);
});

test("classic plans and stale requests cannot silently arm automatic climbing",async()=>{
  const f=mock();
  f.state.tower={identity:f.a.username,enabled:true,time:"07:20",floor:32};
  await f.tick();
  assert.equal(f.view().enabled,false);
  assert.equal(f.view().time,"08:00");
  assert.ok(!("floor" in f.view()));
  await assert.rejects(f.set({floor:32}));
  await assert.rejects(f.op("run",{floor:32}));
  await assert.rejects(f.op("run",{runId:null}));
  await assert.rejects(f.op("run",{confirm:true}));
  await assert.rejects(f.set({time:"24:00"}),/时间/);
  await assert.rejects(f.set({enabled:"true"}));
  assert.equal(f.writes.length,0);
});

for(const [name,patch,options] of [
  ["only paid attempts",s=>s.challenges.freeRemaining=0],
  ["ambiguous status",s=>s.challenges.freeRemaining=null],
  ["token-only attempt",s=>s.challenges.doushenTokenUsed=1],
  ["unlimited test mode",s=>s.challenges.unlimited=true],
  ["classic gate not met",s=>s.maxFloor=49],
  ["explicitly locked account",s=>s.unlocked=false],
  ["unrecognized run",s=>s.run={runId:null,floor:51}],
  ["storage failure before opening",()=>{},{failSave:s=>!!s.pending}]
])test("climb refuses to submit with "+name,async()=>{
  const f=mock(options);
  patch(f.server);
  await f.set();
  await f.tick();
  assert.equal(f.writes.length,0);
  assert.equal(f.view().pending,null);
});

for(const [name,options,action] of [
  ["failed to persist start",{failSave:s=>s.run&&!s.pending},"start"],
  ["start reply lost",{drop:"start"},"start"],
  ["advance reply lost",{drop:"advance"},"advance"],
  ["advance response for another run",{advance:()=>ok({run:live({runId:"r2",floor:52}),won:true,floor:51})},"advance"]
])test("uncertain climb result blocks repeats across restarts: "+name,async()=>{
  const f=mock(options);
  await f.set();
  await f.tick();
  if(action==="advance")await f.tick(1000);
  const record=f.view().pending;
  assert.equal(record?.action,action);
  assert.match(f.view().message,/核对/);
  assert.doesNotMatch(JSON.stringify([f.storage,f.errors,f.view()]),/private-/);
  assert.equal(f.writes.length,action==="advance"?2:1);
  options.failSave=null;
  f.advance(day);
  const next=f.create();
  const attempts=f.writes.length;
  await next.tick();
  await assert.rejects(next.operate(f.a,"run",{confirm:true,runId:"r1"}),/核对/);
  await next.operate(f.a,"refresh");
  assert.equal(next.view(f.a).pending.id,record.id);
  await assert.rejects(next.operate(f.a,"resolve",{confirm:true,pendingId:"wrong"}),/核对/);
  await assert.rejects(next.operate(f.a,"resolve",{pendingId:record.id}),/核对/);
  const checks=f.reads.length;
  await next.operate(f.a,"resolve",{confirm:true,pendingId:record.id});
  assert.equal(f.reads.length,checks+1);
  assert.equal(next.view(f.a).pending,null);
  assert.equal(next.view(f.a).enabled,false);
  assert.equal(next.view(f.a).managed,false);
  await next.tick();
  assert.equal(f.writes.length,attempts);
});

test("failed configuration cannot turn on automation in memory",async()=>{
  const f=mock({failSave:s=>s.enabled});
  await assert.rejects(f.set(),/disk/);
  assert.equal(f.view().enabled,false);
  await f.tick();
  assert.equal(f.reads.length,0);
  await f.set({enabled:false,time:"09:10"});
  await assert.rejects(f.set(),/disk/);
  assert.equal(f.view().time,"09:10");
  assert.equal(f.view().enabled,false);
});

test("active climb cannot race manual requests or start if owner disabled during query",async()=>{
  const f=mock();
  await f.set();
  const job=f.tick();
  await assert.rejects(f.op("run",start),/正在处理/);
  f.owner.enabled=false;
  await job;
  await f.tick(day);
  await assert.rejects(f.op("run",start),/启用/);
  assert.equal(f.writes.length,0);
  assert.equal(f.view().busy,false);
});

test("climb waits for account edits and exit changes",async()=>{
  const f=mock();
  await f.set();
  for(const flag of ["savingExit","changing"]){
    f.a[flag]=true;
    await f.tick();
    await assert.rejects(f.op("run",start),/正在更新/);
    await assert.rejects(f.set(),/正在更新/);
    f.a[flag]=false;
  }
  assert.equal(f.reads.length,0);
  await f.tick();
  assert.deepEqual(f.writes,[opening]);
});

test("room reservations protect every write and release even on a lost reply",async()=>{
  for(const drop of [null,"advance"]){
    let held=true;
    const heldAtPost=[];
    const f=mock({drop,blocked:()=>held,beforePost:()=>heldAtPost.push(held),
      reserve:()=>{assert.ok(!held);held=true;return ()=>{held=false;};}});
    await f.set();
    await f.tick();
    await assert.rejects(f.op("run",start),/其他战斗/);
    assert.equal(f.reads.length,0);
    held=false;
    await f.tick();
    assert.equal(held,false);
    await f.tick(1000);
    assert.deepEqual(heldAtPost,[true,true]);
    assert.equal(held,false);
    assert.equal(!!f.view().pending,!!drop);
  }
});

test("disabled plan persists on restart and account state is scoped by login",async()=>{
  const f=mock();
  await f.set({enabled:false,time:"00:00"});
  const next=f.create();
  assert.equal(next.view(f.a).time,"00:00");
  await next.tick();
  assert.equal(f.reads.length,0);
  await f.op("run",start);
  f.a.username="two";
  assert.equal(next.view(f.a).time,"08:00");
  assert.equal(next.view(f.a).managed,false);
  assert.equal(next.view(f.a).run,null);
  await next.stop();
  await assert.rejects(next.operate(f.a,"run",start),/暂停/);
});

test("climb dashboard isolates accounts, denies internal actions, and enforces read-only preview",async()=>{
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
  const token={action:"token",...allowToken};
  assert.equal((await call("?account=b",token)).status,404);
  assert.equal((await call("?account=a",{action:"token",enabled:true})).status,400);
  const allowed=await call("?account=a",token);
  assert.equal(allowed.status,200);
  assert.equal(allowed.data.row.autoToken,true);
  assert.equal(f.writes.length,0);
  assert.equal((await call("?account=a",config)).data.row.enabled,true);
  const run={action:"run",...start};
  const started=await call("?account=a",run);
  assert.equal(started.status,200);
  const row=started.data.row;
  assert.equal(row.managed,true);
  const pause={action:"pause",runId:row.run.id,confirm:true};
  const paused=await call("?account=a",pause);
  assert.equal(paused.status,200);
  assert.equal(paused.data.row.managed,false);
  const reads=f.reads.length;
  panel.preview=true;
  assert.equal((await call()).status,200);
  assert.equal((await call("?account=a",token)).status,403);
  assert.equal((await call("?account=a",run)).status,403);
  assert.equal((await call("?account=a",pause)).status,403);
  assert.equal(f.reads.length,reads);
});
