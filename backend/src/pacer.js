// 跨账号全局节流器：所有账号的抢地盘读请求共用一条串行时间线，
// 写请求共用每分钟额度与限频冷却（站点按 IP 限频，多账号必须共享）。
import { sleep } from "./utils.js";

export class Pacer {
  constructor({ readGapMs = 2000, maxWritesPerMinute = 8, cooldownStartMs = 5000, cooldownMaxMs = 60000 } = {}) {
    this.readGapMs = Math.max(0, Number(readGapMs) || 0);
    this.maxWritesPerMinute = Math.max(1, Number(maxWritesPerMinute) || 8);
    this.cooldownStartMs = Math.max(1000, Number(cooldownStartMs) || 5000);
    this.cooldownMaxMs = Math.max(this.cooldownStartMs, Number(cooldownMaxMs) || 60000);
    this.lastReadAt = 0;
    this.readChain = Promise.resolve();
    this.writeStamps = [];
    this.hits = 0;
    this.cooldownUntil = 0;
    // 写请求意向数：有账号正在准备写请求时，后台读任务（胜率快照等）应当让路
    this.writeIntent = 0;
  }

  /** 登记一次写请求意向（写优先：期间后台读请求让路） */
  noteWriteIntent() {
    this.writeIntent += 1;
  }

  /** 释放写请求意向 */
  releaseWriteIntent() {
    this.writeIntent = Math.max(0, this.writeIntent - 1);
  }

  /** 后台读请求是否需要让路：有写请求在途，或官网正处于限频冷却 */
  readBlocked() {
    return this.writeIntent > 0 || this.cooldownUntil > Date.now();
  }

  /** 先占用读闸门（按调用方自己的间隔），再执行 task */
  async paced(gapMs, task) {
    const gap = Math.max(0, Number.isFinite(Number(gapMs)) ? Number(gapMs) : this.readGapMs);
    const turn = this.readChain.then(async () => {
      const wait = this.lastReadAt + gap - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastReadAt = Date.now();
    });
    this.readChain = turn.catch(() => {});
    await turn;
    return task();
  }

  #trim() {
    const threshold = Date.now() - 60_000;
    this.writeStamps = this.writeStamps.filter((stamp) => stamp > threshold);
  }

  canWrite(count = 1) {
    this.#trim();
    return Date.now() >= this.cooldownUntil && this.writeStamps.length + count <= this.maxWritesPerMinute;
  }

  takeWrite() {
    this.#trim();
    this.writeStamps.push(Date.now());
  }

  refundWrite() {
    this.writeStamps.pop();
  }

  leftMs() {
    return Math.max(0, this.cooldownUntil - Date.now());
  }

  noteRateLimit() {
    this.hits += 1;
    const wait = Math.min(this.cooldownMaxMs, this.cooldownStartMs * (2 ** Math.min(this.hits - 1, 6)));
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + wait);
    return wait;
  }

  resetRateLimit() {
    this.hits = 0;
    this.cooldownUntil = 0;
  }
}
