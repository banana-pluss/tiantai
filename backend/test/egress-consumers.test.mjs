import {test} from "node:test";
import assert from "node:assert/strict";
import {activityService} from "../src/activity.js";
import {gangBossService} from "../src/gang-boss.js";
import {DuelService} from "../src/duel-preheat.js";
import {PacerPool} from "../src/pacer.js";

const now=()=>Date.parse("2026-12-26T09:10:00+08:00");
const proxy={proxy:"socks5://127.0.0.1:23001"};
const ok=data=>({success:true,data});
function account(id,network={}){
  const state={};
  return {
    id,username:id,mode:"ready",
    logger:{info(){},warn(){},error(){}},
    store:{get:key=>state[key],update:fn=>fn(state),async flush(){}},
    api:{
      network,
      async get(path){
        if(path==="/qpet/social/gang/boss/status")return ok({
          todayTotalContrib:0,dailyContribLimit:200,challengeBookCount:0,
          bossList:[{id:1,level:1,unlocked:true,canChallenge:true,isFirstToday:true}]
        });
        return ok({season:{status:"registration"},myEntry:null,registration:{registered:false,eligible:true}});
      },
      async post(path){
        this.writes.push(path);
        return ok(path.endsWith("/prepare")?{battleToken:"demo"}:{won:true});
      },
      writes:[]
    }
  };
}

test("a Boss challenge consumes the shared exit budget but leaves another exit available for tournament entries",async()=>{
  const pacer=new PacerPool({readGapMs:0,maxWritesPerMinute:2,now});
  const boss=account("boss"),event=account("event");
  const accounts=[boss,event];
  const service=gangBossService(accounts,{},pacer,{timer:false,now,engine:async()=>async()=>true});
  const signup=activityService(accounts,{},{timer:false,now,pacer});
  await service.operate(boss,"run");
  assert.deepEqual(boss.api.writes,["/qpet/social/gang/boss/prepare","/qpet/social/gang/boss/settle"]);
  await signup.operate(event,"tournamentOn");
  await signup.tick();
  assert.equal(event.api.writes.length,0);
  event.api.network=proxy;
  await signup.tick();
  assert.equal(event.api.writes.length,2);
  assert.equal(pacer.forAccount(event).canWrite(),false);
  assert.equal(pacer.forAccount(boss).canWrite(),false);
});

for(const exhausted of [true,false])test("a Boss settlement rechecks the new exit after a route change, exhausted="+exhausted,async()=>{
  const pacer=new PacerPool({readGapMs:0,maxWritesPerMinute:2,now});
  const a=account("a");
  const original=pacer.forAccount(a);
  const changed=pacer.forAccount({network:proxy});
  if(exhausted){changed.takeWrite();changed.takeWrite();}
  const service=gangBossService([a],{},pacer,{timer:false,now,engine:async()=>async()=>{
    a.api.network=proxy;
    return true;
  }});
  if(exhausted)await assert.rejects(service.operate(a,"run"));
  else await service.operate(a,"run");
  assert.equal(a.api.writes.length,exhausted?1:2);
  assert.equal(service.view(a).needsReview,exhausted);
  assert.equal(original.writeStatus().remaining,1);
  assert.equal(changed.writeStatus().remaining,exhausted?0:1);
});

test("duel scheduling skips only the rate-limited exit, even with one worker",async()=>{
  const pacer=new PacerPool({readGapMs:0,now});
  const a=account("a"),b=account("b",proxy),accounts=[a,b];
  pacer.forAccount(a).noteRateLimit();
  const calls=[];
  const service=new DuelService({accounts,pacer,timer:false,now,config:{
    enabled:true,maxWorkers:1,collectCandidates:()=>accounts.map(({id})=>({accountId:id,enemyId:8}))
  }});
  service.daily={
    selfStatus:()=>({updatedAt:0}),
    needsEvaluation:(_id,_enemy,canPrepare)=>canPrepare,
    async evaluate(id){calls.push(id);},
    view:()=>({rows:[]})
  };
  await service.resume();
  await service.tick();
  await service.stop();
  assert.deepEqual(calls,["b"]);
  assert.match(service.view("a").summary,/限频/);
  assert.doesNotMatch(service.view("b").summary,/限频/);
});
