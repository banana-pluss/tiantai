import {test} from 'node:test';
import assert from 'node:assert/strict';
import {furnaceTotals} from '../frontend/src/furnaceTotals.ts';
import {auctionBook} from '../backend/src/furnace-auction.js';

test('same name dividends follow the participant, including reordered teams and guest slots',async()=>{
  const members=[1,2,3].map(userId=>({userId,name:'same'}));
  const history=[];
  for(const [index,rows] of [members,[members[1],members[0],members[2]]].entries()){
    const run={id:'run'+index,ids:rows.slice(0,2).map(m=>'player'+m.userId),names:rows.map(m=>m.name),lots:[],rewards:[]};
    const book=auctionBook({members:rows,now:Date.now,save:async lots=>{run.lots=lots;},send:assert.fail});
    await book.record('finished',{closedLots:[{lot:{lotId:'item'},settlement:{
      sold:true,winnerId:4,amount:12,dividends:index?{1:2,2:3,3:4}:members.map(m=>({userId:m.userId,amount:m.userId+1}))
    }}]});
    history.push(run);
  }
  const {rows,unassigned}=furnaceTotals(history);
  assert.equal(unassigned,0);
  assert.deepEqual(rows.map(r=>[r.id,r.income]),[['player1',4],['player2',6],[undefined,4],[undefined,4]]);
});

test('historical ambiguous dividends remain unassigned, unique names still work',()=>{
  const totals=furnaceTotals([{id:'run',names:['a','b','a'],ids:['1','2','3'],rewards:[],lots:[
    {dividends:[{name:'a',amount:2},{name:'b',amount:4},{name:'a',amount:3}]}
  ]}]);
  assert.deepEqual(totals.rows.map(r=>[r.id,r.income]),[['2',4]]);
  assert.equal(totals.unassigned,5);
});
