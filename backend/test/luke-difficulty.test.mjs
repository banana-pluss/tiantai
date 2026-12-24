import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {lukeRaidService} from "../src/luke-raid.js";
import {roster} from "../src/luke-roster.js";

const user={id:"u",enabled:true};
async function fixture(reply={}){
  const members=["light","dark"].map((team,i)=>({
    id:team,userId:i+1,username:team,displayName:team,team,captain:true
  }));
  const old={id:"old",name:"旧队",rows:roster(members)};
  let db={users:{u:{members,presets:[old],history:[],attempts:[]}}},room;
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
  const config={ids:["light","dark"],roomName:"攻坚",password:"enter123",difficulty:"easy"};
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
