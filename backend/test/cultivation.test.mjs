import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { setImmediate as next } from "node:timers/promises";
import { cultivationService } from "../src/cultivation.js";
import { PacerPool } from "../src/pacer.js";
import { Dashboard } from "../src/dashboard.js";
import { SESSION_COOKIE } from "../src/sessions.js";
import { ApiError } from "../src/errors.js";

const day = 86400000;
const midnight = Date.parse("2026-12-30T00:00:00+08:00");
const ok = data => ({success:true,data:structuredClone(data)});
const owner = {id:"user",username:"operator",role:"user",enabled:true};
const admin = {id:"root",username:"admin",role:"admin",enabled:true};
const body = (action="on",mode="insight",patch={}) =>
  ({action,mode,accounts:["a"],confirm:true,buyCoupon:true,rewardType:"",...patch});
function fixture() {
  let time = midnight + 3600000;
  const now = () => time;
  const users = {findById:id=>[owner,admin].find(u=>u.id===id)};
  const pacers = new PacerPool({now});
  const reads=[],writes=[],waits=[],blocked=new Set();
  function player(id) {
    const state = {};
    const tree = {freeRemaining:11,freeDailyLimit:200,contributionCost:100,dailyLimit:999,chopCount:0};
    const study = {freeLimit:1,freeRemaining:1,npcIndex:0,coupons:5};
    const insight = {version:1,unlocked:true,capacity:120,mercenaries:[],cultivationSlots:Array(6).fill(null),tree,contribution:0};
    const meridian = {version:1,unlocked:true,cardCap:120,cards:[],pages:[],masters:[{id:"teacher"}],study};
    const shop = {gangId:3,balance:400,meridianCoupon:{kind:"meridian_coupon",itemId:"coupon",
      price:40,quota:{period:"week",remaining:4,limit:7}}};
    const a = {id,name:"账户"+id,owner:"user",username:"player-"+id,mode:"ready",enabled:true,
      state,tree,study,shop,insight,meridian,store:{
        get:k=>state[k],update:f=>f(state),flush:async()=>a.flush?.(),
      },api:{
        async get(path) {
          reads.push([id,path]);
          await a.onRead?.(path);
          if (path==="/qpet/mercenaries") return ok(insight);
          if (path==="/qpet/meridian/status") return ok(meridian);
          if (path==="/qpet/social/gang/shop") return ok(shop);
          throw Error(path);
        },
        async post(path, request, options) {
          const action=path.split("/").at(-1);
          writes.push({id,action,request,at:time,options});
          const pending = path.startsWith("/qpet/mercenaries/") ? state.dailyInsight : state.dailyMeridian;
          assert.ok(pending.pending.id);
          await a.onWrite?.(action);
          if (action==="chop") {
            assert.equal(request.expectedVersion,insight.version++);
            const free=Math.min(request.times,tree.freeRemaining);
            tree.freeRemaining-=free;
            tree.chopCount+=request.times;
            insight.contribution-=(request.times-free)*tree.contributionCost;
            return ok(insight);
          }
          if (action==="pill") {
            shop.balance-=request.price;
            shop.meridianCoupon.quota.remaining--;
            study.coupons++;
            meridian.version++;
            return ok(shop);
          }
          assert.equal(action,"study");
          assert.equal(request.version,meridian.version++);
          if (study.freeRemaining) study.freeRemaining--;
          else study.coupons--;
          return ok(meridian);
        },
      }};
    return a;
  }
  const a=player("a"), b=player("b"), accounts=[a,b];
  const build=()=>cultivationService(accounts,users,pacers,{now,timer:false,gapMs:0,blocked:x=>blocked.has(x),
    wait:async ms=>{waits.push(ms); time+=ms;}});
  const service=build();
  return {a,b,accounts,service,build,users,reads,writes,waits,blocked,now,
    advance:ms=>{time+=ms;}, at:t=>{time=t;}, actions:()=>writes.map(w=>w.action)};
}

async function idle(service) {
  for (let i=0;service.busy.size&&i<100;i++) await next();
  assert.equal(service.busy.size,0);
}
async function run(s, params) {
  await s.operate(owner,params);
  await idle(s);
  return s.view(owner,params.mode).rows[0];
}

test("same-exit accounts and both modes start independently, no double starts, the next day runs at 00:10", async()=>{
  const f=fixture(), s=f.service;
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  f.a.onRead=f.b.onRead=()=>gate;
  for(const mode of ["meridian","insight"])
    await s.operate(owner,body("on",mode,{accounts:["a","b"]}));
  await next();
  assert.equal(f.reads.length,4);
  assert.equal(s.busy.size,2);
  await assert.rejects(s.operate(owner,body("run")));
  await s.tick();
  assert.equal(f.reads.length,4);
  release();
  await idle(s);
  assert.deepEqual(f.writes.filter(w=>w.action==="pill").map(w=>w.id).sort(),["a","b"]);
  for(const mode of ["meridian","insight"])
    assert.ok(s.view(owner,mode).rows.every(r=>r.enabled&&r.done&&!r.busy&&r.free===0));
  assert.equal(new Set(f.writes.map(w=>w.request.clientRequestId)).size,10);
  assert.ok(f.writes.every(w=>w.options.retries===0));
  assert.equal(f.a.study.coupons,5);
  const restarted=f.build();
  f.at(midnight+day+599999);
  await restarted.tick();
  assert.equal(f.writes.length,10);
  f.a.tree.freeRemaining=1;
  f.advance(1);
  await restarted.tick();
  assert.equal(f.writes.length,15);
  assert.equal(f.a.shop.balance,320);
  await restarted.tick();
  assert.equal(f.writes.length,15);
});

test("daily progress includes payable rolls, refresh never spends, and the next day uses its own limits",async()=>{
  const f=fixture(), s=f.service;
  f.a.insight.contribution=912;
  const status=await run(s,body("refresh"));
  assert.equal(status.available,20);
  assert.equal(status.free,11);
  assert.equal(status.balance,912);
  assert.equal(status.cost,100);
  assert.deepEqual(f.actions(),[]);
  const first=await run(s,body("on"));
  assert.equal(first.available,0);
  assert.equal(first.completed,20);
  assert.equal(first.balance,12);
  assert.equal(first.spent,900);
  assert.equal(first.dailyLimit,999);
  assert.equal(first.done,true);
  f.advance(day);
  Object.assign(f.a.tree,{freeRemaining:0,dailyLimit:300,chopCount:298,contributionCost:37});
  f.a.insight.contribution=1000;
  const restarted=f.build();
  await restarted.tick();
  const second=restarted.view(owner,"insight").rows[0];
  assert.equal(second.completed,300);
  assert.equal(second.available,0);
  assert.equal(second.spent,74);
  assert.equal(second.balance,926);
  assert.match(second.message,/上限/);
});

test("a one-shot run never opts in or overwrites the daily settings, refresh is read only", async()=>{
  const f=fixture(),s=f.service;
  const initial=s.view(owner,"meridian").rows[0];
  assert.equal(initial.buyCoupon,true);
  assert.equal(initial.enabled,false);
  const refresh=await run(s,body("refresh","meridian"));
  assert.equal(refresh.free,1);
  assert.deepEqual(f.writes,[]);
  const once=await run(s,body("run","meridian",{buyCoupon:false}));
  assert.equal(once.enabled,false);
  assert.deepEqual(f.actions(),["study"]);
  await run(s,body("on","meridian",{buyCoupon:false}));
  await run(s,body("run","meridian"));
  await run(s,body("run","meridian"));
  assert.deepEqual(f.actions(),["study","pill","study"]);
  assert.equal(s.view(owner,"meridian").rows[0].buyCoupon,false);
});

test("mixed ownership, ineligible accounts and missing confirmation reject the whole batch",async()=>{
  const f=fixture(),s=f.service;
  f.b.owner="root";
  assert.equal(s.view(owner,"insight").rows.length,1);
  assert.equal(s.view(admin,"meridian").rows.length,2);
  for (const patch of [{accounts:["a","b"]},{accounts:["a","a"]},{accounts:["x"]},{confirm:false},
    {rewardType:"__proto__"},{mode:"toString"},{mode:["insight"]},{mode:"meridian",buyCoupon:"false"}])
    await assert.rejects(s.operate(owner,body("on","insight",patch)));
  f.blocked.add(f.a);
  await assert.rejects(s.operate(owner,body()));
  f.blocked.clear();
  f.a.savingExit=true;
  await assert.rejects(s.operate(owner,body()));
  assert.deepEqual(f.reads,[]);
  assert.deepEqual(f.writes,[]);
});

test("ownership change, stop and disable while reading all prevent the next write",async()=>{
  for (const action of ["transfer","off","stop"]) {
    const f=fixture(),s=f.service;
    let release;
    const gate=new Promise(resolve=>{release=resolve;});
    f.a.onRead=()=>gate;
    await s.operate(owner,body());
    await next();
    if (action==="transfer") f.a.owner="root";
    const request=action==="transfer"?null:s.operate(owner,body(action));
    if (request) await assert.rejects(s.operate(owner,body("off")));
    release();
    await request;
    await idle(s);
    await s.tick();
    assert.deepEqual(f.writes,[]);
    assert.equal(s.view(admin,"insight").rows[0].enabled,action==="stop");
  }
});

test("shutdown during manual no-purchase run cannot replay yesterday's settings",async()=>{
  const f=fixture(),s=f.service;
  await run(s,body("on","meridian"));
  f.advance(day);
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  f.a.onRead=()=>gate;
  await s.operate(owner,body("run","meridian",{buyCoupon:false}));
  await next();
  const stop=s.stop();
  release();
  await stop;
  const restarted=f.build();
  await restarted.tick();
  assert.equal(f.a.shop.balance,360);
  assert.ok(restarted.view(owner,"meridian").rows[0].enabled);
});

test("purchase crossing midnight is applied once, remaining coupons stay untouched",async()=>{
  const f=fixture();
  f.at(midnight+day-1000);
  f.a.onWrite=action=>{if(action==="pill") f.advance(2000);};
  await run(f.service,body("on","meridian"));
  assert.deepEqual(f.actions(),["study","pill"]);
  f.advance(600000);
  f.a.study.freeRemaining=1;
  const restarted=f.build();
  await restarted.tick();
  assert.deepEqual(f.actions(),["study","pill","study","study"]);
  assert.equal(f.a.study.coupons,5);
  assert.equal(f.a.shop.balance,360);
});

test("unconfirmed shop purchase survives refresh/restart and manual resolution cannot buy a second voucher",async()=>{
  const f=fixture();
  f.a.onWrite=action=>{if (action==="pill") throw new ApiError("sensitive",{status:503,payload:{success:false}});};
  const r=await run(f.service,body("on","meridian"));
  assert.equal(r.review,true);
  assert.doesNotMatch(r.message,/sensitive/);
  const s=f.build();
  await s.tick();
  await assert.rejects(s.operate(owner,body("run","meridian")));
  await assert.rejects(s.operate(owner,body("resolve","meridian",{reviewId:"wrong"})));
  assert.equal((await run(s,body("refresh","meridian"))).reviewId,r.reviewId);
  await s.operate(owner,body("resolve","meridian",{reviewId:r.reviewId}));
  await run(s,body("run","meridian"));
  assert.deepEqual(f.actions(),["study","pill"]);
});

test("write-ahead or completion save failure never leaks the storage error or resubmits a write",async()=>{
  for (const failAt of [2,3]) {
    const f=fixture();
    let count=0;
    f.a.flush=()=>{if(++count===failAt)throw Error("private storage details");};
    const r=await run(f.service,body());
    assert.equal(f.writes.length,failAt===2?0:1);
    assert.doesNotMatch(r.message,/private/);
    assert.equal(r.review,failAt===3);
    await f.service.tick();
    assert.equal(f.writes.length,failAt===2?0:1);
  }
});

test("rate limit or version conflict reloads the official quota before continuing",async()=>{
  for (const status of [429,409]) {
    const f=fixture();
    f.a.onWrite=()=>{
      f.a.onWrite=null;
      f.a.tree.freeRemaining=1;
      f.a.insight.version++;
      throw new ApiError("retry",{status,retryAfterMs:9000});
    };
    const r=await run(f.service,body());
    assert.equal(r.done,true);
    assert.equal(f.reads.length,2);
    assert.deepEqual(f.writes.map(w=>w.request.times),[10,1]);
    if(status===429)assert.ok(f.writes[1].at-f.writes[0].at>=9000);
  }
});

test("dashboard cultivation route checks current session, preview, ownership and POST origin",async()=>{
  const f=fixture();
  const panel=new Dashboard({accounts:f.accounts,users:f.users,accountManager:{cultivation:f.service}});
  const token=panel.sessions.create(owner.id);
  async function call(data, origin, expired=false) {
    const req=Readable.from((async function*(){
      if(expired)panel.sessions.destroyUser(owner.id);
      if(data)yield Buffer.from(JSON.stringify(data));
    })());
    Object.assign(req,{url:"/api/cultivation?mode=insight",method:data?"POST":"GET",
      headers:{host:"localhost",origin,cookie:SESSION_COOKIE+"="+token}});
    const out={};
    await panel.handle(req,{writeHead:code=>out.code=code,end:s=>out.data=JSON.parse(s)});
    return out;
  }
  assert.equal((await call()).data.rows.length,2);
  panel.preview=true;
  assert.equal((await call(body())).code,403);
  panel.preview=false;
  assert.equal((await call(body(),"https://other.invalid")).code,403);
  f.b.owner="root";
  assert.equal((await call(body("run","insight",{accounts:["b"]}))).code,400);
  assert.equal((await call(body("refresh"))).code,200);
  await idle(f.service);
  assert.equal((await call(body(),undefined,true)).code,401);
  assert.equal(f.writes.length,0);
});
