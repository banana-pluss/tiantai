import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { auctionBook, rewardsFor } from "./furnace-auction.js";
import { accepted, matchesRoom, leaveMember } from "./furnace-exit.js";
import { redact } from "./utils.js";
import { requestRooms, roomSnapshot } from "./furnace-history.js";

function requireState(ok, message) { if (!ok) throw Error(message); }
const same = (a,b) => a != null && b != null && String(a) === String(b);
const targets = {R1:"左门",R6:"右门",R8:"阿戈隆"};
// One red team has three members. The official lobby has three team slots.
const roomCapacity=9;
function checkCapacity(value){
  requireState(String(value)===String(roomCapacity),
    "官网房间上限"+(Number.isSafeInteger(Number(value))&&value!=null?"为 "+Number(value)+" 人":"未确认")+
    "，需要 9 人房，未开战");
}

function checkMode(room) {
  requireState(room?.id && room.gameType === "lost_furnace", "未确认失落熔炉房间");
  requireState(room.furnaceMode === "challenge" && !room.furnaceAssistMode &&
    !room.furnacePractice && !room.practice && !room.assistMode, "未确认正常挑战，禁止助力和练习房");
  requireState((room.furnaceDifficulty ?? room.difficulty) === "hard" && room.hasPassword === true,
    "未确认困难难度或密码保护");
}
function checkHost(room,leader,required=true){
  const hosts=room.players?.filter(p=>p.isHost)??[];
  const marked=hosts[0]?.id??hosts[0]?.userId;
  const owner=room.players?.find(p=>same(p.id??p.userId,leader.userId));
  requireState((!required||room.hostId!=null||hosts.length===1)&&
    (room.hostId==null||same(room.hostId,leader.userId))&&owner?.isHost!==false&&
    (!hosts.length||hosts.length===1&&same(marked,leader.userId)),
    "房主未确认或已变化，必须由原队长担任房主，已停止操作");
}
export function checkRoom(room, members) {
  checkMode(room);
  requireState(room.players?.length === members.length && members.every(m =>
    room.players.some(p => same(p.id ?? p.userId,m.userId))), "房内成员与名单不一致");
}

function assigned(teams, members) {
  const red = teams?.red;
  return red?.length === members.length && members.every((m,i) =>
    red.some(p => same(p.userId,m.userId) && !!p.isCaptain === (i===0))) &&
    Object.entries(teams).every(([key,rows]) => key==="red" || !rows?.length);
}

// Pick an interior point, including for non-convex room polygons.
export function destination(points) {
  requireState(Array.isArray(points) && points.length >= 3 &&
    points.every(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])), "官网地图缺少房间坐标");
  const ys = points.map(p=>p[1]);
  const min = Math.min(...ys), max = Math.max(...ys);
  let best = 0, target;
  for (let step=1; step<=9; step++) {
    const y = Math.round(min + (max-min)*step/10);
    const xs = [];
    for (let i=0; i<points.length; i++) {
      const [x1,y1] = points[i], [x2,y2] = points[(i+1)%points.length];
      if ((y1>y)!==(y2>y)) xs.push(x1+(x2-x1)*(y-y1)/(y2-y1));
    }
    xs.sort((a,b)=>a-b);
    for (let i=1; i<xs.length; i+=2) {
      const width = xs[i]-xs[i-1];
      const score = width * (1-Math.abs(step-5)/10);
      if (score > best) { best = score; target = {x:Math.round((xs[i]+xs[i-1])/2),y}; }
    }
  }
  requireState(target,"无法确定房间位置");
  return target;
}

export async function runFurnace({members,connect,save,signal,party,recheck,checkFighter,now=Date.now,delay=sleep}) {
  members=members.slice();
  const observer=party && members.length>1?1:0;
  const sockets = [];
  const [leader] = members;
  const fighter=party?null:members[2];
  requireState(party || (members.length===3 && new Set(members.map(m=>String(m.userId))).size===3),"固定队伍需三名不同角色");
  let exiting=false, left=false, detached=false;
  let redStatus="未收到更新", exitSource="", lobbyStatus="", lobbyRequested=false;
  let lobbyConflict=false,lobbyPair=false,preparingFollow=false,followAfterStart=false;
  function recordExit(source){
    left=true;
    exitSource ||= source;
  }
  const battleRosters={};
  const online=()=>exiting?members.slice(0,2):members;
  // The server can keep the original formation and battle slots after a lobby exit.
  // Neither a formation change nor a player count alone proves who left.
  const lobbyRoster=rows=>exiting && rows?.length===2 ? online() : members;
  const teamMatches=()=>assigned(game.teams,online())||exiting&&assigned(game.teams,members);
  const redDescription=()=>assigned(game.teams,online())?"仅队长和队员":
    assigned(game.teams,members)?"保留原三人编队":"名单与原分组不符";
  const game = {playerPositions:{},doorStatus:{},clearedRooms:[],followState:{}};
  let room, fault, started=false, prepared=false, boss=false, complete, auctionDone=false;
  let leaving=false, roomClosed=false, hostChanged=false;
  let target, battle, result, joinedCount=0, pendingJoin, pendingCreation=false;
  let rejectedCreate=false, rejectedJoin=false, checkingCapacity=false, roomName, password, phase="连接大厅";
  function rejection(i,event,p) {
    const raw=[p?.message,p?.msg,p?.reason,p?.error?.message,p?.error,p].find(v=>typeof v==="string"&&v.trim());
    const code=typeof p?.code==="string"&&/^[A-Z0-9_]{1,48}$/.test(p.code)?p.code:"";
    let reason=raw||code||"官网未提供原因";
    for(const secret of [password,...members.flatMap(m=>[m.password,m.token])])
      if(secret)reason=reason.replaceAll(secret,"[已隐藏]");
    reason=redact(reason).replace(/\s+/g," ").trim().slice(0,76);
    const occupied=/已(?:经)?在其[他它]房间|已(?:经)?在房间中|已加入其[他它]房间/.test(reason);
    const denied=occupied||/无法(?:创建|加入)|不能(?:创建|加入)|禁止(?:创建|加入)|房间密码错误|房间已满|次数不足/.test(reason);
    // An unscoped error can also originate from another lobby operation.
    const own=(p?.userId??p?.playerId)==null||same(p.userId??p.playerId,members[i].userId);
    if(preparingFollow&&own&&i>0&&["game_error","furnace_error","furnace_follow_state"].includes(event)&&
       (/游戏(?:尚|还)?(?:未|没|没有)开始|开局后才能跟随|游戏开始后才能跟随/.test(reason)||code==="GAME_NOT_STARTED")){
      followAfterStart=true;
      return;
    }
    if(own&&event==="game_error"&&denied){
      if(i===0&&pendingCreation&&!room&&!p?.roomId&&!p?.room?.id)rejectedCreate=true;
      if(i===pendingJoin)rejectedJoin=true;
    }
    const hint=occupied?" 请先在游戏大厅确认并退出原房间":"";
    fail(members[i].name+" · "+phase+" · "+reason+hint+" （"+event+"）");
  }
  const pendingAuction=[];
  const book = auctionBook({members, now, bidderIndex:observer, autoBid:party?party.bid===true:true,
    save:lots => save({lots}),
    send:request => emit(observer,"furnace_auction_bid",request)
  });
  function fail(reason) { fault ||= reason instanceof Error ? reason : Error(reason); }
  function guard() {
    if (signal.aborted) throw Error("已停止自动操作，请核对官网房间");
    if (fault) throw fault;
    requireState(!hostChanged,"官网房主已变化，已停止操作");
    party?.guard();
    // During exit, each socket is checked against its own leave acknowledgement.
    if (leaving || roomClosed) return;
    requireState(sockets.every((s,i)=>s.connected || (left && members[i]===fighter)),"队员连接已断开");
  }
  function emit(index,event,data={}) {
    guard();
    sockets[index].emit(event,{...(room ? {roomId:room.id} : {}),...data});
  }
  async function waitFor(test,message,timeout=15000,refresh=false) {
    const deadline = now()+timeout;
    let last = now();
    while (true) {
      guard();
      if (test()) return;
      if(now()>=deadline)throw Error(typeof message==="function"?message():message);
      if (refresh && now()-last>=4000) { emit(0,"furnace_sync"); last=now(); }
      await delay(120);
    }
  }
  function applyGame(p) {
    if (!p || p.error) return;
    if ((p.mode && p.mode!=="challenge") || p.practice || p.assistMode ||
        (p.difficulty && p.difficulty!=="hard")) return fail("战斗模式与困难挑战不符");
    for (const key of ["teams","mapInstance","followState","clearedRooms","roomBattleStatus",
      "bossCooldownUntil","bossCooldownUntilByUser"]) if (p[key]!=null) game[key]=p[key];
    Object.assign(game.playerPositions,p.playerPositions);
    Object.assign(game.doorStatus,p.doorStatus);
    if(exiting&&p.teams)redStatus=redDescription();
    if(game.teams&&!teamMatches())fail("开战后分队发生变化");
  }
  function auction(event,p,live=true) {
    if ((event==="finished" || p.status==="finished") && !accepted(p))
      return fail("拍卖结算未确认，请在官网核对原房间");
    if (!complete) {
      pendingAuction.push({event,p});
      return;
    }
    if (!complete.auctionActive) return;
    book.record(event,p,live).then(()=>{ if (book.finished) auctionDone=true; }).catch(fail);
    if (live && !book.finished && event==="update" && p.currentLot && !Object.hasOwn(p,"currentBid")) emit(observer,"furnace_auction_sync");
  }
  function attach(socket,i) {
    function on(event,fn,lateSettlement=false) {
      socket.on(event,(p={})=>{
        if (leaving || signal.aborted || fault || (detached && members[i]===fighter)) return;
        if (roomClosed && !(lateSettlement && book.finished && book.incomplete)) return;
        const id = p?.gameRoomId ?? p?.lobbyRoomId ?? (/^R\d+$/.test(p?.roomId) ? null : p?.roomId);
        if (room && id && !same(id,room.id)) return;
        try { fn(p); } catch (e) { fail(e); }
      });
    }
    // The server may close the lobby as the last auction result is being saved.
    if (members[i]!==fighter) for (const event of ["game_room_closed","game_room_disbanded"]) {
      socket.on(event,p=>{
        if (!matchesRoom(p,room?.id) || !accepted(p)) return;
        if (!complete && started) return fail("攻坚期间房间已关闭，请核对本场次数");
        roomClosed=true;
        if (!started && !leaving) fail("房间已关闭，请重新组队");
        if (complete?.auctionActive && !book.finished) fail("房间已关闭，拍卖结算未确认，请在官网核对");
      });
    }
    on("disconnect",()=>{
      if(!auctionDone&&!(left&&members[i]===fighter))fail(members[i].name+" 连接断开");
    });
    for (const event of ["game_error","furnace_error","furnace_failed","furnace_cycle_reset","furnace_boss_interrupted"])
      on(event,p=>rejection(i,event,p));
    if(members[i]===fighter)on("game_left_room",p=>{
      // This dedicated socket joined exactly one verified room and sent one
      // leave. The lobby can acknowledge it without echoing either ID.
      if(!exiting||!p||typeof p!=="object"||Array.isArray(p))return;
      if([p.roomId,p.gameRoomId,p.lobbyRoomId,p.room?.id].some(id=>id!=null&&!same(id,room.id))||
        [p.userId,p.playerId,p.player?.id,p.player?.userId].some(id=>id!=null&&!same(id,fighter.userId)))return;
      if(!accepted(p)||p.degraded)return rejection(i,"game_left_room",p);
      recordExit("打手退房回执");
    });
    if(members[i]!==fighter)on("game_player_left",p=>{
      const who=p.playerId??p.userId??p.player?.id??p.player?.userId;
      if(exiting&&same(who,fighter.userId)){
        if(matchesRoom(p,room.id)&&accepted(p)&&!p.degraded&&
          [p.playerId,p.userId,p.player?.id,p.player?.userId].every(id=>id==null||same(id,fighter.userId)))
          recordExit("原房间离开通知");
        return;
      }
      if(i===0&&!complete&&!party?.isWaiting())fail("有人离开队伍");
    });
    if (i===observer) {
      for (const [event,kind] of Object.entries({started:"started",bid_update:"update",lot_closed:"closed",finished:"finished",error:"error"}))
        on("furnace_auction_"+event,p=>{
          // The bidder's socket can outrun the host's final battle confirmation.
          if(boss || target==="R8") auction(kind,p);
        },kind==="closed"||kind==="finished");
    }
    // Keep monitoring ownership even during cancellation / ordered cleanup.
    socket.on("game_host_changed",p=>{
      if(!room||roomClosed||detached&&members[i]===fighter)return;
      const id=p?.gameRoomId??p?.lobbyRoomId??p?.roomId??p?.room?.id;
      if(id!=null&&!same(id,room.id))return;
      if(!same(p?.newHostId??p?.hostId??p?.room?.hostId,leader.userId))hostChanged=true;
    });
    on("furnace_follow_state",p=>{
      if(!started&&!preparingFollow)return;
      if(!accepted(p))return rejection(i,"furnace_follow_state",p);
      if(p.degraded)return;
      // Individual sockets can receive just one member's change.
      if(p.followState)Object.assign(game.followState,p.followState);
      if(i===0&&started&&p.teams)applyGame({teams:p.teams});
    });
    if (i!==0) return;
    socket.on("game_room_updated",p=>{
      if(!room||!same(p?.room?.id,room.id))return;
      try{checkHost(p.room,leader,false);}catch{hostChanged=true;}
    });
    on("game_rooms_list",p=>{
      if(!lobbyRequested||detached||!accepted(p)||p.degraded||!Array.isArray(p.rooms))return;
      lobbyRequested=false;
      const {row,message}=roomSnapshot(p.rooms,room.id,roomName);
      lobbyStatus=message;
      if(row?.hostId!=null&&!same(row.hostId,leader.userId))hostChanged=true;
      if(!row){
        if(p.rooms.some(r=>same(r?.id,room.id)))lobbyConflict=true;
        return;
      }
      lobbyConflict=!same(row.hostId,leader.userId)||row.status!=="playing"||row.currentPlayers!==2;
      if(lobbyConflict)return;
      lobbyPair=true;
      // A count alone does not identify the two players. Require the full
      // player list or a separate personal / room exit confirmation.
      if(Array.isArray(row.players)&&row.players.length){
        checkRoom({...room,...row},online());
        recordExit("大厅两人名单");
      }
      if(row.furnaceTeams)applyGame({teams:row.furnaceTeams});
    });
    party?.observe(socket,()=>room);
    if(party)for(const event of ["game_room_closed","game_room_disbanded","game_you_were_kicked"])
      on(event,()=>{if(!started&&room)fail("房间已关闭或房主变化，请重新组队");});
    on("game_room_updated",p=>{
      if (same(room?.id,p.room?.id)) {
        room={...room,...p.room};
        if((preparingFollow||started)&&accepted(p)&&!p.degraded&&p.room.furnaceFollowState)
          Object.assign(game.followState,p.room.furnaceFollowState);
        if (started && !boss) {
          checkRoom(room,lobbyRoster(room.players));
          if (exiting && accepted(p) && !p.degraded && p.room.players?.length===2) recordExit("原房间两人名单");
          if (exiting && accepted(p) && p.room.furnaceTeams) applyGame({teams:p.room.furnaceTeams});
        }
      }
    });
    on("game_player_ready_changed",p=>{
      const row=room?.players?.find(m=>same(m.id??m.userId,p.playerId));
      if(row) row.isReady=p.isReady;
    });
    on("game_player_joined",p=>{
      if(exiting&&!complete){
        const who=p.player?.id??p.player?.userId??p.playerId??p.userId;
        if(same(who,fighter.userId))fail("打手重新加入房间，已停止攻坚");
        else if(!online().some(m=>same(who,m.userId)))fail("有新成员加入房间，已停止攻坚");
      }
    });
    on("game_started",p=>{
      if (p.gameType && p.gameType!=="lost_furnace") fail("开战类型不符");
      if (p.room) {
        checkHost(p.room,leader,false);
        checkRoom(p.room,lobbyRoster(p.room.players));
      }
      if (p.gameData?.mode || p.gameData?.practice || p.gameData?.followState) applyGame(p.gameData);
    });
    on("furnace_team_updated",p=>{
      if(!accepted(p))return rejection(i,"furnace_team_updated",p);
      if (room && p.teams) room.furnaceTeams=p.teams;
      if (started) applyGame(p);
    });
    on("furnace_prepare",p=>{if(started){applyGame(p);prepared=true;}});
    on("furnace_sync_state",p=>{
      if(!started)return;
      if(!accepted(p))return rejection(i,"furnace_sync_state",p);
      applyGame(p);
      if(p.mapInstance)prepared=true;
    });
    on("furnace_positions",p=>{
      for(const row of p.players || []) game.playerPositions[String(row.userId)]=row;
    });
    on("furnace_door_status",p=>Object.assign(game.doorStatus,p.doorStatus || p));
    on("furnace_room_cleared",p=>{
      if (p.roomId && !game.clearedRooms.includes(p.roomId)) game.clearedRooms.push(p.roomId);
      for(const r of game.mapInstance?.rooms || []) if (p.unlockedRooms?.includes(r.id)) r.status="open";
    });
    on("furnace_battle_started",p=>{
      if (!target || p.roomId!==target || battle) return;
      const expected=detached&&p.membersInRoom?.length===members.length?members:online();
      if (detached && Array.isArray(p.membersInRoom)) {
        battleRosters[target]=p.membersInRoom.map(id=>members.find(m=>same(id,m.userId))?.name??"未知角色");
      }
      if (p.team && p.team!=="red" || p.starterUserId && !same(p.starterUserId,leader.userId) ||
          !Array.isArray(p.membersInRoom) || p.membersInRoom.length!==expected.length ||
          !expected.every(m=>p.membersInRoom.some(id=>same(id,m.userId)))) return fail("战斗参与者未匹配全队");
      battle=p;
      if (target==="R8") boss=true;
      if (p.settled) { result=p.settled; applyGame(result); }
    });
    on("furnace_battle_result",p=>{
      if (target!==p.targetRoomId || !battle || (battle.runId && p.runId && !same(p.runId,battle.runId))) return;
      result=p;
      applyGame(p);
    });
    on("furnace_complete",p=>{
      if (!boss || complete) return;
      if (!accepted(p) || p.practice || (p.mode && p.mode!=="challenge") || p.settlementNeedsReview) return fail("通关结算需核对");
      if (p.settlementStatus && p.settlementStatus!=="settled") return;
      complete=p;
      // The bidder and host can receive events in different orders. Restore
      // all prior observations, but bid only on a fresh post-settlement snapshot.
      if (p.auctionActive && p.auctionLots?.length) auction("inventory",{lots:p.auctionLots},false);
      for (const old of pendingAuction) auction(old.event,old.p,false);
      pendingAuction.length=0;
    });
  }
  async function prepare() {
    await save({stage:"连接大厅"});
    for (const [i,m] of members.entries()) {
      guard();
      const s = await connect(m);
      sockets.push(s);
      attach(s,i);
    }
    password=party?.password??randomBytes(10).toString("base64url");
    roomName=party?.name??("天台熔炉-"+now().toString().slice(-6));
    phase="创建困难挑战密码房";
    await save({stage:phase,creating:true,roomName,requestedCapacity:roomCapacity});
    guard();
    pendingCreation=true;
    sockets[0].once("game_room_created",p=>{
      if(p?.room?.id&&accepted(p)){room=p.room;joinedCount=1;}
      else if(!accepted(p)){
        rejectedCreate=!p?.room?.id&&!p?.roomId;
        rejection(0,"game_room_created",p);
      }
    });
    emit(0,"game_create_room",{userId:leader.userId,username:leader.username,
      roomName,gameType:"lost_furnace",betAmount:0,
      maxPlayers:roomCapacity,difficulty:"hard",furnaceMode:"challenge",roomPassword:password});
    await waitFor(()=>room,"建房结果未确认");
    await save({stage:"校验密码房和队员",roomId:room.id},party?undefined:password);
    pendingCreation=false;
    checkMode(room);
    checkHost(room,leader);
    if(!party)checkRoom(room,[leader]);
    phase="核对官网房间上限";
    let capacity=room.maxPlayers;
    checkingCapacity=capacity!=null;
    if(capacity==null){
      const list=await requestRooms(sockets[0],leader);
      guard();
      const {row}=roomSnapshot(list,room.id,roomName);
      if(row?.status==="waiting"&&same(row.hostId,leader.userId)){
        capacity=row.maxPlayers;
        checkingCapacity=row.currentPlayers===1&&!(row.currentSpectators>0);
      }
    }
    await save({roomCapacity:Number.isSafeInteger(Number(capacity))&&capacity!=null?Number(capacity):null,
      ...(!party?{joinedIds:[leader.id]}:{})});
    checkCapacity(capacity);
    if(room.maxPlayers!=null)checkCapacity(room.maxPlayers);
    checkingCapacity=false;
    for (let i=1;i<members.length;i++) {
      const m=members[i];
      phase="加入熔炉房间";
      let joined=false;
      sockets[i].once("game_room_joined",p=>{
        if(!accepted(p))return rejection(i,"game_room_joined",p);
        if (!same(p?.room?.id,room.id)) return fail("加入的房间不符");
        room={...room,...p.room};
        joinedCount=i+1;
        pendingJoin=undefined;
        joined=true;
      });
      guard();
      pendingJoin=i;
      emit(i,"game_join_room",{userId:m.userId,username:m.username,experience:m.experience,roomPassword:password});
      await waitFor(()=>joined,"队员入房未确认");
      checkHost(room,leader);
      if(!party){
        const joinedMembers=members.slice(0,i+1);
        checkRoom(room,joinedMembers);
        await save({joinedIds:joinedMembers.map(m=>m.id)});
      }
    }
    if(party){
      checkMode(room);
      await save({stage:"等待官网玩家加入，请在自由组队中点击开始"});
      members.push(...await party.hold(members,guard));
      await recheck();
      guard();
      checkRoom(room,members);
      await save({names:members.map(m=>m.name),creating:true});
    }
    phase="分配红队并等待准备";
    await save({stage:phase});
    for (const [i,m] of members.entries()) {
      const matches=()=>room.furnaceTeams?.red?.some(p=>same(p.userId,m.userId)&&!!p.isCaptain===(i===0));
      if (!matches()) emit(0,"furnace_assign_team",{targetUserId:m.userId,team:"red",isCaptain:i===0});
      await waitFor(matches,"未确认红队分配");
    }
    const ready=m=>room.players.some(p=>same(p.id??p.userId,m.userId) && p.isReady===true);
    for(let i=1;i<sockets.length;i++) if(!ready(members[i])) emit(i,"game_player_ready",{userId:members[i].userId,isReady:true});
    await waitFor(()=>members.slice(1).every(ready),"等待队员准备超时",party?120000:15000);
    const following=i=>[true,1].includes(game.followState[members[i].userId]);
    if(fighter){
      phase="请求队员和打手跟随队长";
      await save({stage:phase});
      requireState(assigned(room.furnaceTeams,members),"未确认三人红队");
      // Some lobbies do not emit any follow state until game_start. Give
      // both requests a chance to apply, but only gate combat after entry.
      preparingFollow=true;
      for(const i of [1,2]){
        if(followAfterStart)break;
        if(!following(i))emit(i,"furnace_toggle_follow",{follow:true});
      }
      const until=now()+1200;
      while(!followAfterStart&&![1,2].every(following)&&now()<until){guard();await delay(100);}
    }
    phase=fighter&&![1,2].every(following)?"等待房未回传跟随状态，入图后确认":"准备开战";
    await save({stage:phase});
    checkRoom(room,members);
    checkHost(room,leader);
    if(room.maxPlayers!=null)checkCapacity(room.maxPlayers);
    requireState(assigned(room.furnaceTeams,members) && members.slice(1).every(ready),"分队、队长或准备状态发生变化");
    preparingFollow=false;
    // Do not reuse pre-start confirmations if the map resets follow state.
    game.followState={};
    party?.running();
    started=true;
    emit(0,"game_start",{userId:leader.userId});
    await waitFor(()=>prepared && game.mapInstance && game.teams,"未收到熔炉地图",20000,true);
    requireState(assigned(game.teams,members),"未确认战斗小队");
    phase="入图后确认跟随";
    await save({stage:phase});
    for (const i of [1,2]) {
      const m=members[i];
      if(m.guest)await save({stage:"等待 "+m.name+" 在官网开启跟随"});
      else if(!following(i))emit(i,"furnace_toggle_follow",{follow:true});
      const retryAt=now()+6000;
      let retried=false;
      await waitFor(()=>{
        if(following(i))return true;
        if(!m.guest&&!retried&&now()>=retryAt){
          retried=true;
          emit(i,"furnace_toggle_follow",{follow:true});
        }
        return false;
      },()=>m.name+" 入图后跟随未确认（"+(game.followState[m.userId]==null?"官网未回传状态":"官网显示未跟随")+
        "），未发起战斗"+(fighter?"，未让打手退房":""),m.guest?120000:12000,true);
      if (members[i]===fighter) {
        phase="打手主动退房";
        await save({stage:phase+"，等待官网退房确认",fighterLeaveRequested:true});
        guard();
        requireState([1,2].every(following) &&
          assigned(game.teams,members),"跟随或分队发生变化，未发送退房请求");
        exiting=true;
        redStatus=redDescription();
        const evidence=()=>({fighterExitSource:exitSource,fighterRedStatus:redStatus,fighterLobbyStatus:lobbyStatus});
        try {
          emit(i,"game_leave_room",{userId:fighter.userId});
          if(!left||!assigned(game.teams,online()))emit(0,"furnace_sync");
          let refreshAt=now()+800;
          const settleAt=now()+4000;
          await waitFor(()=>{
            if(left&&!lobbyConflict&&teamMatches()&&
               (assigned(game.teams,online())||lobbyPair||now()>=settleAt))return true;
            if(now()>=refreshAt){
              refreshAt=now()+3000;
              lobbyRequested=true;
              sockets[0].emit("game_get_rooms",{userId:leader.userId,forceRefresh:true});
            }
            return false;
          },()=>(left&&lobbyConflict?"大厅未确认只剩队长和队员":"未收到打手退房确认")+" · 红队"+redStatus+"，未发起战斗",30000,true);
        } catch(error) {
          await save(evidence());
          throw error;
        }
        detached=true;
        sockets[i].disconnect();
        requireState(!sockets[i].connected,"打手断开未确认");
        await save({...evidence(),fighterExitConfirmed:true,stage:"已确认打手退房，复查打手次数"});
        await checkFighter();
        guard();
      }
    }
  }
  async function fight(key) {
    const name=targets[key];
    phase="前往"+name;
    await save({stage:phase});
    if (key==="R8") await waitFor(()=>game.doorStatus.R1 && game.doorStatus.R6 &&
      !(game.bossCooldownUntil>now()) && !online().some(m=>game.bossCooldownUntilByUser?.[m.userId]>now()),
      "双门状态或 Boss 冷却未确认",25000,true);
    const roomInfo=()=>game.mapInstance.rooms.find(r=>r.id===key);
    await waitFor(()=>roomInfo() && roomInfo().status!=="locked","目标房间未开放",12000,true);
    const goal=destination(roomInfo().points);
    const pos=m=>game.playerPositions[m.userId];
    const origin=pos(leader);
    requireState(Number.isFinite(origin?.x) && Number.isFinite(origin?.y),"缺少队长位置");
    const {x,y}=origin;
    const steps=Math.max(1,Math.ceil(Math.hypot(goal.x-x,goal.y-y)/22));
    requireState(steps<300,"地图距离异常");
    for (let n=1;n<=steps;n++) {
      await delay(100);
      emit(0,"furnace_move",{x:Math.round(x+(goal.x-x)*n/steps),y:Math.round(y+(goal.y-y)*n/steps)});
    }
    const present=()=>online().every(m=>pos(m)?.roomId===key);
    await waitFor(present,"在线队员未全部到达"+name,14000,true);
    phase=name+"战斗";
    await save({stage:"等待"+name+"开战回执"});
    requireState(present() && teamMatches() && game.roomBattleStatus?.[key]!=="fighting" &&
      !game.clearedRooms.includes(key) && (key!=="R8" || game.doorStatus.R1 && game.doorStatus.R6),"开战条件已变化");
    target=key;
    battle=result=null;
    emit(0,"furnace_start_battle",{targetRoomId:key});
    try {
      await waitFor(()=>battle,"未确认"+name+"战斗开始");
    } catch (error) {
      if (battleRosters[key]) await save({battleRosters});
      throw error;
    }
    await save({stage:name+"战斗中",...(detached?{battleRosters}:{})});
    // Only relay server-provided results. Never infer a victory from elapsed time.
    if (!result && !complete && battle.runId && battle.serverBattles?.length &&
        battle.serverBattles.every(b=>typeof b.won==="boolean")) {
      const replay=battle.serverBattles;
      const ms=Number(battle.playbackMs) || Math.max(4000,replay.length*3000);
      const until=now()+Math.min(ms,120000);
      while (!result && !complete && now()<until) { guard(); await delay(200); }
      if (!result && !complete && ms<=120000) {
        const report={targetRoomId:key,runId:battle.runId,won:replay.every(b=>b.won),
          encounterResults:replay.map(b=>({encounterId:b.encounterId,defeated:b.won,
            monsterHpRemain:b.monsterHpRemain??b.defRemainingHp??null,
            fighterHpUpdates:b.fighterHpUpdates||{},teamResults:b.teamResults||[]}))};
        emit(0,"furnace_battle_done",report);
      }
    }
    await waitFor(()=>result || complete || game.clearedRooms.includes(key),name+"结算超时",150000,true);
    requireState(result?.won!==false,name+"战斗失败");
    target=null;
    if(detached&&key!=="R8"){
      await save({stage:name+"结束，复查打手次数"});
      await checkFighter(key);
      guard();
    }
    if (key!=="R8") await waitFor(()=>game.doorStatus[key]===true,name+"开门状态未确认",15000,true);
  }
  async function finishAuction() {
    if (!complete.auctionActive) {
      requireState(complete.auctionActive===false && !complete.auctionLots?.length,"拍卖状态未确认");
      return;
    }
    phase=party?(party.bid?"队员竞拍中":"记录拍卖中"):"队长竞拍中";
    await save({stage:phase});
    const auctionSync=setInterval(()=>{
      if (!book.finished && !fault && !signal.aborted) {
        try { emit(observer,"furnace_auction_sync"); } catch(e){ fail(e); }
      }
    },4000);
    try {
      if(!book.finished) emit(observer,"furnace_auction_sync");
      await waitFor(()=>auctionDone,"拍卖结算超时",600000);
      if (book.incomplete) {
        await save({stage:"拍卖已结束，正在核对成交明细"});
        if (!roomClosed) emit(observer,"furnace_auction_sync");
        const deadline=now()+4000;
        while(book.incomplete&&sockets[observer].connected&&now()<deadline){guard();await delay(120);}
      }
      await book.drain();
    } finally { clearInterval(auctionSync); }
  }
  async function leaveManaged(beforeStart=false) {
    if(!beforeStart)guard();
    leaving=true;
    // A cancelled join may already have succeeded on the server. Give its
    // receipt time to arrive before deciding which members must leave first.
    if(beforeStart&&pendingJoin!=null){
      const index=pendingJoin,deadline=now()+5000;
      while(pendingJoin!=null&&!roomClosed&&sockets[index].connected&&now()<deadline)await delay(100);
      requireState(roomClosed||pendingJoin==null,members[index].name+" 入房未确认，请核对原房间，房主暂不退房");
    }
    if(beforeStart&&!roomClosed){
      checkMode(room);
      checkHost(room,leader);
      requireState((!room.name||room.name===roomName)&&(!room.status||room.status==="waiting"),
        "原房主、房名或等待状态未确认，请核对官网房间");
    }
    if (!roomClosed&&!beforeStart) await save({stage:"结算完成，正在退出熔炉房间"});
    // Managed guests leave first. Recheck the lobby before the host exits so
    // ownership cannot be passed on to a remaining fighter or website guest.
    for (let i=joinedCount-1;i>=0 && !roomClosed;i--) {
      const m=members[i], socket=sockets[i];
      if (m===fighter&&detached&&left) continue;
      if(!beforeStart)guard();
      requireState(!hostChanged,"房主已变化，未继续退房");
      if(i===0){
        if(!beforeStart)await save({stage:"核对房间是否只剩房主，官网队友请先退出"});
        for(let attempt=0;!roomClosed;attempt++){
          const list=await requestRooms(socket,leader).catch(e=>{if(!roomClosed)throw e;});
          if(roomClosed)break;
          const {row}=roomSnapshot(list,room.id,roomName);
          requireState(row&&same(row.hostId,leader.userId)&&!hostChanged&&
            (!beforeStart||row.status==="waiting"),"原房间或房主未确认，房主暂不退房");
          checkHost(row,leader);
          if(row.currentPlayers===1&&(row.players==null||Array.isArray(row.players)&&(!row.players.length||
              row.players.length===1&&same(row.players[0]?.id??row.players[0]?.userId,leader.userId))))break;
          requireState(attempt<(party?10:3),"未确认其他成员全部离开，房主暂不退房，请核对历史房间");
          await delay(1000);
        }
        if(roomClosed)break;
        if(!beforeStart)guard();
      }
      roomClosed=await leaveMember(socket,m,room.id,{closed:()=>roomClosed,now,delay});
    }
    return {roomClosed};
  }
  try {
    await prepare();
    for(const key of Object.keys(targets)) await fight(key);
    phase="等待官网结算";
    await save({stage:phase});
    await waitFor(()=>complete,"本场结算尚未确认",90000,true);
    await save({stage:"核对翻牌与竞拍",rewards:rewardsFor(members,complete.rewards)});
    await finishAuction();
    const exit=await leaveManaged();
    if(complete.auctionActive&&book.incomplete)exit.auctionIncomplete=true;
    return exit;
  } finally {
    try{
      if(pendingCreation){
        // The create request can outlive cancellation. Capture its exact ID
        // for review even if we cannot safely confirm that the host may leave.
        const deadline=now()+5000;
        while(!room&&sockets[0].connected&&now()<deadline)await delay(100);
        if(room)await save({roomId:room.id},party?undefined:password);
        else if(rejectedCreate&&sockets[0].connected)await save({creating:false});
      }
      // A refused fixed-team join used to strand the host in a password room.
      // Only unwind this exact waiting room with the confirmed joined roster.
      if(!party&&(checkingCapacity||rejectedJoin&&pendingJoin===joinedCount)&&!started&&room?.status==="waiting"&&
          room.name===roomName&&room.players?.length===joinedCount&&!(room.currentSpectators>0)){
        checkRoom(room,members.slice(0,joinedCount));
        pendingJoin=undefined;
        await leaveManaged(true);
        await save({creating:false,roomClosed,managedLeft:true});
      }
      if(party&&room&&!started){
        await leaveManaged(true);
        await save({creating:false,roomClosed,managedLeft:true});
      }
    }finally{
      fail("房间流程已结束");
      for(const s of sockets)if(s.connected)s.disconnect();
      await book.drain();
    }
  }
}
