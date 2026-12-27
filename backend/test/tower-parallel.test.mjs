import {test} from "node:test";
import assert from "node:assert/strict";
import {setImmediate as nextTurn} from "node:timers/promises";
import {PacerPool,reserveWrites} from "../src/pacer.js";
import {towerService} from "../src/tower.js";

const start=Date.parse("2026-12-26T08:00:00+08:00");
const proxy={proxy:"socks5://agentname:agentpassword@relay.invalid:1080"};
const otherLogin={proxy:"socks5h://othername:otherpassword@relay.invalid:1080"};
const bound={bindIp:"192.0.2.1"};

function fixture(routes,options={}){
  let clock=start;
  const now=()=>clock;
  const pool=new PacerPool({readGapMs:0,maxWritesPerMinute:options.limit??8,now});
  const reads=[],writes=[],blocked=new Set(),runs=[];
  const accounts=routes.map((network,i)=>{
    const id="player"+i;
    const run={runId:"run"+i,state:"active",auto:true,floor:51,score:0};
    runs.push(run);
    const state={climbTower:{identity:id,managedId:run.runId,nextStep:start,time:"08:00",enabled:false,
      run:{id:run.runId,state:"active",auto:true,floor:51,score:0}}};
    return {id,name:id,username:id,mode:"ready",enabled:true,logger:{info(){},warn(){}},
      store:{get:key=>state[key],update:fn=>fn(state),async flush(){}},
      api:{
        network,
        async get(path){
          reads.push(i);
          assert.equal(path,"/qpet/climb-tower/status");
          await options.onRead?.(i);
          return {success:true,data:{run:{...run},maxFloor:50,challenges:{freeRemaining:0}}};
        },
        async post(path,body){
          writes.push(i);
          assert.equal(path,"/qpet/climb-tower/run/advance");
          assert.deepEqual(body,{runId:run.runId,floor:run.floor});
          const floor=run.floor++;
          return {success:true,data:{run:{...run},floor,won:true}};
        }
      }
    };
  });
  const service=towerService(accounts,{},pool,{now,timer:false,blocked:a=>blocked.has(a)});
  return {accounts,service,runs,blocked,writes,reads,
    pacer:i=>pool.forAccount(accounts[i]),
    tick:(ms=0)=>{clock+=ms;return service.tick();},
    view:i=>service.view(accounts[i])};
}

function waitFor(row,until){
  assert.ok(row.wait?.reason,"a waiting account should say what it is waiting for");
  assert.equal(row.wait.until,until);
  return row.wait.reason;
}

test("the active network determines the shared website cooldown without exposing connection details",()=>{
  const f=fixture([{},undefined,proxy,otherLogin,bound,{bindIp:"192.0.2.2"}]);
  assert.equal(f.pacer(0),f.pacer(1));
  assert.equal(f.pacer(2),f.pacer(3));
  assert.equal(new Set([0,2,4,5].map(f.pacer)).size,4);
  f.accounts[1].network=bound;
  assert.equal(f.pacer(1),f.pacer(4));
  f.accounts[1].api.network=proxy;
  assert.equal(f.pacer(1),f.pacer(2));
  assert.ok(f.view(2).exitLabel);
  assert.equal(f.view(2).exitLabel,f.view(3).exitLabel);
  assert.notEqual(f.view(0).exitLabel,f.view(2).exitLabel);
  assert.doesNotMatch(JSON.stringify(f.accounts.map((_,i)=>f.view(i))),
    /agentname|agentpassword|othername|otherpassword|relay\.invalid|192\.0\.2\./);
});

test("two names for the same local proxy or bound IPv6 address share only their own exit",()=>{
  const f=fixture([
    {proxy:"socks5://localhost:23001"},{proxy:"socks5://127.0.0.1:23001"},
    {proxy:"socks5://127.0.0.1:23002"},{bindIp:"2001:db8::1"},{bindIp:"2001:0db8:0:0:0:0:0:1"}
  ]);
  assert.equal(f.pacer(0),f.pacer(1));
  assert.notEqual(f.pacer(1),f.pacer(2));
  assert.equal(f.pacer(3),f.pacer(4));
  assert.notEqual(f.pacer(2),f.pacer(3));
});

test("a stalled exit does not serialize other exits or permit a second job for the same account",async()=>{
  let unblock;
  const gate=new Promise(resolve=>{unblock=resolve;});
  const f=fixture([{},proxy],{onRead:i=>i===0?gate:undefined});
  const first=f.tick();
  let second;
  try{
    await nextTurn();
    assert.equal(f.view(0).busy,true);
    assert.deepEqual(f.writes,[1]);
    await assert.rejects(f.service.operate(f.accounts[0],"refresh"));
    second=f.tick(1000);
    await nextTurn();
    assert.deepEqual(f.writes,[1,1]);
    assert.equal(f.reads.filter(i=>i===0).length,1);
    assert.equal(f.view(1).run.floor,53);
  }finally{
    unblock();
    await Promise.all([first,second]);
  }
  assert.equal(f.view(0).run.floor,52);
  assert.equal(f.service.busy.size,0);
});

test("all twelve accounts on one exit can start while their status requests are still in flight",async()=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const f=fixture(Array.from({length:12},(_,i)=>i%2?proxy:otherLogin),{onRead:()=>gate});
  const pacer=f.pacer(0);
  // No requests should touch the shared timeline for unrelated tasks.
  pacer.paced=()=>{throw Error("unexpected shared read queue");};
  const batch=f.tick();
  try{
    await nextTurn();
    assert.equal(f.service.busy.size,12);
    assert.equal(new Set(f.reads).size,12);
    assert.equal(f.writes.length,0);
    await f.tick(1000);
    assert.equal(f.reads.length,12);
  }finally{
    release();
    await batch;
  }
  assert.equal(f.writes.length,12);
  assert.equal(new Set(f.writes).size,12);
  assert.ok(f.runs.every(run=>run.floor===52));
  assert.equal(f.service.busy.size,0);
  assert.ok(pacer.canWrite(8));
});

test("a slow account on the same exit cannot delay another account's next floor",async()=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const f=fixture([proxy,otherLogin,proxy,otherLogin],{onRead:i=>i===0?gate:undefined});
  const batch=f.tick();
  try{
    await nextTurn();
    assert.deepEqual(f.runs.map(run=>run.floor),[51,52,52,52]);
    await f.tick(1000);
    assert.deepEqual(f.runs.map(run=>run.floor),[51,53,53,53]);
    assert.equal(f.reads.filter(i=>i===0).length,1);
    await assert.rejects(f.service.operate(f.accounts[0],"refresh"));
  }finally{
    release();
    await batch;
  }
  assert.deepEqual(f.runs.map(run=>run.floor),[52,53,53,53]);
});

test("exhausting the shared write allowance does not block climbing or cause duplicate submissions",async()=>{
  const f=fixture([proxy,otherLogin,{}],{limit:1});
  f.pacer(0).takeWrite();
  assert.equal(f.pacer(1).canWrite(),false);
  assert.equal(f.view(0).wait,null);
  assert.ok(!("quota" in f.view(0)));
  await Promise.all([f.tick(),f.tick()]);
  assert.equal(f.writes.length,3);
  assert.equal(new Set(f.writes).size,3);
  for(let i=0;i<12;i++)await f.tick(1000);
  assert.deepEqual(f.runs.map(run=>run.floor),[64,64,64]);
  assert.equal(f.view(0).serverTime,start+12000);
  assert.equal(f.pacer(1).canWrite(),false);
  assert.equal(f.pacer(2).canWrite(),true);
});

test("a rate-limit cooldown applies to every account sharing that exit, independently of write quotas",async()=>{
  const f=fixture([proxy,otherLogin,{},bound],{limit:1});
  f.pacer(0).noteRateLimit();
  f.pacer(2).takeWrite();
  waitFor(f.view(1),start+5000);
  assert.equal(f.view(2).wait,null);
  await f.tick();
  assert.deepEqual([...f.writes].sort(),[2,3]);
  await f.tick(4999);
  assert.ok(f.reads.every(i=>i>=2));
  await f.tick(1);
  assert.deepEqual(f.runs.map(run=>run.floor),[52,52,53,53]);
});

for(const retryAfterMs of [0,90000])
test("HTTP 429 blocks the exit until its deadline and other exits keep climbing, retryAfterMs="+retryAfterMs,async()=>{
  let limited=true;
  const f=fixture([proxy,otherLogin,{}],{onRead:i=>{
    if(i===0&&limited)throw Object.assign(Error("rate limit"),{status:429,retryAfterMs});
  }});
  // Hold the second account until after the first reports the website error.
  f.blocked.add(f.accounts[1]);
  await f.tick();
  f.blocked.clear();
  limited=false;
  const delay=retryAfterMs||5000;
  assert.deepEqual(f.writes,[2]);
  for(const i of [0,1])waitFor(f.view(i),start+delay);
  await f.tick(delay-1);
  assert.deepEqual(f.writes,[2,2]);
  assert.equal(f.pacer(1).hits,1);
  await f.tick(1);
  assert.deepEqual(f.runs.map(run=>run.floor),[52,52,53]);
});

test("concurrent 429s use the longest Retry-After and back off once per round",async()=>{
  let round=1;
  const f=fixture(Array(12).fill(proxy),{onRead:i=>{
    if(round<=2)throw Object.assign(Error("rate limit"),{status:429,retryAfterMs:round===1&&i===4?12000:0});
  }});
  await f.tick();
  assert.equal(f.reads.length,12);
  assert.equal(f.pacer(0).hits,1);
  for(let i=0;i<12;i++)waitFor(f.view(i),start+12000);
  round++;
  await f.tick(11999);
  assert.equal(f.reads.length,12);
  await f.tick(1);
  assert.equal(f.pacer(0).hits,2);
  assert.equal(f.reads.length,24);
  for(let i=0;i<12;i++)waitFor(f.view(i),start+22000);
  round++;
  await f.tick(9999);
  assert.deepEqual(f.writes,[]);
  await f.tick(1);
  assert.equal(new Set(f.writes).size,12);
});

test("a cooldown that begins while requests are pending prevents same-exit writes without extending it",async()=>{
  let unblock;
  const gate=new Promise(resolve=>{unblock=resolve;});
  const f=fixture([{},proxy,otherLogin],{onRead:i=>i===0?undefined:gate});
  const first=f.tick();
  await nextTurn();
  f.pacer(1).noteRateLimit(12345);
  unblock();
  await first;
  assert.deepEqual(f.writes,[0]);
  assert.equal(f.pacer(2).hits,1);
  waitFor(f.view(1),start+12345);
  await f.tick(12345);
  assert.deepEqual(f.writes.slice(1).sort(),[0,1,2]);
});

test("a pending result can be read with no writes left, without replaying a floor",async()=>{
  const f=fixture([{}],{limit:1});
  const a=f.accounts[0];
  a.store.get("climbTower").pending={id:"p",action:"advance",runId:"run0",floor:51,at:start-5000,checkAt:start};
  f.runs[0].floor=52;
  f.pacer(0).takeWrite();
  await f.tick();
  assert.deepEqual(f.reads,[0]);
  assert.deepEqual(f.writes,[]);
  assert.equal(f.view(0).pending,null);
  assert.equal(f.view(0).run.floor,52);
  await f.tick(1000);
  assert.deepEqual(f.writes,[0]);
  assert.equal(f.view(0).run.floor,53);
});

test("another task's reserved write is neither consumed by nor a blocker for tower jobs",async()=>{
  const f=fixture([proxy,otherLogin],{limit:1});
  const held=reserveWrites(f.pacer(0),1);
  assert.ok(held);
  assert.equal(f.view(1).wait,null);
  await f.tick();
  assert.deepEqual([...f.writes].sort(),[0,1]);
  assert.equal(f.pacer(0).canWrite(),false);
  held.release();
  assert.equal(f.pacer(0).canWrite(),true);
});

test("floor cooldown has a deadline while an unrelated battle has no fixed countdown",async()=>{
  const f=fixture([{},proxy]);
  Object.assign(f.runs[0],{state:"cooldown",remainingMs:5500});
  f.blocked.add(f.accounts[1]);
  await f.tick();
  assert.deepEqual(f.writes,[]);
  assert.notEqual(waitFor(f.view(0),start+5500),waitFor(f.view(1),0));
  await f.tick(5499);
  waitFor(f.view(0),start+5500);
  f.blocked.clear();
  await f.tick(1);
  assert.deepEqual([...f.writes].sort(),[0,1]);
});

test("switching an idle account's network selects the new exit's website cooldown",async()=>{
  const f=fixture([proxy,otherLogin],{limit:1});
  f.pacer(0).noteRateLimit(60000);
  await f.tick();
  assert.deepEqual(f.writes,[]);
  f.accounts[0].api.network=bound;
  await f.tick(1000);
  assert.deepEqual(f.writes,[0]);
  waitFor(f.view(1),start+60000);
  assert.equal(f.pacer(0).leftMs(),0);
});

test("a network change during a status read cannot submit into a cooling exit",async()=>{
  const f=fixture([proxy,bound],{limit:1,onRead:i=>{
    if(i===0)f.accounts[0].api.network=bound;
  }});
  const original=f.pacer(0);
  f.pacer(1).noteRateLimit();
  await f.tick();
  assert.deepEqual(f.writes,[]);
  assert.equal(original.canWrite(),true);
  assert.equal(f.pacer(0).canWrite(),false);
  assert.equal(f.view(0).pending,null);
});
