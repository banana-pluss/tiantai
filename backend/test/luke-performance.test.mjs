import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {lukeRaidService} from "../src/luke-raid.js";

const user={id:"owner",enabled:true};
const member=(id,userId,team="")=>({id,userId,username:id,displayName:id,team,captain:!!team});
const settings={mode:"free",roomName:"测试",password:"test123"};
const eligible={reason:"",daily:{remaining:1},weekly:{remaining:3}};

async function fixture(t,{fetchEntry,socketFactory,now,extra=[]}){
  const free={members:[member("a",1,"light"),member("b",2,"dark"),...extra]};
  const state={members:[member("c",1,"light"),member("d",3,"dark")],free};
  const service=await lukeRaidService({
    users:{findById:()=>user},apiBase:"https://fixture.invalid",networkForOwner:()=>({}),
    storage:{globalDoc:()=>({readDocument:async()=>({users:{owner:state}}),writeDocument:async()=>{}})},
    fetchEntry,socketFactory,now
  }).init();
  t.after(()=>service.stopAll());
  return {
    view:id=>service.view(user,id),
    act:(action,body)=>service.operate(user,action,body),
    async refresh(mode,automatic=true){
      await service.operate(user,"refresh-entries",{mode,automatic});
      return service.waitEntries(user,mode);
    }
  };
}

test("Luke refresh scopes by tab, shares only role status and expires at 30 seconds or Shanghai midnight",async t=>{
  const calls=[];
  let time=Date.parse("2026-01-01T15:59:20Z");
  const f=await fixture(t,{now:()=>time,fetchEntry:async({member})=>{calls.push(member.id);return eligible;}});
  const first=await f.refresh("free");
  assert.deepEqual(calls,["a","b"]);
  assert.equal(first.members[0].id,"c");
  assert.equal(first.members[0].entry.daily.remaining,1);
  assert.equal(first.members[1].entry,null);
  await f.refresh("fixed");
  await f.refresh("free");
  assert.deepEqual(calls,["a","b","d"]);
  await f.refresh("free",false);
  assert.deepEqual(calls.splice(0),["a","b","d","a","b"]);
  time+=30000;
  await f.refresh("free");
  time+=10000;
  await f.refresh("free");
  assert.deepEqual(calls,["a","b","a","b"]);
});

test("Luke coalesces active reads, caps simultaneous requests, retries errors and checks again before creation",async t=>{
  const calls=[];
  let pending=0,peak=0,deny=false;
  const gate=Promise.withResolvers();
  const f=await fixture(t,{
    extra:Array.from({length:5},(_,i)=>member("extra"+i,i+4)),
    fetchEntry:async({member:m})=>{
      calls.push(m.id);
      peak=Math.max(peak,++pending);
      await gate.promise;
      pending--;
      if(m.id==="b"&&calls.filter(id=>id==="b").length===1)throw Error("timeout");
      return deny?{...eligible,reason:"今日次数已用尽"}:eligible;
    }
  });
  const p=Promise.all([f.refresh("free"),f.refresh("free"),f.refresh("fixed")]);
  assert.equal(f.view().refreshing,true);
  gate.resolve();
  await p;
  assert.equal(peak,4);
  assert.equal(calls.length,8);
  assert.equal(f.view().refreshing,false);
  await f.refresh("free");
  assert.deepEqual(calls.slice(8),["b"]);
  deny=true;
  await assert.rejects(f.act("open-room",settings),/已用尽/);
  assert.deepEqual(calls.slice(9),["a","b"]);
  assert.equal(f.view().run,null);
});

test("Luke failed concurrent authentication closes late sockets and never creates a room",async t=>{
  const sockets=[];
  let created=false;
  const f=await fixture(t,{
    fetchEntry:async()=>eligible,extra:[member("x",4),member("y",5)],
    socketFactory(){
      const s=new EventEmitter();
      sockets.push(s);
      s.connected=true;
      s.disconnect=()=>{s.connected=false;};
      s.on("game_create_room",()=>{created=true;});
      return s;
    }
  });
  await f.act("assign",{mode:"free",memberId:"x",team:"dark"});
  await f.act("assign",{mode:"free",memberId:"y",team:"light"});
  await f.act("open-room",settings);
  assert.equal(sockets.length,3);
  sockets[0].emit("authenticated",{success:false});
  await t.waitFor(()=>assert.equal(f.view().run.phase,"failed"));
  sockets[1].emit("authenticated",{success:true});
  sockets[2].emit("authenticated",{success:true});
  await t.waitFor(()=>assert.ok(sockets.every(s=>!s.connected)));
  assert.equal(sockets.length,3);
  assert.equal(created,false);
});
