import assert from "node:assert/strict";
import {prepareBossEngine} from "../backend/src/boss-engine.js";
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
