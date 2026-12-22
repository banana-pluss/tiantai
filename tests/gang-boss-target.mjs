import assert from 'node:assert/strict';
import {gangBossService,highestUnlockedBoss} from '../backend/src/gang-boss.js';

const bosses=()=>[
 {id:'ma',name:'马大帅',level:90,unlocked:false,canChallenge:false,isFirstToday:true},
 {id:'yuan',name:'源大侠',level:80,unlocked:true,canChallenge:true,isFirstToday:false},
 {id:'evil',name:'邪神畅哥',level:105,unlocked:false,canChallenge:false,isFirstToday:true},
 {id:'moon',name:'月璇姐姐',level:70,unlocked:true,canChallenge:true,isFirstToday:false},
 {id:'jiang',name:'乐斗姜公',level:60,unlocked:true,canChallenge:true,isFirstToday:false}
];
let game={todayTotalContrib:5,dailyContribLimit:200,challengeBookCount:73,bossList:bosses()};
let state={},requests=[];
const store={get:key=>state[key],update:fn=>fn(state),flush:async()=>{}};
const account={id:'a',name:'fixture',username:'game',mode:'ready',enabled:true,store,
 logger:{warn(){},info(){}},api:{
  get:async path=>({success:true,data:path==='/qpet/inventory'?{items:[]}:structuredClone(game)}),
  post:async(path,body)=>{
   requests.push({path,body});
   return path.endsWith('/prepare')?{success:true,data:{battleToken:'test',seed:1,attacker:{},defender:{}}}:
    {success:true,data:{won:true,bossName:'fixture',rewards:{contribution:10}}};
  }
 }};
const pacer={readGapMs:0,paced:(_,fn)=>fn(),canWrite:()=>true,takeWrite(){},noteRateLimit(){}};
const service=gangBossService([account],{findById(){}},pacer,{
 timer:false,now:()=>Date.parse('2026-12-21T12:00:00+08:00'),engine:async()=>async()=>true
});
async function run(expected){
 requests=[];
 await service.operate(account,'run');
 const prepare=requests.filter(r=>r.path.endsWith('/prepare'));
 assert.deepEqual(prepare.map(r=>r.body.bossId),expected?[expected]:[]);
}
try {
 await service.operate(account,'configure',{enabled:true,useBooks:true});
 await run('yuan');
 assert.deepEqual(service.view(account).bookTarget,{id:'yuan',name:'源大侠',level:80});
 game.bossList.reverse();await run('yuan'); // Source order does not pick the lower Boss.
 game.bossList.find(b=>b.id==='ma').unlocked=true;
 game.bossList.find(b=>b.id==='ma').canChallenge=true;
 game.bossList.find(b=>b.id==='ma').isFirstToday=false;
 await run('ma');
 assert.equal(service.view(account).bookTarget.name,'马大帅');
 game.bossList.find(b=>b.id==='ma').canChallenge=false;
 await run(null); // Highest unlocked Boss unavailable. No lower Boss may spend books.
 assert.match(service.view(account).message,/马大帅.*不可挑战/);
 game.bossList.find(b=>b.id==='moon').isFirstToday=true;
 await run('moon'); // A lower Boss's free attempt is still used first.
 game.bossList.find(b=>b.id==='moon').isFirstToday=false;
 game.bossList.find(b=>b.id==='ma').canChallenge=true;
 game.bossList.find(b=>b.id==='jiang').isFirstToday=true;
 await run('jiang');
 game.bossList.find(b=>b.id==='jiang').isFirstToday=false;
 await service.operate(account,'configure',{enabled:true,useBooks:false});
 await run(null);
 await service.operate(account,'configure',{enabled:true,useBooks:true});
 game.challengeBookCount=0;await run(null);
 game.challengeBookCount=73;game.todayTotalContrib=200;await run(null);
 game.todayTotalContrib=5;
 game.bossList.find(b=>b.id==='evil').unlocked=true;
 game.bossList.find(b=>b.id==='evil').canChallenge=true;
 game.bossList.find(b=>b.id==='evil').isFirstToday=false;
 await run('evil');
 delete game.bossList.find(b=>b.id==='evil').level;
 await run(null); // Unknown unlocked level must not cause an unintended ticket choice.
 assert.match(service.view(account).message,/等级数据不完整/);
 assert.equal(highestUnlockedBoss([]),null);
 game.bossList=bosses();
 for(let i=0;i<game.bossList.length;i++){
  game.bossList.push(game.bossList.shift());
  assert.equal(highestUnlockedBoss(game.bossList).id,'yuan');
 }
 console.log('PASS all free attempts first, highest unlocked ticket target, unordered lists, level-7 unlock, unavailable highest, later unlocks, books off/exhausted and contribution cap');
} finally {await service.stop();}
