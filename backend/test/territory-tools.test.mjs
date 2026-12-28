import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ApiClient } from "../src/api-client.js";
import { Notifier } from "../src/notifier.js";
import { backupTasks } from "../src/task-backup.js";
import { observeLand, landStats, appendReport, reportsForDay } from "../src/territory-history.js";
import { statusDelta } from "../src/dashboard.js";

const midnight=Date.parse("2026-12-26T00:00:00+08:00");
const plots=[{mapName:"云端",slotName:"商店",perHour:120},{mapName:"海岸",slotName:"码头",perHour:60}];
test("integrate only confirmed occupation across midnight, missing rates, pauses and loss",()=>{
  const observe=(old,offset,items=plots)=>observeLand(old,{checkedAt:midnight+offset,plots:items});
  const start=observe(null,-30000).next;
  assert.equal(observe(start,-30000),null);
  assert.equal(observeLand(start,null),null);
  const first=observe(start,20000).next;
  assert.equal(first.earned,1);
  assert.equal(first.heldMs,20000);
  const later=observe(first,121000).next;
  assert.equal(later.earned,1);
  const partial=observe(later,151000,[{...plots[0],perHour:null}]);
  assert.deepEqual(partial.lost,["海岸 · 码头"]);
  assert.equal(partial.next.earned,2);
  const end=observe(partial.next,181000,[plots[0]]).next;
  assert.equal(end.partial,true);
  assert.equal(end.heldMs,80000);
  assert.equal(landStats({land:end},"2026-12-27").earned,0);
  const lost=observe(end,201000,[]);
  assert.equal(lost.next.lastLoss.at,midnight+201000);
  assert.equal(observe(lost.next,221000,[]),null,"a repeated empty observation creates no write or loss event");
  const labelled=observeLand(null,{checkedAt:midnight,plots,keys:["1","2"]});
  const changed=observeLand(labelled.next,{checkedAt:midnight+20000,plots:[{...plots[0],slotName:"新名字"},plots[1]],keys:["1","2"]});
  assert.deepEqual(changed.lost,[]);
});

test("history keeps separate same-plot events and respects Beijing dates and size bounds",()=>{
  const state={results:[{at:midnight-1000,key:"same",steps:[{}]}]};
  for(const i of [0,1])appendReport(state,{at:midnight+i,key:"same",status:"报名",steps:[{}]});
  assert.equal(reportsForDay(state,"2026-12-25",midnight).length,1);
  const rows=reportsForDay(state,"2026-12-26",midnight+10);
  assert.equal(rows.length,2);
  assert.equal(rows[0].steps,undefined);
  assert.deepEqual(reportsForDay({history:[...rows].reverse()},"2026-12-26",midnight+10).map(r=>r.at),[midnight+1,midnight]);
  assert.notEqual(rows[0].key,rows[1].key);
  assert.deepEqual(reportsForDay(state,"bad",midnight),[]);
  appendReport(state,{at:midnight+30*86400000,key:"new"});
  assert.equal(state.history.length,1);
  state.history=Array(1500).fill(state.history[0]);
  appendReport(state,{at:midnight+30*86400000,key:"latest"});
  assert.equal(state.history.length,1500);
});

test("DingTalk loss reminders require both switches and do not suppress farm notifications",async t=>{
  const sent=[];
  t.mock.method(globalThis,"fetch",async (_,opts)=>{
    sent.push(JSON.parse(opts.body).text.content);
    return {ok:true,json:async()=>({errcode:0})};
  });
  const notifier=new Notifier({config:{enabled:true},secrets:{webhook:"https://oapi.dingtalk.com/robot/send?access_token=localtestonly"},logger:{info(){},warn(){}}});
  await notifier.landLoss("云端");
  notifier.applyConfig({config:{enabled:false,landLoss:true}});
  await notifier.landLoss("云端");
  assert.equal(sent.length,0);
  notifier.applyConfig({config:{enabled:true,landLoss:true}});
  await notifier.landLoss("商店");
  await notifier.failure(Error("模拟异常"));
  assert.equal(sent.length,2);
  assert.match(sent[0],/商店/);
});

test("rolling configuration backup in both adapters omits credentials and preserves unrelated files",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"tt-backup-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const account={id:"test",username:"private",farmControl:{get:()=>({enabled:true,crops:["private"]})},
    territoryControl:{get:()=>({maps:[{slug:"a",selected:true},{slug:"b"}],smartOrder:true})},
    notificationControl:{get:()=>({enabled:true,profiles:["private"],webhook:"private"})}};
  let db=[];
  const storage={globalDoc:key=>{
    assert.equal(key,"taskBackups");
    return {readDocument:async()=>db,writeDocument:async value=>{db=JSON.parse(JSON.stringify(value))}};
  }};
  const options={baseDir:dir,accounts:[account],duel:{getControl:()=>({enabled:true})}};
  const folder=path.join(dir,"task-backups");
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder,"keep.txt"),"ok");
  for(let day=0;day<9;day++){
    const now=midnight+86400000*day;
    await backupTasks(options,now);
    await backupTasks({...options,storage},now);
  }
  assert.equal(db.length,7);
  assert.equal((await fs.readdir(folder)).length,8);
  assert.equal(await fs.readFile(path.join(folder,"keep.txt"),"utf8"),"ok");
  for(const copy of db) {
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(folder,copy.day+".json"),"utf8")),copy);
    assert.equal(JSON.stringify(copy).includes("private"),false);
    assert.deepEqual(copy.accounts[0].territory.slugs,["a"]);
  }
});

test("unchanged sections are omitted and a changed account cannot reuse another payload",()=>{
  const make=(name)=>({duel:{rows:[{enemyId:"1"}]},accounts:[{name}]});
  const first=statusDelta(make("a"),new URLSearchParams());
  const params=new URLSearchParams({duelTag:first.tags.duel,accountsTag:first.tags.accounts});
  const same=statusDelta(make("a"),params);
  assert.equal(same.accounts,undefined);
  assert.equal(same.duel,undefined);
  const changed=statusDelta(make("b"),params);
  assert.equal(changed.accounts[0].name,"b");
});

test("request counters cover each attempt, throttling and daily rollover",async t=>{
  let calls=0;
  const server=createServer((req,res)=>{res.writeHead([429,503,200][calls++]);res.end("{}")});
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  const api=new ApiClient({apiBase:"http://127.0.0.1:"+server.address().port,signer:{signHeaders:async()=>({})},logger:{warn(){}}});
  const options={prebuiltHeaders:{},timestamp:0};
  await assert.rejects(api.get("/test",{},options));
  await assert.rejects(api.get("/test",{},options));
  await api.get("/test",{},options);
  const metrics=api.getMetrics();
  assert.deepEqual([metrics.requests,metrics.failed,metrics.limited,metrics.lastIssue],[3,2,1,""]);
  metrics.day="2001-01-01";
  assert.equal(api.getMetrics().requests,0);
});

test("worker reuses the module while isolating battle inputs and seeds",async t=>{
  const entry="data:text/javascript,"+encodeURIComponent("export function u(){let i=0;return {executeBattle:({seed,reverse})=>({atkWon:!!((seed%2)^reverse),resultType:++i<=10?'draw':'win'})}}");
  const worker=new Worker(new URL("../src/duel-engine.js",import.meta.url),{workerData:{duel:true,entry}});
  t.after(()=>worker.terminate());
  for(const reverse of [0,1,0]){
    worker.postMessage({input:{reverse},seed:123,trials:1000});
    const [reply]=await once(worker,"message");
    assert.deepEqual(reply,{ok:true,wins:495,draws:10,trials:1000});
  }
});
