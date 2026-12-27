import {test} from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {quota,dungeonService} from "../backend/src/dungeon.js";
import {dungeonSession,defaultRoomName} from "../backend/src/dungeon-room.js";
import {nextDose,refilling} from "../backend/src/dungeon-stamina.js";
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

async function fixture(profiles,beforeWrite){
  let time=Date.parse("2026-12-23T08:59:00+08:00"),db={},left=2,runs=0,fail=false,stale=false;
  const u={id:"a",enabled:true};
  const accounts=["a","b","c","d"].map((id,i)=>({id,name:id,username:id,owner:"a",mode:"ready",enabled:true,
    signer:{token:"test-secret"},api:{network:{},get:async path=>path==="/user/profile"?(profiles?profiles(id):{data:{id:i+1}}):path==="/qpet/character"?{stamina:100}:dungeon(left+i)}}));
  const config={timer:false,now:()=>time,users:{findById:()=>u},networkForOwner:()=>({}),available:user=>user===u?accounts:[],
    storage:{globalDoc:()=>({readDocument:async()=>structuredClone(db),writeDocument:async x=>{
      beforeWrite?.(x);db=structuredClone(x);
    }})},
    login:async()=>({user:{id:10},token:"test-secret"}),read:async()=>dungeon(left),
    makeApi:()=>({get:async path=>path==="/user/profile"&&profiles?profiles("extra"):{stamina:100}}),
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
test("grouping reads membership for managed and private accounts and clears stale positives without losing quota",async()=>{
  let expired=false;
  const f=await fixture(id=>{
    if(id==="c"||expired&&id==="a")throw Error("offline");
    return {a:{data:{user:{isPremium:true}}},b:{data:{profile:{is_premium:"0"}}},
      d:{data:{user:{id:4}}},extra:{data:{is_premium:"1"}}}[id];
  });
  await f.op("add",{username:"extra",password:"test-password"});
  const refresh=async()=>{
    await f.op("refresh");
    while(f.view().refreshing)await new Promise(resolve=>setImmediate(resolve));
    return f.view().members.map(m=>m.status);
  };
  const statuses=await refresh();
  assert.deepEqual(statuses.map(x=>x.isPremium),[true,false,null,null,true]);
  assert.ok(statuses.every(x=>x.entries.gold.remaining>0&&x.stamina===100));
  expired=true;
  assert.equal((await refresh())[0].isPremium,null);
  assert.equal(f.runs,0);
  assert(!JSON.stringify(f.view()).includes("test-"));
});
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
  assert.equal(f.view().review,true);
});
test("failed final room writes never leave the dungeon locked without a review action",async()=>{
  let offline=true;
  const f=await fixture(undefined,x=>{
    if(offline&&["done","review"].includes(x.a.history[0]?.state))throw Error("disk");
  });
  await f.op("save",{teams:[team,team]});
  f.time="2026-12-23T09:00:00";
  await f.tick();
  const row=f.view().history[0];
  assert.equal(f.view().active,false);
  assert.equal(f.view().review,true);
  assert.equal(row.results.length,2);
  assert.match(row.stage,/保存/);
  assert.equal(f.db.a.history[0].state,"running");
  await f.tick();
  assert.equal(f.view().history.length,1);
  offline=false;
  await f.op("review",{confirm:true,runId:row.id});
  assert.equal(f.db.a.history[0].state,"archived");
  assert.equal(f.runs,2);
});
test("legacy exit warnings require review after restart, but archiving releases the schedule",async()=>{
  const f=await fixture();
  await f.op("save",{teams:[team]});
  f.db.a.history.unshift({id:"old",state:"done",leaveWarning:"退房未确认"});
  await f.restart();f.time="2026-12-23T09:01:00";
  await f.tick();assert.equal(f.runs,0);assert.equal(f.view().review,true);
  await f.op("review",{confirm:true,runId:"old"});
  await f.restart();await f.tick();assert.equal(f.runs,2);
});
async function simulate(size,wrong=false,tired=false,mode="normal"){
  const members=Array.from({length:size},(_,i)=>({userId:i+1,name:"p"+i,username:"test",cost:2,stamina:5}));
  let room,password,settles=0,starts=0,creates=0,joins=0,changes=0,leaves=0,clock=0,ready=0;
  const sockets=members.map(m=>{
    const s=new EventEmitter();
    s.connected=true;s.disconnect=()=>{s.connected=false;};
    const player={id:m.userId,isHost:m.userId===1,teamDungeonProfile:{stamina:tired?1:5}};
    s.on("game_create_room",v=>{
      creates++;assert.equal(v.roomName,"月光小队");
      password=v.roomPassword;
      room={id:"R",players:[player],hasPassword:!!password,gameType:v.gameType,dungeonType:v.dungeonType,difficulty:wrong?"king":v.difficulty};
      s.emit("game_room_created",{room});
    });
    s.on("game_join_room",v=>{
      joins++;
      assert.equal(v.roomPassword,password);room.players.push(player);s.emit("game_room_joined",{room});
    });
    s.on("game_player_ready",v=>{ready++;sockets[0].emit("game_player_ready_changed",{playerId:v.userId,roomId:"R",isReady:true});});
    s.on("game_leave_room",()=>{leaves++;s.emit("game_left_room",{roomId:"R"});});
    s.on("team_dungeon_change_type",v=>{
      changes++;
      assert.equal(v.roomId,"R");assert.equal(m.userId,1);
      s.emit("team_dungeon_type_changed",v);
      if(mode!=="unconfirmed"){
        room={...room,dungeonType:v.dungeonType};
        s.emit("game_room_updated",{room});
      }
    });
    s.on("game_start",()=>{
      starts++;
      if(mode==="timeout")return;
      const payload={battleToken:"fixture"+starts,roomId:"R",teamFighters:members,dungeonType:room.dungeonType,difficulty:"brave"};
      if(starts>1)s.emit("team_dungeon_prepare",{...payload,battleToken:"fixture1"});
      s.emit("team_dungeon_prepare",payload);s.emit("team_dungeon_prepare",payload);
    });
    s.on("team_dungeon_settle",v=>{
      settles++;assert.equal(v.secure,"calculated");
      assert.equal(v.battleToken,"fixture"+starts);
      if(starts>1)s.emit("team_dungeon_complete",{roomId:"R",battleToken:"fixture1"});
      s.emit("team_dungeon_complete",{roomId:"R",lootSummaries:[{userId:1,loot:[{name:"装备",quantity:2}]}]});
      if(mode==="missing")return;
      if(mode==="left"){s.emit("game_player_left",{roomId:"R"});return;}
      if(starts===2){
        room={...room,status:"waiting",players:room.players.map(p=>({...p,isReady:false}))};
        s.emit("game_room_updated",{room});
      }else s.emit("game_room_reset",{roomId:"R"});
    });
    return s;
  });
  const session=dungeonSession({connect:async m=>sockets[m.userId-1],save:async()=>{},
    now:()=>clock,delay:async()=>{clock+=1000;},signal:new AbortController().signal,engine:async()=>async()=>"calculated"});
  const round=async type=>{
    const options={...team,type,roomName:"月光小队"};
    await session.resume(options,members);
    return session.play({team:options,members,recheck:()=>assert.fail("unexpected retry")});
  };
  try{
    if(wrong)await assert.rejects(round("gold"),/难度/);
    else if(tired)await assert.rejects(round("gold"),/体力不足/);
    else if(mode==="timeout"){
      await assert.rejects(round("gold"),/战斗数据超时/);
      assert.equal(starts,1);
    }
    else if(mode==="missing"||mode==="unconfirmed"){
      await round("gold");await assert.rejects(round("platinum"),/未确认/);
      assert.equal(starts,1);
    }else if(mode==="left")await assert.rejects(round("gold"),/成员发生变化/);
    else{
      for(const key of ["gold","gold","platinum"]){
        const result=await round(key);
        assert.deepEqual(result.rewards[0].items,["装备 ×2"]);
        assert.equal(result.roomId,"R");assert.equal(leaves,0);
      }
      assert.equal(starts,3);assert.equal(changes,1);assert.equal(ready,3*(size-1));
    }
  }finally{await session.close();}
  assert.equal(creates,1);assert.equal(settles,mode==="timeout"?0:starts);
  if(!wrong)assert.equal(joins,size-1);
  assert(sockets.every(s=>!s.connected));
}
test("password rooms, ready and single settlement for 2, 3 and 4 players",async()=>{
  for(const size of [2,3,4])await simulate(size);
  await simulate(2,true);
  await simulate(3,false,true);
});
test("no recreation if waiting, type or party cannot be confirmed",async()=>{
  for(const mode of ["missing","unconfirmed","left","timeout"])await simulate(3,false,false,mode);
});
test("independent custom room names, stable defaults and clearing",async()=>{
  const f=await fixture();
  const v=await f.op("save",{teams:[{...team,roomName:"  一队  "},team]});
  assert.equal(v.teams[0].roomName,"一队");
  assert.equal(v.teams[1].defaultRoom,defaultRoomName(v.teams[1].id));
  await f.restart();
  assert.deepEqual(f.view().teams,v.teams);
  await assert.rejects(f.op("save",{teams:[{...team,roomName:"a".repeat(21)}]}),/房间名/);
  const edit=await f.op("save",{teams:[{...v.teams[0],roomName:""}]});
  assert.equal(edit.teams[0].roomName,"");assert.equal(edit.teams[0].defaultRoom,v.teams[0].defaultRoom);
});
test("dungeon sockets keep the selected proxy and isolate connections",async()=>{
  const factory=(_,opts)=>{
    assert.equal(opts.forceNew,true);assert.deepEqual(opts.transports,["websocket"]);
    assert.equal(opts.agent.egress.proxy.port,23011);
    const s=new EventEmitter();queueMicrotask(()=>s.emit("authenticated",{success:true}));return s;
  };
  await connectLobby("https://fixture.invalid/api",{},{proxy:"socks5://127.0.0.1:23011"},factory,true);
});

const levels=["bronze","silver","gold","platinum","diamond","master","legend"];
const ordinary={...team,type:"sequence",autoPotion:true};
test("mixed dungeon waits for confirmation, refreshes guests and repeats without impersonation or reopening",async t=>{
  let host,lobby,connections=0,starts=0,creates=0,ready=0;
  const f=await campaign({room:undefined,apiBase:"https://fixture.invalid",prepare:async()=>async()=>"ok",
    socketFactory(){
      const s=host=new EventEmitter();
      s.on("game_leave_room",p=>s.emit("game_left_room",p));
      connections++;
      s.connected=true;s.disconnect=()=>{s.connected=false;};
      queueMicrotask(()=>s.emit("authenticated",{success:true}));
      s.on("game_create_room",v=>{
        creates++;
        assert.equal(v.roomName,"周末");assert.equal(v.roomPassword,"join-me");
        lobby={id:"one",players:[{id:1,isHost:true}],gameType:v.gameType,hasPassword:true,
          difficulty:v.difficulty,dungeonType:v.dungeonType,status:"waiting"};
        s.emit("game_room_created",{room:lobby});
      });
      s.on("game_player_ready",()=>ready++);
      s.on("game_start",()=>s.emit("team_dungeon_prepare",{battleToken:"t"+(++starts),roomId:"one",
        teamFighters:lobby.players.map(p=>({userId:p.id})),difficulty:lobby.difficulty,dungeonType:lobby.dungeonType}));
      s.on("team_dungeon_settle",()=>{
        f.actors[0].left[0]--;f.actors[0].stamina-=10;
        s.emit("team_dungeon_complete",{roomId:"one"});
        s.emit("game_room_reset",{roomId:"one"});
        if(starts>1)setTimeout(markReady,20);
      });
      return s;
    }});
  t.after(()=>f.service.stopAll());
  const act=(action,args)=>f.service.operate(f.user,action,args);
  const view=()=>f.service.view(f.user);
  const markReady=()=>host.emit("game_player_ready_changed",{roomId:"one",playerId:7,isReady:true});
  const config={revision:"",roomName:"周末",password:"join-me",ids:["game:a"],type:"bronze",difficulty:"brave",autoPotion:true};
  await assert.rejects(act("open-room",{...config,password:""}),/房间密码/);
  await assert.rejects(act("open-room",{...config,roomName:"a".repeat(21)}),/房间名称/);
  await assert.rejects(act("open-room",{...config,ids:["game:a","game:a"]}),/不同的托管账号/);
  await assert.rejects(act("open-room",{...config,ids:["game:foreign"]}),/未登录/);
  await act("open-room",config);
  await t.waitFor(()=>assert.ok(view().party?.phase==="waiting"));
  const partyId=view().party.id;
  await assert.rejects(act("cancel-room",{partyId:"previous-room"}),/变化/);
  assert.ok(!JSON.stringify(view()).includes(config.password));
  const begin=(rosterVersion=view().party.revision)=>act("begin-room",{partyId,rosterVersion,confirm:true});
  await assert.rejects(begin(),/至少/);
  host.emit("game_player_joined",{roomId:"one",player:{id:7,username:"官网嘉宾"}});
  await assert.rejects(begin(),/准备/);
  markReady();
  const first=view().party;
  host.emit("game_player_left",{roomId:"one",playerId:7});
  assert.equal(view().party.players.length,1);
  host.emit("game_player_joined",{roomId:"one",player:{id:7,username:"官网嘉宾",isReady:true}});
  await assert.rejects(begin(first.revision),/变化/);
  assert.equal(starts,0);assert.equal(f.uses.length,0);
  await begin();
  await assert.rejects(begin(),/变化/);
  await t.waitFor(()=>assert.ok(view().history[0].stage.includes("再次准备")));
  assert.equal(starts,1);
  markReady();
  await t.waitFor(()=>assert.ok(!view().active));
  const log=view().history[0];
  assert.equal(log.state,"done",log.stage);
  assert.equal(log.results[0].rewards[1].name,"官网嘉宾");
  assert.deepEqual([connections,creates,starts,ready],[1,1,3,0]);
  assert.ok(!JSON.stringify(view()).includes("join-me"));
});
async function campaign(overrides={},size=2){
  const user={id:"u",enabled:true},rooms=[],uses=[],db={};
  const actors=Array.from({length:size},(_,i)=>({
    stamina:i?90:0,small:2,medium:1,large:2,
    left:[i?1:3,2,0,1,0,1,1],costs:[10,10,5,10,10,10,10]
  }));
  const accounts=actors.map((a,i)=>{
    const id="abcd"[i];
    a.api={network:{},async get(path){
      if(path==="/user/profile")return {data:{id:i+1}};
      if(path==="/qpet/character")return {data:{stamina:a.stamina,max_stamina:300}};
      if(path==="/qpet/stamina-supply")return {data:{items:{
        stamina_small:{quantity:a.small,dailyRemaining:a.limit??5},
        stamina_medium:{quantity:a.medium},stamina_large:{quantity:a.large},stamina_bread:{quantity:100}
      }}};
      assert.equal(path,"/qpet/dungeon/status");
      const normal=levels.map((key,j)=>({key,unlocked:j!==6,dailyRemaining:a.left[j],staminaCost:a.costs[j]}));
      const deep=["abyss_dungeon","abyss_epic_dungeon"].map(key=>({
        key,unlocked:true,ticketCount:50,ticketCost:20,dailyRemaining:4,staminaCost:10
      }));
      return {data:{dungeons:[...deep,...normal.reverse()]}};
    },async post(path,body,opts){
      assert.equal(path,"/qpet/inventory/use");
      assert.equal(opts.retries,0);assert.equal(body.quantity,1);
      uses.push(body.itemId);
      const key=body.itemId.slice(8);
      assert.ok(a[key] > 0);
      a[key]--;
      if(!a.stale)a.stamina+=({small:20,medium:50,large:100})[key];
      if(a.timeout)throw Error("超时");
      return {success:true};
    }};
    return {id,name:id,username:id,mode:"ready",api:a.api,signer:{token:"private-token"}};
  });
  let time=Date.parse("2026-12-23T08:59:00+08:00");
  const service=await dungeonService({users:{findById:()=>user},timer:false,now:()=>time,
    available:u=>u.id===user.id?accounts:[],delay:async()=>{},
    storage:{globalDoc:()=>({readDocument:async()=>db,writeDocument:async()=>{}})},
    room:async({team:t})=>{
      const j=levels.indexOf(t.type);
      assert.ok(j>=0);assert.equal(t.difficulty,"brave");
      rooms.push(t.type);
      for(const a of actors){
        assert.ok(a.left[j] > 0);
        a.left[j]--;
        a.stamina-=a.costs[j];assert.ok(a.stamina>=0);
      }
      return {rewards:[]};
    },...overrides});
  return {actors,rooms,uses,service,user,async run(t=ordinary,extra=[]){
    await service.operate(user,"save",{revision:"",teams:[t,...extra]});
    time+=60000;
    await service.tick();
    return service.view(user).history[0];
  }};
}
test("each settlement must consume exactly one round and each member's exact ticket cost",async t=>{
  const abyss={...team,type:"abyss_dungeon",difficulty:"abyss"};
  for(const mode of ["normal","unlimited","extraTickets","extraDaily","changedCost","noTickets","lastRound"]){
    const f=await campaign({room:async()=>{
      for(const [i,a] of f.actors.entries()){
        const altered=i===1;
        a.daily-=altered&&mode==="extraDaily"?2:1;
        a.tickets-=altered&&mode==="noTickets"?0:altered&&["extraTickets","lastRound"].includes(mode)?40:20;
        if(altered&&mode==="changedCost")a.price=10;
      }
      return {rewards:[]};
    }});
    t.after(()=>f.service.stopAll());
    for(const a of f.actors){
      Object.assign(a,{stamina:100,tickets:100,daily:mode==="lastRound"?1:4,price:20});
      const read=a.api.get;
      a.api.get=path=>path==="/qpet/dungeon/status"?dungeon(a.daily,abyss.type,{
        ticketCount:a.tickets,ticketCost:a.price,unlimitedChallenges:mode==="unlimited"
      }):read(path);
    }
    const log=await f.run(abyss,[abyss]);
    if(mode==="normal"||mode==="unlimited"){
      assert.equal(log.state,"done",log.stage);
      assert.equal(log.rounds,mode==="normal"?4:5);
    }else{
      assert.equal(log.state,"review",mode);
      assert.equal(log.rounds,1);assert.equal(log.results.length,1);
      assert.match(log.stage,/b .*门票/);
      await f.service.tick();
      assert.equal(f.service.view(f.user).history.length,1);
    }
  }
});
test("entry refresh is owner-scoped and reads actual tickets, counts and energy without spending",async()=>{
  const f=await campaign();
  await f.service.operate(f.user,"refresh");
  while(f.service.view(f.user).refreshing)await new Promise(resolve=>setImmediate(resolve));
  const v=f.service.view(f.user),s=v.members[0].status;
  assert.equal(s.stamina,0);assert.equal(s.entries.bronze.remaining,3);
  assert.equal(s.entries.abyss_dungeon.tickets,50);
  assert.equal(s.entries.abyss_dungeon.daily,4);assert.equal(s.entries.abyss_dungeon.remaining,2);
  assert.equal(f.service.view({id:"other"}).members.length,0);
  assert(!JSON.stringify(v).includes("private-token"));assert.equal(f.uses.length,0);
});
test("ordinary sequence follows team minima, skips locked/empty types, spends exactly 50 across stages",async()=>{
  const f=await campaign(),log=await f.run();
  assert.equal(log.state,"done",log.stage);
  assert.deepEqual(f.rooms,["bronze","silver","silver","platinum","master"]);
  assert.deepEqual(f.uses,["stamina_medium"]);
  assert.equal(f.actors[0].stamina,0);assert.equal(log.players[0].used,1);
  assert.equal(log.results[0].type,"master");
});
test("no refill with exhausted ally, insufficient daily allowance or disabled switch",async()=>{
  for(const scenario of ["ally","limit","off","busy"]){
    const f=await campaign(),[a,b]=f.actors;
    if(scenario==="ally"){b.stamina=0;b.medium=b.small=b.large=0;}
    if(scenario==="limit"){a.medium=a.large=0;a.limit=0;}
    if(scenario==="busy")refilling.add(a.api);
    const log=await f.run({...ordinary,autoPotion:scenario!=="off"});
    assert.equal(log.state,"stopped",scenario);assert.equal(f.uses.length,0);assert.equal(f.rooms.length,0);
  }
});
test("unknown potion outcome blocks repeat use even when response was successful",async()=>{
  for(const failure of ["timeout","stale"]){
    const f=await campaign();f.actors[0][failure]=true;
    const log=await f.run();
    assert.equal(log.state,"review");assert.match(log.stage,/核对/);
    await f.service.tick();assert.equal(f.uses.length,1);assert.equal(f.rooms.length,0);
    assert.equal(refilling.has(f.actors[0].api),false);
  }
});
test("a stale reading between two planned bottles cannot authorize an extra dose",async()=>{
  const f=await campaign(),a=f.actors[0],get=a.api.get;
  a.costs[0]=40;a.small=4;
  let reads=0;
  a.api.get=async path=>{
    if(path==="/qpet/character"&&f.uses.length===1&&++reads===2)return {stamina:0};
    return get(path);
  };
  const log=await f.run();
  assert.match(log.stage,/未重复用药/);
  assert.deepEqual(f.uses,["stamina_small"]);
  assert.equal(log.rounds,0);
});
test("dose planning respects cap and multiple costs, and rechecks between bottles",async()=>{
  const m={name:"test",route:[{cost:300,rounds:2}],stamina:290,cap:300,cost:300,stock:[1,1,2]};
  assert.throws(()=>nextDose([m]));
  const f=await campaign();
  f.actors[0].costs[0]=40;f.actors[0].small=4;
  const log=await f.run();
  assert.equal(log.state,"done",log.stage);assert.equal(f.actors[0].stamina,0);
  assert.deepEqual(f.uses,Array(4).fill("stamina_small"));
});
test("never spends tickets in sequence or uses a potion with enough stamina for current room",async()=>{
  const f=await campaign();
  f.actors[0].stamina=50;
  assert.equal((await f.run()).state,"done");
  assert.deepEqual(f.uses,[]);
  const g=await campaign();
  const api=g.actors[1].api,get=api.get;
  api.get=async path=>{
    const r=await get(path);
    if(path==="/qpet/dungeon/status")Object.assign(r.data.dungeons.find(d=>d.key==="silver"),{ticketCount:2,ticketCost:1});
    return r;
  };
  assert.match((await g.run()).stage,/不消耗门票/);
  assert.deepEqual(g.uses,[]);assert.deepEqual(g.rooms,[]);
});
test("45 missing with 2 small bottles: run two 15-point rounds without rounding both away",async()=>{
  const f=await campaign();
  for(const a of f.actors){
    a.left=[0,0,0,0,3,0,0];a.costs[4]=15;
    a.stamina=0;a.small=2;a.medium=a.large=0;
  }
  const log=await f.run();
  assert.deepEqual(f.rooms,["diamond","diamond"]);
  assert.equal(f.uses.length,4);
  assert.match(log.stage,/没有可用.*背包 小瓶0/);
});
test("separates stock, daily allowance and overflow; no hard-coded ten bottle cutoff",async()=>{
  const f=await campaign();
  const a=f.actors[0];
  a.small=99;a.limit=0;a.medium=a.large=0;
  assert.match((await f.run()).stage,/今日额度已用完.*小瓶99（今日余 0）/);
  const g=await campaign();
  g.actors[1].left=[1,0,0,0,0,0,0];
  assert.equal((await g.run()).state,"done");
  assert.deepEqual(g.uses,["stamina_small"]);
  const h=await campaign();
  for(const m of h.actors){
    m.left=[0,0,0,0,11,0,0];m.costs[4]=20;
    m.stamina=0;m.small=m.limit=11;m.medium=m.large=0;
  }
  const log=await h.run();
  assert.equal(log.state,"done");assert.equal(log.players[0].used,11);
});
test("select the least surplus for the playable team prefix",async()=>{
  const f=await campaign();
  const [a,b]=f.actors;
  a.small=0;b.small=b.medium=b.large=0;b.stamina=10;
  const log=await f.run();
  assert.equal(log.rounds,1);assert.deepEqual(f.uses,["stamina_medium"]);
});
test("last 50-point challenge uses minimum sufficient dose without exceeding 300",async()=>{
  for(const [start,item,left] of [[6,"medium",6],[36,"small",6],[49,"small",19],[0,"medium",0]]){
    const f=await campaign();
    for(const m of f.actors){
      m.left=[0,0,0,0,0,1,0];m.costs[5]=50;m.stamina=start;
      m.small=800;m.limit=3;m.medium=454;m.large=1925;
    }
    const log=await f.run();
    assert.equal(log.state,"done",log.stage);
    assert.deepEqual(f.uses,Array(2).fill("stamina_"+item));
    assert.ok(f.actors.every(m=>m.stamina===left));
  }
  const f=await campaign(),a=f.actors[0];
  a.stamina=10;a.costs[0]=50;f.actors[1].left=[1,0,0,0,0,0,0];
  assert.equal((await f.run()).state,"done");
  assert.deepEqual(f.uses,["stamina_small","stamina_small"]);
  assert.equal(a.stamina,0);
});
test("scheduled task refills and rotates tiers inside the same password room",async()=>{
  let lobby,host,creates=0,rounds=0,connections=0,leaves=0;
  const f=await campaign({room:undefined,apiBase:"https://fixture.invalid",prepare:async()=>async()=>"ok",
    socketFactory(){
      const s=new EventEmitter(),id=++connections;
      s.connected=true;s.disconnect=()=>{s.connected=false;};
      queueMicrotask(()=>s.emit("authenticated",{success:true}));
      const player={id,isHost:id===1,teamDungeonProfile:{stamina:0}};
      s.on("game_create_room",v=>{
        creates++;host=s;
        assert.match(v.roomName,/^天台秘境-[a-f0-9]{6}$/);
        lobby={id:"one",players:[player],gameType:v.gameType,hasPassword:!!v.roomPassword,
          difficulty:v.difficulty,dungeonType:v.dungeonType,status:"waiting"};
        s.emit("game_room_created",{room:lobby});
      });
      s.on("game_join_room",()=>{lobby.players.push(player);s.emit("game_room_joined",{room:lobby});});
      s.on("game_player_ready",()=>{
        if(!rounds)f.actors[0].stamina=0;
        host.emit("game_player_ready_changed",{roomId:"one",playerId:id,isReady:true});
      });
      s.on("team_dungeon_change_type",v=>{
        lobby={...lobby,dungeonType:v.dungeonType};
        s.emit("game_room_updated",{room:lobby});
      });
      s.on("game_start",()=>s.emit("team_dungeon_prepare",{battleToken:"t"+(++rounds),roomId:"one",
        teamFighters:lobby.players.map(p=>({userId:p.id})),difficulty:lobby.difficulty,dungeonType:lobby.dungeonType}));
      s.on("team_dungeon_settle",()=>{
        for(const a of f.actors){
          const j=levels.indexOf(lobby.dungeonType);
          a.left[j]--;a.stamina-=a.costs[j];
        }
        s.emit("team_dungeon_complete",{roomId:"one"});
        s.emit("game_room_reset",{roomId:"one"});
      });
      s.on("game_leave_room",p=>{leaves++;s.emit("game_left_room",p);});
      return s;
    }});
  f.actors[0].stamina=10;
  const log=await f.run();
  assert.equal(log.state,"done",log.stage);
  assert.equal(creates,1);assert.equal(connections,2);assert.equal(leaves,2);
  assert.equal(rounds,5);assert.deepEqual(f.uses,["stamina_medium"]);
  assert(log.results.every(result=>result.roomId==="one"));
});

async function entryRun(mode="regular"){
  let lobby,host,starts=0,settles=0,connections=0;
  const entry=[],drinks=[];
  const f=await campaign({room:undefined,apiBase:"https://fixture.invalid",prepare:async()=>async()=>"ok",
    socketFactory(){
      const s=new EventEmitter(),i=connections++,id=i+1;
      s.connected=true;s.disconnect=()=>{s.connected=false;};
      queueMicrotask(()=>s.emit("authenticated",{success:true}));
      function refused(){
        entry.push(id);
        const a=f.actors[i];
        if(a.stamina>=30&&!(mode==="twice"&&id===2))return false;
        if(mode==="changed")f.actors[0].left[3]--;
        const msg={message:"abc"[i]+" 体力不足（需要30，当前6）"};
        if(mode==="other")msg.playerId=99;
        (mode==="broadcast"?host:s).emit("game_error",msg);
        return true;
      }
      s.on("game_create_room",v=>{
        host=s;
        if(refused())return;
        lobby={id:"platinum",gameType:v.gameType,dungeonType:v.dungeonType,difficulty:v.difficulty,
          status:"waiting",hasPassword:true,players:[{id,isHost:true}]};
        s.emit("game_room_created",{room:lobby});
      });
      s.on("game_join_room",p=>{
        assert.equal(p.roomId,lobby.id);
        if(refused())return;
        lobby.players.push({id});s.emit("game_room_joined",{room:lobby});
      });
      s.on("game_player_ready",()=>host.emit("game_player_ready_changed",{roomId:lobby.id,playerId:id,isReady:true}));
      s.on("game_start",()=>{
        assert.ok(f.actors.every(a=>a.stamina>=30));
        s.emit("team_dungeon_prepare",{roomId:lobby.id,battleToken:"turn"+(++starts),dungeonType:lobby.dungeonType,
          difficulty:lobby.difficulty,teamFighters:lobby.players.map(p=>({userId:p.id}))});
      });
      s.on("team_dungeon_settle",()=>{
        settles++;
        for(const a of f.actors){a.left[3]--;a.stamina-=30;}
        s.emit("team_dungeon_complete",{roomId:lobby.id});
        s.emit("game_room_reset",{roomId:lobby.id});
      });
      s.on("game_leave_room",p=>s.emit("game_left_room",p));
      return s;
    }},3);
  for(const [i,a] of f.actors.entries()){
    a.stamina=i||mode==="host"?6:30;
    a.costs[3]=30;a.left=[0,0,0,3,0,0,0];
    if(i===2&&mode==="empty")a.small=a.medium=a.large=0;
    if(i===1&&mode==="uncertain")a.timeout=true;
    const post=a.api.post,get=a.api.get;
    let lag;
    a.api.post=async(...args)=>{
      drinks.push(i+1);
      if(mode==="lag")lag=a.stamina;
      return post(...args);
    };
    a.api.get=async path=>{
      if(lag!=null&&path==="/qpet/character"){const stamina=lag;lag=undefined;return {stamina};}
      return get(path);
    };
  }
  const log=await f.run({...ordinary,members:["game:a","game:b","game:c"]});
  return {log,entry,drinks,starts,settles};
}
test("platinum 30/6/6: refill only the refused player, then finish all three rounds",async()=>{
  for(const mode of ["regular","lag","host","broadcast"]){
    const {log,entry,drinks,starts,settles}=await entryRun(mode);
    assert.equal(log.state,"done",mode+" "+log.stage);
    assert.deepEqual(entry,mode==="host"?[1,1,2,2,3,3]:[1,2,2,3,3]);
    assert.equal(drinks[0],mode==="host"?1:2);
    assert.equal(starts,3);assert.equal(settles,3);
    assert.match(log.roomCheck,/队员入房.*复查体力/);
  }
});
test("entry rejects changed quota, wrong player, depleted ally, duplicate denial and uncertain use safely",async()=>{
  for(const mode of ["changed","other","empty","twice","uncertain"]){
    const {log,drinks,entry,starts}=await entryRun(mode);
    assert.equal(starts,0,mode);
    assert.deepEqual(entry,mode==="twice"?[1,2,2]:[1,2],mode);
    assert.deepEqual(drinks,["twice","uncertain"].includes(mode)?[2]:[],mode);
    if(mode==="uncertain")assert.equal(log.state,"review");
  }
});

async function goldRun(mode,leave){
  const trio=mode==="lateMaster";
  const exits=[],changes=[],starts=[],closed=[],connections=[];
  let host,lobby,creates=0,syncs=0;
  const f=await campaign({room:undefined,apiBase:"https://fixture.invalid",prepare:async()=>async()=>"ok",
    socketFactory(){
      const s=new EventEmitter(),id=connections.push(s);
      s.connected=true;s.disconnect=()=>{closed.push(id);s.connected=false;};
      queueMicrotask(()=>s.emit("authenticated",{success:true}));
      const player={id,isHost:id===1};
      const occupied=()=>s.emit("game_error",{message:"你已经在其他房间中"});
      s.on("game_create_room",v=>{
        creates++;host=s;
        if(mode==="busyHost")return occupied();
        lobby={id:"gold-room",players:[player],gameType:v.gameType,hasPassword:true,
          difficulty:v.difficulty,dungeonType:v.dungeonType,status:"waiting"};
        s.emit("game_room_created",{room:lobby});
      });
      s.on("game_join_room",()=>{
        if(mode==="busyMember")return occupied();
        lobby.players.push(player);
        s.emit("game_room_joined",{room:lobby});
      });
      s.on("game_player_ready",()=>host.emit("game_player_ready_changed",{roomId:lobby.id,playerId:id,isReady:true}));
      s.on("team_dungeon_change_type",v=>{
        changes.push(f.actors.map(a=>a.stamina));
        if(mode==="unexpected")return s.emit("game_started",{roomId:lobby.id});
        const stale=!syncs&&["stale","spent","twice"].includes(mode);
        if(stale||mode==="twice"||f.actors.some(a=>a.stamina<30))
          return s.emit("game_error",{message:"a 体力不足（需要30，当前26）"});
        lobby={...lobby,dungeonType:v.dungeonType};
        s.emit("game_room_updated",{room:lobby});
      });
      s.on("game_rejoin_room",()=>{
        syncs++;
        if(trio)assert.deepEqual(f.actors.map(a=>a.left[5]),[1,1,1]);
        if(mode==="latePlaying")lobby.status="playing";
        if(mode==="spent")f.actors[0].left[3]=0;
        s.emit("game_room_updated",{room:lobby});
      });
      s.on("game_start",()=>{
        starts.push(lobby.dungeonType);
        if(mode.startsWith("late")||mode==="replay")
          s.emit("game_started",{roomId:lobby.id,gameType:"team_dungeon",gameData:{id:"g"+starts.length}});
        s.emit("team_dungeon_prepare",{battleToken:"t"+starts.length,roomId:lobby.id,
          teamFighters:lobby.players.map(p=>({userId:p.id})),difficulty:lobby.difficulty,dungeonType:lobby.dungeonType});
      });
      s.on("team_dungeon_settle",()=>{
        for(const a of f.actors){
          const j=levels.indexOf(lobby.dungeonType);
          a.left[j]--;a.stamina-=a.costs[j];
        }
        s.emit("team_dungeon_complete",{roomId:lobby.id});
        s.emit("game_room_reset",{roomId:lobby.id});
        if(starts.length===(trio?7:3)&&mode.startsWith("late")){
          if(mode==="lateSpent")f.actors[1].left[2]--;
          const packet={roomId:lobby.id,gameType:"team_dungeon"};
          if(mode==="lateUnknown")packet.gameData={id:"different"};
          if(mode==="lateUntypedRoom")delete packet.roomId;
          if(mode==="lateRoster")lobby.players[1].id=99;
          connections[1].emit("game_started",packet);
          if(trio)connections[2].emit("game_started",packet);
        }
        if(starts.length===4&&mode==="replay"){
          connections[1].emit("game_started",{roomId:lobby.id,gameData:{id:"g3"}});
          connections[1].emit("game_started",{roomId:lobby.id,battleToken:"t4"});
        }
      });
      s.on("game_leave_room",p=>{
        exits.push(id);
        assert.equal(p.roomId,lobby.id);
        if(leave)return leave(s,p,host);
        s.emit("game_left_room",{roomId:"different"});
        setImmediate(()=>{assert.ok(s.connected);s.emit("game_left_room",p);});
      });
      s.on("game_leave_all_rooms",()=>assert.fail("must not leave unrelated rooms"));
      return s;
    }},trio?3:2);
  for(const a of f.actors){
    a.left=[0,0,4,1,0,0,0];a.costs[2]=25;a.costs[3]=30;
    a.stamina=mode.startsWith("busy")?1:126;
    if(trio){
      a.left=[0,0,6,0,0,2,0];a.costs[5]=50;a.stamina=200;
    }
  }
  const log=await f.run(trio?{...ordinary,members:["game:a","game:b","game:c"]}:ordinary,leave?[ordinary]:[]);
  assert.equal(creates,1);assert.equal(closed.length,f.actors.length);
  if(!leave)assert.equal(log.leaveWarning,undefined);
  return {log,changes,starts,exits,uses:f.uses,syncs,service:f.service,user:f.user};
}
test("failed, unscoped, mismatched and disconnected exits block both scheduled and manual starts",async t=>{
  for(const invalid of [
    (s,p)=>s.emit("game_left_room",{...p,success:false}),
    (s,p)=>s.emit("game_room_closed",{...p,error:"rejected"}),
    (s,p)=>s.emit("game_left_room",{...p,userId:999}),
    (s,p)=>s.emit("game_left_room",{roomId:p.roomId,player:{id:999}}),
    (s,p)=>s.emit("game_left_room",{...p,success:0}),
    (s,p)=>s.emit("game_left_room",{userId:p.userId}),
    (s,p)=>s.emit("game_room_disbanded",{roomId:"another"}),
    ()=>{}
  ]){
    const {log,service,user,exits}=await goldRun("normal",(s,p)=>{
      if(p.userId===1)return s.emit("game_left_room",p);
      invalid(s,p);
      s.connected=false;
      s.emit("disconnect");
    });
    t.after(()=>service.stopAll());
    assert.deepEqual(exits,[2,1]);
    assert.equal(log.state,"review");assert.match(log.leaveWarning,/^b 退房未确认/);
    assert.equal(log.results.length,5);
    const v=service.view(user);
    await service.tick();
    assert.equal(service.view(user).history.length,1);
    await assert.rejects(service.operate(user,"start",{id:v.teams[1].id,revision:v.revision,confirm:true}),/核对/);
    const checked=await service.operate(user,"review",{confirm:true,runId:log.id});
    assert.equal(checked.review,false);
  }
});
test("a confirmed disband on the host socket completes all member exits",async t=>{
  const {log,exits,service}=await goldRun("normal",(s,p,host)=>{
    s.emit("game_left_room",{...p,userId:999});
    host.emit("game_room_disbanded",{roomId:p.roomId,success:true});
  });
  t.after(()=>service.stopAll());
  assert.equal(log.state,"done");assert.equal(log.leaveWarning,undefined);
  assert.deepEqual(exits,[2]);
});
test("gold to platinum: refill at 26 before the 30-point type switch, then settle in the same room",async()=>{
  for(const mode of ["normal","stale"]){
    const {log,starts,uses,changes,exits,syncs}=await goldRun(mode);
    assert.equal(log.state,"done",log.stage);
    assert.deepEqual(starts,["gold","gold","gold","gold","platinum"]);
    assert.deepEqual(uses,["stamina_small","stamina_small"]);
    assert.deepEqual(changes[0],[46,46]);
    assert.equal(syncs,mode==="stale"?1:0);
    assert.equal(changes.length,1+syncs);
    if(syncs)assert.match(log.roomCheck,/第 5 轮.*切换秘境.*当前26.*a 46/);
    assert.deepEqual(exits,[2,1]);
  }
});
test("do not retry changed quota or repeatedly rejected switches, do not redose",async()=>{
  for(const mode of ["spent","twice"]){
    const {log,starts,uses,changes,syncs}=await goldRun(mode);
    assert.equal(starts.length,4);assert.equal(syncs,1);assert.equal(log.state,"stopped");
    assert.equal(changes.length,mode==="spent"?1:2);
    assert.deepEqual(uses,["stamina_small","stamina_small"]);
  }
});
test("busy host or teammate: no potion, no battle, only leave the room created by this task",async()=>{
  for(const mode of ["busyHost","busyMember"]){
    const {log,uses,starts,exits}=await goldRun(mode);
    assert.equal(log.state,"stopped");assert.match(log.stage,/其他房间.*未用药/);
    assert.deepEqual(uses,[]);assert.deepEqual(starts,[]);
    assert.deepEqual(exits,mode==="busyHost"?[]:[1]);
  }
});
test("unexpected start during a tier switch blocks automatic retry and leave",async()=>{
  const {log,starts,syncs,exits}=await goldRun("unexpected");
  assert.equal(log.state,"review");assert.equal(starts.length,4);
  assert.equal(syncs,0);assert.deepEqual(exits,[]);
});
test("settled start echoes do not duplicate a round, dose or settlement",async()=>{
  for(const mode of ["replay","late","lateUntypedRoom"]){
    const {log,starts,uses,syncs,exits}=await goldRun(mode);
    assert.equal(log.state,"done",log.stage);
    assert.equal(syncs,mode==="replay"?0:1);
    assert.deepEqual(starts,["gold","gold","gold","gold","platinum"]);
    assert.equal(log.results.length,5);
    assert.deepEqual(uses,["stamina_small","stamina_small"]);
    assert.deepEqual(exits,[2,1]);
  }
});
test("three players, round seven settled: verify one master entry each before refilling and playing round eight",async()=>{
  const {log,starts,uses,syncs,exits}=await goldRun("lateMaster");
  assert.equal(log.state,"done",log.stage);
  assert.equal(syncs,1);
  assert.deepEqual(starts,[...Array(6).fill("gold"),"master","master"]);
  assert.deepEqual(log.results.map(r=>r.round),[8,7,6,5,4,3,2,1]);
  assert.deepEqual(uses,Array(3).fill("stamina_medium"));
  assert.deepEqual(exits,[2,3,1]);
});
test("unrecognized start, active room or extra quota spend prevents retry and leave",async()=>{
  for(const mode of ["lateUnknown","latePlaying","lateSpent","lateRoster"]){
    const {log,starts,uses,syncs,exits}=await goldRun(mode);
    assert.equal(log.state,"review",log.stage);
    assert.equal(starts.length,3);
    assert.equal(log.rounds,3);
    assert.equal(syncs,mode==="lateUnknown"?0:1);
    assert.deepEqual(uses,[]);assert.deepEqual(exits,[]);
  }
});

// On round six the character reports 24 after one small bottle, while the
// room can still reject the host using its pre-refill value (4).
async function staleRoom(mode){
  let room,host,connections=0,creates=0,starts=0,settles=0,syncs=0;
  const refusal={roomId:"same",message:"a 体力不足（需要20，当前4）"};
  const f=await campaign({room:undefined,apiBase:"https://fixture.invalid",prepare:async()=>async()=>"ok",
    socketFactory(){
      const s=new EventEmitter(),id=++connections;
      s.on("game_leave_room",p=>s.emit("game_left_room",p));
      s.connected=true;s.disconnect=()=>{s.connected=false;};
      queueMicrotask(()=>s.emit("authenticated",{success:true}));
      const player={id,isHost:id===1};
      s.on("game_create_room",v=>{
        creates++;host=s;
        room={id:"same",players:[player],gameType:v.gameType,hasPassword:!!v.roomPassword,
          difficulty:v.difficulty,dungeonType:v.dungeonType,status:"waiting"};
        s.emit("game_room_created",{room});
      });
      s.on("game_join_room",()=>{room.players.push(player);s.emit("game_room_joined",{room});});
      s.on("game_player_ready",()=>{
        host.emit("game_player_ready_changed",{roomId:"same",playerId:id,isReady:true});
        if(mode==="ready"&&settles===5&&!syncs)host.emit("game_error",refusal);
      });
      s.on("game_rejoin_room",v=>{
        assert.equal(v.roomId,"same");assert.equal(v.userId,1);
        syncs++;
        if(mode==="spent")f.actors[1].left[0]=0;
        if(mode==="regress")f.actors[0].stamina=4;
        if(mode==="playing")room.status="playing";
        if(mode==="changed")room.players[1].id=42;
        s.emit("game_room_updated",{room});
      });
      s.on("game_start",()=>{
        starts++;
        if(settles===5&&(!syncs||mode==="twice")){
          if(mode==="started")s.emit("game_started",{roomId:"same"});
          if(mode==="other")return s.emit("game_error",{message:"当前次数不足"});
          s.emit("game_error",refusal);
          return;
        }
        s.emit("team_dungeon_prepare",{battleToken:"round"+starts,roomId:"same",
          teamFighters:room.players.map(p=>({userId:p.id})),difficulty:room.difficulty,dungeonType:room.dungeonType});
      });
      s.on("team_dungeon_settle",()=>{
        settles++;
        for(const a of f.actors){a.left[0]--;a.stamina-=20;}
        s.emit("team_dungeon_complete",{roomId:"same"});
        s.emit("game_room_reset",{roomId:"same"});
      });
      return s;
    }});
  for(const [i,a] of f.actors.entries()){
    a.left=[6,0,0,0,0,0,0];a.stamina=i?120:104;a.costs[0]=20;
  }
  const log=await f.run();
  assert.equal(creates,1);assert.deepEqual(f.uses,["stamina_small"]);
  assert.equal(settles,log.rounds);
  return {log,starts,syncs};
}
test("recover from a stale stamina refusal at ready or start without another potion or room",async()=>{
  for(const mode of ["ready","start"]){
    const {log,starts,syncs}=await staleRoom(mode);
    assert.equal(log.state,"done",log.stage);
    assert.equal(log.rounds,6);assert.equal(syncs,1);assert.equal(starts,mode==="ready"?6:7);
    assert.match(log.roomCheck,/第 6 轮.*当前4.*a 24、b 20/);
  }
});
test("limit retries and stop on ambiguous start, changed party, quota or stamina rollback",async()=>{
  for(const mode of ["started","other","spent","changed","playing","regress","twice"]){
    const {log,starts,syncs}=await staleRoom(mode);
    assert.equal(log.rounds,5,mode);
    assert.equal(starts,mode==="twice"?7:6,mode);
    assert.equal(syncs,["started","other"].includes(mode)?0:1,mode);
    assert.equal(log.state,["regress","twice"].includes(mode)?"stopped":"review",mode);
    assert.doesNotMatch(log.stage,/a · a 体力/);
  }
});
