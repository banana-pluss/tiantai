import {test} from "node:test";
import assert from "node:assert/strict";
import {dungeonGroups} from "../frontend/src/dungeonGroups.ts";

test("reserve premium captains even when they are adjacent or selected last",()=>{
  const group=ids=>dungeonGroups(ids,3,id=>id.startsWith("v")).groups;
  const expected=[["v1","a","b"],["v2","c","d"]];
  assert.deepEqual(group(["a","b","c","d","v1","v2"]),expected);
  assert.deepEqual(group(["v1","v2","a","b","c","d"]),expected);
});
test("keep unmatched people selected unless other captains are explicitly allowed",()=>{
  const ids=["a","b","v","c","d","e"],premium=id=>id==="v";
  assert.deepEqual(dungeonGroups(ids,3,premium),{
    groups:[["v","a","b"]],rest:["c","d","e"],eligible:1,shortage:1});
  assert.deepEqual(dungeonGroups(ids,3,premium,true).groups,[["v","a","b"],["c","d","e"]]);
  assert.deepEqual(dungeonGroups(ids,4,()=>false).rest,ids);
});
test("team sizes 2–4 keep all members accounted for and maximize teams with a premium host",()=>{
  for(let n=0;n<=24;n++)for(let v=0;v<=n;v++)for(const size of [2,3,4])for(const allow of [true,false]){
    const ids=Array.from({length:n},(_,i)=>String(i)),vip=id=>Number(id)<v;
    const {groups,rest}=dungeonGroups(ids,size,vip,allow);
    const possible=Math.min(Math.ceil(n/size),Math.floor(n/2));
    assert.equal(groups.length,allow?possible:Math.min(v,possible));
    assert.equal(groups.filter(row=>vip(row[0])).length,Math.min(v,possible));
    assert.ok(groups.every(row=>row.length>=2&&row.length<=size));
    assert.deepEqual([...groups.flat(),...rest].sort(),ids.slice().sort());
  }
});
