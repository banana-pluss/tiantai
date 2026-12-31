import {freeRoom,controlRoom} from "./free-room.js";
import {randomUUID as uuid} from "node:crypto";
import {readJson,writeJsonAtomic,errorMessage} from "./utils.js";
import {passwordLogin} from "./account-login.js";
import {readGameStatus} from "./luke-entry.js";
import {io} from "./luke-socket-client.js";
import {connectLobby} from "./game-lobby.js";
import {runFurnace} from "./furnace-room.js";
import {priorRooms,scanHistory,leaveHistory,observers,verifyHistoryOrder} from "./furnace-history.js";

function check(condition,reason) { if (!condition) throw Error(reason); }
const count = n => typeof n==="number" && Number.isSafeInteger(n) && n>=0 ? n : null;
export function qualification(raw,level) {
  const data=raw?.data ?? raw;
  const schedule=data?.schedule;
  const limit=count(data?.dailyLimit ?? schedule?.dailyLimit);
  const used=count(data?.dailyUsed ?? schedule?.dailyUsed);
  const remaining=count(data?.dailyRemaining) ?? (limit!==null && used!==null ? Math.max(0,limit-used) : null);
  const open=schedule?.isOpen ?? data?.isOpen;
  const conflict=remaining!==null && limit!==null &&
    (remaining>limit || (used!==null && remaining!==Math.max(0,limit-used)));
  const reason=open===false ? "熔炉未开放" :
    remaining===0 ? "今日已用完" :
    open!==true || remaining===null || conflict || !count(level) ? "官网资格未确认" :
    level<100 || data?.levelLocked ? "未达到 100 级" : "";
  return {remaining,limit,level,reason};
}
const blank=()=>({members:[],fighter:"",teams:[],revision:"",history:[]});
// Legacy teams already store the bidder first. The shared account is now the fighter.
const fighterOf=s=>s.fighter??s.captain??"";
// rewardsFor preserves roster order. Only fixed teams have the fighter in slot three.
function fighterRewarded(run) {
  const reward=run.bidderIndex===0 && run.rewards?.[2];
  return !!(reward?.confirmed && reward.rewarded!==false &&
    (reward.rewarded===true || reward.items?.length || reward.medals?.length));
}

export async function furnaceService({users,storage,dataFile,apiBase,networkForOwner,logger,linked,
    login=passwordLogin,read=readGameStatus,room=runFurnace,now=Date.now,socketFactory=io}) {
  const doc=storage?.globalDoc("furnace");
  let root=await (doc ? doc.readDocument({}) : readJson(dataFile,{}));
  const active=new Map(), changing=new Set(), locks=new Set(), refreshing=new Map(), entries=new Map();
  const roomChecks=new Map(),checking=new Map();
  let tail=Promise.resolve(),stopping=false;
  const get=id=>root[id] ?? blank();
  function update(id,change) {
    const task=tail.then(async()=>{
      const next={...root};
      if (!change) delete next[id];
      else {
        check(users.findById(id),"面板用户已移除");
        const state=structuredClone(get(id));
        change(state);
        next[id]=state;
      }
      if (doc) await doc.writeDocument(next);
      else await writeJsonAtomic(dataFile,next,0o600);
      root=next;
    });
    tail=task.catch(()=>{});
    return task;
  }
  for (const id of Object.keys(root)) {
    if (get(id).history[0]?.state==="running" && users.findById(id)) await update(id,s=>{
      Object.assign(s.history[0],{state:"review",stage:"服务重启，请先核对官网房间和出价记录"});
    });
  }
  const network=id=>networkForOwner(id)||{};
  function summary(user) {
    const s=get(user.id);
    return {members:s.members.length,teams:s.teams.length,running:active.has(user.id),review:s.history[0]?.state==="review"};
  }
  function view(user) {
    const s=get(user.id);
    return {
      party:active.get(user.id)?.party?.view(),
      choices:linked?.choices(user.id,s.members)??[],
      members:s.members.map(m=>({id:m.id,name:m.name,username:m.username,linked:!!m.accountId,entry:entries.get(m.id)})),
      teams:s.teams,fighter:fighterOf(s),revision:s.revision,
      roomCheck:roomChecks.get(user.id),checking:checking.has(user.id),
      history:s.history.map(row=>({...row,...(fighterRewarded(row)?{fighterRewarded:true}:{}),
        hasRoomPassword:!!(row.roomId&&!row.roomClosed&&s.roomKeys?.[row.id]?.roomId===row.roomId)})),
      active:active.has(user.id),jobId:active.get(user.id)?.id,refreshing:refreshing.has(user.id),
      mysql:!!doc,review:s.history[0]?.state==="review"
    };
  }
  async function query(id,m) {
    try {
      const opts={member:m,apiBase,now,network:network(id),inUse:()=>false,
        persist:async patch=>{
          await update(id,s=>{
            const old=s.members.find(x=>x.id===m.id);
            check(old && old.token===m.token,"登录状态已更新");
            Object.assign(old,patch);
          });
          Object.assign(m,patch);
        }};
      const raw=m.accountId?await linked.read(id,m,"/qpet/furnace/shop"):await read(opts,"furnace");
      const shop=raw?.data ?? raw;
      let level=count(shop?.level ?? shop?.character?.level);
      if (!level) {
        const raid=m.accountId?await linked.read(id,m,"/qpet/raid/bean-status"):await read(opts,"raid");
        level=count((raid?.data ?? raid)?.level);
      }
      return {...qualification(raw,level),at:now()};
    } catch(e) {
      if(m.accountId)return {at:now(),reason:"天台账号资格未确认，请检查角色、权限、登录和出口"};
      const status=errorMessage(e).match(/HTTP \d{3}/)?.[0];
      return {at:now(),reason:status?"查询失败 "+status:"未确认，请检查登录和网络"};
    }
  }
  async function sync(id,members) {
    for (const member of members) {
      check(!stopping && users.findById(id)?.enabled,"服务或用户已停用");
      const entry=await query(id,member);
      if (get(id).members.some(m=>m.id===member.id)) entries.set(member.id,entry);
    }
  }
  function refresh(id) {
    if (refreshing.has(id)) return;
    const task=sync(id,structuredClone(get(id).members))
      .catch(e=>logger?.warn("furnace",errorMessage(e))).finally(()=>refreshing.delete(id));
    refreshing.set(id,task);
  }
  async function checkHistory(id,action,input){
    const s=get(id);
    const records=priorRooms(s,true);
    const guard=()=>check(!stopping&&users.findById(id)?.enabled&&get(id)===s&&!active.has(id),"任务或账号已变化，未执行退房");
    guard();
    check(input.revision===s.revision,"账号或分队已变化，请刷新");
    const last=roomChecks.get(id);
    const abandon=action==="abandon-old-room";
    const cleanup=action==="leave-old-room"||abandon;
    let target,participants,selected;
    if(action==="check-room-roster"){
      selected=last?.blockedRooms?.find(r=>r.runId===input.runId&&r.roomId===input.roomId&&r.rosterHostId===input.memberId);
      check(input.confirm===true&&selected?.rosterHostId,"请先核对并确认使用原房主复核名单");
      target=records.find(r=>r.run.id===selected.runId&&r.run.roomId===selected.roomId);
      const host=target?.hosts.find(m=>m.id===selected.rosterHostId);
      check(host,"原房主已变化，请重新核对");
      participants=[host];
    }else if(cleanup){
      const candidates=abandon?last?.blockedRooms:last?.rooms;
      selected=candidates?.find(r=>r.runId===input.runId&&r.roomId===input.roomId&&r.memberId===input.memberId);
      if(abandon)check(input.acceptLoss===true&&selected?.canAbandon,"请重新核对并确认可能判负或扣次");
      check(input.confirm===true&&selected?.memberId&&selected.exitOrder?.length,"请先核对并确认要退出的历史房间");
      target=records.find(r=>r.run.id===selected.runId&&r.run.roomId===selected.roomId);
      const expected=selected.exitOrder.map(p=>p.id);
      if(expected.length>1||input.exitIds!==undefined)
        check(Array.isArray(input.exitIds)&&input.exitIds.length===expected.length&&
          expected.every((key,i)=>input.exitIds[i]===key),"请重新核对并确认所有退房成员及顺序");
      participants=expected.map(key=>target?.participants.find(m=>m.id===key));
      const soloFighter=selected.fighterHost&&expected.length===1&&target?.run.bidderIndex===0&&
        target.run.ids[2]===expected[0];
      if(soloFighter)check(input.confirmFighterHost===true,"请单独确认退出仅剩原打手的历史房间");
      check(participants.every(Boolean)&&(soloFighter||target.hosts.some(m=>m.id===participants.at(-1).id)),
        "历史成员已变化，请重新核对");
    }else{
      if(!records.length&&!s.history.some(r=>r.roomName&&!r.roomId)){
        roomChecks.set(id,{at:now(),rooms:[],blocked:0});
        return;
      }
      // One observer is sufficient for the whole list. Do not log in the roster.
      const member=[...records.flatMap(r=>r.hosts),...observers(s)].find(m=>!locks.has(String(m.userId))&&(m.accountId||m.token));
      check(member,"没有可用于核对的已登录托管角色");
      participants=[member];
    }
    roomChecks.delete(id);
    const keys=participants.map(m=>String(m.userId));
    check(new Set(keys).size===keys.length&&!keys.some(key=>locks.has(key)),"角色重复或正在参加其他熔炉任务");
    const release=linked?.reserve(participants);
    keys.forEach(key=>locks.add(key));
    const connections=[];
    async function connect(member){
      const m=structuredClone(member);
      let authenticated,socket;
      const factory=(...args)=>{
        const connection=socketFactory(...args);
        connection.once("authenticated",reply=>{if(reply?.success)authenticated=reply.userId;});
        return connection;
      };
      try{
        socket=m.accountId?await linked.connect(id,m,factory):await connectLobby(apiBase,m,network(id),factory,true);
      }catch{throw Error(m.name+" 无法连接大厅，请检查登录状态和网络后重新核对");}
      connections.push({member:m,socket});
      guard();
      check(authenticated!=null&&String(authenticated)===String(m.userId),"大厅角色与原成员不符，已停止");
    }
    try{
      await connect(participants.at(-1));
      if(!cleanup){
        const {socket,member}=connections[0];
        const result=await scanHistory(records,socket,member,s.members,selected);
        guard();
        roomChecks.set(id,{...result,at:now()});
        return;
      }
      if(participants.length>1){
        // Recheck with the host first, before connecting anyone who may
        // already have left since the confirmation dialog was opened.
        const order=await verifyHistoryOrder(target,connections[0],selected);
        guard();
        check(order.length===participants.length&&order.every((p,i)=>p.id===participants[i].id),
          "房间状态已变化，请重新核对成员");
        for(const participant of participants.slice(0,-1))await connect(participant);
      }
      const result=await leaveHistory(target,[...connections.slice(1),connections[0]],guard,selected);
      const at=now();
      await update(id,d=>{
        const row=d.history.find(r=>r.id===target.run.id&&r.roomId===target.run.roomId);
        check(row,"记录已变化，请在官网核对原房间");
        row.cleanup={at,message:result.message};
        if(result.roomClosed)row.roomClosed=true;
        if(d.roomKeys)delete d.roomKeys[row.id];
      });
      const blockedRooms=(last.blockedRooms??[]).filter(r=>r.roomId!==target.run.roomId);
      roomChecks.set(id,{...last,rooms:last.rooms.filter(r=>r.roomId!==target.run.roomId),
        blockedRooms,blocked:blockedRooms.length,
        reviewRoom:last.reviewRoom?.runId===target.run.id?undefined:last.reviewRoom,message:result.message});
    }finally{
      for(const {socket} of connections)socket.disconnect();
      keys.forEach(key=>locks.delete(key));
      release?.();
    }
  }
  async function batch(id,teams,controller,party) {
    const signal=controller.signal;
    let previousRemaining;
    for (const team of teams) {
      if (signal.aborted || stopping) return;
      const state=get(id);
      // Saved teams run in captain, regular member, shared fighter order.
      const members=(party?.ids??[...team.members,fighterOf(state)]).map(key=>structuredClone(state.members.find(m=>m.id===key)));
      const keys=members.map(m=>String(m.userId));
      const run={id:uuid(),at:now(),team:team.name,roomName:party?.name,names:members.map(m=>m.name),
        ids:members.map(m=>m.id),bidderIndex:party?1:0,state:"running",stage:"查询托管账号资格",lots:[],rewards:[]};
      const save=(patch,generatedPassword)=>update(id,s=>{
        const row=s.history[0];
        check(row?.id===run.id && row.state==="running","当前队伍已变化");
        Object.assign(row,structuredClone(patch),{updatedAt:now()});
        // Only generated fixed-party passwords belong here, outside public history.
        if(!party&&row.roomId&&generatedPassword){
          (s.roomKeys??={})[run.id]={roomId:row.roomId,password:generatedPassword};
        }
        if(s.roomKeys&&(row.roomClosed||row.managedLeft))delete s.roomKeys[run.id];
      });
      await update(id,s=>s.history.unshift(run));
      let reserved=false,release;
      try {
        check(!keys.some(k=>locks.has(k)),"角色正在参加其他熔炉任务");
        release=linked?.reserve(members);
        keys.forEach(k=>locks.add(k));
        reserved=true;
        await sync(id,members);
        if (signal.aborted) throw Error("已停止");
        const statuses=members.map(m=>entries.get(m.id));
        const required=party?0:2;
        const before=party?null:statuses[2]?.remaining;
        if (previousRemaining!=null && before!=null && before<previousRemaining) {
          await save({state:"review",fighterRemainingBefore:before,
            stage:"打手剩余次数从 "+previousRemaining+" 降至 "+before+"，请核对上一场，未创建新房间"});
          return;
        }
        const stop=statuses.findIndex((e,i)=>!e || now()-e.at>90000 || (e.reason && (i===required || e.remaining!==0)));
        if (stop>=0) throw Error(members[stop].name+" · "+(statuses[stop]?.reason||"资格查询过期"));
        const skip=statuses.findIndex(e=>e.remaining===0);
        if (skip>=0) {
          await save({state:"skipped",stage:members[skip].name+" 今日次数已用完"});
          continue;
        }
        if (!party) await save({fighterRemainingBefore:before});
        const exit=await room({members,now,save,signal,party,
          checkFighter:async key=>{
            const entry=await query(id,members[2]);
            entries.set(members[2].id,entry);
            const phase=key==="R1"?"左门后":key==="R6"?"右门后":"退房后";
            const field=key==="R1"?"fighterRemainingAfterLeft":key==="R6"?"fighterRemainingAfterRight":"fighterRemainingOnExit";
            await save({[field]:entry.remaining??null});
            check(entry.remaining!=null&&entry.remaining>=before,"打手"+phase+"次数减少或未确认，未发起后续战斗，请核对官网次数");
            check(!entry.reason,"打手"+phase+"资格未确认，未发起后续战斗，请核对官网次数");
          },
          recheck:async()=>{
            await sync(id,members);
            for(const m of members){
              const e=entries.get(m.id);
              check(e&&!e.reason&&now()-e.at<=90000,m.name+" · "+(e?.reason||"资格未确认"));
            }
          },
          connect:m=>m.accountId?linked.connect(id,m,socketFactory):connectLobby(apiBase,m,network(id),socketFactory,true)});
        const departed={roomClosed:!!exit?.roomClosed,managedLeft:!!exit,creating:false};
        const finished=exit?.roomClosed?"本场已结束，房间已解散":"本场已结束，托管账号已退房";
        const auctionWarning=exit?.auctionIncomplete?"拍卖已结束，成交明细不全，请在官网核对":"";
        if (party) {
          await save({...departed,state:auctionWarning?"review":"done",stage:auctionWarning||finished});
          await sync(id,members);
          return;
        }
        await save({stage:"核对打手剩余次数"});
        await sync(id,members);
        const after=entries.get(members[2].id);
        const remaining=after?.remaining??null;
        const warning=fighterRewarded(get(id).history[0]) ? "打手获得通关奖励，已停止后续队伍，请核对官网次数" :
          remaining!=null && remaining<before ? "打手剩余次数减少，请核对官网结算" :
          remaining==null || after.reason ? "未能确认打手结算后资格，请核对官网次数" : "";
        const warnings=[warning,auctionWarning].filter(Boolean).join("；");
        await save({...departed,fighterRemainingAfter:remaining,state:warnings?"review":"done",stage:warnings||finished});
        if (warnings) return;
        previousRemaining=remaining;
      } catch(e) {
        const row=get(id).history[0];
        if (row?.id===run.id && row.state==="running") {
          const patch={state:row.creating?"review":"stopped",stage:errorMessage(e).slice(0,150)};
          if (!party && (row.battleRosters || row.fighterLeaveRequested) && !signal.aborted && !stopping && users.findById(id)?.enabled) {
            const entry=await query(id,members[2]);
            entries.set(members[2].id,entry);
            patch.fighterRemainingAfter=entry.remaining??null;
          }
          try{await save(patch);}
          catch(error){
            // No room session will remain to control. Keep the review button
            // usable until storage recovers, just as on restart.
            const last=get(id).history[0];
            if(last?.id===run.id&&last.state==="running")Object.assign(last,patch,{
              state:"review",stage:"结束记录保存失败，请核对官网房间和出价。"+patch.stage
            });
            throw error;
          }
        }
        return;
      } finally {
        release?.();
        if (reserved) keys.forEach(k=>locks.delete(k));
      }
    }
  }
  async function operate(user,action,input={}) {
    const id=user.id,s=get(id);
    check(!stopping && users.findById(id)?.enabled,"用户不可用");
    if(action==="room-password"){
      const row=s.history.find(r=>r.id===input.runId&&r.roomId===input.roomId);
      const key=row&&s.roomKeys?.[row.id];
      check(row?.roomId&&!row.roomClosed&&row.bidderIndex===0&&key?.roomId===row.roomId&&key.password,
        "没有可查看的自动房密码，旧版未保存的密码无法恢复");
      return {roomPassword:key.password};
    }
    if(action==="begin-room"||action==="cancel-room"){
      controlRoom(active.get(id)?.party,action,input);
      return view(user);
    }
    if (action==="stop") {
      const job=active.get(id);
      check(job && input.jobId===job.id,"任务已变化，请刷新");
      job.controller.abort();
      return view(user);
    }
    check(!active.has(id)&&!changing.has(id),"正在运行，请稍后操作");
    if (action==="refresh") { refresh(id); return view(user); }
    changing.add(id);
    try {
      if (refreshing.has(id)) await refreshing.get(id);
      check(!stopping,"服务正在关闭");
      if(action==="check-rooms"||action==="check-room-roster"||action==="leave-old-room"||action==="abandon-old-room"){
        const task=checkHistory(id,action,input);
        checking.set(id,task);
        try{await task;}
        catch(e){
          roomChecks.set(id,{at:now(),rooms:[],blocked:0,error:"历史房间核对未完成，请检查登录或房间状态后重新核对"});
          throw e;
        }finally{checking.delete(id);}
        return view(user);
      }
      if (action==="review") {
        check(s.history[0]?.state==="review" && input.runId===s.history[0].id,"待核对记录已变化");
        await update(id,d=>{d.history[0].state="archived";});
        return view(user);
      }
      check(s.history[0]?.state!=="review","请先核对上场房间");
      check(s.history[0]?.state!=="running","上场任务存储异常，请先核对记录并重启服务");
      check(input.revision===s.revision,"账号或分队已变更，请刷新");
      const edit=change=>update(id,d=>{change(d);d.revision=uuid();roomChecks.delete(id);});
      if(action==="link"&&linked){
        const rows=await linked.link(id,s.members,input.ids);
        await edit(d=>d.members.push(...rows.map(m=>({...m,id:uuid()}))));
        refresh(id);
      } else if (action==="add") {
        const username=String(input.username||"").trim(),password=String(input.password||"");
        check(username && password && username.length<=80 && password.length<=256,"请填写有效的账号和密码");
        const loginResult=await login(apiBase,username,password,network(id));
        const profile=loginResult.user||{}, userId=profile.id??profile.userId??profile.uid;
        check(userId && !s.members.some(m=>String(m.userId)===String(userId)),"角色重复或未返回角色 ID");
        const m={id:uuid(),userId,username,password,token:loginResult.token,expiresAt:loginResult.expiresAt,
          name:(String(input.name||"").trim()||profile.nickname||username).slice(0,40),
          experience:Number(profile.gameLobbyExp)||0};
        await edit(d=>d.members.push(m));
        refresh(id);
      } else if (action==="remove") {
        check(!s.teams.some(t=>t.members.includes(input.id)) && fighterOf(s)!==input.id,"请先从队伍中移除并保存");
        await edit(d=>{d.members=d.members.filter(m=>m.id!==input.id);});
        if(s.members.some(m=>m.id===input.id)) entries.delete(input.id);
      } else if (action==="save") {
        const {fighter,teams}=input;
        const ids=new Set(s.members.map(m=>m.id));
        check(typeof fighter==="string"&&Array.isArray(teams)&&(!fighter?!teams.length:ids.delete(fighter)),"请选择有效的固定打手");
        const rows=teams.map((t,index)=>{
          check(t.members?.length===2 && Array.isArray(t.members) && t.members.every(key=>ids.delete(key)),
            "每组需一名队长和一名队员，不能重复或兼任固定打手");
          return {name:String(t.name||"").trim().slice(0,25)||"第 "+(index+1)+" 队",members:t.members};
        });
        await edit(d=>{d.fighter=fighter;delete d.captain;d.teams=rows;});
      } else if (action==="start"||action==="open-room") {
        const party=action==="open-room"?freeRoom(input,"furnace"):null;
        if(party){
          check(party.ids.every(key=>s.members.some(m=>m.id===key)),"请选择熔炉名单中的账号");
          check(party.ids[0]!==fighterOf(s),"固定打手不能担任房主，请调整托管账号顺序");
        }else {
          check(input.fighter&&input.fighter===fighterOf(s),"请刷新页面，确认固定打手和每队竞拍队长");
          check(input.leaveFighter===true,"请刷新页面并确认打手主动退房可能被判负或扣次");
          check(input.bid===true,"请确认每件拍品最多出价 1 经验");
        }
        const teams=party?[{name:"自由组队",members:party.ids}]:input.index===undefined?s.teams:[s.teams[input.index]];
        check(teams.length && teams.every(t=>Array.isArray(t?.members)),"请选择已保存队伍");
        if(!party)for(const t of teams){
          const ids=[...t.members,fighterOf(s)];
          check(ids.length===3&&new Set(ids).size===3&&ids.every(key=>s.members.some(m=>m.id===key)),"队伍成员无效，请重新保存分组");
        }
        const job={controller:new AbortController(),id:uuid(),party};
        roomChecks.delete(id);
        active.set(id,job);
        job.task=batch(id,teams,job.controller,party)
          .catch(e=>logger?.error("furnace",errorMessage(e)))
          .finally(()=>active.delete(id));
      } else throw Error("未知熔炉操作");
      return view(user);
    } finally { changing.delete(id); }
  }
  async function removeUser(id) {
    const job=active.get(id);
    job?.controller.abort();
    await Promise.allSettled([job?.task,refreshing.get(id),checking.get(id)]);
    roomChecks.delete(id);
    get(id).members.forEach(m=>entries.delete(m.id));
    await update(id,null);
  }
  async function stopAll() {
    stopping=true;
    const jobs=[...active.values()];
    jobs.forEach(job=>job.controller.abort());
    await Promise.allSettled([...jobs.map(j=>j.task),...refreshing.values(),...checking.values()]);
    await tail;
  }
  return {operate,view,summary,removeUser,stopAll};
}
