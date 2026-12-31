import { randomUUID } from "node:crypto";
import { chinaDateKey, isRateLimitError, isSecurityVerificationError } from "./utils.js";

export class RetryStatus extends Error {}
export class Interrupted extends Error {}

const prefixes = {
  "/qpet/social/gang/shop/pill": "qpet-gang-shop",
  "/qpet/meridian/study": "qpet-meridian",
  "/qpet/meridian/feed": "qpet-meridian",
  "/qpet/mercenaries/chop": "qpet-mercenary",
  "/qpet/mercenaries/claim-drop": "qpet-mercenary",
  "/qpet/mercenaries/claim-welfare": "qpet-mercenary",
  "/qpet/mercenaries/claim-pity": "qpet-mercenary",
  "/qpet/mercenaries/dismantle": "qpet-mercenary",
};

// The free counters and shop balances belong to a particular status version.
// Retry a definitive rejection only by reloading that status, never by replaying a stale body.
export function cultivationApi({ api, pacer, now, gapMs, sleep, guard, save, job, mode, refresh }) {
  let earliest = 0;
  async function ready(label) {
    guard();
    while (true) {
      const cooldown = pacer.leftMs();
      const delay = Math.max(cooldown, earliest - now());
      if (delay <= 0) break;
      await sleep(delay, cooldown ? "官网限流，等待出口恢复" : label);
      guard();
    }
    job.message = label;
    job.next = 0;
  }

  async function send(path, label, body, patch) {
    await ready(label);
    const writing = !!body;
    const opts = { label, retries: 0, timeoutMs: 12000 };
    if (writing) {
      const prefix = prefixes[path];
      if (refresh || !prefix || (mode === "insight") !== (prefix === "qpet-mercenary"))
        throw Error("当前任务不允许此操作");
      body = { ...body, clientRequestId: prefix + ":" + now() + ":" + randomUUID().slice(0,8) };
      const coupon = prefix === "qpet-gang-shop" || patch?.couponStarted === true;
      await save({ pending: { id:randomUUID(), day:chinaDateKey(now()), label, coupon } });
      // A stop, account update or cooldown can arrive during the durable write.
      try { await ready(label); }
      catch (error) { await save({pending:null}); throw error; }
    }
    let reply;
    try {
      earliest = now() + gapMs;
      reply = writing ? await api.post(path, body, opts) : await api.get(path, {}, opts);
      if (reply?.success === false)
        throw Object.assign(Error(reply.message || ""), {status:200, payload:reply});
    } catch (error) {
      const status = Number(error?.status) || 0;
      const refused = (status >= 400 && status < 500 && status !== 408) ||
        (status >= 200 && status < 300 && error.payload?.success === false);
      const limited = isRateLimitError(error);
      if (limited) pacer.noteRateLimit(error.retryAfterMs, {concurrent:true});
      if (writing) {
        if (!refused) throw Error(label + "结果未确认");
        await save({pending:null});
      }
      if (status === 401 || status === 403 || isSecurityVerificationError(error))
        throw Error("请重新登录或在官网完成验证");
      if (limited || status === 409 || (!writing && !refused))
        throw new RetryStatus(limited ? "官网限流" : status === 409 ? "进度有变化" : "网络异常");
      throw Error(label + "被官网拒绝，请刷新状态后核对");
    }
    if (reply?.success !== true || reply.replayed ||
        (writing && path !== "/qpet/social/gang/shop/pill" && !reply.data))
      throw Error(label + "回执异常，请核对官网进度");
    if (writing) {
      const coupon = path === "/qpet/social/gang/shop/pill" || patch?.couponStarted;
      await save({pending:null}, coupon ? {...patch,couponDate:chinaDateKey(now())} : patch);
    }
    guard();
    return reply.data;
  }

  return {
    get:(path,label) => send(path,label),
    post:(path,body,label,patch) => send(path,label,body,patch),
  };
}
