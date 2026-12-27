import {randomUUID} from "node:crypto";
import {chinaDateKey, isRateLimitError, isSecurityVerificationError} from "./utils.js";
import {prepareTowerEngine} from "./boss-engine.js";
import {reserveWrites} from "./pacer.js";

const root="/qpet/tower";
const minute=60000;
const dayMs=86400000;
function check(value,message){if(!value)throw Error(message);}
function count(value){
  const n=typeof value==="string"&&/^\d+$/.test(value)?Number(value):value;
  return Number.isSafeInteger(n)&&n>=0?n:null;
}
function startOf(day,time){
  return Date.parse(day+"T"+time+":00+08:00");
}
function scheduleFloor(floor,time){
  check(Number.isInteger(floor)&&floor>=1&&floor<=50,"请选择 1 至 50 层");
  check(typeof time==="string"&&/^([01]\d|2[0-3]):[0-5]\d$/.test(time),"请设置每日挑战时间");
}
function statusData(reply){
  const data=reply?.data;
  const free=count(data?.remainingFreeCount), max=count(data?.maxFloor),cleared=count(data?.clearedFloor);
  check(reply?.success===true&&free!==null&&max!==null,"官网未确认斗神塔次数或楼层");
  return {free,max:Math.max(1,Math.min(50,max)),cleared};
}

// No battle token, credentials or combat payloads belong in persisted progress.
export function towerService(accounts,users,pacer,{now=Date.now,engine=prepareTowerEngine,timer=true,
    blocked=()=>false,reserve=()=>null}={}){
  const busy=new Set(),backoff=new WeakMap();
  let stopped=false,running=false;
  function saved(a){
    const state=a.store.get("tower");
    return state?.identity===a.username?state:{identity:a.username,enabled:false,time:"08:00",floor:1};
  }
  function available(a){
    const owner=a.owner&&users.findById(a.owner);
    return !!(accounts.includes(a)&&!a.changing&&!a.savingExit&&a.mode==="ready"&&a.enabled!==false&&a.api&&a.username&&
      (!a.owner||(owner&&owner.enabled!==false)));
  }
  async function save(a,patch){
    const previous=a.store.get("tower"),next={...saved(a),...patch};
    a.store.update(state=>{state.tower=next;});
    try{await a.store.flush();}
    catch(error){
      // Keep the last durable pending record if saving the settlement failed.
      a.store.update(state=>{
        if(state.tower!==next)return;
        if(previous===undefined)delete state.tower;
        else state.tower=previous;
      });
      throw error;
    }
  }
  function dueAt(a,s,ts){
    const today=chinaDateKey(ts),start=startOf(today,s.time);
    if(!s.enabled||s.pending||!available(a))return 0;
    const exhausted=s.day===today&&s.free===0;
    return Math.max(exhausted?start+dayMs:start,s.next||0,backoff.get(a)||0);
  }
  function view(a){
    const ts=now(),s=saved(a),today=s.day===chinaDateKey(ts);
    const message=s.pending&&!busy.has(a)?"上次挑战未确认，请先核对官网":
      !today&&s.day&&!s.pending?"今日尚未查询":s.message||"尚未查询";
    return {id:a.id,name:a.name,ready:available(a),busy:busy.has(a),enabled:s.enabled,
      floor:s.floor,time:s.time,free:today?s.free??null:null,cleared:s.cleared??null,max:s.max??null,
      played:today?s.played||0:0,wins:today?s.wins||0:0,exp:today?s.exp||0:0,
      last:s.last||0,lastBattle:s.lastBattle||null,next:dueAt(a,s,ts),message,
      pending:s.pending?{id:s.pending.id,floor:s.pending.floor,at:s.pending.at,before:s.pending.before}:null};
  }
  async function operate(a,action,input={}){
    check(!stopped&&!service.paused,"服务暂停中");
    check(!a.changing&&!a.savingExit,"正在更新账号，请稍后再试");
    check(!busy.has(a),"该账号正在处理斗神塔任务");
    const before=saved(a);
    if(action==="auto"&&(!before.enabled||before.pending))return;
    busy.add(a);
    const identity=a.username,api=a.api,today=chinaDateKey(now());
    const valid=()=>available(a)&&a.username===identity&&a.api===api;
    const canStart=()=>valid()&&!stopped&&!service.paused&&!blocked(a)&&chinaDateKey(now())===today;
    let budget,release,submitted=false,stage="查询斗神塔";
    const status=async()=>pacer.paced(pacer.readGapMs,async()=>{
      check(valid()&&!stopped,"账号状态已变化");
      return statusData(await api.get(root+"/status",{},{label:"斗神塔状态",retries:0,timeoutMs:10000}));
    });
    try{
      if(action==="configure"){
        scheduleFloor(input.floor,input.time);
        check(typeof input.enabled==="boolean","请确认是否开启每日挑战");
        check(!input.enabled||available(a),"请先启用账号并登录游戏");
        check(!before.pending||!input.enabled,"请先核对上次挑战");
        await save(a,{enabled:input.enabled,time:input.time,floor:input.floor,next:0});
        return;
      }
      check(["auto","refresh","run","resolve"].includes(action),"不支持的斗神塔操作");
      check(available(a),"请先启用账号并登录游戏");
      if(action==="resolve"){
        check(input.confirm===true&&before.pending&&before.pending.id===input.pendingId,"请先核对本次挑战记录");
      }else if(action!=="refresh"){
        check(!before.pending,"上次挑战结果未确认，请先核对");
        scheduleFloor(before.floor,before.time);
        if(action==="run")check(input.floor===before.floor,"挑战楼层已更新，请刷新后确认");
        check(!blocked(a),"该账号正在执行其他战斗，请稍后再试");
      }
      const nextDay=startOf(today,before.time)+dayMs;
      const floor=before.floor;
      try{
        const data=await status();
        check(valid()&&today===chinaDateKey(now()),"日期或账号已变化");
        const daily=before.day===today?{}:{played:0,wins:0,exp:0};
        const snapshot={...daily,...data,day:today,last:now()};
        if(action==="resolve"){
          await save(a,{...snapshot,pending:null,enabled:false,next:0,message:"已人工核对，自动挑战已关闭"});
          return;
        }
        if(before.pending){
          await save(a,{...snapshot,message:"上次挑战结果待核对，已暂停自动挑战"});
          return;
        }
        if(data.free===0||floor>data.max||action==="refresh"){
          const message=!data.free?"今日免费次数已用完":floor>data.max?"指定楼层超出可挑战范围":"已更新挑战次数";
          await save(a,{...snapshot,message,next:!data.free?nextDay:floor>data.max?now()+60*minute:before.next||0});
          return;
        }
        const defer=()=>save(a,{...snapshot,message:"账号或任务状态已变化，本次挑战未提交",next:now()+minute});
        if(!canStart())return await defer();
        if(!pacer.canWrite(2)){
          await save(a,{...snapshot,next:now()+minute,message:"写入额度不足，稍后再试"});
          return;
        }
        stage="加载战斗模块";
        const calculate=await engine();
        if(!canStart())return await defer();
        budget=reserveWrites(pacer,2);
        if(!budget){
          await save(a,{...snapshot,next:now()+minute,message:"写入额度不足，稍后再试"});
          return;
        }
        const pending={id:randomUUID(),at:now(),floor,before:data.free};
        stage="保存挑战记录";
        await save(a,{...snapshot,pending,message:"正在挑战第 "+floor+" 层"});
        if(!canStart()||pacer.leftMs()>0){
          await save(a,{pending:null,message:"挑战暂缓，尚未提交",next:now()+minute});
          return;
        }
        release=reserve(a);
        submitted=true;
        stage="准备挑战";
        budget.take();
        const prepared=await api.post(root+"/prepare",{floor,useRevive:false},
          {label:"斗神塔准备挑战",retries:0,timeoutMs:10000});
        const battle=prepared?.data;
        check(prepared?.success===true&&typeof battle?.battleToken==="string"&&battle.battleToken&&
          (battle.floor==null||count(battle.floor)===floor)&&!battle.usedRevive,"准备结果未确认");
        stage="计算战斗";
        const outcome=await calculate(battle);
        const {atkWon,resultType,atkRemainingHp,defRemainingHp}=outcome;
        check(typeof atkWon==="boolean"&&typeof resultType==="string"&&resultType.length>0&&
          Number.isFinite(atkRemainingHp)&&Number.isFinite(defRemainingHp),"战斗数据不完整");
        // Finish the one prepared battle even when a graceful shutdown has begun.
        check(valid(),"账号状态已变化");
        stage="结算挑战";
        budget.take();
        const reply=await api.post(root+"/settle",{battleToken:battle.battleToken,atkWon,resultType,
          atkRemainingHp,defRemainingHp,clientRequestId:"qpet-tower-settle:"+pending.id},
          {label:"斗神塔结算",retries:0,timeoutMs:10000});
        const result=reply?.data;
        check(reply?.success===true&&result&&!result.usedRevive&&
          (result.floor==null||count(result.floor)===floor),"结算结果未确认");
        const won=result.won??atkWon,exp=count(result.expGained);
        check(typeof won==="boolean","战果未确认");
        stage="复核免费次数";
        const remaining=count(result.remainingFreeCount);
        const after=remaining===null?await status():{free:remaining};
        check(valid()&&today===chinaDateKey(now())&&after.free===data.free-1,"次数变化异常");
        const s=saved(a);
        const message="第 "+floor+" 层"+(won?"胜利":"战败")+(exp!==null?"，经验 +"+exp:"");
        stage="保存结算";
        const at=now();
        await save(a,{...after,day:today,pending:null,last:at,message,
          played:(s.played||0)+1,wins:(s.wins||0)+Number(won),exp:(s.exp||0)+(exp??0),
          lastBattle:{at,floor,won,exp},next:after.free===0?nextDay:at+15000});
        a.logger.info("tower",message);
      }catch(error){
        const limited=isRateLimitError(error);
        if(limited)pacer.noteRateLimit();
        const checkLogin=error.status===401||error.status===403||isSecurityVerificationError(error);
        const review=submitted||saved(a).pending;
        const message=stage+"失败，"+(review?"请核对官网，本次不会自动重试":
          checkLogin?"请在官网验证或续登":limited?"网站限流，稍后再试":"请检查网络和登录状态");
        const next=now()+Math.max(checkLogin||limited?60*minute:10*minute,Number(error.retryAfterMs)||0);
        await save(a,{message,last:now(),next});
        a.logger.warn("tower",message);
        if(action!=="auto")throw Error(message);
      }
    }finally{
      release?.();
      budget?.release();
      busy.delete(a);
    }
  }
  async function tick(){
    if(stopped||running||service.paused||pacer.leftMs()>0)return;
    const ts=now();
    let target,earliest=Infinity;
    for(const a of accounts){
      if(busy.has(a)||blocked(a))continue;
      const s=saved(a),due=dueAt(a,s,ts);
      if(!due||due>ts)continue;
      const candidate=Math.max(due,s.last||0);
      if(candidate<earliest){earliest=candidate;target=a;}
    }
    if(!target)return;
    running=true;
    try{await operate(target,"auto");}
    catch{
      backoff.set(target,now()+10*minute);
      target.logger.warn("tower","斗神塔任务暂停，请检查账号状态及存储");
    }finally{running=false;}
  }
  const service={busy,view,operate,tick,paused:false,async stop(){
    stopped=true;
    clearInterval(handle);
    while(busy.size)await new Promise(resolve=>setTimeout(resolve,50));
  }};
  const handle=timer?setInterval(()=>void tick(),5000):null;
  handle?.unref();
  return service;
}
