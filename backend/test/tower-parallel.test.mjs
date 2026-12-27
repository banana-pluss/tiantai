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

test("the active network determines the shared budget without exposing connection details",()=>{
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

test("two jobs may share an exit and the free worker picks older queued accounts first",async()=>{
  let releaseFirst,releaseSecond;
  const first=new Promise(resolve=>{releaseFirst=resolve;});
  const second=new Promise(resolve=>{releaseSecond=resolve;});
  const f=fixture([proxy,otherLogin,proxy,otherLogin,proxy],{
    onRead:i=>i===0?first:i===1?second:undefined
  });
  const batch=f.tick();
  try{
    await nextTurn();
    assert.deepEqual(f.reads,[0,1]);
    assert.equal(f.service.busy.size,2);
    assert.equal(f.view(2).busy,false);
    waitFor(f.view(2),0);
    await f.tick(1000);
    assert.equal(f.reads.length,2);
    releaseSecond();
    await nextTurn();
    assert.deepEqual(f.writes,[1]);
    assert.equal(f.view(0).busy,true);
    for(let n=0;n<3;n++)await f.tick(1000);
    assert.deepEqual([...f.writes].sort(),[1,2,3,4]);
  }finally{
    releaseFirst();
    releaseSecond();
    await batch;
  }
  assert.deepEqual(f.runs.map(run=>run.floor),[52,52,52,52,52]);
  assert.equal(f.service.busy.size,0);
});

test("a single available write cannot be spent twice across simultaneous operations",async()=>{
  const f=fixture([proxy,otherLogin],{limit:1});
  await Promise.all(f.accounts.map(a=>f.service.operate(a,"auto")));
  assert.equal(f.writes.length,1);
  assert.equal(f.view(0).quota.remaining,0);
  assert.equal(f.view(1).quota.remaining,0);
  assert.ok(f.accounts.every(a=>!f.service.view(a).pending));
});

test("accounts sharing a constrained exit get turns instead of starving behind the first account",async()=>{
  const f=fixture([{},{},{}],{limit:1});
  await Promise.all([f.tick(),f.tick()]);
  assert.equal(f.writes.length,1);
  for(let window=1;window<=2;window++){
    await f.tick(59999);
    assert.equal(f.writes.length,window);
    await f.tick(1);
    assert.equal(f.writes.length,window+1);
  }
  assert.equal(new Set(f.writes).size,3);
});

test("equal deadlines on a shared exit do not favor the first account over many rounds",async()=>{
  const f=fixture([{},{},{}],{limit:40});
  for(let i=0;i<12;i++)await f.tick(1000);
  assert.equal(f.writes.length,24);
  assert.deepEqual(f.runs.map(run=>run.floor),[59,59,59]);
});

test("a shared rolling minute shows the exact first release time and leaves other exits usable",async()=>{
  const f=fixture([proxy,otherLogin,{}],{limit:2});
  f.pacer(0).takeWrite();
  await f.tick(20000);
  assert.equal(f.writes.filter(i=>i!==2).length,1);
  assert.ok(f.writes.includes(2));
  await f.tick(1000);
  for(const i of [0,1]){
    const row=f.view(i);
    assert.equal(row.serverTime,start+21000);
    assert.equal(row.quota.limit,2);
    assert.equal(row.quota.remaining,0);
    waitFor(row,start+60000);
  }
  await f.tick(38999);
  assert.equal(f.writes.filter(i=>i!==2).length,1);
  await f.tick(1);
  assert.equal(f.writes.filter(i=>i!==2).length,2);
  await f.tick(1000);
  waitFor(f.view(0),start+80000);
});

test("a rate-limit cooldown can be distinguished from exhausted writes on another exit",async()=>{
  const f=fixture([proxy,otherLogin,{},bound],{limit:1});
  f.pacer(0).noteRateLimit();
  f.pacer(2).takeWrite();
  const reason=waitFor(f.view(1),start+5000);
  assert.notEqual(reason,waitFor(f.view(2),start+60000));
  await f.tick();
  assert.deepEqual(f.writes,[3]);
  await f.tick(4999);
  assert.deepEqual(f.writes,[3]);
  await f.tick(1);
  assert.equal(f.writes.length,2);
  assert.ok([0,1].includes(f.writes[1]));
});

test("a website error delays that account while a different route advances",async()=>{
  const f=fixture([proxy,{}],{onRead:i=>{
    if(i===0)throw Object.assign(Error("rate limit"),{status:429,retryAfterMs:90000});
  }});
  await f.tick();
  assert.deepEqual(f.writes,[1]);
  waitFor(f.view(0),start+90000);
  await f.tick(1000);
  assert.deepEqual(f.writes,[1,1]);
});

test("a new cooldown stops queued reads on that exit without extending the deadline",async()=>{
  const f=fixture([{},proxy,otherLogin]);
  const first=f.tick();
  f.pacer(1).noteRateLimit(12345);
  await first;
  assert.deepEqual(f.reads,[0]);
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
  waitFor(f.view(0),start+60000);
});

test("a held write has no invented release time and returning it immediately reopens the exit",async()=>{
  const f=fixture([proxy,otherLogin],{limit:1});
  const held=reserveWrites(f.pacer(0),1);
  assert.ok(held);
  waitFor(f.view(1),0);
  await f.tick();
  assert.deepEqual(f.writes,[]);
  held.release();
  await f.tick();
  assert.equal(f.writes.length,1);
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

test("changing an account's route takes effect without transferring the previous budget",async()=>{
  const f=fixture([proxy,otherLogin],{limit:1});
  f.pacer(0).takeWrite();
  await f.tick();
  assert.deepEqual(f.writes,[]);
  f.accounts[0].api.network=bound;
  await f.tick(1000);
  assert.deepEqual(f.writes,[0]);
  waitFor(f.view(1),start+60000);
  assert.equal(f.view(0).quota.remaining,0);
});

test("a network change during a status read cannot charge the old route for a new route's write",async()=>{
  const f=fixture([proxy,bound],{limit:1,onRead:i=>{
    if(i===0)f.accounts[0].api.network=bound;
  }});
  const original=f.pacer(0);
  f.pacer(1).takeWrite();
  await f.tick();
  assert.deepEqual(f.writes,[]);
  assert.equal(original.canWrite(),true);
  assert.equal(f.pacer(0).canWrite(),false);
  assert.equal(f.view(0).pending,null);
});
