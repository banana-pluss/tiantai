import {randomBytes} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {prepareDungeonEngine} from "./boss-engine.js";

const same=(a,b)=>a!=null&&b!=null&&String(a)===String(b);
const playerId=p=>p.id??p.userId;
function check(ok,reason){if(!ok)throw Error(reason);}
function validate(room,team,members) {
  check(room?.id && room.gameType==="team_dungeon" && room.hasPassword===true,"未确认秘境密码房");
  check(room.dungeonType===team.type && room.difficulty===team.difficulty,"秘境类型或难度不符");
  check(Array.isArray(room.players)&&room.players.length===members.length&&members.every(m=>
    room.players.some(p=>same(playerId(p),m.userId))),"秘境成员与保存的队伍不一致");
  const host=room.players.find(p=>p.isHost);
  check(host&&same(playerId(host),members[0].userId),"房主与指定队长不符");
}
function drops(packet,members) {
  return members.map(m=>{
    const row=packet.lootSummaries?.find(x=>same(x.userId,m.userId));
    const items=(row?.loot||[]).slice(0,80).map(x=>String(x.name||"物品").slice(0,48)+" ×"+(Number(x.quantity)||1));
    if(Number(row?.forgeStones)>0)items.push("锻造石 ×"+Number(row.forgeStones));
    return {name:m.name,items,reported:!!row};
  });
}

export async function runDungeon({team,members,connect,save,signal,beforeStart=()=>{},engine=prepareDungeonEngine,delay=sleep,now=Date.now}) {
  const calculate=await engine();
  const sockets=[],joined=new Set(),leader=members[0];
  let room,fault,prepared,started=false,submitted=false,complete;
  const fail=message=>{fault??=Error(message);};
  function guard() {
    if(signal.aborted)throw Error("任务已停止");
    if(fault)throw fault;
    check(sockets.every(s=>s.connected),"队员连接已断开");
  }
  function send(i,event,data) {
    guard();
    sockets[i].emit(event,{...data,...(room?{roomId:room.id}:{})});
  }
  async function wait(test,reason,timeout=15000) {
    const until=now()+timeout;
    while(true){
      guard();
      if(test())return;
      check(now()<until,reason);
      await delay(120);
    }
  }
  function listen(s,i) {
    const m=members[i];
    function on(name,handle) {
      s.on(name,(p={})=>{
        if(complete||fault||signal.aborted||p?.roomId!=null&&room&&!same(p.roomId,room.id))return;
        try{handle(p);}catch(e){fault=e;}
      });
    }
    on("disconnect",()=>fail(m.name+" 连接断开"));
    for(const event of ["game_error","team_dungeon_error"])on(event,p=>fail(m.name+" · "+String(p.message||"官网拒绝操作").slice(0,100)));
    on("game_room_joined",p=>{
      if(!same(p.room?.id,room?.id))return fail("加入的房间不符");
      room=p.room;joined.add(i);
    });
    if(i!==0)return;
    on("game_room_created",p=>{if(!room)room=p.room;});
    on("game_room_updated",p=>{if(same(room?.id,p.room?.id))room=p.room;});
    on("game_player_joined",p=>{
      if(same(room?.id,p.roomId)&&!room.players.some(x=>same(playerId(x),playerId(p.player))))room.players.push(p.player);
    });
    for(const event of ["game_host_changed","game_player_left","game_room_closed","game_room_disbanded","team_dungeon_type_changed"])
      on(event,()=>{if(room)fail("房间或成员发生变化，已暂停");});
    on("game_player_ready_changed",p=>{
      const player=room?.players?.find(x=>same(playerId(x),p.playerId));
      if(player)player.isReady=p.isReady;
    });
    on("team_dungeon_prepare",p=>{
      if(!started||!p.battleToken)return fail("未确认本轮战斗");
      if(prepared&&prepared.battleToken!==p.battleToken)return fail("战斗已变化");
      prepared??=p;
    });
    on("team_dungeon_complete",p=>{if(submitted)complete=p;});
  }
  try {
    for(const [i,m] of members.entries()){
      guard();
      const socket=await connect(m);
      sockets.push(socket);listen(socket,i);
    }
    const roomPassword=randomBytes(10).toString("base64url");
    await save({stage:"队长创建密码房",creating:true});
    send(0,"game_create_room",{userId:leader.userId,username:leader.username,roomName:"天台秘境-"+now().toString().slice(-6),
      gameType:"team_dungeon",roomPassword,betAmount:0,maxPlayers:4,dungeonType:team.type,difficulty:team.difficulty});
    await wait(()=>room,"建房超时");
    validate(room,team,[leader]);
    await save({stage:"等待队员入房并准备",roomId:room.id});
    for(let i=1;i<members.length;i++){
      const m=members[i];
      send(i,"game_join_room",{userId:m.userId,username:m.username,experience:m.experience||0,roomPassword});
      await wait(()=>joined.has(i),m.name+" 入房超时");
      validate(room,team,members.slice(0,i+1));
    }
    const ready=m=>room.players.some(p=>same(playerId(p),m.userId)&&p.isReady);
    for(let i=1;i<members.length;i++)if(!ready(members[i]))send(i,"game_player_ready",{userId:members[i].userId,isReady:true});
    await wait(()=>members.slice(1).every(ready),"等待准备超时");
    await save({stage:"准备开战"});
    validate(room,team,members);
    check(members.slice(1).every(ready),"队员准备状态发生变化");
    for(const p of room.players){
      const m=members.find(x=>same(x.userId,playerId(p)));
      if(m.cost>0){
        const stamina=p.teamDungeonProfile?.stamina;
        if(stamina!=null&&Number(stamina)<m.cost){
          await save({creating:false});
          throw Error(m.name+" 体力不足，本次任务结束");
        }
        check(stamina!=null&&Number(stamina)>=m.cost,m.name+" 体力未确认");
      }
    }
    beforeStart();
    started=true;
    send(0,"game_start",{userId:leader.userId});
    await wait(()=>prepared,"等待战斗数据超时",30000);
    check(prepared.dungeonType===team.type&&prepared.difficulty===team.difficulty&&
      prepared.teamFighters?.length===members.length&&members.every(m=>prepared.teamFighters.some(p=>same(p.user_id??p.userId,m.userId))),
      "战斗数据与队伍不一致");
    const secure=await calculate(prepared);
    await save({stage:"等待官网结算"});
    submitted=true;
    send(0,"team_dungeon_settle",{battleToken:prepared.battleToken,secure});
    await wait(()=>complete,"结算超时，请核对官网",45000);
    return {rewards:drops(complete,members),floors:complete.floorsCleared??null,died:complete.died===true};
  } finally {
    for(let i=sockets.length-1;i>=0;i--){
      const s=sockets[i];
      if(room&&s.connected&&(complete||!started)&&(i===0||joined.has(i)))
        s.emit("game_leave_room",{roomId:room.id,userId:members[i].userId});
      s.disconnect();
    }
  }
}
