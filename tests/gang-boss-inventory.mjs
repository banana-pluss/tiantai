import assert from 'node:assert/strict';
import {gangBossService} from '../backend/src/gang-boss.js';

let clock=Date.parse('2026-12-22T12:00:00+08:00');
let state={},calls=[],inventoryCalls=0,bag=52,credit=0,contribution=60,free=false,fail='',storageFail=false,cross=false;
const store={get:k=>state[k],update:fn=>fn(state),flush:async()=>{if(storageFail)throw Error('disk');}};
const account={id:'a',name:'fixture',username:'game',enabled:true,mode:'ready',store,logger:{info(){},warn(){}},api:{
 get:async path=>{
  if(path==='/qpet/inventory'){
   inventoryCalls++;
   return {success:true,data:{items:[{item_type:'consumable',item_id:'challenge_book',quantity:bag},
    {item_type:'consumable',item_id:'other',quantity:100}]}};
  }
  return {success:true,data:{todayTotalContrib:contribution,dailyContribLimit:150,challengeBookCount:credit,
   bossList:[{id:'yuan',name:'源大侠',level:80,unlocked:true,canChallenge:free||credit>0,isFirstToday:free}]}};
 },
 post:async(path,body)=>{
  calls.push({path,body});
  if(path==='/qpet/inventory/use'){
   assert.equal(body.quantity,1);assert.equal(body.itemType,'consumable');assert.equal(body.itemId,'challenge_book');
   assert.match(body.clientRequestId,/^tiantai-gang-book:/);
   assert.equal(state.gangBoss.pending.requestId,body.clientRequestId);
   bag--;if(fail!=='no-credit')credit++;
   if(cross)clock=Date.parse('2026-12-22T22:00:00+08:00');
   if(fail==='lost')throw Error('lost response');
   return {success:true};
  }
  if(path.endsWith('/prepare'))return {success:true,data:{battleToken:'test',seed:1,attacker:{},defender:{}}};
  credit=Math.max(0,credit-1);
  return {success:true,data:{won:true,bossName:'源大侠',rewards:{contribution:10}}};
 }
}};
const pacer={readGapMs:0,paced:(_,fn)=>fn(),canWrite:()=>true,takeWrite(){},noteRateLimit(){}};
let service;
function create(){service=gangBossService([account],{findById(){}},pacer,{timer:false,now:()=>clock,engine:async()=>async()=>true});}
async function config(useBooks=true){await service.operate(account,'configure',{enabled:true,useBooks});}
create();
try{
 await config();
 await service.operate(account,'refresh');
 assert.equal(service.view(account).inventoryBooks,52);assert.equal(calls.length,0);
 await service.operate(account,'run');
 assert.equal(calls.length,1);assert.equal(credit,1);assert.equal(bag,51);
 assert.equal(service.view(account).books,1);assert.equal(service.view(account).inventoryBooks,51);
 assert.equal(service.view(account).needsReview,false);
 calls=[];await service.operate(account,'run');
 assert.equal(calls.length,2);assert(calls[0].path.endsWith('/prepare'));assert.equal(bag,51);
 calls=[];credit=56;contribution=150;
 await service.operate(account,'run');assert.equal(calls.length,0);assert.equal(bag,51); // Screenshot 150 / 150.
 credit=0;contribution=60;await config(false);
 await service.operate(account,'run');assert.equal(calls.length,0);
 await config();free=true;
 await service.operate(account,'run');assert.equal(calls.length,2);assert.equal(bag,51); // Free attempt first.
 free=false;calls=[];
 clock=Date.parse('2026-12-22T21:59:00+08:00');
 await service.operate(account,'run');assert.equal(calls.length,0);
 clock=Date.parse('2026-12-22T22:00:00+08:00');
 await assert.rejects(service.operate(account,'run'),/22:00/);assert.equal(calls.length,0);
 clock=Date.parse('2026-12-22T12:00:00+08:00');
 bag=0;await service.operate(account,'run');assert.equal(calls.length,0);
 bag=52;storageFail=true;await assert.rejects(service.operate(account,'run'));assert.equal(calls.length,0);storageFail=false;
 fail='lost';await assert.rejects(service.operate(account,'run'),/挑战书使用结果待核对/);
 assert.equal(calls.length,1);assert(service.view(account).needsReview);
 await service.stop();create();calls=[];await service.tick();assert.equal(calls.length,0);
 await service.operate(account,'resolve',{confirm:true});
 fail='no-credit';credit=0;await assert.rejects(service.operate(account,'run'),/待核对/);
 assert.equal(calls.length,1);calls=[];await service.tick();assert.equal(calls.length,0);
 await service.operate(account,'resolve',{confirm:true});
 fail='';cross=true;credit=0;await service.operate(account,'run');
 assert.equal(calls.length,1);assert.equal(service.view(account).needsReview,false);
 calls=[];await service.tick();assert.equal(calls.length,0); // Successfully used book remains available overnight.
 console.log('PASS inventory 52 to 51, credit 0 to 1, later challenge, contribution cap, free priority, opt-in, night stop, empty bag, persistence failure and uncertain-use restart');
}finally{await service.stop();}
