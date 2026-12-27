import { chinaDateKey, isRateLimitError, isSecurityVerificationError, errorMessage } from "./utils.js";
import { prepareBossEngine } from "./boss-engine.js";
import { Pacer, pacerFor, reserveWrites } from "./pacer.js";
import { saveSection } from "./store.js";
import { randomUUID } from "node:crypto";

const root = "/qpet/social/gang/boss";
const minute = 60000, hour = 60*minute;
const capMessage = "今日帮派贡献已达上限";
function capped(s,today) {
  return s.date===today && Number.isFinite(s.contribution) && Number.isFinite(s.limit) && s.contribution>=s.limit;
}
export function highestUnlockedBoss(bosses) {
  const unlocked=bosses.filter(b=>b.unlocked);
  if (!unlocked.length || unlocked.some(b=>!Number.isInteger(Number(b.level)) || Number(b.level)<=0)) return null;
  return unlocked.reduce((highest,b)=>Number(b.level)>Number(highest.level)?b:highest);
}
export function bossWindow(now=Date.now()) {
  const date=chinaDateKey(now), start=Date.parse(date+"T08:00:00+08:00"), end=Date.parse(date+"T22:00:00+08:00");
  return {open:now>=start&&now<end, start,end,next:now<start?start:start+24*hour};
}
export function gangBossService(accounts,users,pacerSource=new Pacer(),{now=Date.now,engine=prepareBossEngine,timer=true,blocked=()=>false}={}) {
  const busy=new Set(),retry=new WeakMap();
  let running=false, stopped=false, cursor=0;
  const saved=a=>{
    const s=a.store.get("gangBoss");
    return s?.identity===a.username?s:{identity:a.username,enabled:false,useBooks:false};
  };
  function save(a,delta) {
    return saveSection(a.store,"gangBoss",{...saved(a),...delta});
  }
  function ready(a) {
    const owner=a.owner&&users.findById(a.owner);
    return !stopped&&accounts.includes(a)&&!a.changing&&!a.savingExit&&a.mode==="ready"&&a.enabled!==false&&a.api&&a.username&&
      (!a.owner||(owner&&owner.enabled!==false));
  }
  function view(a) {
    const s=saved(a),time=now(),window=bossWindow(time),today=chinaDateKey(time);
    const full=capped(s,today)&&!s.pending;
    // Older versions merged a successful cap message without removing the preceding GET error.
    const oldTimeout=!s.pending&&s.message===capMessage&&s.failure?.stage==='查询帮派 Boss 状态'&&s.failure.at<=s.last;
    return {
      id:a.id,name:a.name,enabled:!!s.enabled,useBooks:!!s.useBooks,ready:!!ready(a),busy:busy.has(a),
      resting:!window.open,needsReview:!!s.pending, message:s.message===capMessage&&s.date!==today?"今日尚未查询":s.message||"尚未查询",
      failure:oldTimeout?null:s.failure||null,checkFailure:s.checkFailure||null,checking:!!s.pending&&s.pending.kind==='book',nextCheck:s.pending?.kind==='book'?s.nextCheck||0:0,
      last:s.last||0,next:s.enabled?(full?window.start+24*hour:!window.open?window.next:Math.max(s.next||0,window.start)):0,
      contribution:s.date===today?s.contribution??null:null,limit:s.date===today?s.limit??null:null,
      books:s.date===today?s.books??null:null,
      inventoryBooks:s.date===today?s.inventoryBooks??null:null,
      bosses:s.date===today?s.bosses||[]:[],date:s.date||"",
      bookTarget:s.date===today?s.bookTarget||null:null
    };
  }
  function read(a,pacer,path,label) {
    return pacer.paced(pacer.readGapMs,()=>{
      if(pacerFor(pacerSource,a)!==pacer)throw Error("账号出口已变更，请稍后重新查询");
      return a.api.get(path,{}, {label});
    });
  }
  async function status(a,pacer) {
    const r=await read(a,pacer,root+"/status","帮派 Boss 查询");
    const d=r?.data;
    if (r?.success!==true||!d||!Array.isArray(d.bossList)) throw Error("帮派 Boss 状态格式异常");
    if ([d.todayTotalContrib,d.dailyContribLimit,d.challengeBookCount].some(n=>typeof n!=="number"||!Number.isFinite(n)||n<0)||
      d.bossList.some(b=>!b||b.id===undefined||(b.unlocked&&b.canChallenge&&![true,false,0,1].includes(b.isFirstToday))||
        ![true,false,0,1].includes(b.unlocked)||![true,false,0,1].includes(b.canChallenge)))
      throw Error("帮派 Boss 列表格式异常");
    return d;
  }
  function first(b) { return b.isFirstToday===true||b.isFirstToday===1; }
  async function inventoryBooks(a,pacer) {
    const r=await read(a,pacer,'/qpet/inventory','背包帮派挑战书查询');
    if(r?.success!==true||!Array.isArray(r.data?.items))throw Error('背包查询格式异常');
    const items=r.data.items.filter(item=>item?.item_type==='consumable'&&item.item_id==='challenge_book');
    if(items.some(item=>!Number.isSafeInteger(Number(item.quantity))||Number(item.quantity)<0))throw Error('背包挑战书数量异常');
    const count=items.reduce((sum,item)=>sum+Number(item.quantity),0);
    if(!Number.isSafeInteger(count))throw Error('背包挑战书数量异常');
    return count;
  }
  function choose(d,s) {
    if (Number(d.todayTotalContrib)>=Number(d.dailyContribLimit)) return null;
    const free=d.bossList.find(b=>b.unlocked&&b.canChallenge&&first(b));
    if (free) return free;
    const highest=highestUnlockedBoss(d.bossList);
    return s.useBooks&&Number(d.challengeBookCount)>0&&highest?.canChallenge&&!first(highest)?highest:null;
  }
  function snapshot(d) {
    const number=x=>Number.isFinite(Number(x))?Number(x):null;
    const target=highestUnlockedBoss(d.bossList);
    return {date:chinaDateKey(now()),contribution:number(d.todayTotalContrib),limit:number(d.dailyContribLimit),
      books:number(d.challengeBookCount),bookTarget:target?{id:String(target.id),name:String(target.name||target.id),level:Number(target.level)}:null,
      bosses:d.bossList.map(b=>({
        id:String(b.id),name:String(b.name||b.id),unlocked:!!b.unlocked,
        canChallenge:!!b.canChallenge,free:first(b),level:number(b.level)
      }))};
  }
  function summary(d,s) {
    if (Number(d.todayTotalContrib)>=Number(d.dailyContribLimit)) return capMessage;
    if (!d.bossList.length) return "没有帮派 Boss，请先确认已加入帮派";
    if (!s.useBooks) return "暂无免费挑战，等待 Boss 状态更新";
    if (!(Number(d.challengeBookCount)>0)) return Number(s.inventoryBooks)>0?
      "可用次数为 0，等待自动任务使用背包挑战书":"可用次数和背包挑战书均不足，等待状态更新";
    const highest=highestUnlockedBoss(d.bossList);
    if (!highest) return "Boss 等级数据不完整，暂停使用挑战书";
    if (!highest.canChallenge) return "最高已解锁 Boss「"+highest.name+"」当前不可挑战，等待状态更新";
    return "当前没有可挑战的 Boss";
  }
  function failure(error,stage) {
    return {stage,detail:errorMessage(error).slice(0,240),httpStatus:Number(error.status)||0,at:now()};
  }
  function rejected(error) {
    return error.payload?.success===false&&[200,400,401,403,404,409,422,429].includes(Number(error.status));
  }
  async function reconcile(a,pacer) {
    const pending=saved(a).pending;
    if(!pending)return;
    const identity=a.username;
    try {
      const d=await status(a,pacer);
      if(!ready(a)||identity!==a.username)return;
      if(pending.kind==='book'&&d.challengeBookCount>Number(pending.beforeCredits??0)) {
        // A confirmed usable credit lets the next round challenge without spending another book.
        // Do not infer success from a reduced inventory count alone.
        await save(a,{...snapshot(d),pending:null,nextCheck:0,next:now(),last:now(),failures:0,failure:null,checkFailure:null,
          message:'自动核对成功，已确认可用次数为 '+d.challengeBookCount+'，将优先使用已有次数挑战'});
        retry.delete(a);
        a.logger.info('gangBoss','自动核对成功，已有可用挑战次数，恢复任务');
        return;
      }
      const count=await inventoryBooks(a,pacer);
      if(!ready(a)||identity!==a.username)return;
      await save(a,{...snapshot(d),inventoryBooks:count,checkFailure:null,last:now(),nextCheck:pending.kind==='book'?now()+minute:0,
        message:pending.kind==='book'?'尚未确认新增可用次数，自动查询中；不会重复使用挑战书':'战斗结果无法仅凭次数确认，请在官网核对后继续'});
    } catch(error) {
      const delay=Math.max(minute,Number(error.retryAfterMs)||0,isRateLimitError(error)?15*minute:minute);
      if(isRateLimitError(error))pacer.noteRateLimit(error.retryAfterMs);
      const checkFailure=failure(error,'自动核对查询');
      await save(a,{checkFailure,nextCheck:pending.kind==='book'?now()+delay:0,last:now(),
        message:'自动核对查询失败，将稍后重查；不会重复使用挑战书'});
      a.logger.warn('gangBoss','自动核对查询失败 · '+checkFailure.detail);
    }
  }
  async function operate(a,action,body={}) {
    if (a.changing||a.savingExit) throw Error("正在更新账号，请稍后再试");
    if (busy.has(a)) throw Error("正在处理帮派 Boss，请稍后再试");
    if ((action==="auto"||action==="run")&&blocked(a)) throw Error("正在自动爬塔，请稍后再试");
    let pacer=pacerFor(pacerSource,a);
    busy.add(a);
    let stage='准备操作', writeStage='', budget;
    try {
      if (action==="configure") {
        if(typeof body.enabled!=="boolean"||typeof body.useBooks!=="boolean") throw Error("请提交完整的自动挑战设置");
        if(body.enabled&&!ready(a)) throw Error("请先启用账号并登录游戏");
        await save(a,{enabled:body.enabled,useBooks:body.useBooks,next:0});
        return;
      }
      if (action==="resolve") {
        if (body.confirm!==true) throw Error("请先在官网核对挑战和道具消耗");
        await save(a,{pending:null,nextCheck:0,next:0,failure:null,checkFailure:null,message:"已确认结果，将重新查询官网状态"});
        return;
      }
      if (!ready(a)) throw Error("请先启用账号并登录游戏");
      const identity=a.username;
      const valid=()=>ready(a)&&identity===a.username&&pacerFor(pacerSource,a)===pacer;
      if(saved(a).pending){await reconcile(a,pacer);return;}
      if(!['refresh','verify'].includes(action)&&!bossWindow(now()).open) throw Error("北京时间 22:00 至次日 08:00 停止挑战");
      stage='查询帮派 Boss 状态';
      let d=await status(a,pacer);
      if(!valid())return;
      await save(a,{...snapshot(d),last:now()});
      if(action==='refresh'||action==='verify') {
        stage='查询背包挑战书';
        const count=await inventoryBooks(a,pacer);
        if(!valid())return;
        const refreshed={...saved(a),inventoryBooks:count};
        await save(a,{inventoryBooks:count,last:now(),failure:null,checkFailure:null,failures:0,
          message:choose(d,refreshed)?"有可挑战的 Boss":summary(d,refreshed)});
        return;
      }
      const s=saved(a);
      if(s.pending)throw Error("上次挑战结果待核对，请先在官网核对后解除暂停");
      const target=choose(d,s);
      const window=bossWindow(now());
      const allowed=()=>valid()&&bossWindow(now()).open&&(action!=="auto"||saved(a).enabled);
      const free=d.bossList.some(b=>b.unlocked&&b.canChallenge&&first(b));
      // Inventory items must be used before the Boss endpoint reports extra attempts.
      if(!target&&!free&&s.useBooks&&d.challengeBookCount===0&&
          d.todayTotalContrib<d.dailyContribLimit&&highestUnlockedBoss(d.bossList)) {
        stage='查询背包挑战书';
        const count=await inventoryBooks(a,pacer);
        if(!valid())return;
        await save(a,{inventoryBooks:count});
        if(count>0) {
          if(!allowed()||now()>=window.end-minute) {
            await save(a,{message:'夜间停打前停止使用挑战书，明早 08:00 继续',next:window.next});return;
          }
          stage='加载战斗计算模块';
          await engine(); // Check battle calculator availability before spending an item.
          if(!allowed()||now()>=bossWindow(now()).end-minute)return;
          if(!pacer.canWrite()){await save(a,{next:now()+minute});return;}
          const clientRequestId='tiantai-gang-book:'+randomUUID();
          await save(a,{pending:{kind:'book',requestId:clientRequestId,date:chinaDateKey(now()),beforeCredits:d.challengeBookCount,
            beforeInventory:count,submittedAt:now()},failure:null,checkFailure:null,nextCheck:now()+minute,last:now(),message:'正在使用背包帮派挑战书 ×1'});
          if(!allowed()||now()>=window.end-minute){
            await save(a,{pending:null,nextCheck:0,next:window.next,message:"尚未使用挑战书，本轮已暂停"});return;
          }
          if(!pacer.canWrite()){await save(a,{pending:null,next:now()+minute,message:"写入额度不足，稍后再试"});return;}
          pacer.takeWrite();
          stage='使用背包帮派挑战书';writeStage='book';
          const used=await a.api.post('/qpet/inventory/use',{
            itemType:'consumable',itemId:'challenge_book',quantity:1,clientRequestId
          },{label:'使用帮派挑战书',retries:0});
          if(used?.success!==true)throw Error('挑战书使用结果未确认');
          writeStage='';stage='使用后查询可用次数';
          d=await status(a,pacer);
          if(!(d.challengeBookCount>0))throw Error('挑战书使用后的可用次数尚未确认');
          await save(a,{...snapshot(d),inventoryBooks:count-1,pending:null,nextCheck:0,failure:null,checkFailure:null,last:now(),next:now()+5000,
            failures:0,message:'已使用背包帮派挑战书 ×1，等待下一轮挑战'});
          a.logger.info('gangBoss','已使用背包帮派挑战书 ×1');
          return;
        }
      }
      if(!target) {
        await save(a,{message:summary(d,saved(a)),failure:null,checkFailure:null,failures:0,
          next:d.todayTotalContrib>=d.dailyContribLimit?0:now()+2*minute});
        return;
      }
      // Reserve the last minute for an in-flight calculation and settlement.
      if(!window.open||now()>=window.end-minute) {
        await save(a,{message:"接近停打时间，下一轮从明早 08:00 开始",failure:null,failures:0,next:window.next});
        return;
      }
      stage='加载战斗计算模块';
      const simulate=await engine();
      if(!allowed()||now()>=bossWindow(now()).end-minute)return;
      budget=reserveWrites(pacer,2);
      if(!budget){await save(a,{next:now()+minute});return;}
      // No automatic re-submission after a lost response. This may spend challenge books.
      await save(a,{pending:{boss:String(target.id),date:chinaDateKey(now())},message:"正在挑战 "+target.name,last:now()});
      if(!allowed()||now()>=window.end-minute||pacer.leftMs?.()>0) {
        await save(a,{pending:null,next:now()+minute,message:"本轮暂缓，尚未发起挑战"});return;
      }
      stage='准备 Boss 挑战';
      budget.take();
      const r=await a.api.post(root+"/prepare",{bossId:target.id},{label:"准备帮派 Boss 挑战",retries:0});
      if(r?.success!==true||typeof r.data?.battleToken!=="string"||!r.data.battleToken)
        throw Error("准备挑战结果未确认");
      stage='计算 Boss 战斗';
      const atkWon=await simulate(r.data);
      // Check again after both the network wait and the worker calculation.
      const current=pacerFor(pacerSource,a);
      if(current!==pacer){
        budget.release();
        pacer=current;
        budget=reserveWrites(pacer,1);
        if(!budget)throw Error("切换后的出口写入额度不足，挑战待核对");
      }
      if(!allowed())throw Error("已到停打时间或账号状态变更，挑战待核对");
      stage='提交 Boss 结算';
      budget.take();
      const result=await a.api.post(root+"/settle",{battleToken:r.data.battleToken,atkWon},
        {label:"帮派 Boss 结算",retries:0});
      if(result?.success!==true||typeof result.data?.won!=="boolean")throw Error("结算结果未确认");
      const contribution=Number(result.data.rewards?.contribution);
      const text=(result.data.bossName||target.name)+(result.data.won?" · 挑战胜利":" · 挑战结束")+
        (Number.isFinite(contribution)?"，贡献 +"+contribution:"");
      await save(a,{pending:null,failure:null,checkFailure:null,nextCheck:0,last:now(),message:text,next:now()+5000,failures:0});
      a.logger.info("gangBoss",text);
    } catch(error) {
      let s=saved(a);
      // Only an explicit rejection of this book-use POST proves that it was not accepted.
      // A failed follow-up GET or HTTP 5xx can never release the pending write.
      const explicit=writeStage==='book'&&s.pending?.kind==='book'&&rejected(error);
      if(explicit){await save(a,{pending:null,nextCheck:0});s=saved(a);}
      const failures=(s.failures||0)+1;
      const info=failure(error,stage);
      const auth=error.status===401||error.status===403||isSecurityVerificationError(error);
      const limited=isRateLimitError(error);
      if(limited)pacer.noteRateLimit(error.retryAfterMs);
      const message=s.pending?(s.pending.kind==='book'?'挑战书使用结果待核对，将自动查询确认，期间不会重复使用':'挑战结果待核对，自动挑战已暂停，请先在官网核对'):
        explicit?'官网明确拒绝使用挑战书，将按退避时间重试':
        auth?"请先在官网完成验证或重新登录":
        limited?"请求限流，稍后重试":String(error.message||"帮派 Boss 操作失败").slice(0,160);
      await save(a,{message,failure:info,last:now(),failures,nextCheck:s.pending?.kind==='book'?now()+Math.max(minute,Number(error.retryAfterMs)||0,limited?15*minute:minute):0,
        next:now()+Math.max(Number(error.retryAfterMs)||0,auth||failures>=4?2*hour:15*minute)});
      a.logger.warn("gangBoss",message+' · '+stage+' · '+(info.httpStatus?'HTTP '+info.httpStatus+' · ':'')+info.detail);
      throw Error(message);
    } finally {budget?.release();busy.delete(a);}
  }
  // Share the queue with read-only book checks. Start after the last pick to rotate ties.
  function nextDue(time) {
    const open=bossWindow(time).open, today=chinaDateKey(time);
    let earliest=Infinity, selected=-1;
    for(let offset=0;offset<accounts.length;offset++){
      const index=(cursor+offset)%accounts.length;
      const a=accounts[index], s=saved(a);
      const checking=s.pending?.kind==='book';
      if(!checking&&(!open||!s.enabled||s.pending||capped(s,today)||blocked(a)))continue;
      const due=Math.max((checking?s.nextCheck:s.next)||0,retry.get(a)||0);
      if(due<=time&&due<earliest&&!busy.has(a)&&ready(a)&&!(pacerFor(pacerSource,a).leftMs?.()>0)){
        earliest=due;
        selected=index;
      }
    }
    if(selected<0)return;
    cursor=(selected+1)%accounts.length;
    return accounts[selected];
  }
  const service={view,operate,busy,paused:false,tick:async()=>{
    if(running||service.paused||stopped)return;
    const a=nextDue(now());
    if(!a)return;
    const checking=saved(a).pending?.kind==='book';
    running=true;
    try {await operate(a,checking?"verify":"auto");}
    catch {
      if(checking)retry.set(a,now()+minute);
      else if(saved(a).pending?.kind==='book')retry.delete(a);
      else retry.set(a,now()+15*minute);
    }
    finally {running=false;}
  },stop:async()=>{
    stopped=true;clearInterval(handle);
    while(busy.size)await new Promise(resolve=>setTimeout(resolve,50));
  }};
  const handle=timer?setInterval(()=>{void service.tick();},5000):null;
  handle?.unref();
  return service;
}
