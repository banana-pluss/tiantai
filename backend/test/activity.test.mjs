import {test} from "node:test";
import assert from "node:assert/strict";
import {Readable} from "node:stream";
import {activityService} from "../src/activity.js";
import {Pacer} from "../src/pacer.js";
import {ApiError} from "../src/errors.js";
import {Dashboard} from "../src/dashboard.js";
import {SESSION_COOKIE} from "../src/sessions.js";

const events=["tournament","loser-tournament","zhengniao-tournament","class-tournament"];
const names=["武林大会","菜鸟大会","峡谷之巅","天下第一"];
const registrations=events.map(name=>"/qpet/"+name+"/register");
const statuses=events.map(name=>"/qpet/"+name+"/status");
const open=()=>({season:{status:"registration"},myEntry:null});
const ok=data=>({success:true,data:structuredClone(data)});
const hour=3600000;

function fixture(options={}){
  let clock=Date.parse("2026-12-26T00:10:00+08:00");
  const states=[open(),open(),open(),{registration:{registered:false,eligible:true}}];
  const activity={id:"festival",name:"测试活动",isActive:true,canSignin:true,hasSignedToday:false,totalSigned:2,totalDays:7};
  const storage={},writes=[],reads=[],logs=[],owner={enabled:true};
  const log=(...args)=>logs.push(args);
  const account={
    id:"a",name:"模拟角色",username:"player",owner:"p",mode:"ready",
    logger:{info:log,warn:log,error:log},
    store:{get:key=>storage[key],update:fn=>fn(storage),async flush(){
      if(options.failSave)throw Error("storage offline");
    }},
    api:{
      async get(path){
        reads.push(path);
        if(path==="/qpet/signin/status")return ok({activity});
        const index=statuses.indexOf(path);
        if(index<0)throw Error("unexpected GET "+path);
        await options.beforeRead?.(index);
        return ok(states[index]);
      },
      async post(path,body,config){
        writes.push({path,body,retries:config?.retries});
        if(path==="/qpet/signin"){
          if(options.dropSignin)throw Error("timeout");
          activity.hasSignedToday=true;
          activity.totalSigned++;
          return ok({});
        }
        const index=registrations.indexOf(path);
        if(index<0)throw Error("unexpected POST "+path);
        if(options.register)return options.register(index,states[index]);
        if(index===3)states[index].registration.registered=true;
        else if(states[index].registrationInfo)states[index].registrationInfo.registered=true;
        else states[index].myEntry={userId:1};
        return ok({});
      },
    },
  };
  const pacer=new Pacer({readGapMs:0,maxWritesPerMinute:options.budget??100});
  const create=()=>activityService([account],{findById:()=>owner},{timer:false,pacer,now:()=>clock});
  const service=create();
  const op=action=>service.operate(account,action);
  const view=()=>service.view(account);
  return {account,owner,states,activity,writes,reads,logs,storage,service,create,op,view,pacer,
    items:()=>view().tournaments.items,done:()=>view().tournaments.items.map(x=>x.done),
    paths:()=>writes.map(w=>w.path),advance:ms=>clock+=ms,tick:(ms=0)=>{clock+=ms;return service.tick();}};
}

test("daily registrations start at 00:10 Beijing, persist and reset the following day",async()=>{
  const f=fixture();
  assert.equal(f.view().tournaments.enabled,false);
  assert.deepEqual(f.items().map(x=>x.name),names);
  await f.tick();
  f.advance(-1);
  await f.op("tournamentOn");
  await f.tick();
  assert.deepEqual(f.reads,[]);
  await f.tick(1);
  assert.deepEqual(f.paths(),registrations);
  assert.deepEqual(f.done(),[true,true,true,true]);
  assert.equal(f.view().enabled,false);
  for(const write of f.writes){
    assert.deepEqual(write.body,{});
    assert.equal(write.retries,0);
  }
  const restart=f.create();
  const reads=f.reads.length;
  assert.equal(restart.view(f.account).tournaments.enabled,true);
  f.advance(24*hour-1);
  await restart.tick();
  assert.equal(f.reads.length,reads);
  assert.ok(restart.view(f.account).tournaments.items.every(x=>!x.done));
  f.advance(1);
  await restart.tick();
  assert.ok(restart.view(f.account).tournaments.items.every(x=>x.done));
  assert.equal(f.reads.length,reads+4);
  assert.deepEqual(f.paths(),registrations);
});

test("manual registration skips existing entries, checks the new edition and leaves automation off",async()=>{
  const f=fixture();
  f.states[0].myEntry={userId:1};
  f.states[1]={season:{status:"active"},registrationInfo:{registered:true}};
  f.states[2]={season:{status:"active"},myEntry:{userId:1},registrationInfo:{registered:false}};
  f.states[3].registration.registered=true;
  await f.op("tournamentRun");
  assert.deepEqual(f.paths(),[registrations[2]]);
  assert.deepEqual(f.done(),[true,true,true,true]);
  assert.equal(f.view().tournaments.enabled,false);
  assert.equal(f.view().tournaments.next,0);
  const reads=f.reads.length;
  await f.op("tournamentRun");
  assert.equal(f.reads.length,reads);
  await f.tick(24*hour);
  assert.equal(f.reads.length,reads);
});

test("only incomplete events retry hourly and switching off cancels the next automatic check",async()=>{
  const f=fixture();
  f.states[0]={season:{status:"active"},myEntry:null,registrationInfo:null};
  f.states[3].registration.eligible=false;
  await f.op("tournamentOn");
  await f.tick();
  assert.deepEqual(f.paths(),registrations.slice(1,3));
  assert.deepEqual(f.done(),[false,true,true,false]);
  f.states[0]=open();
  await f.tick(hour-1);
  assert.deepEqual(f.paths(),registrations.slice(1,3));
  const n=f.reads.length;
  await f.tick(1);
  assert.deepEqual(f.paths(),[registrations[1],registrations[2],registrations[0]]);
  assert.ok(f.reads.slice(n).every(path=>path===statuses[0]||path===statuses[3]));
  await f.op("tournamentOff");
  f.states[3].registration.eligible=true;
  f.advance(hour);
  await f.create().tick();
  assert.equal(f.writes.length,3);
  await f.op("tournamentRun");
  assert.equal(f.paths().at(-1),registrations[3]);
  assert.deepEqual(f.done(),[true,true,true,true]);
});

test("missing and malformed statuses never authorize registration",async()=>{
  const f=fixture();
  f.states.splice(0,4,null,{}, {registrationInfo:{registered:"false"}},{registration:{eligible:"false",registered:false}});
  await f.op("tournamentRun");
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.done(),[false,false,false,false]);
});

test("duplicate registration is complete while a failed event can be retried independently",async()=>{
  const f=fixture({register(index){
    if(index===0)throw Error("你已经报名本届大会");
    if(index===1)throw new ApiError("报名条件未满足",{
      status:400,payload:{success:false,message:"报名条件未满足"}
    });
    return ok({});
  }});
  await f.op("tournamentRun");
  assert.deepEqual(f.done(),[true,false,true,true]);
  await f.op("tournamentRun");
  assert.deepEqual(f.paths(),[...registrations,registrations[1]]);
});

test("a timeout cannot be replayed immediately by clicking register again",async()=>{
  let readFailed=false;
  const f=fixture({beforeRead(index){
    if(index===0&&readFailed)throw Error("offline");
  },register(index){
    if(index===0)throw Error("timeout");
    return ok({});
  }});
  await f.op("tournamentRun");
  readFailed=true;
  await f.op("tournamentRun");
  readFailed=false;
  await f.op("tournamentRun");
  assert.deepEqual(f.paths(),registrations);
  assert.deepEqual(f.done(),[false,true,true,true]);
  f.states[0].myEntry={userId:1};
  await f.op("tournamentRun");
  assert.deepEqual(f.paths(),registrations);
  assert.deepEqual(f.done(),[true,true,true,true]);
});

test("a rate limit blocks the rest of the batch and survives restart",async()=>{
  const f=fixture({beforeRead(){
    throw Object.assign(Error("private-network-detail"),{status:429,retryAfterMs:2*hour});
  }});
  await f.op("tournamentOn");
  await f.tick();
  assert.deepEqual(f.reads,[statuses[0]]);
  assert.equal(f.writes.length,0);
  assert.ok(f.view().tournaments.next>=Date.parse("2026-12-26T02:10:00+08:00"));
  f.advance(hour);
  f.pacer.resetRateLimit();
  await f.create().tick();
  assert.deepEqual(f.reads,[statuses[0]]);
});

test("a lost reply is checked against the website on restart before any new registration",async()=>{
  const f=fixture({register(index,entry){
    if(index===0){
      entry.myEntry={userId:1};
      throw Error("private-network-detail");
    }
    return ok({});
  }});
  await f.op("tournamentOn");
  await f.tick();
  f.advance(hour);
  const restart=f.create();
  await restart.tick();
  assert.ok(restart.view(f.account).tournaments.items.every(x=>x.done));
  assert.equal(f.paths().filter(path=>path===registrations[0]).length,1);
  assert.doesNotMatch(JSON.stringify([f.logs,f.storage,f.view()]),/private-network-detail/);
});

test("registration preserves original activity progress and the pending signin request ID",async()=>{
  const opts={dropSignin:true};
  const f=fixture(opts);
  await f.op("on");
  await f.op("refresh");
  assert.deepEqual(f.writes,[]);
  await f.op("run");
  assert.equal(f.view().signed,false);
  const id=f.writes[0].body.clientRequestId;
  assert.match(id,/^qpet-signin:/);
  await f.op("tournamentOn");
  await f.op("tournamentRun");
  assert.equal(f.view().signed,false);
  assert.equal(f.view().enabled,true);
  opts.dropSignin=false;
  await f.op("run");
  assert.deepEqual(f.paths(),["/qpet/signin",...registrations,"/qpet/signin"]);
  assert.equal(f.writes.at(-1).body.clientRequestId,id);
  assert.equal(f.view().signed,true);
  assert.equal(f.view().progress,"3 / 7 天");
  await f.op("off");
  assert.equal(f.view().tournaments.enabled,true);
  assert.deepEqual(f.done(),[true,true,true,true]);
});

test("an enabled existing signin schedule does not opt a player into tournament registration",async()=>{
  const f=fixture();
  f.storage.activity={identity:f.account.username,enabled:true};
  await f.tick();
  await f.tick(hour);
  assert.deepEqual(f.paths(),["/qpet/signin"]);
  assert.equal(f.view().tournaments.enabled,false);
  await f.op("tournamentOn");
  await f.tick();
  assert.deepEqual(f.paths(),["/qpet/signin",...registrations]);
  assert.equal(f.view().signed,true);
});

test("switches and daily results are scoped to the current login and account availability",async()=>{
  const f=fixture();
  await f.op("tournamentOn");
  f.owner.enabled=false;
  await f.tick();
  await assert.rejects(f.op("tournamentRun"));
  f.owner.enabled=true;
  for(const key of ["changing","savingExit"]){
    f.account[key]=true;
    await f.tick();
    await assert.rejects(f.op("tournamentRun"));
    f.account[key]=false;
  }
  f.service.paused=true;
  await f.tick();
  assert.deepEqual(f.reads,[]);
  f.service.paused=false;
  await f.tick();
  f.account.username="another";
  assert.equal(f.view().tournaments.enabled,false);
  assert.deepEqual(f.done(),[false,false,false,false]);
});

test("an in-flight registration blocks simultaneous signup and checks ownership before submission",async()=>{
  const f=fixture({beforeRead(){f.owner.enabled=false;}});
  const pending=f.op("tournamentRun");
  await assert.rejects(f.op("run"));
  await assert.rejects(f.op("tournamentRun"));
  await pending;
  assert.deepEqual(f.writes,[]);
  assert.equal(f.view().busy,false);
});

test("a failed save cannot turn on automatic registration",async()=>{
  const f=fixture({failSave:true});
  await assert.rejects(f.op("tournamentOn"));
  assert.equal(f.view().tournaments.enabled,false);
  await f.tick();
  assert.deepEqual(f.reads,[]);
});

test("registration cannot start when the attempt cannot be saved",async()=>{
  const f=fixture({failSave:true});
  await assert.rejects(f.op("tournamentRun"),/storage/);
  assert.deepEqual(f.writes,[]);
  assert.equal(f.view().busy,false);
});

test("crossing midnight during a status query cancels a stale registration",async()=>{
  const f=fixture({beforeRead(){f.advance(1000);}});
  f.advance(24*hour-10*60000-500);
  await f.op("tournamentRun");
  assert.equal(f.reads.length,1);
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.done(),[false,false,false,false]);
});

test("the shared write budget also limits tournament registration",async()=>{
  const f=fixture({budget:1});
  await f.op("tournamentOn");
  await f.tick();
  await f.tick(5000);
  assert.deepEqual(f.paths(),[registrations[0]]);
  assert.deepEqual(f.done(),[true,false,false,false]);
});

test("dashboard limits tournament actions to the authenticated account and blocks writes in preview",async()=>{
  const f=fixture();
  const panel=new Dashboard({accounts:[f.account,{...f.account,id:"b",owner:"q"}],
    users:{findById:id=>({id,enabled:true,role:"user"})},accountManager:{activity:f.service}});
  const cookie=SESSION_COOKIE+"="+panel.sessions.create("p");
  async function request(id,action,headers={cookie}){
    const req=Readable.from(action?[Buffer.from(JSON.stringify({action}))]:[]);
    Object.assign(req,{method:action?"POST":"GET",url:"/api/signin?account="+id,headers});
    const result={};
    await panel.handle(req,{writeHead(status){result.status=status;},end(data){result.data=JSON.parse(data);}});
    return result;
  }
  assert.equal((await request("a","tournamentRun",{})).status,401);
  assert.equal((await request("b","tournamentRun")).status,404);
  assert.equal((await request("a","auto")).status,400);
  assert.deepEqual((await request("a")).data.rows.map(r=>r.id),["a"]);
  assert.equal((await request("a","tournamentOn")).data.row.tournaments.enabled,true);
  assert.equal((await request("a","tournamentOff")).data.row.tournaments.enabled,false);
  assert.equal((await request("a","tournamentRun")).status,200);
  assert.deepEqual(f.paths(),registrations);
  panel.preview=true;
  assert.equal((await request("a")).status,200);
  for(const action of ["tournamentOn","tournamentOff","tournamentRun"])assert.equal((await request("a",action)).status,403);
});
