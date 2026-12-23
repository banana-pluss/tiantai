import {test} from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {quota,dungeonService} from "../backend/src/dungeon.js";
import {runDungeon} from "../backend/src/dungeon-room.js";
import {connectLobby} from "../backend/src/game-lobby.js";

const dungeon=(remaining,key="gold",extra={})=>({data:{dungeons:[{key,unlocked:true,dailyRemaining:remaining,staminaCost:5,...extra}]}});
const team={name:"测试",type:"gold",difficulty:"brave",enabled:true,time:"09:00",members:["game:a","game:b"]};
test("daily limits and ticket cost",()=>{
  const key="abyss_epic_dungeon";
  assert.equal(quota(dungeon(4,key,{ticketCost:20,ticketCount:45}),key).remaining,2);
  assert.equal(quota(dungeon(0,key,{unlimitedChallenges:true,ticketCost:20,ticketCount:45}),key).remaining,2);
  assert.equal(quota(dungeon(1,key,{ticketCost:20,ticketCount:45}),key).remaining,1);
  assert.throws(()=>quota(dungeon(3,key),key),/票/);
  assert.throws(()=>quota(dungeon(3,"gold",{unlocked:false}),"gold"),/未解锁/);
  assert.throws(()=>quota(dungeon(null),"gold"),/剩余/);
});

async function fixture(){
  let time=Date.parse("2026-12-23T08:59:00+08:00"),db={},left=2,runs=0,fail=false,stale=false;
  const u={id:"a",enabled:true};
  const accounts=["a","b","c","d"].map((id,i)=>({id,name:id,username:id,owner:"a",mode:"ready",enabled:true,
    signer:{token:"test-secret"},api:{network:{},get:async path=>path==="/user/profile"?{data:{id:i+1}}:dungeon(left+i)}}));
  const config={timer:false,now:()=>time,users:{findById:()=>u},networkForOwner:()=>({}),available:user=>user===u?accounts:[],
    storage:{globalDoc:()=>({readDocument:async()=>structuredClone(db),writeDocument:async x=>{db=structuredClone(x);}})},
    login:async()=>({user:{id:10},token:"test-secret"}),read:async()=>dungeon(left),
    delay:async()=>{},room:async({save,members})=>{
      assert.equal(members[0].name,"a");
      assert(members.every(m=>m.token==="test-secret"));
      await save({creating:true});runs++;
      if(fail)throw Error("超时");
      if(!stale)left--;
      return {rewards:members.map(m=>({name:m.name,items:["装备"]}))};
    }};
  let service=await dungeonService(config);
  return {get runs(){return runs;},set time(x){time=Date.parse(x+"+08:00");},set fail(v){fail=v;},set stale(v){stale=v;},
    set left(n){left=n;},get db(){return db;},u,
    view:(user=u)=>service.view(user),tick:()=>service.tick(),
    op:(action,data)=>service.operate(u,action,{revision:service.view(u).revision,...data}),
    async restart(){await service.stopAll();service=await dungeonService(config);}};
}
test("schedule fires once, mixed roster, one exhausted member stops team, restart and next day",async()=>{
  const f=await fixture();
  const v=await f.op("add",{username:"extra",password:"test-password"});
  assert(!JSON.stringify(v).includes("test-"));
  assert.equal(f.view({id:"other"}).members.length,0);
  const mixed={...team,members:[...team.members,v.members.at(-1).id]};
  await f.op("save",{teams:[mixed]});
  await f.tick();assert.equal(f.runs,0);
  f.time="2026-12-23T09:00:00";
  await Promise.all([f.tick(),f.tick()]);assert.equal(f.runs,2);
  assert.equal(f.view().history[0].players[0].remaining,0);
  assert.equal(f.view().history[0].results.length,2);
  f.left=1;await f.restart();await f.tick();assert.equal(f.runs,2);
  f.time="2026-12-24T09:00:30";await f.tick();assert.equal(f.runs,3);
  await assert.rejects(f.op("remove",{id:mixed.members[2]}));
});
test("invalid rosters, foreign ids, fixed difficulty and schedule",async()=>{
  const f=await fixture();
  for(const patch of [{members:["game:a"]},{members:["game:b","game:b"]},{members:["game:a","game:z"]},
    {type:"abyss_dungeon"},{difficulty:"bad"},{time:"27:00"},{members:[...team.members,"game:c","game:d","game:e"]}])
    await assert.rejects(f.op("save",{teams:[{...team,...patch}]}));
  f.time="2026-12-23T09:03:00";
  await f.op("save",{teams:[team]});await f.tick();assert.equal(f.runs,0);
  await assert.rejects(f.op("start",{id:f.view().teams[0].id}));
  await assert.rejects(f.op("save",{revision:"old",teams:[]}));
});
test("uncertain room survives restart and prevents automatic retry",async()=>{
  const f=await fixture();
  await f.op("save",{teams:[team]});f.fail=true;f.time="2026-12-23T09:00:00";
  await f.tick();assert.equal(f.view().review,true);
  f.db.a.history[0].state="running";
  await f.restart();f.time="2026-12-24T09:00:00";await f.tick();assert.equal(f.runs,1);
  await f.op("review",{confirm:true,runId:f.view().history[0].id});
  f.fail=false;f.stale=true;await f.tick();
  assert.equal(f.runs,2);assert.match(f.view().history[0].stage,/未减少/);
});
async function simulate(size,wrong=false,tired=false){
  const members=Array.from({length:size},(_,i)=>({userId:i+1,name:"p"+i,username:"test",cost:2}));
  let room,password,settles=0,starts=0;
  const sockets=members.map(m=>{
    const s=new EventEmitter();
    s.connected=true;s.disconnect=()=>{s.connected=false;};
    const player={id:m.userId,isHost:m.userId===1,teamDungeonProfile:{stamina:tired?1:5}};
    s.on("game_create_room",v=>{
      password=v.roomPassword;
      room={id:"R",players:[player],hasPassword:!!password,gameType:v.gameType,dungeonType:v.dungeonType,difficulty:wrong?"king":v.difficulty};
      s.emit("game_room_created",{room});
    });
    s.on("game_join_room",v=>{
      assert.equal(v.roomPassword,password);room.players.push(player);s.emit("game_room_joined",{room});
    });
    s.on("game_player_ready",v=>sockets[0].emit("game_player_ready_changed",{playerId:v.userId,roomId:"R",isReady:true}));
    s.on("game_start",()=>{
      starts++;
      const payload={battleToken:"fixture",roomId:"R",teamFighters:members,dungeonType:"gold",difficulty:"brave"};
      s.emit("team_dungeon_prepare",payload);s.emit("team_dungeon_prepare",payload);
    });
    s.on("team_dungeon_settle",v=>{
      settles++;assert.equal(v.secure,"calculated");
      s.emit("team_dungeon_complete",{roomId:"R",lootSummaries:[{userId:1,loot:[{name:"装备",quantity:2}]}]});
    });
    return s;
  });
  const task=runDungeon({team,members,connect:async m=>sockets[m.userId-1],save:async()=>{},
    signal:new AbortController().signal,engine:async()=>async()=>"calculated"});
  if(wrong)await assert.rejects(task,/难度/);
  else if(tired)await assert.rejects(task,/体力不足/);
  else assert.deepEqual((await task).rewards[0].items,["装备 ×2"]);
  assert.equal(starts,wrong||tired?0:1);assert.equal(settles,starts);
  assert(sockets.every(s=>!s.connected));
}
test("password rooms, ready and single settlement for 2, 3 and 4 players",async()=>{
  for(const size of [2,3,4])await simulate(size);
  await simulate(2,true);
  await simulate(3,false,true);
});
test("dungeon sockets keep the selected proxy and isolate connections",async()=>{
  const factory=(_,opts)=>{
    assert.equal(opts.forceNew,true);assert.deepEqual(opts.transports,["websocket"]);
    assert.equal(opts.agent.egress.proxy.port,23011);
    const s=new EventEmitter();queueMicrotask(()=>s.emit("authenticated",{success:true}));return s;
  };
  await connectLobby("https://fixture.invalid/api",{},{proxy:"socks5://127.0.0.1:23011"},factory,true);
});
