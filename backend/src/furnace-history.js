import {setTimeout as sleep} from "node:timers/promises";
import {accepted,leaveMember} from "./furnace-exit.js";

// A matching display name is not evidence of ownership. Only persisted
// lobby IDs and the original roster of this panel user can qualify.
export function priorRooms(state){
  const excluded=new Set([state.fighter??state.captain]);
  for(const r of state.history){
    if(r.bidderIndex===0)excluded.add(r.ids?.[2]);
  }
  const members=new Map(state.members.filter(m=>m.userId&&!excluded.has(m.id)).map(m=>[m.id,m]));
  const records=[];
  for(const r of state.history){
    if(!r.id||!r.roomId||r.roomClosed||r.state==="running"||!Array.isArray(r.ids))continue;
    const ids=r.bidderIndex===0?r.ids.slice(0,2):r.bidderIndex===1&&r.roomName?r.ids:[];
    const hosts=ids.map(key=>members.get(key)).filter(Boolean);
    if(hosts.length)records.push({run:r,hosts});
  }
  return records;
}

function requestRooms(socket,member){
  return new Promise((resolve,reject)=>{
    function finish(rows){
      clearTimeout(timer);
      socket.off("game_rooms_list",receive);
      socket.off("disconnect",lost);
      if(rows)resolve(rows);
      else reject(Error("未收到有效大厅列表，请稍后重新核对"));
    }
    const receive=p=>finish(accepted(p)&&Array.isArray(p?.rooms)?p.rooms:null);
    const lost=()=>finish(null);
    const timer=setTimeout(lost,5000);
    socket.once("game_rooms_list",receive);
    socket.once("disconnect",lost);
    socket.emit("game_get_rooms",{userId:member.userId,forceRefresh:true});
  });
}

function eligibleHost({run,hosts},room){
  if(!room||room.id!==run.roomId||room.gameType!=="lost_furnace"||room.status!=="waiting"||
    room.currentPlayers!==1||room.hasPassword!==true||room.furnaceMode!=="challenge"||
    room.furnacePractice||room.furnaceAssistMode||room.currentSpectators>0||
    (run.roomName&&room.name!==run.roomName))return;
  return hosts.find(m=>String(m.userId)===String(room.hostId));
}

export async function scanHistory(records,socket,member){
  const list=await requestRooms(socket,member);
  const live=new Map(list.map(r=>[r.id,r]));
  const rooms=[];
  let blocked=0;
  for(const record of records){
    const {id:runId,roomId,team}=record.run;
    const room=live.get(roomId);
    if(!room)continue;
    const host=eligibleHost(record,room);
    if(!host){blocked++;continue;}
    rooms.push({runId,roomId,team,name:room.name,memberId:host.id,host:host.name});
  }
  return {rooms,blocked};
}

export async function leaveHistory(record,socket,member,guard){
  const {roomId}=record.run;
  const list=await requestRooms(socket,member);
  const live=list.find(r=>r.id===roomId);
  if(eligibleHost(record,live)?.id!==member.id)throw Error("房主、人数或房间状态已变化，未执行退房");
  guard();
  if(await leaveMember(socket,member,roomId))return {roomClosed:true,message:"原房间已解散"};
  // A personal receipt can precede removal from the lobby list.
  await sleep(1500);
  if(socket.connected){
    const after=await requestRooms(socket,member).catch(()=>null);
    if(after&&!after.some(r=>r.id===roomId))return {message:"房主已退房，大厅已无此房间"};
  }
  return {message:"房主已退房，房间关闭未确认，请重新核对"};
}
