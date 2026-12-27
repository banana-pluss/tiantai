import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {mkdtemp,readFile,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setImmediate as turn} from "node:timers/promises";
import {lukeRaidService} from "../src/luke-raid.js";
import {roster,validateTeam} from "../src/luke-roster.js";

const user={id:"u",enabled:true};
async function fixture(reply={},beforeSave,{dataFile,lukeRecovery}={}){
  const members=["light","dark"].map((team,i)=>({
    id:team,userId:i+1,username:team,displayName:team,team,captain:true
  }));
  const old={id:"old",name:"旧队",rows:roster(members)};
  const free={members:members.map(m=>({...m,id:"free-"+m.id}))};
  let db={users:{u:{members,free,presets:[old],history:[],attempts:[]}}},room;
  const created=[],sockets=[],starts=[];
  const init=()=>lukeRaidService({
    dataFile,users:{findById:()=>user},storage:{lukeRecovery,globalDoc:()=>({
      readDocument:async()=>structuredClone(db),writeDocument:async value=>{
        beforeSave?.(value.users.u);
        db=structuredClone(value);
      }
    })},
    apiBase:"https://fixture.invalid",networkForOwner:()=>({}),fetchEntry:async()=>({reason:""}),
    socketFactory(){
      const s=new EventEmitter();
      sockets.push(s);
      s.connected=true;s.disconnect=()=>{s.connected=false;};
      queueMicrotask(()=>s.emit("authenticated",{success:true}));
      s.on("game_create_room",request=>{
        created.push(request);
        room={id:"R",gameType:"raid",raidVersion:"luke",lukeAntuenBonusEnabled:true,
          lukeDifficulty:request.raidDifficulty,...reply,players:[{id:1,isHost:true}],
          lukeTeams:{light:[{userId:1,isCaptain:true}],dark:[{userId:2,isCaptain:true}]}};
        s.emit("game_room_created",{room});
      });
      s.on("game_join_room",()=>{
        room.players.push({id:2,isReady:true});
        s.emit("game_room_joined",{room});
      });
      s.on("luke_assign_team",p=>{
        room.lukeTeams[p.team].push({userId:p.targetUserId});
        s.emit("game_room_updated",{room});
      });
      s.on("game_start",request=>{
        starts.push(request);
        s.emit("game_started",{roomId:"R",gameType:"raid"});
      });
      return s;
    }
  }).init();
  const service=await init();
  return {service,init,created,starts,sockets,db:()=>db,act:(action,params)=>service.operate(user,action,params)};
}

test("mixed light/dark reserves owned captains only and accepts guest assignments after confirmation",async t=>{
  const f=await fixture({hasPassword:true});
  t.after(()=>f.service.stopAll());
  const view=()=>f.service.view(user);
  const config={mode:"free",ids:["free-light","free-dark"],roomName:"攻坚",password:"enter123",difficulty:"easy"};
  await f.act("open-room",config);
  await t.waitFor(()=>assert.ok(view().party?.phase==="waiting"));
  const runId=view().run.id;
  const delta=f.service.view(user,runId);
  assert.equal(delta.roomOnly,true);
  assert.deepEqual(delta.party,view().party);
  assert.equal("members" in delta,false);
  assert.equal(f.service.view(user,"another-run").roomOnly,undefined);
  await f.act("cancel-room",{partyId:view().party.id});
  await t.waitFor(()=>assert.ok(!view().running));
  assert.equal(f.service.view(user,runId).roomOnly,undefined);
  assert.equal(f.db().users.u.attempts.length,0);
  await f.act("open-room",config);
  await t.waitFor(()=>assert.ok(view().party?.phase==="waiting"));
  f.sockets[2].emit("game_player_joined",{roomId:"R",player:{id:3,username:"客人",isReady:true}});
  const p=view().party;
  assert.equal(p.players.length,3);
  assert.equal(f.created[1].maxPlayers,8);
  assert.equal(f.created[1].roomPassword,config.password);
  assert.equal(f.created[1].raidDifficulty,"easy");
  assert.equal(f.starts.length,0);
  const body={partyId:p.id,confirm:true,rosterVersion:p.revision};
  await assert.rejects(f.act("begin-room",body),/分队/);
  await f.act("begin-room",{...body,teams:{3:"dark"}});
  await t.waitFor(()=>assert.ok(view().run.phase==="running"));
  assert.equal(f.starts.length,1);
  assert.equal(f.sockets.length,4);
  assert.equal(view().run.members[2].team,"dark");
  assert.equal(f.db().users.u.members.length,2);
  assert.ok(!JSON.stringify([f.db(),view()]).includes(config.password));
});

test("Luke presets restore difficulty, legacy teams default to hard, invalid modes never create rooms",async()=>{
  const f=await fixture();
  assert.equal(f.service.view(user).difficulty,"hard");
  for(const difficulty of ["normal",null,1,""]){
    await assert.rejects(f.act("save-team",{name:"A",difficulty}),/难度/);
    await assert.rejects(f.act("start",{difficulty}),/难度/);
  }
  const saved=await f.act("save-team",{name:"练习",difficulty:"easy"});
  const preset=saved.presets[1];
  assert.equal(preset.difficulty,"easy");
  assert.equal((await f.init()).view(user).difficulty,"easy");
  assert.equal((await f.act("load-team",{presetId:"old"})).difficulty,"hard");
  assert.equal((await f.act("load-team",{presetId:preset.id})).difficulty,"easy");
  const updated=await f.act("save-team",{presetId:preset.id,revision:preset.revision,name:"练习",difficulty:"hard"});
  assert.equal(updated.presets[1].difficulty,"hard");
  assert.equal(f.sockets.length,0);
});

test("Luke creates both modes with bonus enabled and logs actual difficulty for rewards",async()=>{
  for(const mode of ["easy","hard"]){
    const f=await fixture(mode==="easy"?{raidDifficulty:"easy",lukeDifficulty:undefined}:{});
    try{
      const view=await f.act("start",mode==="easy"?{difficulty:mode}:{});
      assert.equal(view.run.difficulty,mode);
      assert.equal(view.run.phase,"running");
      assert.equal(f.created[0].raidDifficulty,mode);
      assert.equal(f.created[0].lukeAntuenBonusEnabled,true);
      assert.ok(f.created[0].roomPassword);
      assert.equal(f.starts.length,1);
      await assert.rejects(f.act("load-team",{presetId:"old"}),/运行/);
      f.sockets[0].emit("raid_complete",{roomId:"R",playerResults:[]});
      for(let i=0;i<60&&!f.service.view(user).results.length;i++)await new Promise(resolve=>setTimeout(resolve,25));
      assert.equal(f.service.view(user).results[0]?.difficulty,mode);
    }finally{await f.service.stopAll();}
  }
});

test("Luke refuses missing, mismatched or conflicting difficulty and missing bonus",async()=>{
  for(const reply of [{lukeDifficulty:"hard"},{lukeDifficulty:null},{raidDifficulty:"hard"},{lukeAntuenBonusEnabled:false}]){
    const f=await fixture(reply);
    await assert.rejects(f.act("start",{difficulty:"easy"}),/难度|安图恩/);
    assert.equal(f.starts.length,0);
    assert.equal(f.service.view(user).run.phase,"paused");
    await f.service.stopAll();
  }
});

test("free and fixed presets persist independently and never retain a room password",async t=>{
  const f=await fixture({hasPassword:true,lukeAntuenBonusEnabled:false});
  t.after(()=>f.service.stopAll());
  const config={mode:"free",name:"旧队",roomName:"自由房",difficulty:"easy",useAntuen:false,password:"room-secret"};
  const saved=await f.act("save-team",config);
  assert.equal(saved.useAntuen,true);
  assert.equal(saved.presets.length,1);
  const preset=saved.free.presets[0];
  assert.deepEqual(preset.rows.map(m=>m.id),["free-light","free-dark"]);
  const restored=await f.init();
  const next=await restored.operate(user,"load-team",{mode:"free",presetId:preset.id});
  assert.equal(next.free.roomName,"自由房");
  assert.equal(next.free.useAntuen,false);
  assert.equal(next.free.difficulty,"easy");
  assert.equal(next.difficulty,"hard");
  await assert.rejects(f.act("assign",{mode:"free",memberId:"dark",team:"light"}),/没有/);
  await assert.rejects(f.act("remove",{memberId:"free-light"}),/不存在/);
  await assert.rejects(f.act("load-team",{presetId:preset.id}),/变化/);
  await f.act("open-room",{mode:"free",roomName:config.roomName,password:config.password,roster:preset.rows});
  const view=()=>f.service.view(user);
  await t.waitFor(()=>assert.equal(view().party?.phase,"waiting"));
  const p=view().party;
  assert.equal(p.useAntuen,false);
  assert.equal(f.created[0].lukeAntuenBonusEnabled,false);
  await f.act("begin-room",{partyId:p.id,rosterVersion:p.revision,confirm:true});
  await t.waitFor(()=>assert.equal(view().run.phase,"running"));
  assert.equal(view().run.useAntuen,false);
  assert.equal(view().run.mode,"free");
  assert.ok(!JSON.stringify([view(),f.db()]).includes(config.password));
});

test("fixed teams can opt out, mismatched or unconfirmed bonus settings never start",async t=>{
  for(const flag of [false,true,undefined]){
    const f=await fixture({lukeAntuenBonusEnabled:flag});
    t.after(()=>f.service.stopAll());
    await assert.rejects(f.act("save-team",{name:"异常",useAntuen:"false"}),/安图恩/);
    const saved=await f.act("save-team",{name:"保留次数",useAntuen:false});
    assert.equal((await f.act("load-team",{presetId:"old"})).useAntuen,true);
    await f.act("load-team",{presetId:saved.presets[1].id});
    if(flag===false)assert.equal((await f.act("start")).run.useAntuen,false);
    else await assert.rejects(f.act("start"),/安图恩/);
    assert.equal(f.created[0].lukeAntuenBonusEnabled,false);
    assert.equal(f.starts.length,flag===false?1:0);
  }
});

test("room limit includes the host, managed accounts and guests",async t=>{
  const f=await fixture({hasPassword:true});
  t.after(()=>f.service.stopAll());
  const rows=Array.from({length:9},(_,i)=>({id:String(i),team:i===0?"light":"dark",captain:i<2}));
  validateTeam(rows.slice(0,8));
  assert.throws(()=>validateTeam(rows),/8 人/);
  await assert.rejects(f.act("team-sizes",{light:4,dark:5}),/8 人/);
  await f.act("open-room",{mode:"free",roomName:"房间",password:"secret"});
  const view=()=>f.service.view(user);
  await t.waitFor(()=>assert.equal(view().party?.phase,"waiting"));
  for(let i=3;i<=9;i++)f.sockets[0].emit("game_player_joined",{roomId:"R",player:{id:i,isReady:true}});
  const p=view().party;
  await assert.rejects(f.act("begin-room",{partyId:p.id,confirm:true,rosterVersion:p.revision}),/8 人/);
  assert.equal(f.starts.length,0);
});

test("fixed raid leaves members before the host, cancels playback and preserves the attempt",async t=>{
  const f=await fixture();
  t.after(()=>f.service.stopAll());
  const initial=await f.act("start");
  const runId=initial.run.id, sent=[];
  assert.equal(initial.canLeave,true);
  await assert.rejects(f.act("leave-room",{}),/刷新/);
  await assert.rejects(f.act("leave-room",{runId:"previous"}),/变化/);
  let confirmMember;
  const gate=new Promise(resolve=>{confirmMember=resolve;});
  for(const s of f.sockets){
    s.on("game_leave_room",p=>{
      sent.push(p);
      assert.equal(s.connected,true);
      s.emit("game_left_room",{...p,roomId:"other-room"});
      gate.then(()=>s.emit("game_left_room",p));
    });
    s.on("luke_playback_done",()=>assert.fail("playback after leave"));
    s.emit("luke_room_battle_started",{roomId:"R",runId:"replay",completed:true,playbackMs:25});
  }
  const leaving=f.act("leave-room",{runId});
  await t.waitFor(()=>assert.equal(sent.length,1),{interval:2});
  await assert.rejects(f.act("leave-room",{runId}),/上一项/);
  await new Promise(resolve=>setTimeout(resolve,40));
  assert.equal(sent.length,1);
  confirmMember();
  const view=await leaving;
  assert.deepEqual(sent,[{roomId:"R",userId:2},{roomId:"R",userId:1}]);
  assert.equal(view.run.phase,"stopped");
  assert.equal(view.running,false);
  assert.equal(view.canLeave,false);
  assert.equal(view.results.length,0);
  assert.ok(f.sockets.every(s=>!s.connected));
  assert.equal(f.db().users.u.attempts[0].runId,runId);
  assert.equal((await f.init()).view(user).run.phase,"stopped");
  await assert.rejects(f.act("leave-room",{runId}),/刷新/);
});

test("paused mixed team exits only managed accounts, never the guest",async t=>{
  const f=await fixture({hasPassword:true});
  t.after(()=>f.service.stopAll());
  const view=()=>f.service.view(user);
  await f.act("open-room",{mode:"free",roomName:"自由房",password:"example"});
  await t.waitFor(()=>assert.equal(view().party?.phase,"waiting"));
  const runId=view().run.id;
  assert.equal(view().canLeave,false);
  f.sockets[0].emit("game_player_joined",{roomId:"R",player:{id:3,isReady:true}});
  const party=view().party;
  await f.act("begin-room",{partyId:party.id,rosterVersion:party.revision,confirm:true,teams:{3:"light"}});
  await t.waitFor(()=>assert.equal(view().run.phase,"running"));
  const paused=await f.act("stop",{runId});
  assert.equal(paused.canLeave,true);
  const sent=[];
  for(const s of f.sockets)s.on("game_leave_room",p=>{
    sent.push(p.userId);
    s.emit(p.userId===1?"game_room_disbanded":"game_left_room",p);
  });
  const result=await f.act("leave-room",{mode:"free",runId});
  assert.equal(result.run.phase,"stopped");
  assert.equal(result.party,undefined);
  assert.deepEqual(sent,[2,1]);
  assert.equal(result.free.members.length,2);
  assert.equal(f.db().users.u.attempts.length,1);
});

test("unconfirmed exits pause and retry only missing members, never resume the route",async t=>{
  const f=await fixture();
  t.after(()=>f.service.stopAll());
  const {run:{id:runId}}=await f.act("start");
  const sent=[];
  let refused=true;
  for(const s of f.sockets)s.on("game_leave_room",p=>{
    sent.push(p.userId);
    if(p.userId===2&&refused){
      s.emit("game_left_room",{roomId:"wrong",userId:2});
      s.emit("game_left_room",{roomId:"R",userId:1});
      s.emit("game_error",{roomId:"R",message:"busy"});
    }else s.emit("game_left_room",p);
  });
  const result=await f.act("leave-room",{runId});
  assert.equal(result.run.phase,"paused");
  assert.match(result.run.message,/退房未确认.*dark/);
  assert.equal(result.canResume,false);
  assert.equal(result.canLeave,true);
  await assert.rejects(f.act("resume",{runId}),/无法/);
  await assert.rejects(f.act("start"),/运行/);
  refused=false;
  const stopped=await f.act("leave-room",{runId});
  assert.equal(stopped.run.phase,"stopped");
  assert.deepEqual(sent,[2,1,2]);
});

test("missing socket acknowledgement is not a successful exit",async t=>{
  const f=await fixture();
  t.after(()=>f.service.stopAll());
  const {run:{id:runId}}=await f.act("start");
  f.sockets[1].on("game_leave_room",()=>{f.sockets[1].connected=false;f.sockets[1].emit("disconnect");});
  f.sockets[0].on("game_leave_room",p=>f.sockets[0].emit("game_left_room",p));
  const view=await f.act("leave-room",{runId});
  assert.equal(view.run.phase,"paused");
  assert.equal(view.canLeave,false);
  assert.match(view.run.message,/退房未确认/);
  assert.equal(f.db().users.u.attempts.length,1);
});

test("a settlement already received cannot be replaced by an exit",async t=>{
  const f=await fixture();
  t.after(()=>f.service.stopAll());
  const {run:{id:runId}}=await f.act("start");
  f.sockets[0].emit("raid_complete",{roomId:"R",playerResults:[]});
  await assert.rejects(f.act("leave-room",{runId}),/无法退出/);
  await t.waitFor(()=>assert.equal(f.service.view(user).run.phase,"complete"),{timeout:3000});
  assert.equal(f.service.view(user).results.length,1);
});

for(const mode of ["transient","review","offline","shutdown"]){
  test("Luke settlement survives a failed write without replay: "+mode,async t=>{
    let writes=0,offline=mode==="offline"||mode==="shutdown";
    const f=await fixture({},state=>{
      if(!state.results?.length)return;
      writes++;
      if(offline||writes<=(mode==="transient"?1:2))throw Error("storage unavailable");
    });
    t.after(()=>f.service.stopAll());
    const {run:{id:runId}}=await f.act("start");
    const final={roomId:"R",playerResults:[{userId:1,lukeEnergy:8,beansEarned:25}]};
    for(const s of f.sockets)s.emit("raid_complete",final);
    await t.waitFor(()=>assert.equal(f.service.view(user).results.length,1),{timeout:4000});
    const view=f.service.view(user,runId);
    assert.equal(view.results[0].id,runId);
    assert.equal(view.results[0].rows[0].beans,25);
    assert.equal(view.results[0].rows[0].energy,8);
    assert.ok(f.sockets.every(s=>!s.connected));
    assert.equal(writes,mode==="transient"?2:3);
    if(mode!=="transient"){
      assert.equal(view.run.phase,"paused");
      assert.equal(view.canResume,false);
      assert.equal(view.canLeave,false);
      assert.equal(f.service.summary(user).review,true);
      await assert.rejects(f.act("start"),/运行/);
      await assert.rejects(f.act("acknowledge-no-room",{runId}),/不能解除/);
      if(offline){
        assert.match(view.run.message,/内存/);
        assert.equal(f.db().users.u.run.phase,"running");
        await assert.rejects(f.act("acknowledge-ended",{runId}),/storage unavailable/);
        assert.equal(f.service.view(user).run.phase,"paused");
        assert.deepEqual(f.service.view(user).results,view.results);
        offline=false;
      }
      let service=f.service;
      if(mode!=="offline"){
        await f.service.stopAll();
        service=await f.init();
        t.after(()=>service.stopAll());
        assert.equal(service.view(user).run.phase,"paused");
        assert.doesNotMatch(service.view(user).run.message,/内存/);
        assert.deepEqual(service.view(user).results,view.results);
      }
      const saved=await service.operate(user,"acknowledge-ended",{runId});
      assert.equal(saved.running,false);
      assert.equal(saved.run.phase,"complete");
      assert.equal(saved.results.length,1);
      assert.equal(service.summary(user).review,false);
    }
    const state=f.db().users.u;
    assert.equal(state.run.phase,"complete");
    assert.equal(state.run.pendingSettlement,undefined);
    assert.deepEqual(state.results,view.results);
    assert.deepEqual(state.attempts.map(a=>a.runId),[runId]);
    assert.equal(f.starts.length,1);
    assert.equal(f.created.length,1);
    assert.equal(f.sockets.length,2);
  });
}

test("Luke shutdown saves a confirmed result exactly once during the teammate reward delay",async t=>{
  let writes=0;
  const f=await fixture({},state=>{if(state.results)writes++;});
  const {run:{id:runId}}=await f.act("start");
  await f.act("stop",{runId});
  t.mock.timers.enable({apis:["setTimeout"]});
  f.sockets[0].emit("raid_complete",{roomId:"R",playerResults:[{userId:1,lukeEnergy:3}]});
  f.sockets[1].emit("raid_complete",{roomId:"R",playerResults:[{userId:2,beansEarned:15}]});
  await assert.rejects(f.act("acknowledge-ended",{runId}),/已收到官网结算/);
  await f.service.stopAll();
  await f.service.stopAll();
  t.mock.timers.tick(3000);
  await turn();
  assert.equal(writes,1);
  const restored=await f.init();
  t.after(()=>restored.stopAll());
  const view=restored.view(user);
  assert.equal(view.run.phase,"complete");
  assert.equal(view.results[0].id,runId);
  assert.equal(view.results[0].rows[0].energy,3);
  assert.equal(view.results[0].rows[1].beans,15);
  assert.equal(f.starts.length,1);
  assert.equal(f.db().users.u.attempts.length,1);
});

test("Luke shutdown never fabricates a missing result",async t=>{
  const f=await fixture();
  await f.act("start");
  f.sockets[0].emit("raid_complete",{roomId:"different",playerResults:[]});
  await f.service.stopAll();
  const restored=await f.init();
  t.after(()=>restored.stopAll());
  const view=restored.view(user);
  assert.equal(view.run.phase,"paused");
  assert.equal(view.results.length,0);
  assert.equal(f.starts.length,1);
});

test("pending Luke result retries only document storage until it recovers",async t=>{
  let writes=0;
  const f=await fixture({},state=>{
    if(state.results && ++writes<5)throw Error("offline");
  });
  t.after(()=>f.service.stopAll());
  const {run:{id:runId}}=await f.act("start");
  t.mock.timers.enable({apis:["setTimeout"]});
  f.sockets[0].emit("raid_complete",{roomId:"R",playerResults:[{userId:2,beansEarned:20}]});
  t.mock.timers.tick(1000);
  await turn();
  assert.equal(writes,3);
  assert.match(f.service.view(user).run.message,/自动重试/);
  t.mock.timers.tick(5000);
  await turn();
  assert.equal(writes,4);
  assert.equal(f.db().users.u.run.phase,"running");
  t.mock.timers.tick(10000);
  await turn();
  assert.equal(writes,5);
  assert.equal(f.db().users.u.results[0].rows[1].beans,20);
  assert.equal(f.db().users.u.run.phase,"paused");
  t.mock.timers.tick(120000);
  await turn();
  assert.equal(writes,5);
  const saved=await f.act("acknowledge-ended",{runId});
  assert.equal(saved.run.phase,"complete");
  assert.equal(f.starts.length,1);
});

test("Luke restores settlement after a full outage and ignores a stale copy once confirmed",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"luke-settlement-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const dataFile=join(dir,"luke-raid.json");
  let offline=true,record;
  // Simulate a dataset-specific codec without persisting real account details.
  const lukeRecovery={
    dataset:"fixture",
    encode(value){record=structuredClone(value);return "opaque";},
    decode(raw){assert.equal(raw,"opaque");return structuredClone(record);}
  };
  const f=await fixture({},state=>{
    if(offline && state.results)throw Error("offline");
  },{dataFile,lukeRecovery});
  const {run:{id:runId}}=await f.act("start");
  f.sockets[0].emit("raid_complete",{roomId:"R",playerResults:[{userId:1,beansEarned:14}]});
  await t.waitFor(()=>assert.match(f.service.view(user).run.message,/本地结算副本/),{timeout:3000});
  await f.service.stopAll();
  const file=dataFile+".pending-fixture";
  const raw=await readFile(file,"utf8");
  assert.equal(JSON.parse(raw),"opaque");
  assert.doesNotMatch(JSON.stringify(record),/light|dark|userId|username|token|password|roomName/);
  assert.equal(f.db().users.u.run.phase,"running");
  const restored=await f.init();
  t.after(()=>restored.stopAll());
  const view=restored.view(user);
  assert.equal(view.run.phase,"paused");
  assert.equal(view.results[0].id,runId);
  assert.equal(view.results[0].rows[0].beans,14);
  assert.equal(view.results[0].rows[0].name,"light");
  await assert.rejects(restored.operate(user,"start"),/运行/);
  await assert.rejects(restored.operate(user,"acknowledge-no-room",{runId}),/不能解除/);
  offline=false;
  await restored.operate(user,"acknowledge-ended",{runId});
  await restored.stopAll();
  await assert.rejects(readFile(file),{code:"ENOENT"});
  await writeFile(file,raw);
  const after=await f.init();
  t.after(()=>after.stopAll());
  assert.equal(after.view(user).run.phase,"complete");
  assert.equal(after.view(user).results.length,1);
  assert.equal(f.starts.length,1);
  assert.equal(f.created.length,1);
});

test("silent host times out and keeps the attempt pending for review",async t=>{
  const f=await fixture();
  t.after(()=>f.service.stopAll());
  const {run:{id:runId}}=await f.act("start");
  f.sockets[1].on("game_leave_room",p=>f.sockets[1].emit("game_left_room",p));
  const view=await f.act("leave-room",{runId});
  assert.equal(view.run.phase,"paused");
  assert.match(view.run.message,/退房未确认.*light/);
  assert.equal(view.canLeave,true);
  assert.equal(view.canResume,false);
  assert.equal(f.db().users.u.attempts.length,1);
});
