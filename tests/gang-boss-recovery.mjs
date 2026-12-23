import assert from 'node:assert/strict';
import {gangBossService} from '../backend/src/gang-boss.js';
import {ApiError} from '../backend/src/errors.js';

function fixture() {
 let clock=Date.parse('2026-12-22T12:00:00+08:00'),state={},durable={};
 let credit=0,bag=52,contribution=60,fail='',checkFail='',postCount=0,statusCount=0,afterUse=false;
 const writes=[];
 const a={id:'a',username:'game',name:'fixture',mode:'ready',enabled:true,
  store:{get:k=>state[k],update:fn=>fn(state),flush:async()=>{durable=structuredClone(state);}},
  logger:{info(){},warn(){}},api:{
   get:async path=>{
    if(path==='/qpet/inventory')return {success:true,data:{items:[{item_type:'consumable',item_id:'challenge_book',quantity:bag}]}};
    statusCount++;
    if(checkFail||afterUse&&fail==='query')throw new ApiError('上游查询失败',{status:Number(checkFail)||504,payload:{success:false}});
    return {success:true,data:{todayTotalContrib:contribution,dailyContribLimit:150,challengeBookCount:credit,
     bossList:[{id:'yuan',name:'源大侠',level:80,unlocked:true,canChallenge:credit>0,isFirstToday:false}]}};
   },
   post:async(path,body)=>{
    writes.push(path);postCount++;
    if(path!=='/qpet/inventory/use')throw Error('unexpected battle request');
    if(fail==='reject')throw new ApiError('操作过快，请稍后再试',{status:429,payload:{success:false}});
    bag--;afterUse=true;
    if(fail!=='delayed'&&fail!=='missing')credit++;
    if(fail==='lost')throw new ApiError('网络读取超时 password=private-value',{status:0});
    if(fail==='server')throw new ApiError('服务器异常',{status:500,payload:{success:false}});
    return {success:true};
   }
  }};
 const pacer={readGapMs:0,paced:(_,fn)=>fn(),canWrite:()=>true,takeWrite(){},noteRateLimit(){}};
 let service;
 function create(){service=gangBossService([a],{findById(){}},pacer,{timer:false,now:()=>clock,engine:async()=>async()=>true});}
 create();
 return {get service(){return service;},get state(){return state;},get writes(){return writes;},get postCount(){return postCount;},
  get statusCount(){return statusCount;},get bag(){return bag;},get credit(){return credit;},
  set fail(v){fail=v;},set checkFail(v){checkFail=v;},set credit(v){credit=v;},
  advance:(ms=61000)=>{clock+=ms;},night:()=>{clock=Date.parse('2026-12-22T23:00:00+08:00');},
  configure:(enabled=true)=>service.operate(a,'configure',{enabled,useBooks:true}),
  set contribution(v){contribution=v;},refresh:()=>service.operate(a,'refresh'),
  run:()=>service.operate(a,'run'),verify:()=>service.operate(a,'verify'),
  async restart(){await service.stop();state=structuredClone(durable);create();},
  stop:()=>service.stop(),view:()=>service.view(a)
 };
}

for(const manual of [true,false]) {
 const f=fixture();
 try {
  await f.configure();f.checkFail=504;await f.service.tick();
  const error=f.view().failure;
  assert.equal(error.stage,'查询帮派 Boss 状态');
  f.checkFail='';f.advance(16*60000);f.contribution=150;
  if(manual)await f.refresh();else await f.service.tick();
  assert.equal(f.view().message,'今日帮派贡献已达上限');
  assert.equal(f.state.gangBoss.failure,null);
  assert.equal(f.state.gangBoss.failures,0);
  assert.equal(f.view().next,Date.parse('2026-12-23T08:00:00+08:00'));
  // Upgrade from a saved row that still has the older error.
  f.state.gangBoss.failure=error;
  assert.equal(f.view().failure,null);
  f.advance();f.checkFail=504;
  await assert.rejects(f.refresh());
  assert.equal(f.view().failure.httpStatus,504); // A fresh failure must remain visible.
  f.checkFail='';await f.refresh();await f.restart();
  const before=f.statusCount;
  f.advance(20*60000);await f.service.tick();
  f.night();f.advance(2*3600000);await f.service.tick();
  assert.equal(f.view().contribution,null);
  assert.equal(f.view().message,'今日尚未查询');
  f.advance(7*3600000-1);await f.service.tick();
  assert.equal(f.statusCount,before);
  f.advance(1);await f.service.tick();
  assert.equal(f.statusCount,before+1);assert.equal(f.postCount,0);
 }finally{await f.stop();}
}
{
 const f=fixture();
 try {
  await f.configure();f.fail='missing';await assert.rejects(f.run(),/待核对/);
  f.contribution=150;f.advance();await f.service.tick();
  assert(f.view().needsReview);assert(f.view().failure);
  f.credit=1;f.advance();await f.service.tick();
  assert(!f.view().needsReview);assert.equal(f.postCount,1);
 }finally{await f.stop();}
}
for(const fail of ['lost','query','delayed','server']) {
 const f=fixture();
 try {
  await f.configure();f.fail=fail;
  await assert.rejects(f.run(),/待核对/);
  assert.equal(f.postCount,1);assert.equal(f.bag,51);
  assert(f.view().checking);assert(f.view().nextCheck>0);
  assert.match(f.view().failure.stage,fail==='query'||fail==='delayed'?/使用后查询可用次数/:/使用背包/);
  if(fail==='lost')assert(!f.view().failure.detail.includes('private-value'));
  await f.restart();
  f.fail='';if(fail==='delayed')f.credit=1;
  f.advance();await f.service.tick();
  assert.equal(f.postCount,1);assert.equal(f.view().needsReview,false);
  assert.equal(f.view().books,1);assert.equal(f.view().failure,null);
  assert.match(f.view().message,/自动核对成功/);
 }finally{await f.stop();}
}
{
 const f=fixture();
 try {
  await f.configure();f.fail='lost';await f.service.tick();
  assert(f.view().needsReview);assert.equal(f.postCount,1);
  f.fail='';f.advance();await f.service.tick();
  assert.equal(f.view().needsReview,false);assert.equal(f.postCount,1);
 }finally{await f.stop();}
}
{
 const f=fixture();
 try {
  await f.configure();f.fail='missing';await assert.rejects(f.run(),/待核对/);
  for(let i=0;i<3;i++){f.advance();await f.service.tick();}
  assert.equal(f.postCount,1);assert(f.view().needsReview);assert.equal(f.view().inventoryBooks,51);
  assert.match(f.view().message,/不会重复使用/); // Inventory decrease alone is insufficient evidence.
  f.checkFail='yes';f.advance();await f.service.tick();
  assert.equal(f.view().checkFailure.httpStatus,504);assert.equal(f.view().failure.stage,'使用后查询可用次数');
  f.checkFail='';f.credit=1;await f.verify();
  assert.equal(f.postCount,1);assert.equal(f.view().checking,false);assert.equal(f.view().checkFailure,null);
 }finally{await f.stop();}
}
{
 const f=fixture();
 try {
  await f.configure();f.fail='lost';await assert.rejects(f.run(),/待核对/);
  f.fail='';f.checkFail='429';f.advance();await f.service.tick();
  assert(f.view().needsReview);assert.equal(f.view().checkFailure.httpStatus,429);
  assert(f.view().nextCheck-f.view().last>=15*60000);
  assert.equal(f.postCount,1);f.advance();await f.service.tick();assert.equal(f.postCount,1);
 }finally{await f.stop();}
}
{
 const f=fixture();
 try {
  await f.configure();f.fail='reject';await assert.rejects(f.run(),/明确拒绝/);
  assert.equal(f.view().needsReview,false);assert.equal(f.view().failure.httpStatus,429);
  assert.match(f.view().failure.detail,/操作过快/);assert.equal(f.bag,52);
  await f.service.tick();assert.equal(f.postCount,1);
 }finally{await f.stop();}
}
{
 const f=fixture();
 try {
  await f.configure();f.fail='lost';await assert.rejects(f.run(),/待核对/);
  f.night();f.fail='';await f.configure(false);await f.service.tick();
  assert.equal(f.view().enabled,false);assert.equal(f.view().needsReview,false);
  assert.equal(f.postCount,1);assert(f.view().resting); // Recovery itself is read-only, even with automation off at night.
 }finally{await f.stop();}
}
{
 const f=fixture();
 try {
  f.state.gangBoss={identity:'game',enabled:true,useBooks:true,pending:{kind:'book',date:'2026-12-22'}};
  f.credit=1;await f.verify();assert.equal(f.view().needsReview,false);assert.equal(f.postCount,0);
  f.state.gangBoss.pending={boss:'yuan',date:'2026-12-22'};
  await f.verify();assert(f.view().needsReview);assert.equal(f.postCount,0); // A credit cannot prove battle settlement.
 }finally{await f.stop();}
}
console.log('PASS detailed/redacted failures, read-only reconciliation, lost response, delayed credit, failed confirmation GET, restart, explicit rejection, legacy pending, night recovery and no duplicate consumption');
