import { setTimeout as sleep } from "node:timers/promises";
import { chinaDateKey } from "./utils.js";
import { pacerFor } from "./pacer.js";
import { saveSection } from "./store.js";
import { mayManageAccount as owns, managesAllAccounts } from "./dashboard.js";
import { cultivationApi, Interrupted, RetryStatus } from "./cultivation-api.js";
import { runMeridian } from "./meridian-daily.js";
import { runInsight, rewardTypes } from "./insight-daily.js";

const modes = {
  meridian: { run:runMeridian, key:"dailyMeridian", defaults:{buyCoupon:true} },
  insight: { run:runInsight, key:"dailyInsight", defaults:{rewardType:""} },
};
const check = (v, message) => { if (!v) throw Error(message); };
const dayMs = 86400000;
const startTime = day => Date.parse(day + "T00:10:00+08:00");
const ownerOf = a => a.owner || "";
class StorageFailure extends Error {}

function optionsFor(mode, body) {
  if (mode === "meridian") {
    check(typeof body.buyCoupon === "boolean", "请确认是否消耗帮贡加购传法符");
    return {buyCoupon:body.buyCoupon};
  }
  check(typeof body.rewardType === "string" && (!body.rewardType || Object.hasOwn(rewardTypes, body.rewardType)),
    "请选择有效的自选佣兵，或保留自选机会");
  return {rewardType:body.rewardType};
}

export function cultivationService(accounts, users, pacers, {
  now = Date.now, timer = true, gapMs = 650, blocked = () => false,
  wait = (ms, signal) => sleep(ms, undefined, {signal}),
} = {}) {
  const jobs = {meridian:new Map(), insight:new Map()};
  const failures = {meridian:new WeakMap(), insight:new WeakMap()};
  const busy = new Set();
  let stopped = false;

  function available(a) {
    const owner = a.owner && users.findById(a.owner);
    return !!(accounts.includes(a) && a.enabled !== false && a.mode === "ready" && a.api && a.username &&
      !a.changing && !a.savingExit && (!a.owner || owner && owner.enabled !== false));
  }

  // Store each game separately so simultaneous runs never replace each other's progress.
  function saved(a, mode) {
    const s = a.store.get(modes[mode].key);
    if (s && s.identity === a.username && s.owner === ownerOf(a)) return s;
    return {identity:a.username, owner:ownerOf(a), enabled:false, options:modes[mode].defaults};
  }

  function due(s, day) {
    if (!s.enabled || s.pending) return 0;
    const start = startTime(day);
    if (s.day !== day) return start;
    return s.handled ? start + dayMs : Math.max(start, s.retryAt || 0);
  }

  function view(user, mode) {
    check(typeof mode === "string" && Object.hasOwn(modes, mode), "请选择紫府或悟道");
    const ts = now(), day = chinaDateKey(ts);
    const rows = accounts.filter(a => owns(user, a)).map(a => {
      const s = saved(a, mode), job = jobs[mode].get(a), today = s.day === day;
      const review = !!(s.pending && (!job || job.action === "refresh"));
      const failed = failures[mode].get(a);
      const next = due(s, day), held = !!blocked(a, mode);
      const progress = job?.progress || (today && s.progress) || {};
      let message = job?.message || (today && s.message) || "今日尚未查询";
      if (failed) message = "保存失败，请检查存储后重试";
      if (review) message = s.pending.label + "结果未确认，请先核对官网记录";
      const row = {id:a.id, name:a.name, ready:available(a), busy:!!job, blocked:held,
        enabled:!!s.enabled, buyCoupon:s.options.buyCoupon ?? false, rewardType:s.options.rewardType || "",
        review, reviewId:review ? s.pending.id : "", done:!!(today && s.done), last:s.last || 0,
        next:job ? job.next : next && Math.max(next, failed || 0), message,
        free:progress.free ?? null, limit:progress.limit ?? null, count:progress.count ?? null,
        capacity:progress.capacity ?? null, detail:progress.detail || ""};
      if (mode === "insight") {
        for (const key of ["available","completed","dailyLimit","balance","cost","spent"])
          row[key] = progress[key] ?? null;
        if (row.available > 0) row.done = false;
      }
      if (managesAllAccounts(user)) row.ownerName = users.findById(a.owner)?.username || "未分配";
      return row;
    });
    return {rows, serverTime:ts, rewardTypes};
  }

  async function execute(a, mode, job, userId, options) {
    const actor = a.username, owner = ownerOf(a), api = a.api, day = chinaDateKey(now());
    const pacer = pacerFor(pacers, a);
    const config = modes[mode], refresh = job.action === "refresh";
    let s = saved(a, mode);
    // If a purchase crossed midnight, carry only that receipt into the new day.
    const state = s.day === day ? {...s.data} : s.data?.couponDate === day
      ? {couponDate:day,couponBefore:s.data.couponBefore,couponStarted:!!s.data.couponStarted} : {};
    const guard = () => {
      if (stopped || job.controller.signal.aborted || day !== chinaDateKey(now()) ||
          !available(a) || a.username !== actor || ownerOf(a) !== owner || a.api !== api ||
          (userId && !owns(users.findById(userId), a)) || blocked(a, mode) || pacerFor(pacers, a) !== pacer)
        throw new Interrupted();
    };
    async function save(delta, patch) {
      const next = {...s, ...delta, data:{...state,...patch}, progress:{...job.progress}, last:now()};
      try { await saveSection(a.store, config.key, next); }
      catch { throw new StorageFailure(); }
      s = next;
      Object.assign(state,patch);
    }
    async function delay(ms, message) {
      job.message = message;
      job.next = now() + ms;
      try { await wait(Math.min(ms, 60000), job.controller.signal); }
      catch { throw new Interrupted(); }
      finally { job.next = 0; }
      guard();
    }

    const ctx = {
      ...cultivationApi({api,pacer,now,gapMs,sleep:delay,guard,save,job,mode,refresh}),
      state, refresh, options,
      set:patch => save({},patch),
      progress:patch => Object.assign(job.progress,patch),
    };
    // Persist opt-in and clear stale day counters before the first game request.
    const start = s.day === day ? {} : {day, done:false, handled:false, retryAt:0};
    if (job.action === "on") Object.assign(start,{enabled:true,options});
    // A one-shot run may have deliberately stricter options than the daily plan.
    // Never restart it using that plan if the process exits mid-run.
    if (!refresh) Object.assign(start,{handled:job.action==="run",done:false,retryAt:0});
    await save({...start,message:job.message});
    job.started();
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        guard();
        result = await config.run(ctx);
        guard();
        break;
      } catch (error) {
        if (error instanceof StorageFailure) throw error;
        if (error instanceof Interrupted) {
          result = {message:stopped ? "服务停止，进度已保留" : "已停止本次执行", interrupted:true};
          break;
        }
        if (error instanceof RetryStatus && !s.pending && attempt < 3) {
          try {
            await delay(Math.max(1000 * 2**attempt, pacer.leftMs()), error.message + "，等待重新查询");
            continue;
          } catch {
            result = {message:"已停止本次执行",interrupted:true};
            break;
          }
        }
        const retry = error instanceof RetryStatus && s.enabled && job.action !== "run";
        result = {message:s.pending ? s.pending.label + "结果未确认，请核对官网" :
          retry ? "官网暂不可用，稍后重新查询" : error.message || "执行失败，请刷新状态", retry};
        break;
      }
    }
    const delta = {message:result.message};
    if (!refresh) {
      delta.done = !!result.done;
      delta.handled = job.action === "run" || (!result.retry && !(result.interrupted && stopped));
      delta.retryAt = result.retry ? now()+15*60000 : 0;
    }
    await save(delta);
    a.logger?.[result.done || refresh ? "info" : "warn"]?.(mode, result.message);
  }

  function start(a, mode, action, userId, options) {
    const s = saved(a, mode);
    let started;
    const ready = new Promise(resolve => {started=resolve;});
    const job = {action, started, controller:new AbortController(), message:"正在查询官网状态",
      progress:s.day === chinaDateKey(now()) ? {...s.progress} : {}, next:0};
    jobs[mode].set(a,job);
    busy.add(a);
    failures[mode].delete(a);
    job.task = execute(a,mode,job,userId,options).catch(() => {
      failures[mode].set(a,now()+15*60000);
      a.logger?.error?.(mode,"每日修炼任务异常，请检查账号及状态存储");
      started();
    }).finally(() => release(a,mode,job));
    return {ready, task:job.task};
  }

  function release(a,mode,job) {
    if (jobs[mode].get(a) !== job) return;
    jobs[mode].delete(a);
    if (!jobs.insight.has(a) && !jobs.meridian.has(a)) busy.delete(a);
  }

  async function control(a, mode, action) {
    const running = jobs[mode].get(a);
    const job = {action,next:0,message:running ? "正在停止本次执行" : "正在保存设置"};
    jobs[mode].set(a,job);
    busy.add(a);
    job.task = (async () => {
      if (running) {
        running.controller.abort();
        await running.task;
        if (action === "stop") return;
      }
      const day = chinaDateKey(now()), s = saved(a,mode);
      const update = action === "off" ? {enabled:false, message:"已关闭每日任务"} :
        {pending:null,day,handled:true,retryAt:0,message:"已人工核对，本次不会重新提交"};
      if (action === "resolve") {
        if (s.day !== day) Object.assign(update,{data:{},progress:{},done:false});
        if (s.pending.coupon && s.pending.day === day) update.data = {...s.data,couponBlocked:true};
      }
      await saveSection(a.store,modes[mode].key,{...s,...update,last:now()});
      failures[mode].delete(a);
    })().finally(()=>release(a,mode,job));
    return job.task;
  }

  async function operate(user, body) {
    check(!stopped && !service.paused, "每日任务已暂停");
    const {mode, action, accounts:ids} = body || {};
    check(typeof mode === "string" && Object.hasOwn(modes,mode) &&
      ["on","off","refresh","run","stop","resolve"].includes(action), "无效的每日任务操作");
    check(Array.isArray(ids) && ids.length && ids.length === new Set(ids).size, "请选择账号，不能重复选择");
    const targets = accounts.filter(a => ids.includes(a.id) && owns(user,a));
    check(targets.length === ids.length, "账号不存在或无权操作");
    const launch = ["on","run","refresh"].includes(action);
    if (action !== "refresh") check(body.confirm === true, "请先确认操作");
    const options = launch && action !== "refresh" ? optionsFor(mode,body) : modes[mode].defaults;
    for (const a of targets) {
      const s = saved(a,mode), job = jobs[mode].get(a);
      check(!a.changing && !a.savingExit, "账号正在更新");
      check(!job || (job.controller && ["stop","off"].includes(action)), "该账号正在执行任务");
      if (launch) {
        check(available(a) && !blocked(a,mode), "账号不可用或正在执行其他任务");
        check(!s.pending || action === "refresh", "请先到官网核对上次操作");
      }
      if (action === "resolve") check(targets.length === 1 && s.pending && s.pending.id === body.reviewId,
        "待核对记录已变化，请刷新");
      if (action === "stop") check(job, "任务已经结束");
    }
    if (!launch) return Promise.all(targets.map(a=>control(a,mode,action)));
    await Promise.all(targets.map(a=>start(a,mode,action,user.id,options).ready));
    check(!targets.some(a => failures[mode].has(a)), "部分账号无法保存设置，请检查任务记录");
  }

  async function tick() {
    if (stopped || service.paused) return;
    const ts = now(), day = chinaDateKey(ts), tasks = [];
    for (const a of accounts) {
      if (!available(a)) continue;
      for (const mode of Object.keys(modes)) {
        if (jobs[mode].has(a) || blocked(a,mode) || failures[mode].get(a)>ts) continue;
        const s = saved(a,mode), at = due(s,day);
        if (at && at<=ts) tasks.push(start(a,mode,"auto",null,s.options).task);
      }
    }
    await Promise.allSettled(tasks);
  }

  const service = {view,operate,tick,busy,paused:false,async stop() {
    stopped=true;
    clearInterval(handle);
    const pending = Object.values(jobs).flatMap(map=>[...map.values()]);
    for (const job of pending) job.controller?.abort();
    await Promise.allSettled(pending.map(job=>job.task));
  }};
  const handle = timer ? setInterval(()=>void tick(),5000) : null;
  handle?.unref();
  return service;
}
