import {setTimeout as sleep} from "node:timers/promises";
import {accepted,leaveMember} from "./furnace-exit.js";

// A matching display name is not evidence of ownership. Only persisted
// lobby IDs and the original roster of this panel user can qualify.
export function observers(state){
  const excluded=new Set([state.fighter??state.captain]);
  for(const r of state.history){
    if(r.bidderIndex===0)excluded.add(r.ids?.[2]);
  }
  return state.members.filter(m=>m.userId&&!excluded.has(m.id));
}
export function priorRooms(state,includeUnmanaged=false){
  const members=new Map(observers(state).map(m=>[m.id,m]));
  const records=[];
  for(const r of state.history){
    if(!r.id||!r.roomId||r.roomClosed||r.state==="running"||!Array.isArray(r.ids))continue;
    const ids=r.bidderIndex===0?r.ids.slice(0,2):r.bidderIndex===1&&r.roomName?r.ids:[];
    const hosts=ids.map(key=>members.get(key)).filter(Boolean);
    // A fighter is never an observer. A former fighter left alone as host
    // can exit only through a separately confirmed historical cleanup.
    const participants=r.ids.map(id=>state.members.find(m=>m.id===id&&m.userId)).filter(Boolean);
    if(hosts.length||includeUnmanaged)records.push({run:r,hosts,participants});
  }
  return records;
}

export function requestRooms(socket,member){
  return new Promise((resolve,reject)=>{
    function finish(rows){
      clearTimeout(timer);
      socket.off("game_rooms_list",receive);
      socket.off("disconnect",lost);
      if(rows)resolve(rows);
      else reject(Error("未收到有效大厅列表，请稍后重新核对"));
    }
    const receive=p=>finish(accepted(p)&&!p?.degraded&&Array.isArray(p?.rooms)?p.rooms:null);
    const lost=()=>finish(null);
    const timer=setTimeout(lost,5000);
    socket.once("game_rooms_list",receive);
    socket.once("disconnect",lost);
    socket.emit("game_get_rooms",{userId:member.userId,forceRefresh:true});
  });
}

const same=(a,b)=>a!=null&&b!=null&&String(a)===String(b);
const playerId=p=>typeof p==="object"?p?.id??p?.userId:p;
const label=value=>typeof value==="string"?value.trim().slice(0,60):"";
const account=m=>m.username&&m.name!==m.username?m.name+"（"+m.username+"）":m.name;
const number=n=>Number.isSafeInteger(n)&&n>=0?n:undefined;

// Use the same rules for the explanation and the independent pre-exit check.
// All non-hosts must be positively identified on the current room roster.
function inspect({run,hosts,participants=[]},room,members){
  const reasons=[];
  const details={runId:run.id,roomId:run.roomId,team:run.team,name:run.roomName,
    host:"未确认",status:"未确认",players:[],reasons};
  if(!room){
    reasons.push(room===null?"大厅返回重复房号，无法确认房间身份":"大厅未列出此房，无法确认是否已解散");
    return details;
  }
  const people=Array.isArray(room.players)?room.players:[];
  const soloFighter=room.currentPlayers===1&&run.bidderIndex===0&&run.ids?.[2]&&
    participants.find(m=>m.id===run.ids[2]&&same(m.userId,room.hostId));
  const trusted=soloFighter||hosts.find(m=>same(m.userId,room.hostId));
  const find=id=>members.find(m=>same(m.userId,id));
  const managedHost=find(room.hostId);
  const display=(id,p)=>{
    const m=find(id);
    return m?account(m):label(p?.nickname)||label(p?.username)||label(p?.name)||
      (typeof id==="string"||typeof id==="number"?"角色 ID "+String(id).slice(0,64):"未知角色");
  };
  const hostPlayer=people.find(p=>same(playerId(p),room.hostId));
  const host=room.hostId==null?label(room.hostName)||"未确认":
    display(room.hostId,hostPlayer??{name:room.hostName??room.hostUsername});
  const current=number(room.currentPlayers);
  const status=room.status==="waiting"?"等待中":room.status==="playing"?"游戏中":
    room.status==="finished"?"已结束":"状态未确认";
  Object.assign(details,{name:label(room.name)||run.roomName,host,status,currentPlayers:current,
    maxPlayers:number(room.maxPlayers),spectators:number(room.currentSpectators)});
  if(people.length){
    details.players=people.slice(0,9).map(p=>display(playerId(p),p));
    details.rosterSource=people.length===current?"大厅名单":"大厅名单与人数不一致";
  }else if(current===1&&room.hostId!=null){
    details.players=[host];
    details.rosterSource="按人数和房主推断，大厅未返回名单";
  }else details.rosterSource="大厅未返回名单";
  if(!same(room.id,run.roomId))reasons.push("房号与记录不符");
  if(run.roomName?room.name!==run.roomName:!/^天台熔炉-\d{6}$/.test(room.name))reasons.push("房名与原记录不符或未确认");
  if(room.gameType!=="lost_furnace")reasons.push("未确认是失落熔炉");
  if(room.hasPassword!==true)reasons.push("未确认密码保护");
  if(room.furnaceMode!=="challenge"||room.furnacePractice||room.practice||room.furnaceAssistMode||room.assistMode)
    reasons.push("非普通挑战或挑战模式未确认");
  if((room.furnaceDifficulty??room.difficulty??"hard")!=="hard")reasons.push("非困难难度");
  if(room.hostId==null)reasons.push("大厅未返回房主 ID");
  else if(!trusted)reasons.push(!managedHost?"房主不在当前托管名单":
    !run.ids.includes(managedHost.id)?"房主不在原托管队伍":
    run.bidderIndex===0||run.bidderIndex===1&&run.roomName?"房主为当前或历史固定打手，禁止重连":"缺少原房主记录");
  const occupants=new Set(people.map(p=>String(playerId(p))));
  if(trusted&&!reasons.length&&room.status==="waiting"&&current>1&&current<=participants.length&&
     !people.length&&(room.players==null||Array.isArray(room.players))&&!(room.currentSpectators>0))
    details.rosterHostId=trusted.id;
  if(!current)reasons.push("大厅未确认人数");
  else if(current>1&&people.length!==current)reasons.push("房内有 "+current+" 人，大厅未提供完整名单，不能只退房主");
  if(people.length&&(people.length!==current||occupants.size!==current||hostPlayer==null||hostPlayer?.isHost===false||
    people.some(p=>p?.isHost&&!same(playerId(p),room.hostId)||
      p?.id!=null&&p?.userId!=null&&!same(p.id,p.userId))))
    reasons.push("大厅名单与房主或人数不符");
  if(room.players!=null&&!Array.isArray(room.players))reasons.push("大厅成员名单格式未确认");
  if(room.currentSpectators>0)reasons.push("仍有 "+room.currentSpectators+" 人观战");
  const others=participants.filter(m=>m.id!==trusted?.id&&occupants.has(String(m.userId))).reverse();
  if(current>1&&people.length===current&&(others.length!==current-1||
      new Set(others.map(m=>String(m.userId))).size!==others.length))
    reasons.push("有非原队托管成员或身份未确认，请由其先在官网退房");
  const eligible=trusted&&!reasons.length;
  if(room.status!=="waiting")reasons.push(room.status==="playing"?"游戏已开始，不能按等待房解散":status+"，不是等待房");
  if(eligible&&(room.status==="waiting"||room.status==="playing")){
    details.memberId=trusted.id;
    details.fighterHost=!!soloFighter;
    details.canAbandon=room.status==="playing";
    details.exitOrder=[...others,trusted].map(m=>({id:m.id,name:account(m)}));
  }
  return details;
}

function roomsById(list){
  const live=new Map();
  for(const room of list){
    if(room?.id==null)continue;
    const key=String(room.id);
    live.set(key,live.has(key)?null:room);
  }
  return live;
}

// A lobby summary is a point-in-time observation. Absence from the list
// does not establish that a particular character left or that a room closed.
export function roomSnapshot(list,roomId,roomName){
  const live=roomsById(list);
  const key=String(roomId);
  if(!live.has(key))return {message:"大厅列表未显示原房间，无法据此确认退房"};
  const row=live.get(key);
  if(!row||!roomName||row.name!==roomName||row.gameType!=="lost_furnace"||row.hasPassword!==true||
    row.furnaceMode!=="challenge"||row.furnacePractice||row.furnaceAssistMode||row.practice||row.assistMode||
    (row.furnaceDifficulty??row.difficulty??"hard")!=="hard"||
    !Number.isSafeInteger(row.currentPlayers)||row.currentPlayers<1)
    return {message:"原房间身份或人数未确认"};
  const status=row.status==="playing"?"游戏中":row.status==="waiting"?"等待中":"状态未知";
  const cap=Number.isSafeInteger(row.maxPlayers)&&row.maxPlayers>=row.currentPlayers?"/"+row.maxPlayers:"";
  return {row,message:roomName+" · "+status+" · 大厅显示 "+row.currentPlayers+cap+" 人"};
}

// Reconnect only the authenticated, still-present host to the recorded
// waiting room. Never substitute the saved team for a live room roster.
async function hostRoster(record,live,connection,expectedName){
  const {member,socket}=connection;
  const summary=inspect(record,live,record.participants);
  if(!summary.rosterHostId||summary.rosterHostId!==member.id||live.name!==expectedName||!socket.connected)
    throw Error("原等待房或房主已变化，请重新核对历史房间");
  return new Promise((resolve,reject)=>{
    const events=["game_room_joined","game_room_updated","game_room_rejoined"];
    const errors=["disconnect","game_error","game_host_changed","game_started","game_room_closed","game_room_disbanded"];
    const timer=setTimeout(failed,6000);
    function finish(row){
      clearTimeout(timer);
      for(const event of events)socket.off(event,receive);
      for(const event of errors)socket.off(event,failed);
      if(row)resolve(row);
      else reject(Error("房主未取得一致的等待房名单，已停止，请重新核对历史房间"));
    }
    function failed(){finish(null);}
    function receive(p){
      const row=p?.room;
      if(!accepted(p)||p?.degraded||!same(row?.id,live.id)||row.status!=="waiting"||
         row.name!==expectedName||row.gameType!=="lost_furnace"||
         [p.roomId,p.gameRoomId,p.lobbyRoomId].some(id=>id!=null&&!same(id,live.id))||
         (row.hostId!=null&&!same(row.hostId,member.userId))||
         !Array.isArray(row.players)||row.players.length!==live.currentPlayers||
         (row.currentPlayers!=null&&row.currentPlayers!==live.currentPlayers)||
         !row.players.some(player=>same(playerId(player),member.userId)&&
           (player?.isHost===true||same(row.hostId,member.userId))))return failed();
      finish({...live,...row});
    }
    for(const event of events)socket.on(event,receive);
    for(const event of errors)socket.on(event,failed);
    socket.emit("game_rejoin_room",{roomId:live.id,userId:member.userId});
  });
}

export async function scanHistory(records,socket,member,members,requested){
  const list=await requestRooms(socket,member);
  const live=roomsById(list);
  const rooms=[];
  const pending=records.find(r=>r.run.state==="review");
  let reviewRoom;
  if(pending){
    const {run,hosts}=pending;
    const {row,message}=roomSnapshot(list,run.roomId,run.roomName);
    const host=hosts.find(m=>row?.hostId!=null&&String(m.userId)===String(row.hostId));
    reviewRoom={runId:run.id,message:message+(host?" · 房主 "+host.name:"")};
  }
  const blockedRooms=[],missing=[];
  for(const record of records){
    let room=live.get(String(record.run.roomId));
    const resync=requested&&requested.runId===record.run.id&&requested.roomId===record.run.roomId;
    if(resync)room=await hostRoster(record,room,{socket,member},requested.name);
    const details=inspect(record,room,members);
    if(resync){
      details.hostVerified=true;
      details.rosterSource="原房主复核的房内名单";
    }
    if(room===undefined)missing.push(details);
    else if(details.reasons.length)blockedRooms.push(details);
    else rooms.push(details);
  }
  // Failed creation acknowledgements can leave rooms with no saved ID. Only
  // show a hint for a matching managed host. Never offer an exit by prefix.
  const known=new Set(records.map(r=>String(r.run.roomId)));
  const unmatched=[];
  for(const [id,row] of live){
    if(!row||known.has(id)||row.gameType!=="lost_furnace"||!/^天台熔炉-\d{6}$/.test(row.name)||
      !members.some(m=>same(m.userId,row.hostId)))continue;
    const hint=inspect({run:{roomId:row.id,ids:[]},hosts:[]},row,members);
    hint.reasons=["托管账号为房主，但没有对应的历史房号，不能仅凭房名退房"];
    unmatched.push(hint);
  }
  return {rooms,blocked:blockedRooms.length,blockedRooms,missing,unmatched,reviewRoom};
}

export async function verifyHistoryOrder(record,{socket,member},selected,host={socket,member}){
  const list=await requestRooms(socket,member);
  let live=roomsById(list).get(String(record.run.roomId));
  if(selected.hostVerified&&live?.currentPlayers>1&&!live.players?.length)
    live=await hostRoster(record,live,host,selected.name);
  const verified=inspect(record,live,record.participants);
  if(verified.memberId!==selected.memberId||verified.canAbandon!==selected.canAbandon||verified.fighterHost!==selected.fighterHost||
    live.name!==selected.name)throw Error("房名、房主、人数或房间状态已变化，未执行退房");
  return verified.exitOrder;
}

export async function leaveHistory(record,connections,guard,selected){
  const {roomId}=record.run;
  const departed=[];
  for(const [i,{socket,member}] of connections.entries()){
    try{
      const remaining=connections.slice(i);
      for(let attempt=0;;attempt++){
        guard();
        const order=await verifyHistoryOrder(record,connections[i],selected,connections.at(-1));
        if(order.length===remaining.length&&order.every((p,j)=>p.id===remaining[j].member.id))break;
        // Only retry a stale pre-exit roster, never repeat a leave request.
        if(!i||attempt>=3||order.length!==remaining.length+1||
           !order.every((p,j)=>p.id===connections[i-1+j].member.id))
          throw Error("房名、房主、人数或房间状态已变化，未继续退房");
        await sleep(500);
      }
      guard();
      if(await leaveMember(socket,member,roomId))return {roomClosed:true,message:"官网已确认原房间已解散"};
      departed.push(member.name);
    }catch(e){
      if(!departed.length)throw e;
      throw Error(departed.join("、")+" 已退房，停止后续操作，请重新核对。"+e.message);
    }
  }
  const {socket,member}=connections.at(-1);
  const prefix=connections.length>1?"全体成员已按顺序退房":"房主已退房";
  // A personal receipt can precede removal from the lobby list.
  await sleep(1500);
  if(socket.connected){
    const after=await requestRooms(socket,member).catch(()=>null);
    if(after&&!roomsById(after).has(String(roomId)))return {message:prefix+"，大厅已无此房间"};
  }
  return {message:prefix+"，房间关闭未确认，请重新核对"};
}
