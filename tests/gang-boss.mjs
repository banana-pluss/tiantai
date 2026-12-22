import assert from "node:assert/strict";
import {gangBossService,bossWindow} from "../backend/src/gang-boss.js";
import {Pacer} from "../backend/src/pacer.js";

let clock=Date.parse("2026-12-21T08:00:00+08:00");
const at=time=>{clock=Date.parse("2026-12-21T"+time+"+08:00");};
for(const [time,open] of [["00:00:00",false],["07:59:59",false],["08:00:00",true],["21:59:59",true],["22:00:00",false],["23:59:59",false]]){
 at(time);assert.equal(bossWindow(clock).open,open,time);
 assert(bossWindow(clock).next>clock);
}
const initial=()=>({todayTotalContrib:5,dailyContribLimit:200,challengeBookCount:3,
 bossList:[{id:1,name:"一号",level:10,unlocked:true,canChallenge:true,isFirstToday:true},
 {id:2,name:"二号",level:20,unlocked:true,canChallenge:true,isFirstToday:false}]});
let game=initial(),calls=[],lost=false,settleLost=false,cross=false;
let state={},failStorage=false,ownerEnabled=true;
const users={findById:()=>({enabled:ownerEnabled})};
const store={get:k=>state[k],update:fn=>fn(state),flush:async()=>{if(failStorage)throw Error("disk");}};
const account={id:"a",name:"测试",owner:"owner",username:"game",enabled:true,mode:"ready",store,
 logger:{info(){},warn(){}},api:{
 get:async path=>({success:true,data:path==='/qpet/inventory'?{items:[]}:structuredClone(game)}),
 post:async(path,body)=>{
  calls.push([path,body]);
  if(path.endsWith("/prepare")){
   if(lost)throw Error("lost reply");
   if(cross)at("22:00:00");
   return {success:true,data:{battleToken:"test",seed:1,attacker:{},defender:{}}};
  }
  if(settleLost)throw Error("lost settle reply");
  return {success:true,data:{won:true,bossName:"一号",rewards:{contribution:10}}};
 }}};
const pacer=()=>({readGapMs:0,paced:(_,fn)=>fn(),canWrite:()=>true,takeWrite(){},noteRateLimit(){}});
let service;
function create(){service=gangBossService([account],users,pacer(),{timer:false,now:()=>clock,engine:async()=>async()=>false});}
async function config(enabled=false,useBooks=false){await service.operate(account,"configure",{enabled,useBooks});}
at("08:00:00");create();
assert.equal(service.view(account).enabled,false);
assert.equal(service.view(account).useBooks,false);
await config(true);
for(const time of ["00:00:00","07:59:59","22:00:00","23:59:59"]){
 at(time);await service.tick();assert.equal(calls.length,0);
 await assert.rejects(service.operate(account,"run"),/22:00/);
}
at("08:00:00");await config(true);await service.tick();
assert(calls[0][0].endsWith("/prepare"));assert.equal(calls[0][1].bossId,1);
assert.deepEqual(calls[1][1],{battleToken:"test",atkWon:false}); // Submit the calculator's result unchanged.
assert.equal(state.gangBoss.pending,null);
calls=[];game.bossList[0].isFirstToday=false;
await service.operate(account,"run");assert.equal(calls.length,0);
await config(true,true);await service.operate(account,"run");
assert.equal(calls[0][1].bossId,2);
calls=[];game.challengeBookCount=0;await service.operate(account,"run");assert.equal(calls.length,0);
game=initial();game.todayTotalContrib=200;await service.operate(account,"run");assert.equal(calls.length,0);
game=initial();await config(true);
at("21:59:00");await service.operate(account,"run");assert.equal(calls.length,0);
at("12:00:00");cross=true;
await assert.rejects(service.operate(account,"run"),/待核对/);
assert.equal(calls.length,1);assert(service.view(account).needsReview);
cross=false;at("12:00:00");calls=[];await service.tick();assert.equal(calls.length,0);
await service.operate(account,"resolve",{confirm:true});
lost=true;
await assert.rejects(service.operate(account,"run"),/待核对/);
assert.equal(calls.length,1);
await service.stop();create();calls=[];await service.tick();assert.equal(calls.length,0); // Restart preserves uncertainty.
await service.operate(account,"resolve",{confirm:true});lost=false;settleLost=true;
await assert.rejects(service.operate(account,"run"),/待核对/);
assert.equal(calls.length,2);calls=[];await service.tick();assert.equal(calls.length,0);
settleLost=false;await service.operate(account,"resolve",{confirm:true});
ownerEnabled=false;await assert.rejects(service.operate(account,"run"),/请先启用/);assert.equal(calls.length,0);
ownerEnabled=true;game.bossList[0].isFirstToday="invalid";
await assert.rejects(service.operate(account,"run"),/格式异常/);assert.equal(calls.length,0);
game=initial();failStorage=true;
await assert.rejects(service.operate(account,"run"));assert.equal(calls.length,0);
failStorage=false;state.gangBoss={identity:"other",enabled:true,useBooks:true};
assert.equal(service.view(account).enabled,false);assert.equal(service.view(account).useBooks,false);
await service.stop();
const p=new Pacer({maxWritesPerMinute:2});assert(p.canWrite(2));p.takeWrite();assert(!p.canWrite(2));assert(p.canWrite());
console.log("PASS Boss time boundaries, free priority, opt-in books, contribution limit, unknown replies, restart, disabled owners, invalid status and storage failure");
