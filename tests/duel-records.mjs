import {test} from "node:test";
import assert from "node:assert/strict";
import {filterByWinRate} from "../backend/src/duel-preheat.js";
import {duelCategory,matchDuels,matchReports,rankDuels,reportGroup} from "../frontend/src/territoryRecords.ts";

test("searches IDs, nicknames and every known location without dropping unlabelled rows",()=>{
  const rows=[{enemyId:"001",nickname:"Cloud",locations:["东 · 树屋","西 · 码头"]},{enemyId:"123"}];
  assert.equal(matchDuels(rows," "),rows);
  for(const term of ["云","cloud"," 码头","001","东"])assert.deepEqual(matchDuels(rows,term),term==="云"?[]:[rows[0]]);
  assert.deepEqual(matchDuels(rows,"23"),[rows[1]]);
});

const ready=(wins)=>({state:"ready",rate:wins/1000});
test("the panel's pass label matches the saved threshold used for territory actions",()=>{
  for(const min of [0,0.1,57.9,58,60.5,99.9,100]){
    const cfg={duelFilterEnabled:true,duelMinRate:min};
    const rows=Array.from({length:1001},(_,i)=>ready(i));
    assert.deepEqual(rows.filter(r=>duelCategory(r,min)==="pass"),filterByWinRate(rows,cfg,r=>r.rate));
  }
  assert.equal(duelCategory(ready(0),null),"ready");
  for(const state of ["failed","pending","fetching"])assert.notEqual(duelCategory({state,rate:1},0),"pass");
  for(const rate of [undefined,NaN,Infinity,2])assert.equal(duelCategory({state:"ready",rate},0),"failed");
});

test("sorts ready opponents in both directions, preserves ties and does not mutate the response",()=>{
  const zero=ready(0),a=ready(790),b=ready(790),p={state:"pending"},f={state:"failed",snapshotAt:10};
  const source=[p,zero,a,f,b];
  assert.deepEqual(rankDuels(source,"desc"),[a,b,zero,p,f]);
  assert.deepEqual(rankDuels(source,"asc"),[zero,a,b,p,f]);
  assert.equal(rankDuels(source,"time")[0],f);
  assert.deepEqual(source,[p,zero,a,f,b]);
});

test("report search respects the selected map, pending status and neutral outcomes",()=>{
  const rows=[
    {slotName:"市集",mapName:"云端之城",final:true,tone:"neutral",status:"未进入前十，无消耗"},
    {slotName:"市集",mapName:"开心小镇",final:false,tone:"neutral",status:"报名成功"},
    {slotName:"钟楼",mapName:"开心小镇",final:true,tone:"warning",detail:"体力不足"},
  ];
  assert.deepEqual(rows.map(reportGroup),["neutral","pending","warning"]);
  assert.deepEqual(matchReports(rows,"开心小镇"," 市集 "),[rows[1]]);
  assert.deepEqual(matchReports(rows,"","无消耗"),[rows[0]]);
  assert.deepEqual(matchReports(rows,"","体力"),[rows[2]]);
  assert.deepEqual(matchReports(rows,"云端之城","体力"),[]);
});

test("newest simulations and report events come first before pagination, old stats cannot pass",()=>{
  const latest={...ready(300),simulatedAt:90,snapshotAt:10};
  const old={...ready(900),stale:true,simulatedAt:60,snapshotAt:50};
  const failed={state:"failed",attemptedAt:70};
  assert.equal(duelCategory(old,50),"stale");
  assert.deepEqual(rankDuels([old,failed,latest]),[latest,failed,old]);
  const reports=[{at:10},{at:90},{at:80}];
  assert.deepEqual(matchReports(reports,"","").map(r=>r.at),[90,80,10]);
  assert.deepEqual(reports.map(r=>r.at),[10,90,80]);
});
