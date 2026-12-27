import {freeRoom,controlRoom} from "./free-room.js";
import {randomUUID as uuid} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {chinaDateKey,errorMessage,readJson,writeJsonAtomic} from "./utils.js";
import {passwordLogin} from "./account-login.js";
import {readGameStatus} from "./luke-entry.js";
import {connectLobby} from "./game-lobby.js";
import {io} from "./luke-socket-client.js";
import {dungeonSession,defaultRoomName} from "./dungeon-room.js";
import {prepareDungeonEngine} from "./boss-engine.js";
import {ApiClient} from "./api-client.js";
import {Signer} from "./signer.js";
import {energy,prepareEnergy,demand,verifyRefills} from "./dungeon-stamina.js";

const normal={bronze:"青铜",silver:"白银",gold:"黄金",platinum:"铂金",diamond:"钻石",master:"大师",legend:"传说"};
const types={sequence:"普通秘境连刷",...normal,
  abyss_dungeon:"深渊秘境",abyss_epic_dungeon:"史诗深渊"};
const difficulties={normal:"普通",adventure:"冒险",brave:"勇者",king:"王者",abyss:"深渊"};
const blank=()=>({members:[],teams:[],revision:"",history:[]});
const validTime=/^(?:[01]\d|2[0-3]):[0-5]\d$/;
const count=x=>Number.isSafeInteger(x)&&x>=0;
function check(ok,reason){if(!ok)throw Error(reason);}
function profileOf(payload){
  const data=payload?.data??payload;
  return data?.user??data?.profile??data;
}
function membership(profile){
  const value=profile?.isPremium??profile?.is_premium;
  if(value===true||value===1||value==="1"||value==="true")return true;
  if(value===false||value===0||value==="0"||value==="false")return false;
  return null;
}
const clock=(day,time)=>Date.parse(day+"T"+time+":00+08:00");

export function quota(payload,type){
  const d=(payload?.data??payload)?.dungeons?.find(x=>x.key===type);
  check(d,"官网未返回该秘境");
  check(d.unlocked===true||d.unlocked===1,"未解锁"+types[type]);
  check(count(d.staminaCost),"未确认体力消耗");
  const tickets=type.endsWith("_dungeon")||d.ticketCost>0;
  const unlimited=d.unlimitedChallenges===true||d.unlimitedChallenges===1;
  if(tickets)check(count(d.ticketCost)&&d.ticketCost>0&&count(d.ticketCount),"未确认深渊票数量");
  if(!unlimited)check(count(d.dailyRemaining),"未确认今日剩余次数");
  const remaining=Math.min(unlimited?Infinity:d.dailyRemaining,tickets?Math.floor(d.ticketCount/d.ticketCost):Infinity);
  check(count(remaining),"未确认可用次数");
  return {remaining,cost:d.staminaCost,tickets:tickets?d.ticketCount:null,ticketCost:tickets?d.ticketCost:0,
    daily:unlimited?null:d.dailyRemaining};
}
// Effective rounds are the lower of the daily and ticket limits. Checking
// just that number can hide a second ticket charge behind a daily limit.
function verifyRound(before,after,name){
  check(after&&!after.error&&!after.locked,name+" 结算后资格未确认，请核对官网");
  check(after.remaining<before.remaining,name+" 结算后可用次数未减少，已停止，请核对官网");
  check(after.cost===before.cost&&after.ticketCost===before.ticketCost&&after.remaining===before.remaining-1&&
    after.daily===(before.daily==null?null:before.daily-1)&&
    after.tickets===(before.tickets==null?null:before.tickets-before.ticketCost),
    name+" 结算后次数或门票与一轮消耗不符，已暂停，请核对官网");
}
function inspect(payload){
  const rows=(payload?.data??payload)?.dungeons;
  check(Array.isArray(rows)&&rows.length,"官网未返回秘境列表");
  const entries={};
  for(const d of rows){
    if(!Object.hasOwn(types,d.key)||d.key==="sequence")continue;
    if(d.unlocked===false||d.unlocked===0){
      entries[d.key]={locked:true,tickets:count(d.ticketCount)&&d.ticketCost>0?d.ticketCount:null};
      continue;
    }
    if(d.unlocked!==true&&d.unlocked!==1){
      entries[d.key]={error:"解锁状态未确认"};
      continue;
    }
    try{entries[d.key]=quota(payload,d.key);}
    catch(e){entries[d.key]={error:errorMessage(e)};}
  }
  return entries;
}

// The order is fixed by the panel. Never promote a ticketed room into a free route.
export function routeFor(members,type){
  const sequential=type==="sequence";
  const keys=sequential?Object.keys(normal):[type];
  const route=[];
  for(const key of keys){
    const rows=members.map(m=>m.entries[key]);
    if(sequential&&rows.some(r=>r?.locked))continue;
    for(const r of rows){
      check(r&&!r.error&&!r.locked,types[key]+" · "+(r?.error||(r?.locked?"未解锁":"官网未返回该秘境")));
      check(!sequential||!r.ticketCost,"普通连刷不消耗门票，请核对"+types[key]);
    }
    const rounds=Math.min(...rows.map(r=>r.remaining));
    if(rounds)route.push({key,rounds});
  }
  const current=route[0]?.key;
  for(const m of members){
    m.route=route.map(({key,rounds})=>({key,rounds,cost:m.entries[key].cost}));
    m.needed=demand(m,Infinity);
    check(count(m.needed),"剩余体力消耗异常");
    Object.assign(m,current?m.entries[current]:sequential?{remaining:0,cost:0,tickets:null}:m.entries[type]);
  }
  return current;
}

function privateApi(m,apiBase,logger){
  const clock={clockOffsetMs:0};
  return new ApiClient({apiBase,logger,signer:new Signer(m),network:m.network,store:{get:()=>clock}});
}
export async function dungeonService({users,storage,dataFile,available,networkForOwner,logger,apiBase,
    timer=true,now=Date.now,login=passwordLogin,read=readGameStatus,makeApi=privateApi,room,
    prepare=room?null:prepareDungeonEngine,delay=sleep,socketFactory=io,reservations=new Set()}){
  const file=storage?.globalDoc("dungeon")??dataFile;
  let root=await readJson(file,{}),tail=Promise.resolve(),stopping=false;
  const active=new Map(),editing=new Set(),locks=new Set();
  const snapshots=new Map(),refreshing=new Map(),reading=new Map();
  const get=id=>root[id]??blank();
  function update(id,change){
    const task=tail.then(async()=>{
      const next={...root};
      if(!change)delete next[id];
      else{
        check(users.findById(id),"面板用户已移除");
        next[id]=structuredClone(get(id));
        change(next[id]);
      }
      await writeJsonAtomic(file,next,0o600);
      root=next;
    });
    tail=task.catch(()=>{});
    return task;
  }
  for(const id of Object.keys(root)){
    const row=get(id).history[0];
    if(row?.state==="running"&&users.findById(id))await update(id,s=>{
      const last=s.history[0];
      Object.assign(last,{state:"review",stage:"服务重启，请核对"+(last.pendingPotion||"上一场秘境")});
    });
    // Older tasks could report a warning without blocking the next schedule.
    else if(row?.leaveWarning&&["done","stopped"].includes(row.state)&&users.findById(id)){
      await update(id,s=>{s.history[0].state="review";});
    }
  }
  function roster(user){
    const saved=get(user.id).members.map(m=>({id:m.id,name:m.name,username:m.username,private:true,ready:true}));
    return [...available(user).map(a=>({id:"game:"+a.id,name:a.name,username:a.username,ready:a.mode==="ready"&&a.enabled!==false})),...saved];
  }
  function view(user){
    const s=get(user.id),job=active.get(user.id);
    const members=roster(user).map(m=>{
      const cached=snapshots.get(user.id)?.get(m.id);
      return {...m,status:m.ready&&cached?.username===m.username?cached?.status:undefined};
    });
    return {party:job?.party?.view(),members,types,difficulties,normal:Object.keys(normal),refreshing:refreshing.has(user.id),
      revision:s.revision,teams:s.teams.map(({identities,...team})=>({...team,defaultRoom:defaultRoomName(team.id)})),history:s.history,
      active:!!job,jobId:job?.id,review:s.history[0]?.state==="review"};
  }
  function remember(user,key,username,status){
    if(!users.findById(user.id)||stopping)return;
    if(!snapshots.has(user.id))snapshots.set(user.id,new Map());
    const cache=snapshots.get(user.id),prior=cache.get(key);
    // Stamina-only updates must not erase the last profile check. An
    // explicit null from a failed refresh supersedes an old membership.
    const isPremium=!status.error&&prior?.username===username?prior?.status.isPremium:null;
    cache.set(key,{username,status:{isPremium,...status,at:now()}});
  }
  async function query(user,key,browse=false){
    let m,payload,profile;
    if(key.startsWith("game:")){
      const a=available(user).find(x=>"game:"+x.id===key);
      check(a?.api&&!a.changing&&!a.savingExit&&a.mode==="ready"&&a.enabled!==false&&a.signer?.token,"游戏账号不可用、正在更新或登录失效");
      check(!a.owner||users.findById(a.owner)?.enabled,"账号属主已停用");
      const api=a.api,network=api.network;
      const token=a.signer.token;
      if(!browse)profile=profileOf(await api.get("/user/profile"));
      const userId=profile?.id??profile?.userId??profile?.uid;
      check(browse||userId,"未确认游戏用户 ID");
      payload=await api.get("/qpet/dungeon/status");
      const valid=()=>check(a.api===api&&network===api.network&&a.signer.token===token&&a.mode==="ready"&&a.enabled!==false,"账号会话或网络出口已变化");
      m={api,valid,userId,token,username:a.username||profile?.username,name:a.name,experience:profile?.gameLobbyExp,network};
    }else{
      m=structuredClone(get(user.id).members.find(x=>x.id===key));
      check(m,"秘境账号已移除");
      m.network=networkForOwner(user.id);
      payload=await read({member:m,apiBase,network:m.network,now,inUse:()=>false,persist:async patch=>{
        await update(user.id,s=>{const member=s.members.find(x=>x.id===key);check(member,"秘境账号已移除");Object.assign(member,patch);});
        Object.assign(m,patch);
      }},"dungeon");
      m.api=makeApi(m,apiBase,logger);
    }
    const entries=inspect(payload);
    if(browse){
      // Private dungeon accounts may have renewed their login in read().
      try{profile=profileOf(await m.api.get("/user/profile"));}
      catch{profile=null;}
    }
    const status=browse||profile?{entries,isPremium:membership(profile)}:{entries};
    let current;
    try{current=await energy(m.api);}
    catch(e){
      remember(user,key,m.username,{...status,energyError:"体力查询失败"});
      if(!browse)throw e;
      return;
    }
    m.valid?.();
    remember(user,key,m.username,{...status,...current});
    return {...m,key,entries,...current};
  }
  function refreshRoster(user){
    if(refreshing.has(user.id))return;
    const queue=roster(user).filter(m=>m.ready);
    async function worker(){
      while(queue.length&&!stopping&&users.findById(user.id)?.enabled){
        const m=queue.shift();
        if(reservations.has(m.id))continue;
        const task=query(user,m.id,true);
        if(m.private)reading.set(m.id,task);
        try{await task;}
        catch(e){remember(user,m.id,m.username,{error:errorMessage(e).slice(0,100)});}
        finally{if(m.private)reading.delete(m.id);}
      }
    }
    refreshing.set(user.id,Promise.all([worker(),worker()]).finally(()=>refreshing.delete(user.id)));
  }
  async function execute(user,team,job,scheduled){
    const id=user.id,day=chinaDateKey(now()),signal=job.controller.signal;
    const row={id:job.id,at:now(),team:team.name,roomName:team.roomName||defaultRoomName(team.id),type:team.type,difficulty:team.difficulty,
      state:"running",stage:"检查队伍资格",scheduled,rounds:0,results:[],players:[]};
    const save=patch=>update(id,s=>{
      check(s.history[0]?.id===job.id,"任务记录已变更");
      Object.assign(s.history[0],patch);
    });
    await update(id,s=>{
      if(scheduled)s.teams.find(t=>t.id===team.id).lastDay=day;
      s.history.unshift(row);s.history.length=Math.min(30,s.history.length);
    });
    let held=[],previous=null,rounds=0,final;
    const session=room?null:dungeonSession({save,signal,party:job.party,engine:prepare,
      connect:m=>connectLobby(apiBase,m,m.network,socketFactory,true)});
    const doses=new Map();
    function guard(){
      check(!signal.aborted&&!stopping,"已停止");
      check(users.findById(id)?.enabled,"面板用户已停用");
      check(day===chinaDateKey(now()),"跨日停止，等待下次计划");
    }
    try{
      while(true){
        guard();
        const members=[];
        for(const key of team.members){
          guard();
          try{
            const current=roster(user).find(m=>m.id===key);
            check(current?.username&&current.username===team.identities[key],"账号已变化，请重新确认并保存队伍");
            await reading.get(key)?.catch(()=>{});
            const m=await query(user,key);
            m.used=doses.get(key)||0;
            members.push(m);
          }
          catch(e){
            const m=roster(user).find(m=>m.id===key);
            if(m)remember(user,key,m.username,{error:errorMessage(e).slice(0,100)});
            throw Error((m?.name||"成员")+" · "+errorMessage(e));
          }
        }
        guard();
        const ids=members.map(m=>String(m.userId));
        check(new Set(ids).size===members.length,"队员中存在重复游戏角色");
        if(!held.length){
          check(!ids.some(x=>locks.has(x)),"角色正在其他队伍中挑战");
          held=ids;held.forEach(x=>locks.add(x));
        }else check(ids.every((x,i)=>x===held[i]),"角色身份已变化");
        if(previous){
          members.forEach((m,i)=>verifyRound(previous.values[i],m.entries[previous.type],m.name));
          previous=null;
        }
        const type=routeFor(members,team.type);
        const players=()=>members.map(({name,remaining,tickets,stamina,needed,used})=>({name,remaining,tickets,stamina,needed,used}));
        if(!type){
          const stage=team.type==="sequence"?"普通秘境已无全队可打的轮次":members.find(m=>!m.remaining).name+" 可用次数已耗尽";
          final={players:players(),state:"done",stage};
          return;
        }
        const roundTeam={...team,type};
        const validate=()=>{guard();session?.verifyParty(roundTeam,members);for(const m of members)m.valid?.();};
        if(job.party?.isWaiting()){
          await session.gather(roundTeam,members);
          continue; // Refresh the managed roster, stamina and tickets after the human wait.
        }
        const quotaKey=m=>[m.remaining,m.daily,m.tickets,m.ticketCost,m.cost].join("/");
        const baseline=members.map(quotaKey);
        function checkUnspent(){
          check(members.every((m,i)=>quotaKey(m)===baseline[i]),"本轮次数、门票或消耗已变化，未再次开战，请核对官网");
        }
        const refresh=async()=>{
          for(const m of members){
            validate();
            m.entries=inspect(await m.api.get("/qpet/dungeon/status"));
            Object.assign(m,await energy(m.api));
            remember(user,m.key,m.username,{entries:m.entries,stamina:m.stamina,cap:m.cap});
          }
          check(routeFor(members,team.type)===type,"队伍可打秘境已变化，已停止补药");
          checkUnspent();
        };
        await save({players:players(),current:type,stage:"检查体力 · "+types[type],creating:false});
        const short=members.find(m=>m.stamina<m.cost);
        if(short&&!team.autoPotion)throw Error(short.name+" 体力不足，未开启自动用药");
        const refill=async target=>{
          validate();
          verifyRefills(members);
          if(team.autoPotion&&members.some(m=>m.stamina<m.cost))await prepare?.();
          await prepareEnergy({members,enabled:team.autoPotion===true,guard:validate,save,refresh,players,target,delay});
          for(const m of members){
            doses.set(m.key,m.used);
            remember(user,m.key,m.username,{entries:m.entries,stamina:m.stamina,cap:m.cap});
          }
        };
        const recheck=async({message,required,phase})=>{
          await refresh();
          validate();
          const readings=members.map(m=>m.name+" "+m.stamina).join("、");
          await save({players:players(),roomCheck:"第 "+(rounds+1)+" 轮 · "+phase+" · 房间提示 "+message+" · 角色接口复查体力 "+readings});
          check(members.some(m=>m.cost===required),"房间与角色接口返回的体力消耗不一致，未重试");
        };
        const recoverEntry=async(m,refusal)=>{
          await recheck(refusal);
          check(m.cost===refusal.required,m.name+" 入房消耗与官网次数接口不符，未用药");
          await refill(m);
          await refresh();
          validate();
          verifyRefills(members);
          check(m.stamina>=m.cost,m.name+" 入房体力仍不足，未重试");
          await save({players:players(),roomCheck:"第 "+(rounds+1)+" 轮 · "+refusal.phase+" · "+refusal.message+" · "+m.name+" 复查体力 "+m.stamina+"，重试一次"});
        };
        if(session)await session.resume(roundTeam,members,{refill,recheck,recoverEntry});
        else await refill();
        await save({players:players(),stage:(rounds?"原房间续战 · ":"全队已入房 · ")+types[type]});
        validate();
        const play=room??session.play;
        const beforeStart=async()=>{
          validate();
          // Time spent waiting for the team can overlap other stamina use.
          await Promise.all(members.map(async m=>Object.assign(m,await energy(m.api))));
          validate();
          if(members.some(m=>m.stamina<m.cost)){
            await refill();
            await save({players:players(),stage:"体力复查完成，准备开战"});
          }
          validate();
        };
        const result=await play({team:roundTeam,members,save,signal,beforeStart,recheck});
        previous={type,values:members.map(m=>m.entries[type])};
        const results=[{round:++rounds,type,at:now(),...result},...get(id).history[0].results].slice(0,20);
        await save({results,rounds,creating:false,stage:"本轮已结算，重新查询次数"});
        if(signal.aborted)throw Error("已停止");
        await delay(3000,undefined,{signal});
        await session?.checkSettlement(roundTeam,members,async()=>{
          for(const m of members){
            guard();
            const after=quota(await m.api.get("/qpet/dungeon/status"),type);
            verifyRound(m.entries[type],after,m.name);
          }
        });
      }
    }catch(e){
      const {creating,pendingPotion}=get(id).history[0];
      const review=previous||session?.conflict||(creating&&!session?.occupied)||pendingPotion;
      final={state:review?"review":"stopped",stage:signal.aborted?
        "任务已停止"+(pendingPotion?"，请核对 "+pendingPotion:previous?"，请核对本轮消耗":""):errorMessage(e).slice(0,160)};
    }finally{
      try{
        // Leave the persisted task running until all exits are known. A
        // restart during cleanup must enter review, never run another team.
        let leaveWarning;
        try{leaveWarning=await session?.close();}
        catch{leaveWarning="退房未确认，请在官网检查原房间";}
        const outcome=leaveWarning?{...final,state:"review",leaveWarning}:final;
        try{await save(outcome);}
        catch{
          // The durable running record becomes review at startup. Also expose
          // the review action now, without replaying the fight or the exit.
          const review={...outcome,state:"review",stage:"结束记录保存异常，请核对官网。"+outcome.stage};
          try{await save(review);}
          catch(error){
            const last=get(id).history[0];
            if(last?.id===job.id)Object.assign(last,review);
            throw error;
          }
        }
      }
      finally{held.forEach(x=>locks.delete(x));}
    }
  }
  function launch(user,team,scheduled,party){
    const id=user.id;
    check(!team.members.some(k=>reservations.has(k)),"队员正在其他组队任务中");
    team.members.forEach(k=>reservations.add(k));
    const job={id:uuid(),party,controller:new AbortController()};
    active.set(id,job);
    job.done=execute(user,team,job,scheduled).catch(e=>logger?.warn("dungeon",errorMessage(e))).finally(()=>{
      active.delete(id);team.members.forEach(k=>reservations.delete(k));
    });
    return job.done;
  }
  async function operate(user,action,input={}){
    const id=user.id,s=get(id);
    check(!stopping&&users.findById(id)?.enabled,"用户不可用");
    if(action==="refresh"){
      refreshRoster(user);
      return view(user);
    }
    if(action==="begin-room"||action==="cancel-room"){
      controlRoom(active.get(id)?.party,action,input);
      return view(user);
    }
    if(action==="stop"){
      const job=active.get(id);
      check(job&&job.id===input.jobId,"任务已变化");
      job.controller.abort();return view(user);
    }
    check(!active.has(id)&&!editing.has(id),"秘境正在执行或保存");
    editing.add(id);
    try{
      const last=s.history[0];
      if(action==="review"){
        check(last?.state==="review"&&last.id===input.runId&&input.confirm===true,"请核对官网记录");
        await update(id,d=>{d.history[0].state="archived";});
        return view(user);
      }
      check(last?.state!=="review"&&last?.state!=="running","请先核对上一场秘境");
      check(input.revision===s.revision,"配置已变化，请刷新");
      const edit=fn=>update(id,d=>{fn(d);d.revision=uuid();});
      if(action==="open-room"){
        const party=freeRoom(input,"dungeon"),pool=roster(user);
        check(party.ids.every(k=>pool.some(m=>m.id===k&&m.ready)),"托管账号未登录或不可用");
        check(Object.hasOwn(types,input.type)&&Object.hasOwn(difficulties,input.difficulty)&&
          (!input.type.endsWith("_dungeon")||input.difficulty==="abyss"),"请选择秘境和难度");
        launch(user,{id:uuid(),name:"自由组队",roomName:party.name,type:input.type,difficulty:input.difficulty,
          members:party.ids,autoPotion:input.autoPotion===true,
          identities:Object.fromEntries(party.ids.map(k=>[k,pool.find(m=>m.id===k).username]))},false,party);
      }else if(action==="add"){
        const username=String(input.username||"").trim(),password=String(input.password||"");
        check(username&&password&&username.length<=80&&password.length<=256,"请输入账号和密码");
        check(!roster(user).some(m=>m.username?.toLowerCase()===username.toLowerCase()),"账号已在名单中");
        const result=await login(apiBase,username,password,networkForOwner(id));
        const profile=result.user,userId=profile?.id??profile?.userId??profile?.uid;
        check(userId&&result.token&&!s.members.some(m=>String(m.userId)===String(userId)),"角色重复或登录信息不完整");
        await edit(d=>d.members.push({id:uuid(),username,password,userId,name:(String(input.name||"").trim()||profile.nickname||username).slice(0,36),
          token:result.token,expiresAt:result.expiresAt,experience:profile.gameLobbyExp||0}));
      }else if(action==="remove"){
        check(s.members.some(m=>m.id===input.id)&&!s.teams.some(t=>t.members.includes(input.id)),"请先从队伍中移除该秘境账号");
        await edit(d=>{d.members=d.members.filter(m=>m.id!==input.id);});
        snapshots.get(id)?.delete(input.id);
      }else if(action==="save"){
        const pool=roster(user),old=new Map(s.teams.map(t=>[t.id,t]));
        check(Array.isArray(input.teams),"队伍列表无效");
        const teams=input.teams.map((t,i)=>{
          const prior=old.get(t.id);
          check(!t.id||old.delete(t.id),"队伍重复或不存在");
          check(Array.isArray(t.members)&&t.members.length>=2&&t.members.length<=4&&new Set(t.members).size===t.members.length&&
            t.members.every(k=>pool.some(m=>m.id===k)),"每队请选择 2～4 个不同账号");
          check(Object.hasOwn(types,t.type)&&Object.hasOwn(difficulties,t.difficulty)&&
            (!t.type.endsWith("_dungeon")||t.difficulty==="abyss"),"秘境类型或难度无效");
          check(typeof t.enabled==="boolean"&&typeof t.time==="string"&&validTime.test(t.time),"请设置正确的每日时间");
          const time=now(),day=chinaDateKey(time);
          const lastDay=prior?.lastDay||"";
          const startDay=prior?.enabled&&prior.time===t.time?prior.startDay:
            (clock(day,t.time)+60000<=time?chinaDateKey(time+86400000):day);
          const identities=Object.fromEntries(t.members.map(k=>[k,pool.find(m=>m.id===k).username]));
          const roomName=String(t.roomName??prior?.roomName??"").trim();
          check(roomName.length<=20&&!/[\u0000-\u001f\u007f]/.test(roomName),"房间名最多 20 个字符，不能包含控制字符");
          return {id:prior?.id||uuid(),roomName,name:String(t.name||"").trim().slice(0,24)||"第 "+(i+1)+" 队",identities,
            members:t.members,type:t.type,autoPotion:t.autoPotion===true,difficulty:t.difficulty,enabled:t.enabled,time:t.time,lastDay,startDay};
        });
        await edit(d=>{d.teams=teams;});
      }else if(action==="start"){
        const team=s.teams.find(t=>t.id===input.id);
        check(team&&input.confirm===true,"请确认消耗本队可用次数、体力和深渊票");
        launch(user,team,false);
      }else throw Error("未知操作");
      return view(user);
    }finally{editing.delete(id);}
  }
  function tick(){
    if(stopping)return;
    const time=now(),day=chinaDateKey(time);
    const tasks=[];
    for(const id of Object.keys(root)){
      const user=users.findById(id),s=get(id);
      if(!user?.enabled||active.has(id)||editing.has(id)||["review","running"].includes(s.history[0]?.state))continue;
      const team=s.teams.find(t=>t.enabled&&t.lastDay!==day&&t.startDay<=day&&time>=clock(day,t.time)&&
        !t.members.some(k=>reservations.has(k)));
      if(team)tasks.push(launch(user,team,true));
    }
    return Promise.all(tasks);
  }
  const handle=timer?setInterval(()=>{void tick();},15000):null;
  handle?.unref();
  return {view,operate,tick,busy:a=>reservations.has("game:"+a.id),
    async removeUser(id){
      const job=active.get(id);
      if(job){job.controller.abort();await job.done;}
      snapshots.delete(id);
      if(root[id])await update(id,null);
    },
    async stopAll(){
      stopping=true;clearInterval(handle);
      for(const job of active.values())job.controller.abort();
      await Promise.all([...active.values()].map(j=>j.done).concat([...refreshing.values()]));await tail;
    }};
}
