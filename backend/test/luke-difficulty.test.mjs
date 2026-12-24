import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {lukeRaidService} from "../src/luke-raid.js";
import {roster,validateTeam} from "../src/luke-roster.js";

const user={id:"u",enabled:true};
async function fixture(reply={}){
  const members=["light","dark"].map((team,i)=>({
    id:team,userId:i+1,username:team,displayName:team,team,captain:true
  }));
  const old={id:"old",name:"旧队",rows:roster(members)};
  const free={members:members.map(m=>({...m,id:"free-"+m.id}))};
  let db={users:{u:{members,free,presets:[old],history:[],attempts:[]}}},room;
  const created=[],sockets=[],starts=[];
  const init=()=>lukeRaidService({
    users:{findById:()=>user},storage:{globalDoc:()=>({
      readDocument:async()=>structuredClone(db),writeDocument:async value=>{db=structuredClone(value);}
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
  await f.act("cancel-room",{partyId:view().party.id});
  await t.waitFor(()=>assert.ok(!view().running));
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
