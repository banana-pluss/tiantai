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

export function defaultRoomName(id){
  return "天台秘境-"+id.slice(-6);
}

// One connection set per task, with a separate battle token for each round.
export function dungeonSession({connect,save,signal,party,engine=prepareDungeonEngine,delay=sleep,now=Date.now}) {
  const sockets=[],joined=new Set(),settled=new Set();
  let room,fault,prepared,started=false,submitted=false,complete,reset=false,closed=false;
  let initial,expectedType,denied,starting=false,confirmed=false,roomVersion=0;
  let switching,entering,occupied=false,conflict=false;
  const settledGames=new Set(),notified=new Set();
  let gameId,lateNotice=false,checkingSettlement=false;
  let guests=[];
  const all=members=>[...members,...guests];
  const fail=message=>{fault??=Error(message);};
  function guard() {
    check(!closed,"房间已关闭");
    if(signal.aborted)throw Error("任务已停止");
    if(fault)throw fault;
    party?.guard();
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
  function listen(s,i,m) {
    function on(name,handle) {
      s.on(name,(p={})=>{
        if(closed||fault||signal.aborted||p?.roomId!=null&&room&&!same(p.roomId,room.id))return;
        try{handle(p);}catch(e){fault=e;}
      });
    }
    on("disconnect",()=>fail(m.name+" 连接断开"));
    on("game_you_were_kicked",()=>fail(m.name+" 已被移出房间"));
    for(const event of ["game_error","team_dungeon_error"])on(event,p=>{
      const message=String(p.message||"官网拒绝操作").trim().slice(0,100);
      if(entering===i&&/已(?:经)?在其[他它]房间/.test(message)){
        occupied=true;
        const note=initial.some(x=>x.used)?"已停止补药":"本次未用药";
        return fail(m.name+" 已在其他房间，"+note+"。请在官网确认并退出原房间后再试");
      }
      const match=message.match(/^(.+?)\s*体力不足\s*[（(]需要\s*(\d+)\s*[,，]\s*当前\s*(\d+)[）)]$/);
      // Some lobby errors also reach the host. Require an unambiguous
      // match to the pending player before acting on another socket.
      const pending=initial[entering];
      const named=match&&pending?initial.filter(x=>[x.name,x.username].includes(match[1].trim())):[];
      const entry=pending&&(p.playerId!=null?same(p.playerId,pending.userId):
        named.length?named.length===1&&named[0]===pending:entering===i);
      if(match&&(entry||switching||starting&&!confirmed&&!prepared&&!submitted)&&Number(match[3])<Number(match[2])){
        // The game may send the same refusal to several sockets.
        if(denied&&denied.message!==message)return fail("房间返回多条不同的体力提示，请核对官网");
        denied={message,required:Number(match[2]),phase:entry?(entering?"队员入房":"房主建房"):switching?"切换秘境":started?"开战":"准备"};
        return;
      }
      fail(match||message.startsWith(m.name+" ")?message:m.name+" · "+message);
    });
    on("game_room_joined",p=>{
      if(!same(p.room?.id,room?.id))return fail("加入的房间不符");
      room=p.room;joined.add(i);
      if(i===0)roomVersion++;
    });
    on("game_started",p=>{
      const token=p.battleToken??p.gameData?.battleToken;
      const id=p.gameData?.id??p.gameId;
      const ref=p.roomId??p.room?.id??p.gameData?.roomId;
      const matchesRoom=same(ref,room?.id)||(ref==null&&p.gameType==="team_dungeon"&&!!room);
      const wrongType=p.gameType&&p.gameType!=="team_dungeon";
      if(!wrongType&&matchesRoom&&(token?settled.has(token):id!=null&&settledGames.has(id)))return;
      // Team sockets are independent. A member may receive its first start
      // notification after the leader has received the settlement.
      if(complete&&!checkingSettlement&&!switching&&!denied&&i!==0&&!notified.has(i)&&
         matchesRoom&&!wrongType&&!token&&id==null){
        notified.add(i);
        lateNotice=true;
        return;
      }
      if(wrongType||!started||denied||switching||complete||
         (id!=null&&gameId!=null&&!same(id,gameId))||(token&&prepared&&token!==prepared.battleToken)){
        conflict=true;
        const phase=switching?"切换秘境时":denied?"体力被拒后":complete?"结算后":started?"本轮开战时":"发起开战前";
        return fail("房间开战状态冲突 · "+phase+"收到 "+m.name+" 的异常开战通知，请核对官网房间和次数");
      }
      notified.add(i);
      gameId??=id;
      confirmed=true;
    });
    if(i!==0)return;
    party?.observe(s,()=>room);
    on("game_room_created",p=>{if(!room)room=p.room;});
    on("game_room_updated",p=>{
      if(!same(room?.id,p.room?.id))return;
      room=p.room;
      roomVersion++;
      if(submitted&&room.status==="waiting")reset=true;
    });
    on("game_room_reset",p=>{
      if(!room||!same(p.roomId,room.id))return;
      if(started&&!submitted)return fail("战斗中房间意外重置");
      if(p.players?.length)room.players=p.players;
      else for(const player of room.players)player.isReady=!!player.isHost;
      room.status="waiting";
      if(submitted)reset=true;
    });
    on("team_dungeon_type_changed",p=>{
      if(p.dungeonType&&p.dungeonType!==(switching||expectedType))fail("秘境被意外切换");
    });
    on("game_player_joined",p=>{
      if(same(room?.id,p.roomId)&&!room.players.some(x=>same(playerId(x),playerId(p.player))))room.players.push(p.player);
    });
    for(const event of ["game_host_changed","game_player_left","game_room_closed","game_room_disbanded"])
      on(event,()=>{if(room&&!(event==="game_player_left"&&party?.isWaiting()))fail("房间或成员发生变化，已暂停");});
    on("game_player_ready_changed",p=>{
      const player=room?.players?.find(x=>same(playerId(x),p.playerId));
      if(player)player.isReady=p.isReady;
    });
    on("team_dungeon_prepare",p=>{
      if(settled.has(p.battleToken))return;
      if(!started||denied||!p.battleToken)return fail("未确认本轮战斗");
      if(prepared&&prepared.battleToken!==p.battleToken)return fail("战斗已变化");
      prepared??=p;
    });
    on("team_dungeon_complete",p=>{
      if(!submitted||complete||(p.battleToken&&p.battleToken!==prepared.battleToken))return;
      complete=p;
      settled.add(prepared.battleToken);
      if(gameId!=null)settledGames.add(gameId);
    });
  }
  async function open(team,members,recoverEntry){
    initial=members;
    const leader=members[0];
    expectedType=team.type;
    for(const [i,m] of members.entries()){
      guard();
      const socket=await connect(m);
      sockets.push(socket);listen(socket,i,m);
    }
    const roomPassword=party?.password??randomBytes(10).toString("base64url");
    for(const [i,m] of members.entries()){
      entering=i;
      const done=()=>i?joined.has(i):!!room;
      const stage=i?m.name+" 入房":"队长创建密码房";
      for(let attempt=0;attempt<2;attempt++){
        await save({stage:(attempt?"补药复查后重试 · ":"")+stage,creating:true});
        check(!done(),"入房结果已变化，请核对官网");
        denied=undefined;
        if(i)send(i,"game_join_room",{userId:m.userId,username:m.username,experience:m.experience||0,roomPassword});
        else send(0,"game_create_room",{userId:leader.userId,username:leader.username,roomName:team.roomName||defaultRoomName(team.id),
          gameType:"team_dungeon",roomPassword,betAmount:0,maxPlayers:4,dungeonType:team.type,difficulty:team.difficulty});
        await wait(()=>done()||denied,stage+"超时");
        if(!denied)break;
        check(!done(),"入房确认与体力提示冲突，请核对官网");
        const reason=denied.phase+" · "+denied.message;
        await save({creating:false,roomCheck:reason,stage:reason});
        if(party)throw Error(reason+"。自由组队开战前不会用药，请先在官网补足入房体力");
        if(attempt||!recoverEntry)throw Error(reason+"，已停止，未重复用药");
        await recoverEntry(m,denied);
        verifyParty(team,members);
      }
      entering=undefined;
      if(!party)validate(room,team,members.slice(0,i+1));
      if(i===0)await save({stage:"等待队员入房并准备",roomId:room.id});
    }
  }
  async function gather(team,members){
    await open(team,members);
    await save({stage:"等待官网玩家加入，请在自由组队中点击开始",creating:false});
    guests=await party.hold(members,guard);
    validate(room,team,all(members));
    room.status??="waiting";
    reset=true;
    party.running();
  }
  async function waitGuests(team,members){
    if(!guests.length)return;
    const ready=()=>guests.every(m=>room.players.some(p=>same(playerId(p),m.userId)&&p.isReady));
    if(!ready())await save({stage:"原房间连刷，等待官网玩家再次准备"});
    await wait(ready,"官网玩家未再次准备，已停止连刷",180000);
    validate(room,team,all(members));
  }
  async function syncRoom(members,reason="体力不足后"){
    await delay(1000);
    const version=roomVersion;
    send(0,"game_rejoin_room",{userId:members[0].userId});
    await wait(()=>roomVersion>version,reason+"未收到原房间状态，未重试",8000);
    check(room.status==="waiting","原房间未确认等待开战，未重试");
  }
  async function checkSettlement(team,members,verifyQuota){
    checkingSettlement=true;
    guard();
    if(!lateNotice)return;
    // Do not start, refill or leave on an ambiguous broadcast. Read the
    // original room and verify the exact cost of the one recorded round.
    await save({stage:"结算后收到队员开战通知，正在复查原房间和全队次数"});
    await wait(()=>reset,"结算后未确认房间重置，请核对官网",20000);
    check(room.status==="waiting","结算后房间未处于等待状态，请核对官网");
    await syncRoom(members,"结算后");
    validate(room,team,all(members));
    await verifyQuota();
    guard();
    check(room.status==="waiting","复查时房间状态已变化，请核对官网");
    validate(room,team,all(members));
    lateNotice=false;
    await save({roomCheck:"结算后收到延迟开战通知，已确认原房间等待中、全队仅消耗一轮，继续连刷"});
  }
  async function resume(team,members,{refill,recheck,recoverEntry}={}){
    guard();
    if(!room){
      if(!refill)return;
      // Try entry first. Only an explicit low-stamina refusal on the
      // pending player allows a targeted refill and retry.
      await open(team,members,recoverEntry);
      room.status??="waiting";
      reset=true;
    }
    check(initial.length===members.length&&members.every((m,i)=>same(m.userId,initial[i].userId)&&m.token===initial[i].token),
      "秘境队员或登录状态发生变化");
    await save({stage:"等待原房间返回准备状态"});
    await wait(()=>reset&&room.status==="waiting","官网未确认原房间可继续，已停止，未重新建房",20000);
    const current={...team,type:expectedType};
    validate(room,current,all(members));
    await waitGuests(current,members);
    await save({creating:false});
    // The server can reject change_type for low stamina before anyone readies.
    await refill?.();
    verifyParty(team,members);
    if(team.type!==expectedType){
      switching=team.type;
      try{
        for(let attempt=0;attempt<2;attempt++){
          await save({stage:"队长在原房间切换秘境"});
          verifyParty(team,members);
          denied=undefined;
          send(0,"team_dungeon_change_type",{dungeonType:switching});
          await wait(()=>denied||room.status==="waiting"&&room.dungeonType===switching,"原房间切换秘境未确认，已停止");
          if(!denied)break;
          if(attempt||!recheck)throw Error("切换秘境仍被拒绝 · "+denied.message);
          await save({stage:"切换秘境被拒绝，正在复查",roomCheck:"切换秘境 · "+denied.message});
          await syncRoom(members);
          validate(room,current,all(members));
          await recheck(denied);
          await refill();
        }
        expectedType=switching;
      }finally{switching=undefined;}
    }
    validate(room,team,all(members));
    if(current.type!==team.type)await waitGuests(team,members);
  }
  async function startRound(team,members,beforeStart,reused){
    const ready=m=>room.players.some(p=>same(playerId(p),m.userId)&&p.isReady);
    for(let i=1;!denied&&i<members.length;i++)if(!members[i].guest&&!ready(members[i]))send(i,"game_player_ready",{userId:members[i].userId,isReady:true});
    await wait(()=>denied||members.slice(1).every(ready),"等待准备超时",guests.length?180000:15000);
    if(denied)return;
    await save({stage:"准备开战"});
    validate(room,team,members);
    check(members.slice(1).every(ready),"队员准备状态发生变化");
    // The room snapshot can predate a refill. Prefer a fresh character query.
    if(beforeStart){
      try{await beforeStart();}
      catch(e){await save({creating:false});throw e;}
    }else for(const p of room.players){
      const m=members.find(x=>same(x.userId,playerId(p)));
      if(m.cost>0){
        // The reset packet can still contain the profile from before a refill.
        const stamina=reused?m.stamina:p.teamDungeonProfile?.stamina;
        if(stamina!=null&&Number(stamina)<m.cost){
          await save({creating:false});
          throw Error(m.name+" 体力不足，本次任务结束");
        }
        check(stamina!=null&&Number(stamina)>=m.cost,m.name+" 体力未确认");
      }
    }
    guard();
    if(denied)return;
    validate(room,team,members);
    check(members.slice(1).every(ready),"体力复查时准备状态已变化");
    started=true;
    send(0,"game_start",{userId:members[0].userId});
    await wait(()=>prepared||denied,"等待战斗数据超时",30000);
  }
  async function play({team,members,beforeStart,recheck}){
    members=all(members);
    const calculate=await engine();
    const reused=!!room;
    if(!reused)await open(team,members);
    else{
      guard();
      check(reset&&room.status==="waiting","房间尚未返回准备状态");
      validate(room,team,members);
      await save({creating:true,stage:"原房间重新准备"});
    }
    prepared=complete=denied=undefined;
    notified.clear();
    gameId=undefined;
    checkingSettlement=false;
    started=submitted=reset=confirmed=false;
    starting=true;
    // Give the existing room a chance to receive the inventory update before
    // readying players. Never infer a second dose from a stale room profile.
    if(reused&&members.some(m=>m.confirmedStamina!=null)){
      const until=now()+1200;
      while(!denied&&now()<until&&members.some(m=>m.confirmedStamina!=null&&
        Number(room.players.find(p=>same(playerId(p),m.userId))?.teamDungeonProfile?.stamina)<m.cost)){
        guard();
        await delay(120);
      }
      guard();
      validate(room,team,members);
    }
    await startRound(team,members,beforeStart,reused);
    if(denied&&recheck){
      // Only an explicit pre-battle rejection permits one more attempt. A
      // timeout or a battle token can never enter this path.
      started=false;
      await save({stage:denied.message+"，正在复查原房间和全队次数",roomCheck:denied.phase+" · "+denied.message});
      await syncRoom(members);
      validate(room,team,members);
      check(room.status==="waiting","原房间未确认等待开战，未重试");
      await recheck(denied);
      guard();
      validate(room,team,members);
      check(room.status==="waiting","原房间状态已变化，未重试");
      denied=undefined;
      await startRound(team,members,beforeStart,true);
    }
    starting=false;
    if(denied){
      started=false;
      await save({creating:false});
      throw Error(denied.message+"，房间仍拒绝开战，已停止");
    }
    check(prepared.dungeonType===team.type&&prepared.difficulty===team.difficulty&&
      prepared.teamFighters?.length===members.length&&members.every(m=>prepared.teamFighters.some(p=>same(p.user_id??p.userId,m.userId))),
      "战斗数据与队伍不一致");
    const secure=await calculate(prepared);
    await save({stage:"等待官网结算"});
    submitted=true;
    send(0,"team_dungeon_settle",{battleToken:prepared.battleToken,secure});
    try{await wait(()=>complete,"结算超时，请核对官网",45000);}
    catch(e){
      // Preserve an accepted result before checkSettlement surfaces a
      // subsequent conflicting start. Other failures still stop immediately.
      if(!complete||!conflict)throw e;
    }
    return {roomId:room.id,rewards:drops(complete,members),floors:complete.floorsCleared??null,died:complete.died===true};
  }
  async function close(){
    if(closed)return;
    closed=true;
    const failed=[],waiting=new Set();
    let disbanded=false;
    const matches=p=>same(p?.gameRoomId??p?.lobbyRoomId??p?.roomId??p?.room?.id,room?.id);
    const accepted=p=>[p?.success,p?.ok].every(v=>v===undefined||v===true||v===1)&&!p?.error;
    const closedRoom=p=>{
      if(!matches(p)||!accepted(p))return;
      disbanded=true;
      for(const finish of waiting)finish(true);
    };
    const closingEvents=["game_room_disbanded","game_room_closed"];
    for(const s of sockets)for(const event of closingEvents)s.on(event,closedRoom);
    async function leave(i){
      const s=sockets[i];
      try{
        if(disbanded||!room?.id||conflict||lateNotice||(started&&!complete)||(i!==0&&!joined.has(i)))return;
        if(!s.connected){failed.push(initial[i].name);return;}
        // Socket.IO disconnect can discard a queued leave. Wait for the
        // official acknowledgement, including on cancellation or errors.
        const ok=await new Promise(resolve=>{
          const finish=ok=>{
            clearTimeout(timer);
            waiting.delete(finish);
            s.off("game_left_room",ack);
            s.off("game_error",rejected);
            s.off("disconnect",lost);
            resolve(ok);
          };
          const ack=p=>{
            const who=p?.userId??p?.playerId??p?.player?.userId??p?.player?.id;
            if(matches(p)&&(who==null||same(who,initial[i].userId)))finish(accepted(p));
          };
          const rejected=p=>{if(matches(p))finish(false);};
          const lost=()=>finish(false);
          const timer=setTimeout(lost,5000);
          waiting.add(finish);
          s.on("game_left_room",ack);
          s.on("game_error",rejected);
          s.on("disconnect",lost);
          try{s.emit("game_leave_room",{roomId:room.id,userId:initial[i].userId});}
          catch{finish(false);}
        });
        if(!ok)failed.push(initial[i].name);
      }finally{s.disconnect();}
    }
    try{
      await Promise.all(sockets.slice(1).map((_,i)=>leave(i+1)));
      if(sockets.length)await leave(0);
      if(!disbanded&&failed.length)return failed.join("、")+" 退房未确认，请在官网检查原房间";
    }finally{
      for(const s of sockets)for(const event of closingEvents)s.off(event,closedRoom);
    }
  }
  function verifyParty(team,members){
    guard();
    if(entering!==undefined){
      if(entering===0){
        check(!room,"建房已确认，停止补药");
        return;
      }
      check(!joined.has(entering)&&(!room?.status||room.status==="waiting"),"入房状态已变化，停止补药");
      validate(room,team,members.slice(0,entering));
      return;
    }
    check(room?.status==="waiting","房间未处于等待状态，已停止");
    validate(room,{...team,type:expectedType},all(members));
    check(guests.every(m=>room.players.some(p=>same(playerId(p),m.userId)&&p.isReady)),"官网玩家准备状态已变化");
  }
  return {resume,play,close,guard,gather,verifyParty,checkSettlement,get occupied(){return occupied;},get conflict(){return conflict||lateNotice;}};
}
