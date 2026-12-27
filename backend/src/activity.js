import { chinaDateKey, isRateLimitError, isSecurityVerificationError } from "./utils.js";
import { saveSection } from "./store.js";
import { Pacer, pacerFor } from "./pacer.js";
import { nextTournamentCheck, runTournaments, tournamentView } from "./tournaments.js";

// Persist the request ID before submission so a lost reply can be reconciled on restart.
export function activityService(accounts, users, {now=Date.now,timer=true,pacer=new Pacer()}={}) {
  const busy = new Set(), storageRetry = new WeakMap();
  const day = () => chinaDateKey(now());
  let running=false, stopped=false;
  function saved(a) {
    const s = a.store.get("activity");
    return s?.identity === a.username ? s : {identity:a.username, enabled:false};
  }
  function save(a, delta) {
    return saveSection(a.store, "activity", {...saved(a), ...delta});
  }
  function available(a) {
    const owner = a.owner && users.findById(a.owner);
    return accounts.includes(a) && !a.changing && !a.savingExit && a.mode === "ready" && a.enabled !== false && a.api && a.username
      && (!a.owner || (owner && owner.enabled !== false));
  }
  function view(a) {
    const s = saved(a);
    return {
      id:a.id, name:a.name, enabled:!!s.enabled, busy:busy.has(a), ready:!!available(a),
      title:s.title || "", progress:s.progress || "", signed:s.done === day(),
      last:s.last || 0, message:s.last && chinaDateKey(s.last) === day() ? s.message : "今日尚未查询",
      next:s.enabled ? Math.max(s.next || 0, Date.parse(day()+"T00:10:00+08:00")) : 0,
      tournaments:tournamentView(s.tournaments,now())
    };
  }
  function nextDay() {
    return Date.parse(day()+"T00:10:00+08:00") + 86400000;
  }
  function dueAction(a) {
    if (!available(a)||busy.has(a)||storageRetry.get(a)>now())return;
    const s = saved(a);
    if(s.enabled&&s.done!==day()&&now()>=Math.max(s.next||0,Date.parse(day()+"T00:10:00+08:00")))return "auto";
    const next=nextTournamentCheck(s.tournaments,now());
    if(next&&next<=now()&&pacerFor(pacer,a).canWrite())return "tournamentAuto";
  }
  async function status(a) {
    const r = await a.api.get("/qpet/signin/status", {}, {label:"活动签到查询"});
    const x = r?.data?.activity;
    if (r?.success !== true || x === undefined || (x !== null && (typeof x !== "object" || Array.isArray(x))))
      throw Error("unexpected status");
    return x;
  }
  function summary(x) {
    return {title:String(x?.name || (x ? "限时活动" : "暂无活动")).slice(0,80),
      progress:Number.isInteger(x?.totalSigned) && Number.isInteger(x?.totalDays) ?
        x.totalSigned+" / "+x.totalDays+" 天" : ""};
  }
  async function operate(a, action) {
    if(stopped||service.paused)throw Error("签到服务已暂停");
    if (a.changing || a.savingExit) throw Error("正在更新账号，请稍后再试");
    if (busy.has(a)) throw Error("正在处理该账号，请稍后刷新");
    busy.add(a);
    try {
      if (action === "off" || action === "on") {
        if (action === "on" && !available(a)) throw Error("请先启用账号并登录游戏");
        await save(a, {enabled:action === "on"});
        return;
      }
      if(action==="tournamentOn"||action==="tournamentOff"){
        const enabled=action==="tournamentOn";
        if(enabled&&!available(a))throw Error("请先启用账号并登录游戏");
        await save(a,{tournaments:{...saved(a).tournaments,enabled}});
        return;
      }
      if (!available(a)) throw Error("请先启用账号并登录游戏");
      const today = day(), identity = a.username, api = a.api;
      const valid = () => !stopped&&!service.paused&&available(a) && identity === a.username && api===a.api && day() === today;
      if(action==="tournamentRun"||action==="tournamentAuto"){
        const state=saved(a).tournaments,manual=action==="tournamentRun";
        if(!manual&&!state?.enabled)return;
        const exit=pacerFor(pacer,a);
        await runTournaments(a,{state,save:tournaments=>save(a,{tournaments}),
          valid:()=>valid()&&pacerFor(pacer,a)===exit,now,pacer:exit,manual});
        return;
      }
      if(!["run","refresh","auto"].includes(action))throw Error("无效的签到操作");
      let x, submitted = false;
      try {
        x = await status(a);
        if (!valid()) return;
        let message, done = x?.hasSignedToday === true;
        if (done) message = "今日已签到";
        else if (!x || !x.isActive || !x.canSignin) message = !x ? "暂无活动" : "当前不可签到";
        else if (x.hasSignedToday !== false || x.isActive !== true || x.canSignin !== true)
          throw Error("unexpected status");
        else if (action === "refresh") message = "今日可签到";
        else {
          const s = saved(a), key = JSON.stringify([today,x.id ?? x.name]);
          const clientRequestId = s.key === key && s.requestId ? s.requestId :
            "qpet-signin:"+now()+":"+Math.random().toString(36).slice(2,10);
          await save(a, {key,requestId:clientRequestId});
          if (!valid()) return;
          submitted = true;
          const r = await a.api.post("/qpet/signin", {clientRequestId}, {label:"活动签到", retries:0});
          if (r?.success !== true) throw Error("unconfirmed");
          done = true;
          message = "签到成功";
          try {
            const fresh = await status(a);
            if (fresh?.hasSignedToday === true) x = fresh;
            else message += "，进度待刷新";
          } catch { message += "，进度待刷新"; }
        }
        if (!valid()) return;
        const next = done ? nextDay() : action === "refresh" && x?.isActive && x?.canSignin ?
          now() : Math.min(nextDay(), now()+2*3600000);
        await save(a, {...summary(x),done:done ? today : "",last:now(),message,next,
          failures:0,...(done ? {requestId:"",key:""} : {})});
        a.logger.info("signin",message);
      } catch (err) {
        if (!valid()) return;
        const failures = (saved(a).failures || 0)+1;
        const auth = err.status === 401 || err.status === 403 || isSecurityVerificationError(err);
        const limited = isRateLimitError(err);
        const message = auth ? "请在官网完成验证或重新登录" : limited ? "网站限流，稍后再试" :
          submitted ? "提交结果未确认，请刷新核对" : "查询失败，请检查登录和网络";
        const wait = Math.max(Number(err.retryAfterMs)||0, limited ? 3600000 : 15*60000);
        await save(a,{last:now(),message,failures,next:auth || failures>=4 ?
          Math.max(nextDay(),now()+wait) : now()+wait});
        a.logger.warn("signin",message);
      }
    } finally { busy.delete(a); }
  }
  async function tick() {
    if (running || stopped || service.paused) return;
    let action;
    const a = accounts.find(account => {
      action=dueAction(account);
      return !!action;
    });
    if (!a) return;
    running = true;
    try { await operate(a,action); }
    catch {
      storageRetry.set(a,now()+3600000);
      a.logger.error("signin","签到状态保存失败，请检查磁盘");
    }
    finally { running = false; }
  }
  const handle=timer?setInterval(tick,5000):null;
  handle?.unref();
  const service = {view,operate,busy,tick,paused:false,async stop() {
    stopped=true;
    clearInterval(handle);
    while (busy.size) await new Promise(resolve => setTimeout(resolve, 50));
  }};
  return service;
}
