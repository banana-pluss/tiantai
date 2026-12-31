import {setTimeout as sleep} from "node:timers/promises";

const same=(a,b)=>a!=null&&b!=null&&String(a)===String(b);
export const accepted=p=>[p?.success,p?.ok].every(v=>v===undefined||v===true||v===1)&&!p?.error;
export const matchesRoom=(p,id)=>same(p?.gameRoomId??p?.lobbyRoomId??p?.roomId??p?.room?.id,id);

// A leave acknowledgement proves only this character left. Another socket
// (typically the host) may receive the room-wide closure instead.
export async function leaveMember(socket,member,roomId,{closed=()=>false,now=Date.now,delay=sleep}={}){
  const reason=member.name+" 退房未确认，请在官网核对原房间";
  if(!roomId||!member.userId||!socket?.connected)throw Error(reason);
  let result;
  const left=p=>{
    if(!matchesRoom(p,roomId)||[p?.roomId,p?.gameRoomId,p?.lobbyRoomId,p?.room?.id].some(id=>id!=null&&!same(id,roomId))||
       [p?.userId,p?.playerId,p?.player?.userId,p?.player?.id].some(id=>id!=null&&!same(id,member.userId)))return;
    result??=accepted(p)&&!p.degraded?"left":"failed";
  };
  const disbanded=p=>{if(matchesRoom(p,roomId)&&accepted(p))result="closed";};
  const rejected=p=>{if(matchesRoom(p,roomId))result??="failed";};
  const events=[["game_left_room",left],["game_error",rejected],
    ["game_room_closed",disbanded],["game_room_disbanded",disbanded]];
  for(const [name,handler] of events)socket.on(name,handler);
  try{
    const end=now()+5000;
    socket.emit("game_leave_room",{roomId,userId:member.userId});
    while(!result&&!closed()&&socket.connected&&now()<end)await delay(100);
    if(closed()||result==="closed")return true;
    if(result!=="left")throw Error(reason);
    return false;
  }finally{
    for(const [name,handler] of events)socket.off(name,handler);
  }
}
