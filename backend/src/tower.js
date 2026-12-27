import {randomUUID} from "node:crypto";
import {chinaDateKey, isRateLimitError, isSecurityVerificationError} from "./utils.js";
import {saveSection} from "./store.js";
import {pacerFor} from "./pacer.js";

const root="/qpet/climb-tower";
const minute=60000;
const dayMs=86400000;
class ExitCooling extends Error {}
const finished=new Set(["completed","exhausted","abandoned"]);
const labels={start:"爬塔开局",advance:"爬塔推进",pause:"暂停爬塔",resume:"接续爬塔",
  revive:"还魂丹复活",abandon:"结束本轮",token:"使用斗神符"};
function check(value,message){if(!value)throw Error(message);}
function count(value){
  const n=typeof value==="string"&&/^\d+$/.test(value)?Number(value):value;
  return Number.isSafeInteger(n)&&n>=0?n:null;
}
function progress(raw,ts){
  if(raw===null||finished.has(raw?.state))return {run:null,wait:0};
  const {runId,state,auto}=raw||{},floor=count(raw?.floor);
  check((typeof runId==="string"&&runId.trim()||Number.isSafeInteger(runId))&&floor>=51&&
    ["active","cooldown","awaiting_revive"].includes(state)&&
    (typeof auto==="boolean"||state==="awaiting_revive"),"官网本轮进度不完整");
  const fallback=Math.min(1000,Math.max(0,(count(raw.nextActionAt)??0)-ts));
  const wait=state==="cooldown"?(count(raw.remainingMs)??fallback):0;
  return {run:{id:String(runId),floor,state,auto:auto===true,score:count(raw.score),
    reviveRemaining:count(raw.reviveRemaining),reviveCost:count(raw.reviveCost)},wait};
}
function statusData(reply,ts){
  const data=reply?.data, attempts=data?.challenges;
  check(reply?.success===true&&attempts&&data.run!==undefined,"官网爬塔状态不完整");
  const {run,wait}=progress(data.run,ts);
  const last=data.latestRun;
  const latest=finished.has(last?.endState)?{
    endState:last.endState,endFloor:count(last.endFloor),floorsCleared:count(last.floorsCleared),totalScore:count(last.totalScore)
  }:null;
  // The website includes activated token attempts in freeRemaining.
  const remaining=attempts.unlimited?null:count(attempts.freeRemaining);
  const tokenUsed=count(attempts.doushenTokenUsed),tokenDailyMax=count(attempts.doushenTokenDailyMax);
  const tokenCount=count(attempts.doushenTokenCount);
  const free=remaining===null?null:Math.max(0,remaining-(tokenUsed??0));
  const maxFloor=count(data.maxFloor);
  return {snapshot:{run,latest,remaining,free,tokenCount,tokenUsed,tokenDailyMax,maxFloor,day:chinaDateKey(ts),last:ts},
    wait,wireId:data.run?.runId,latestId:last?.runId,locked:data.unlocked===false||maxFloor!==null&&maxFloor<50};
}
function pillCount(reply){
  const data=reply?.data,items=data?.items;
  check(reply?.success===true&&Array.isArray(items),"背包查询不完整");
  for(const page of [data,data.pagination]){
    if(!page)continue;
    check(!page.hasMore&&!(page.totalPages>1)&&!(page.page>1)&&!(page.total>items.length)&&
      !(page.totalItems>items.length),"背包查询不完整");
  }
  let pills=0;
  for(const item of items){
    check(item?.item_type&&item.item_id!=null,"背包物品信息不完整");
    if(item.item_type!=="consumable"||item.item_id!=="revive")continue;
    const n=count(item.quantity);
    check(n!==null&&Number.isSafeInteger(pills+n),"还魂丹数量不明");
    pills+=n;
  }
  return pills;
}
function describe(run){
  if(!run)return "当前没有进行中的爬塔";
  if(run.state==="awaiting_revive")return "战败待处理，接续后自动复活或结算";
  if(!run.auto)return "官网已暂停，进度保留在第 "+run.floor+" 层";
  return "官网已有一轮爬塔，确认接续后才会托管";
}
// Never activate an item when the site has an unused attempt or an unknown limit.
function extraAction(s,data){
  if(!s.autoToken||s.bonusDay===data.day||data.free!==0)return null;
  if(data.remaining>0&&data.tokenUsed>0)return "start";
  if(data.remaining===0&&data.tokenCount>0&&data.tokenDailyMax>0&&data.tokenUsed!==null&&data.tokenUsed<data.tokenDailyMax&&
    s.tokenDay!==data.day)return "token";
  return null;
}
function queued(s,day){return s.autoToken&&s.extraDay===day;}
function active(s,day){return !!(s.managedId||queued(s,day));}
const detach=day=>({managedId:null,extraDay:null,handledDay:day,nextStep:0,resumeNeeded:false});
function follow(run,wait,ts,resumeNeeded=false){
  return {managedId:run.id,extraDay:null,resumeNeeded,nextStep:ts+Math.max(1000,wait)};
}
function finish(s,data,ts){
  const extra=extraAction(s,data);
  return {...detach(s.handledDay),extraDay:extra?data.day:null,nextStep:extra?ts+1000:0};
}
function writeRequest(kind,pending,wireId){
  if(kind==="token")return ["/qpet/inventory/use",{itemType:"consumable",itemId:"doushen_tower_token",
    quantity:1,clientRequestId:"qpet-tower-token:"+pending.id}];
  if(kind==="pause"||kind==="resume")return [root+"/run/auto",{auto:kind==="resume"}];
  if(kind==="advance")return [root+"/run/advance",{runId:wireId,floor:pending.floor}];
  return [root+"/run/"+kind,{}];
}

export function towerService(accounts,users,pacers,{now=Date.now,timer=true,
    blocked=()=>false,reserve=()=>null}={}){
  const busy=new Set(),backoff=new WeakMap();
  const workers=new Map(),readWait=new WeakMap(),lastTurn=new WeakMap();
  const workersPerExit=2;
  let stopped=false,turn=0;
  function saved(a){
    // Never opt a player into climbing or using items from a classic floor schedule.
    const state=a.store.get("climbTower");
    return state?.identity===a.username?state:{identity:a.username,enabled:false,time:"08:00",autoToken:false};
  }
  function available(a){
    const owner=a.owner&&users.findById(a.owner);
    return !!(accounts.includes(a)&&!a.changing&&!a.savingExit&&a.mode==="ready"&&a.enabled!==false&&a.api&&a.username&&
      (!a.owner||(owner&&owner.enabled!==false)));
  }
  function save(a,patch){
    return saveSection(a.store,"climbTower",{...saved(a),...patch});
  }
  function dueAt(a,s,ts){
    const today=chinaDateKey(ts);
    if(!available(a))return 0;
    let due;
    if(s.pending)due=s.pending.checkAt;
    else if(active(s,today))due=s.nextStep||ts;
    else if(s.enabled){
      const start=Date.parse(today+"T"+s.time+":00+08:00");
      due=start+(s.handledDay===today||s.startedDay===today?dayMs:0);
    }
    return due?Math.max(due,s.retryAt||0,backoff.get(a)||0):0;
  }
  function atCapacity(pacer,quota,readOnly){
    const running=workers.get(pacer)||0;
    return running>=workersPerExit||(!readOnly&&running>=quota.remaining);
  }
  function waiting(a,s,ts,next,pacer,quota){
    if(busy.has(a)){
      const until=readWait.get(a);
      return until>ts?{reason:"同出口查询间隔",until}:null;
    }
    if(!next&&!(s.manualUntil>ts))return null;
    if(next>ts){
      if(next===backoff.get(a))return {reason:"存储异常，等待重试",until:next};
      if(next===s.retryAt)return {reason:s.retryReason||"等待重试",until:next};
      if(s.pending)return {reason:"等待核对官网进度",until:next};
      if(!active(s,chinaDateKey(ts)))return {reason:"等待每日开局",until:next};
    }
    const block=next&&blocked(a);
    if(block)return {reason:typeof block==="string"?block:"该账号正在执行其他战斗",until:0};
    // Checking an interrupted submission does not require a write slot.
    const cooldown=pacer.leftMs();
    if(cooldown>0&&(s.pending||quota.reason==="cooldown")&&ts+cooldown>=next)
      return {reason:"官网限制了该出口的请求频率",until:ts+cooldown};
    if(!s.pending&&quota.reason==="quota"&&ts+quota.waitMs>=next)
      return {reason:"同出口写入额度已用完",until:ts+quota.waitMs};
    if(next>ts){
      const reason=s.extraDay?"等待追加开局":s.run?.state==="cooldown"?"楼层冷却":"等待下一步";
      return {reason,until:next};
    }
    if(!s.pending&&quota.reason==="reserved")return {reason:"同出口额度已被其他任务预留",until:0};
    if(next&&atCapacity(pacer,quota,!!s.pending))return {reason:"同出口账号排队中",until:0};
    return null;
  }
  function view(a){
    const ts=now(),s=saved(a),day=chinaDateKey(ts),today=s.day===day;
    const due=dueAt(a,s,ts),pending=s.pending,managed=active(s,day)&&!pending;
    const pacer=pacerFor(pacers,a),quota=pacer.writeStatus();
    const wait=waiting(a,s,ts,due,pacer,quota);
    const next=due?Math.max(due,wait?.until||0):0;
    let message=s.message||"尚未查询";
    if(pending&&!busy.has(a))message=pending.checkAt?"正在自动核对上次操作，暂不重复提交":"上次爬塔操作未确认，请核对官网";
    else if(!today&&s.day&&!managed)message="今日尚未查询";
    return {id:a.id,name:a.name,ready:available(a),busy:busy.has(a),enabled:s.enabled,time:s.time,managed,
      serverTime:ts,exitLabel:pacer.exitLabel,quota:{limit:quota.limit,remaining:quota.remaining},wait,
      free:today?(s.autoToken?s.remaining:s.free)??null:null,maxFloor:s.maxFloor??null,autoToken:!!s.autoToken,pills:s.pills??null,
      tokenCount:s.tokenCount??null,tokenUsed:today?s.tokenUsed??null:null,tokenDailyMax:s.tokenDailyMax??null,
      run:s.run??null,latest:s.latest??null,last:s.last||0,next,message,
      pending:pending?{id:pending.id,action:pending.action,floor:pending.floor,at:pending.at}:null};
  }
  async function configure(a,action,input,before,today){
    const patch={};
    if(action==="configure"){
      check(typeof input.time==="string"&&/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time),"请设置每日爬塔时间");
      check(typeof input.enabled==="boolean","请确认是否开启每日爬塔");
      check(!input.enabled||available(a),"请先启用账号并登录游戏");
      check(!input.enabled||!before.pending,"请先核对上次爬塔操作");
      Object.assign(patch,{enabled:input.enabled,time:input.time});
    }
    if(action==="token"||Object.hasOwn(input,"autoToken")){
      const enable=action==="token"?input.enabled:input.autoToken;
      check(typeof enable==="boolean"&&input.confirm===true,"请确认斗神符设置");
      check(!enable||available(a)&&!before.pending,"请先启用账号并核对上次操作");
      patch.autoToken=enable;
      patch.message=enable?"已允许免费次数用完后自动使用斗神符":"自动使用斗神符已关闭";
      if(!enable&&queued(before,today))Object.assign(patch,detach(today));
    }
    await save(a,patch);
  }

  // Reconcile interrupted writes against the same run. A read cannot itself
  // repeat a purchase, a revival or an abandonment.
  async function reconcile(a,before,status){
    const p=before.pending,{snapshot,wait,latestId}=status,{run,day}=snapshot;
    const same=run&&run.id===p.runId&&run.floor>=p.floor;
    const ended=!run&&latestId!=null&&String(latestId)===p.runId;
    const confirmed=(message,patch)=>save(a,{...snapshot,message,...patch,pending:null,retryAt:0});
    if(ended&&["abandon","advance"].includes(p.action)){
      return confirmed("已核对，本轮已结算",finish(before,snapshot,now()));
    }
    if(p.action==="token"&&chinaDateKey(p.at)===day&&!run&&snapshot.tokenUsed===p.used+1&&snapshot.remaining===1){
      return confirmed("已核对斗神符增加的次数",{tokenDay:day,extraDay:before.autoToken?day:null,nextStep:now()+1000});
    }
    if(same&&p.action==="revive"&&run.state!=="awaiting_revive"&&
        (run.floor>p.floor||run.reviveRemaining===p.revives-1)){
      return confirmed("已核对复活进度，将继续爬塔",{...follow(run,wait,now(),!run.auto),pills:null});
    }
    if(same&&p.action==="advance"){
      if(run.state!=="awaiting_revive"&&!run.auto)return confirmed(describe(run),detach(day));
      if(run.floor>p.floor||run.state==="awaiting_revive"){
        return confirmed("已同步官网进度，继续托管",{...follow(run,wait,now()),retries:0});
      }
      // Only advance carries both runId and floor. Check twice before
      // retrying that specific floor, never an unconfirmed item operation.
      if(p.checks>=1&&p.checkAt&&now()>=p.checkAt&&(before.retries||0)<2){
        return confirmed("已确认仍在原层，稍后继续",{...follow(run,wait,now()),retries:(before.retries||0)+1});
      }
    }
    if(same&&p.action==="resume"&&run.auto){
      return confirmed("已核对，自动爬塔已恢复",follow(run,wait,now()));
    }
    const checks=(p.checks||0)+1;
    const checkAt=p.checkAt&&checks<3?now()+10000:0;
    await save(a,{...snapshot,pending:{...p,checks,checkAt},retryAt:0,message:"已更新进度，仍需核对上次操作"});
  }
  async function operate(a,action,input={}){
    check(!stopped&&!service.paused,"服务暂停中");
    check(!a.changing&&!a.savingExit,"正在更新账号，请稍后再试");
    check(!busy.has(a),"该账号正在处理爬塔任务");
    const before=saved(a),today=chinaDateKey(now());
    const identity=a.username,api=a.api,pacer=pacerFor(pacers,a);
    const sameExit=()=>pacerFor(pacers,a)===pacer;
    const valid=()=>available(a)&&a.username===identity&&a.api===api&&sameExit();
    const canSubmit=()=>valid()&&chinaDateKey(now())===today&&!stopped&&!service.paused&&!blocked(a)&&pacer.canWrite();
    let release,submitted=false,stage="查询爬塔";
    async function read(path,label){
      return pacer.paced(pacer.readGapMs,async()=>{
        readWait.delete(a);
        check(valid()&&!stopped&&!service.paused,"账号已变化或服务暂停");
        // Another account may receive a 429 while this query waits its turn.
        if(pacer.leftMs()>0)throw new ExitCooling("官网限流，当前出口正在冷却");
        const reply=await api.get(path,{},{label,retries:0,timeoutMs:10000});
        check(valid(),"账号已变化");
        return reply;
      },ms=>readWait.set(a,now()+ms));
    }
    const status=async()=>statusData(await read(root+"/status","查询爬塔进度"),now());
    busy.add(a);
    try{
      check(!Object.hasOwn(input,"floor"),"已切换为自动爬塔，请刷新页面");
      if(action==="configure"||action==="token"){
        await configure(a,action,input,before,today);
        return;
      }
      check(["auto","refresh","run","pause","resolve"].includes(action),"不支持的爬塔操作");
      check(available(a),"请先启用账号并登录游戏");
      if(action==="auto"){
        const due=dueAt(a,before,now());
        if(!due||due>now()||blocked(a))return;
      }else if(action==="resolve"){
        check(input.confirm===true&&before.pending&&before.pending.id===input.pendingId,"请先核对本次爬塔记录");
      }else if(action!=="refresh"){
        check(!before.pending,"上次爬塔结果未确认，请先核对");
        check(input.confirm===true&&(input.runId===null||typeof input.runId==="string"),"请确认本次爬塔操作");
        if(action==="pause"){
          check(active(before,today)&&(before.managedId??null)===input.runId,"托管轮次已变化，请刷新");
          await save(a,{...detach(today),message:"天台已暂停本轮托管"});
          if(!before.managedId||blocked(a))return;
        }else check(!blocked(a),"该账号正在执行其他战斗，请稍后再试");
      }
      try{
        const state=await status();
        const {snapshot,wait,wireId,locked}=state;
        const {run,free}=snapshot;
        const record=(message,patch={})=>save(a,{...snapshot,retryAt:0,retryReason:"",manualUntil:0,message,...patch});
        if(action==="resolve"){
          const p=before.pending,patch={...detach(today),pending:null,enabled:false};
          if(p.action==="start")patch[p.bonus?"bonusDay":"startedDay"]=chinaDateKey(p.at);
          if(p.action==="token")patch.tokenDay=chinaDateKey(p.at);
          await record("已核对进度，已关闭每日计划并停止托管",patch);
          return;
        }
        if(before.pending){
          await reconcile(a,before,state);
          return;
        }
        const tracking=before.managedId&&before.managedId===run?.id;
        const changed=before.managedId&&(!tracking||run.floor<before.run.floor);
        const stale=(action==="run"||action==="pause")&&input.runId!==(run?.id??null);
        if(changed||stale||queued(before,today)&&run){
          await record("官网轮次或进度已变化，请重新确认",changed||queued(before,today)?detach(today):{});
          return;
        }
        const defeated=run?.state==="awaiting_revive";
        const sameFloor=tracking&&before.run.floor===run.floor;
        const onCooldown=sameFloor&&before.run.state==="cooldown";
        if(action==="refresh"){
          try{
            snapshot.pills=pillCount(await read("/qpet/inventory","查询还魂丹"));
          }catch(error){
            if(!valid())throw error;
            if(isRateLimitError(error))pacer.noteRateLimit(error.retryAfterMs);
            snapshot.pills=null;
          }
          if(tracking&&(defeated||run.auto||before.resumeNeeded)){
            const nextStep=onCooldown?before.nextStep:Math.max(before.nextStep||0,now()+wait);
            await record(defeated?"战败，等待核对还魂丹":"正在托管第 "+run.floor+" 层",{nextStep});
          }else if(queued(before,today))await record("等待使用追加机会");
          else await record(describe(run),tracking?detach(today):{});
          return;
        }
        let kind,bonus=false;
        if(!run){
          const extra=extraAction(before,snapshot);
          const reason=locked?"需先通关经典斗神塔第 50 层":
            free===null?"未确认免费次数，未开局":
            !extra&&free===0?"今日可用次数已用完":
            !extra&&before.startedDay===today?"天台今天已免费开过一轮":"";
          if(reason){
            await record(reason,detach(today));
            return;
          }
          kind=extra||"start";
          bonus=extra==="start";
        }else if(action==="pause"){
          if(defeated||!run.auto){
            await record("天台已暂停，进度已保留",detach(today));
            return;
          }
          kind="pause";
        }else if(action==="auto"&&!tracking){
          await record(describe(run),detach(today));
          return;
        }else if(action==="run"&&(run.auto||defeated)){
          await record("已接续本轮爬塔",{...follow(run,wait,now()),handledDay:today,retries:0});
          return;
        }else if(defeated){
          stage="核对复活条件";
          check(run.reviveRemaining!==null,"复活次数不明");
          if(!run.reviveRemaining)kind="abandon";
          else{
            check(run.reviveCost>0,"还魂丹消耗不明");
            stage="查询还魂丹";
            snapshot.pills=pillCount(await read("/qpet/inventory","查询还魂丹"));
            kind=snapshot.pills>=run.reviveCost?"revive":"abandon";
          }
        }else if(!run.auto){
          if(action!=="run"&&!before.resumeNeeded){
            await record(describe(run),detach(today));
            return;
          }
          kind="resume";
        }else{
          // Anchor a cooldown once per floor. Some status responses repeat
          // the original duration even after the local deadline has passed.
          if(wait>0&&!onCooldown){
            await record("第 "+run.floor+" 层冷却中",{nextStep:now()+wait});
            return;
          }
          kind="advance";
        }

        const defer=()=>record(kind==="pause"?"天台已暂停，官网暂停未提交":
          action==="run"?"尚未提交，请稍后再试":"尚未提交，将自动重试",
          {pending:null,manualUntil:action==="run"?now()+Math.max(minute,pacer.leftMs()):0,retryAt:pacer.canWrite()?now()+1000:0});
        if(!canSubmit())return await defer();
        const pending={id:randomUUID(),at:now(),action:kind,floor:run?.floor??null,runId:run?.id,
          revives:run?.reviveRemaining,used:snapshot.tokenUsed,bonus,
          checkAt:kind==="start"||kind==="pause"?0:now()+5000};
        stage="保存爬塔记录";
        await record("正在"+labels[kind],{pending});
        if(kind==="revive"||kind==="abandon"){
          // Neither endpoint takes a run ID. Recheck after inventory and
          // durable storage, including when the revival limit was reached.
          stage="复核战败楼层";
          const fresh=await status(),current=fresh.snapshot.run;
          if(current?.id!==run.id||current.floor!==run.floor||current.state!==run.state||
              current.reviveCost!==run.reviveCost||current.reviveRemaining!==run.reviveRemaining){
            await record("战败进度已变化，未使用道具或结算",{...fresh.snapshot,...detach(today),pending:null});
            return;
          }
        }
        if(!canSubmit())return await defer();
        release=reserve(a);
        stage=labels[kind];
        const [path,body]=writeRequest(kind,pending,wireId);
        pacer.takeWrite();
        submitted=true;
        const reply=await api.post(path,body,{label:stage,retries:0,timeoutMs:10000});
        check(valid()&&reply?.success===true,"官网未确认操作");
        const result=reply.data;
        stage="复核爬塔进度";
        const patch={pending:null,retries:0};
        let after,message;
        if(kind==="advance"){
          check(result&&(result.waiting===true||count(result.floor)===run.floor&&typeof result.won==="boolean"),
            "楼层结算异常");
          const next=progress(result.run,now());
          if(next.run){
            check(next.run.id===run.id&&next.run.floor>=run.floor,"爬塔轮次异常");
            if(!result.waiting&&next.run.state!=="awaiting_revive"&&next.run.auto){
              check(result.won&&next.run.floor>run.floor,"楼层未推进");
            }
            after={snapshot:{...snapshot,last:now(),run:next.run},wait:next.wait};
          }else{
            after=await status();
            check(!after.snapshot.run,"未确认本轮结束");
          }
          message=result.waiting?"等待官网冷却":result.won?"已通过第 "+run.floor+" 层":"第 "+run.floor+" 层战败";
        }else{
          after=await status();
          const current=after.snapshot.run;
          if(kind==="start"){
            const expected=result?.run?.runId??result?.runId;
            check(current&&after.snapshot.day===today&&after.snapshot.remaining===snapshot.remaining-1&&
              (expected==null||String(expected)===current.id),"开局结果未确认");
            patch[bonus?"bonusDay":"startedDay"]=today;
            patch.handledDay=today;
            message=bonus?"已使用斗神符增加的次数开局":"已免费开启一轮爬塔";
          }else if(kind==="token"){
            check(!current&&after.snapshot.day===today&&after.snapshot.tokenUsed===snapshot.tokenUsed+1&&
              after.snapshot.remaining===1,"未确认斗神符生效");
            patch.tokenDay=today;
            patch.handledDay=today;
            message="已使用斗神符 ×1，等待追加开局";
          }else if(kind==="revive"){
            check(current?.id===run.id&&current.floor>=run.floor&&current.state!=="awaiting_revive","未确认复活");
            patch.pills=snapshot.pills-run.reviveCost;
            message="第 "+run.floor+" 层已用 "+run.reviveCost+" 颗还魂丹复活";
          }else if(kind==="abandon"){
            check(!current,"未确认本轮结算");
            message=run.reviveRemaining?"还魂丹不足，已自动结算":"复活次数已用完，已自动结算";
          }else{
            check(current?.id===run.id&&current.auto===body.auto,"自动战斗状态未确认");
            if(action==="run")patch.handledDay=today;
            message=kind==="pause"?"已暂停本轮，进度已保留":"已接续本轮爬塔";
          }
        }
        const current=after.snapshot.run;
        if(kind==="token"){
          Object.assign(patch,{extraDay:today,managedId:null,nextStep:now()+1000});
        }else if(!current){
          Object.assign(patch,finish(before,after.snapshot,now()));
          if(kind==="advance")message+="，本轮结束";
          if(patch.extraDay)message+="，准备追加一轮";
        }else if(kind==="pause"){
          Object.assign(patch,detach(today));
        }else{
          const revive=current.state==="awaiting_revive";
          const resumeNeeded=!revive&&!current.auto&&(kind==="revive"||kind==="start");
          if(current.auto||revive||resumeNeeded){
            Object.assign(patch,follow(current,after.wait,now(),resumeNeeded));
            if(revive)message+="，等待核对还魂丹";
          }else{
            Object.assign(patch,detach(today));
            message=describe(current);
          }
        }
        stage="保存爬塔进度";
        await save(a,{...after.snapshot,...patch,message});
        if(!result?.waiting)a.logger.info("tower",message);
      }catch(error){
        if(error instanceof ExitCooling){
          // The existing exit deadline is authoritative. Never extend it
          // because of a request we did not send, or replay one we did.
          if(!submitted&&!before.pending&&saved(a).pending)
            await save(a,{pending:null,message:"官网限流，尚未提交"});
          if(action!=="auto")throw error;
          return;
        }
        const limited=isRateLimitError(error);
        if(limited)pacer.noteRateLimit(error.retryAfterMs);
        const checkLogin=error.status===401||error.status===403||isSecurityVerificationError(error);
        const pending=submitted?saved(a).pending:before.pending??null;
        const message=(action==="pause"?"天台已暂停，":"")+stage+"失败，"+(pending?
          (pending.checkAt?"稍后自动核对进度":"请核对官网，本次不会自动重试"):
          checkLogin?"请在官网验证或续登":limited?"网站限流，稍后再试":"请检查进度和登录状态");
        const changed=!sameExit()&&!submitted;
        const delay=changed?1000:checkLogin?60*minute:limited?minute:pending?.checkAt?5000:active(before,today)?15000:10*minute;
        const retryAt=now()+Math.max(delay,Number(error.retryAfterMs)||0);
        const retryReason=changed?"已切换出口，等待重新查询":checkLogin?"等待登录验证":limited?"官网限流，等待重试":
          pending?"等待核对官网进度":"请求失败，等待重试";
        if(a.username===identity)await save(a,{message,last:now(),retryAt,retryReason,pending});
        a.logger.warn("tower",message);
        if(action!=="auto")throw Error(message);
      }
    }finally{
      release?.();
      readWait.delete(a);
      busy.delete(a);
    }
  }
  async function dispatch(target,pacer){
    workers.set(pacer,(workers.get(pacer)||0)+1);
    lastTurn.set(target,++turn);
    try{await operate(target,"auto");}
    catch{
      backoff.set(target,now()+10*minute);
      target.logger.warn("tower","自动爬塔暂停，请检查账号状态及存储");
    }finally{
      const left=workers.get(pacer)-1;
      if(left)workers.set(pacer,left);
      else workers.delete(pacer);
    }
  }
  async function tick(){
    if(stopped||service.paused)return;
    const ts=now(),due=[],jobs=[];
    for(const a of accounts){
      if(busy.has(a)||blocked(a))continue;
      const s=saved(a),at=dueAt(a,s,ts);
      if(at&&at<=ts)due.push({a,priority:Math.max(at,s.last||0),readOnly:!!s.pending});
    }
    // A slow exit must not delay the next tick on other exits. Dispatch
    // the oldest eligible accounts first and leave queued accounts editable.
    due.sort((x,y)=>x.priority-y.priority||(lastTurn.get(x.a)||0)-(lastTurn.get(y.a)||0));
    for(const {a,readOnly} of due){
      const pacer=pacerFor(pacers,a);
      if(pacer.leftMs()>0||atCapacity(pacer,pacer.writeStatus(),readOnly))continue;
      jobs.push(dispatch(a,pacer));
    }
    await Promise.all(jobs);
  }
  const service={busy,view,operate,tick,paused:false,async stop(){
    stopped=true;
    clearInterval(handle);
    while(busy.size)await new Promise(resolve=>setTimeout(resolve,50));
  }};
  const handle=timer?setInterval(()=>void tick(),1000):null;
  handle?.unref();
  return service;
}
