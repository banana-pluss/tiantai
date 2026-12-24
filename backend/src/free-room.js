import {LUKE_CAPACITY} from "./luke-roster.js";
import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";

const key=p=>String(p.id??p.userId??"");
const check=(ok,msg)=>{if(!ok)throw Error(msg);};
const text=(v,label)=>{
  check(typeof v==="string"&&v.trim()&&v===v.trim()&&v.length<=20&&!/[\x00-\x1f\x7f]/.test(v),label+"需 1–20 个字符，首尾不能有空格");
  return v;
};

// Ephemeral host-side waiting room. Never serialize the password, sockets,
// guest profiles or battle credentials into task records or dashboard views.
export function freeRoom(input,kind){
  const capacity={dungeon:4,furnace:3,luke:LUKE_CAPACITY}[kind];
  const ids=input.ids;
  if(kind==="luke"&&Array.isArray(ids))check(ids.length<=capacity,"光暗房间最多 8 人，含房主和官网玩家");
  check(Array.isArray(ids)&&ids.length>=(kind==="luke"?2:1)&&ids.length<=capacity&&
    ids.every(k=>typeof k==="string"&&k)&&new Set(ids).size===ids.length,"请选择不同的托管账号，光暗需要两名托管队长");
  const name=text(input.roomName,"房间名称"),password=text(input.password,"房间密码");
  const id=randomUUID();
  const options={...(kind==="luke"?{useAntuen:input.useAntuen??true}:{}),difficulty:kind==="furnace"?"hard":input.difficulty,
    bid:kind==="furnace"&&ids.length>1&&input.bid===true,
    autoPotion:kind==="dungeon"&&input.autoPotion===true};
  let read,managed=[],phase="joining",accepted,cancelled=false,version=0;
  let wake;
  const isWaiting=()=>phase==="joining"||phase==="waiting";
  function observe(socket,get){
    read=get;
    for(const event of ["game_player_joined","game_player_left","game_player_kicked"]){
      socket.on(event,p=>{
        const room=read();
        if(phase==="running"||!room?.players||String(p?.roomId)!==String(room.id))return;
        const who=event==="game_player_joined"?key(p.player||{}):String(p.playerId??"");
        if(!who)return;
        version++;
        if(event==="game_player_joined"){
          if(!room.players.some(x=>key(x)===who))room.players.push(p.player);
        }else room.players=room.players.filter(x=>key(x)!==who);
      });
    }
  }
  function players(){
    return (read?.()?.players||[]).map(p=>{
      const index=managed.findIndex(m=>String(m.userId)===key(p));
      const m=managed[index];
      return {id:key(p),name:String(m?.displayName||m?.name||p.teamDungeonProfile?.nickname||p.nickname||p.username||p.name||"官网玩家").slice(0,48),
        managed:!!m,host:!!p.isHost,ready:!!(p.isHost||p.isReady),
        team:accepted?.rows.find(row=>row.id===key(p))?.team??m?.team,captain:!!m?.captain};
    });
  }
  function view(){
    const rows=phase==="joining"?[]:players();
    const revision=JSON.stringify([version,rows.map(p=>[p.id,p.ready,p.host])]);
    return {id,name,roomId:read?.()?.id,phase,players:rows,revision,capacity,...options};
  }
  function validate(rows){
    const room=read();
    check(room?.id&&room.hasPassword===true&&(!room.status||room.status==="waiting"),"未确认密码房或等待状态");
    check(rows.length<=capacity,"房间最多 "+capacity+" 人，含房主和官网玩家");
    check(rows.every(p=>p.id)&&new Set(rows.map(p=>p.id)).size===rows.length,"房间名单异常");
    check(managed.every(m=>rows.some(p=>p.id===String(m.userId)))&&
      rows.filter(p=>p.host).length===1&&rows.find(p=>p.host)?.id===String(managed[0].userId),"房主或托管成员已变化");
  }
  function control(action,input){
    check(input.partyId===id&&isWaiting()&&!cancelled,"房间已变化，请刷新");
    if(action==="cancel-room"){cancelled=true;wake?.();return;}
    const {players:rows,revision}=view();
    check(phase==="waiting"&&input.confirm===true&&input.rosterVersion===revision,"房间成员或准备状态已变化，请重新确认");
    validate(rows);
    check(rows.length>=(kind==="furnace"?3:2),"熔炉需满 3 人，其他副本至少 2 人");
    check(rows.every(p=>p.managed||p.ready),"请等待官网玩家准备");
    if(kind==="luke"){
      for(const p of rows){
        if(!p.captain)p.team=input.teams?.[p.id];
        check(["light","dark"].includes(p.team),"请给每名玩家分队");
      }
      for(const team of ["light","dark"])check(rows.filter(p=>p.team===team&&p.captain).length===1,"光暗两队各需一名托管队长");
    }
    accepted={rows,revision};
    phase="starting";
    wake?.();
  }
  function guard(){
    check(!cancelled,"已取消自由组队");
    if(accepted&&phase==="starting"){
      const rows=players();
      validate(rows);
      check(rows.length===accepted.rows.length&&rows.every(p=>accepted.rows.some(x=>x.id===p.id)),
        "开战前成员已变化，请重新组队");
    }
  }
  async function hold(members,verify){
    managed=members.slice();
    validate(players());
    phase="waiting";
    const deadline=Date.now()+30*60*1000;
    while(!accepted){
      guard();verify();validate(players());
      if(Date.now()>deadline){cancelled=true;throw Error("等待组队超过 30 分钟，已取消");}
      if(kind==="luke"){
        // Wake immediately on begin/cancel, still check connection health on timeout.
        await new Promise(resolve=>{
          const timer=setTimeout(resolve,180);
          wake=()=>{clearTimeout(timer);resolve();};
        });
        wake=undefined;
      }else await sleep(180);
    }
    verify();
    validate(players());
    check(accepted.revision===view().revision,"房间成员或准备状态已变化，未启动");
    const guests=[];
    for(const row of accepted.rows){
      const m=managed.find(m=>String(m.userId)===row.id);
      if(m){if(kind==="luke")m.team=row.team;continue;}
      const player=read().players.find(p=>key(p)===row.id);
      guests.push({guest:true,id:"guest:"+row.id,userId:player.id??player.userId,name:row.name,displayName:row.name,team:row.team,captain:false});
    }
    return guests;
  }
  return {ids,name,password,capacity,bid:options.bid,observe,hold,view,control,guard,isWaiting,
    get cancelled(){return cancelled;},running(){phase="running";}};
}

export function controlRoom(party,action,input){
  if(!party)throw Error("当前没有等待中的房间");
  party.control(action,input);
}
