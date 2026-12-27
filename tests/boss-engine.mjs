import assert from "node:assert/strict";
import {prepareBossEngine,prepareDungeonEngine,prepareTowerEngine} from "../backend/src/boss-engine.js";
// Opt-in online test. Downloads public static modules only. No game API, account or ticket.
const run=await prepareBossEngine();
const fighter={id:-1,user_id:-1,nickname:"fixture",level:1,max_hp:100,current_hp:100,hp:100,
 str:10,agi:10,spd:10,skills:[],weapons:[]};
const input={seed:12345,attacker:fighter,defender:{...fighter,max_hp:120},isPVE:true,maxRounds:5};
const first=await run(input),second=await run(input);
assert.equal(typeof first,"boolean");
assert.equal(second,first);
await assert.rejects(run({}),/不完整/);
console.log("PASS published module integrity, isolated worker calculation and repeatable result");
const tower=await prepareTowerEngine();
const actor={id:1,user_id:1,nickname:"fixture",level:10,max_hp:100,str_attr:10,agi_attr:10,spd_attr:10,skills:[],weapons:[]};
const towerInput={seed:1234,attacker:actor,defender:{...actor,id:-1,user_id:-1,max_hp:120},isPVE:true,maxRounds:30};
const outcome=await tower(towerInput);
assert.deepEqual(outcome,await tower(towerInput));
assert.equal(typeof outcome.atkWon,"boolean");
assert.ok(outcome.resultType&&Number.isFinite(outcome.atkRemainingHp)&&Number.isFinite(outcome.defRemainingHp));
console.log("PASS classic tower published calculator, repeatable result and both HP values");
const dungeon=await prepareDungeonEngine();
for(const size of [2,3,4]) {
  const teamFighters=Array.from({length:size},(_,i)=>({...fighter,id:i+1,user_id:i+1}));
  const result=await dungeon({battleToken:"fixture",clientBattle:{battleId:"test",nonce:"fixture"},
    seed:123,teamFighters,teamContexts:teamFighters.map(()=>({})),dungeonType:"bronze",difficulty:"normal",teamSize:size});
  assert.equal(result.bid,"test");
  const summary=JSON.parse(Buffer.from(result.p,"base64url"));
  assert(summary.floorSummaries.length>0);
  assert.equal(summary.battleStats.length,size);
}
console.log("PASS published team dungeon calculator and settlement module for 2/3/4 synthetic players");
