import {chinaDateKey,isRateLimitError,isSecurityVerificationError} from "./utils.js";

const events=[
  ["tournament","武林大会"],
  ["loser-tournament","菜鸟大会"],
  ["zhengniao-tournament","峡谷之巅"],
  ["class-tournament","天下第一"],
];
const hour=3600000;
const start=day=>Date.parse(day+"T00:10:00+08:00");
const todayItem=(state,id,day)=>state.items?.[id]?.day===day?state.items[id]:null;

export function nextTournamentCheck(state,ts) {
  if(!state?.enabled)return 0;
  const day=chinaDateKey(ts),first=start(day),tomorrow=first+24*hour;
  const times=events.map(([id])=>{
    const item=todayItem(state,id,day);
    return item?.done?tomorrow:Math.max(first,item?.next||0);
  });
  return Math.max(state.blockedUntil||0,Math.min(tomorrow,...times));
}
export function tournamentView(state={},ts) {
  const day=chinaDateKey(ts);
  const items=events.map(([id,name])=>{
    const item=todayItem(state,id,day);
    return {id,name,last:item?.last||0,done:item?.done===true,message:item?.message||"今日尚未查询"};
  });
  const count=items.filter(item=>item.done).length;
  const message=items.some(item=>item.last)?"大会已报名 "+count+" / "+items.length:"今日尚未查询";
  return {enabled:!!state.enabled,items,message,next:nextTournamentCheck(state,ts)};
}

const registered={done:true,message:"已报名"};
const closed={message:"暂未开放报名"};
const unknown={message:"报名状态不明，稍后重查"};
function registrationStatus(id,reply) {
  const d=reply?.data;
  if(reply?.success!==true||!d||typeof d!=="object"||Array.isArray(d))return unknown;
  const isClass=id==="class-tournament";
  // While the current season is running, registrationInfo refers to the
  // next season. myEntry alone would incorrectly mark that season complete.
  const info=isClass?d.registration:d.registrationInfo;
  if(info?.registered===true)return registered;
  if(d.registrationPaused===true||d.canRegister===false||d.eligible===false)return closed;
  if(("registrationPaused" in d&&d.registrationPaused!==false)||
    ("canRegister" in d&&d.canRegister!==true)||("eligible" in d&&d.eligible!==true))return unknown;
  if(info!=null){
    if(info.registered!==false)return unknown;
    if(info.eligible===false)return {message:"暂不符合报名条件"};
    if((isClass||"eligible" in info)&&info.eligible!==true)return unknown;
    if(info.canRegister===false)return closed;
    if("canRegister" in info&&info.canRegister!==true)return unknown;
    return null;
  }
  if(isClass)return d.registration===null?closed:unknown;
  if(d.season!==null&&d.season?.status!=="registration")return d.season?.status?closed:unknown;
  if(d.myEntry&&typeof d.myEntry==="object"&&!Array.isArray(d.myEntry))return registered;
  return d.myEntry===null?null:unknown;
}
function failure(error,submitted,pacer) {
  const wait=Math.max(hour,Number(error?.retryAfterMs)||0);
  if(error?.status===401||error?.status===403||isSecurityVerificationError(error))
    return {message:"请在官网验证或重新登录",block:wait};
  if(isRateLimitError(error)){
    pacer.noteRateLimit(error?.retryAfterMs);
    return {message:"网站限流，稍后重试",block:wait};
  }
  const message=error?.payload?.message||error?.payload?.error||error?.message||"";
  if(submitted&&/(?:已报名(?!人数|数)|已经报名|已参赛|重复报名)/.test(message))return registered;
  if(submitted&&/不符合|未满足|未达到|不足|未转职|无报名资格/.test(message))
    return {message:"暂不符合报名条件"};
  if(submitted&&/未开放|已截止|报名已结束|报名时间已过/.test(message))return closed;
  return {message:submitted?"报名未确认，下次先查状态":"查询失败，稍后重试",uncertain:submitted};
}

export async function runTournaments(a,{state={},save,valid,now,pacer,manual}) {
  const day=chinaDateKey(now());
  if(state.blockedUntil>now()||pacer.leftMs()>0){
    if(manual)throw Error("大会报名冷却中，请稍后再试");
    return;
  }
  for(const [id,name] of events){
    if(!valid())return;
    const previous=todayItem(state,id,day);
    if(previous?.done||(!manual&&previous?.next>now()))continue;
    const path="/qpet/"+id;
    const record=async({message,done=false,uncertain=false,block=0})=>{
      const last=now();
      const item={day,last,message,done,uncertain,next:last+(block||hour)};
      state={...state,items:{...state.items,[id]:item},blockedUntil:block?last+block:0};
      await save(state);
    };
    let result;
    try{
      const reply=await pacer.paced(pacer.readGapMs,()=>{
        if(valid())return a.api.get(path+"/status",{},{label:name+"报名查询",retries:0,timeoutMs:10000});
      });
      result=registrationStatus(id,reply);
    }catch(error){result=failure(error,false,pacer);}
    if(!valid())return;
    // This endpoint takes no request ID. A failed follow-up read must not
    // clear the guard on an earlier submission with a missing response.
    if(previous?.uncertain&&previous.next>now()&&!result?.done&&!result?.block)continue;
    if(!result){
      if(!pacer.canWrite()){
        result={message:"等待同出口请求额度恢复",block:60000};
      }else{
        await record({message:"正在核对报名结果",uncertain:true});
        if(!valid())return;
        if(!pacer.canWrite())result={message:"等待同出口请求额度恢复",block:60000};
        else{
          pacer.takeWrite();
          try{
            const reply=await a.api.post(path+"/register",{},{label:name+"报名",retries:0,timeoutMs:10000});
            result=reply?.success===true?{done:true,message:"报名成功"}:failure(reply,true,pacer);
          }catch(error){result=failure(error,true,pacer);}
        }
      }
    }
    if(!valid())return;
    await record(result);
    a.logger[result.block||result.uncertain?"warn":"info"]("signin",name+" · "+result.message);
    if(result.block)return;
  }
}
