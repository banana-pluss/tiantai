// 同一出口的账号和任务共用读间隔、滚动写入额度和官网限流冷却。
import { sleep } from "./utils.js";
import { parseProxy } from "./net-client.js";

function hostKey(host) {
  const name=host.toLowerCase().replace(/\.$/,"");
  if(name==="localhost")return "127.0.0.1";
  if(!name.includes(":")||name.includes("%"))return name;
  return new URL("http://["+name+"]/").hostname;
}

// Use the API client's active route, including local exit overrides. Do
// not retain proxy credentials or split a route by account or username.
export class PacerPool {
  #exits=new Map();
  #options;
  constructor(options={}) {
    this.#options=options;
  }
  forAccount(account) {
    const {proxy,bindIp}=account?.api?.network??account?.network??{};
    const endpoint=parseProxy(proxy);
    const key=endpoint?"proxy:"+hostKey(endpoint.host)+":"+endpoint.port:
      bindIp?"bind:"+hostKey(bindIp):"direct";
    let pacer=this.#exits.get(key);
    if(!pacer){
      pacer=new Pacer(this.#options);
      if(key!=="direct")pacer.exitLabel=(endpoint?"代理出口 ":"绑定出口 ")+(this.#exits.size+1);
      this.#exits.set(key,pacer);
    }
    return pacer;
  }
}

export function pacerFor(source,account) {
  return source?.forAccount ? source.forAccount(account) : source;
}

// Held writes count against the same budget as all other jobs. Start the
// rolling minute when each request is actually sent, not when it is reserved.
const heldWrites = new WeakMap();
export function reserveWrites(pacer, count) {
  if (!pacer.canWrite(count)) return null;
  heldWrites.set(pacer, (heldWrites.get(pacer) || 0) + count);
  return {
    take() {
      if (!count) throw Error("预留写入额度已用完");
      --count;
      heldWrites.set(pacer, heldWrites.get(pacer) - 1);
      pacer.takeWrite();
    },
    release() {
      heldWrites.set(pacer, heldWrites.get(pacer) - count);
      count = 0;
    },
  };
}

export class Pacer {
  constructor({ readGapMs = 2000, maxWritesPerMinute = 8, cooldownStartMs = 5000, cooldownMaxMs = 60000, now = Date.now } = {}) {
    this.now = now;
    this.exitLabel = "服务器直连";
    this.readGapMs = Math.max(0, Number(readGapMs) || 0);
    this.maxWritesPerMinute = Math.max(1, Math.floor(Number(maxWritesPerMinute) || 8));
    this.cooldownStartMs = Math.max(1000, Number(cooldownStartMs) || 5000);
    this.cooldownMaxMs = Math.max(this.cooldownStartMs, Number(cooldownMaxMs) || 60000);
    this.lastReadAt = -Infinity;
    this.readTail = -Infinity;
    this.readChain = Promise.resolve();
    this.writeStamps = [];
    this.hits = 0;
    this.cooldownUntil = 0;
  }

  /** 先占用读闸门（按调用方自己的间隔），再执行 task */
  async paced(gapMs, task, onWait) {
    const gap = Math.max(0, Number.isFinite(Number(gapMs)) ? Number(gapMs) : this.readGapMs);
    const ts = this.now();
    this.readTail = Math.max(ts, Math.max(this.lastReadAt, this.readTail) + gap);
    if (this.readTail > ts) onWait?.(this.readTail - ts);
    const turn = this.readChain.then(async () => {
      const wait = this.lastReadAt + gap - this.now();
      if (wait > 0) {
        onWait?.(wait);
        await sleep(wait);
      }
      this.lastReadAt = this.now();
    });
    this.readChain = turn.catch(() => {});
    await turn;
    return task();
  }

  #trim() {
    const threshold = this.now() - 60_000;
    this.writeStamps = this.writeStamps.filter((stamp) => stamp > threshold);
  }

  canWrite(count = 1) {
    this.#trim();
    return this.now() >= this.cooldownUntil && this.writeStamps.length + (heldWrites.get(this) || 0) + count <= this.maxWritesPerMinute;
  }

  writeStatus() {
    this.#trim();
    const limit = this.maxWritesPerMinute, held = heldWrites.get(this) || 0;
    const free = limit - this.writeStamps.length - held;
    const remaining = Math.max(0, Math.floor(free));
    const cooldown = this.leftMs();
    if (remaining > 0 && !cooldown) return {limit,remaining,reason:"",waitMs:0};
    // Reservations have no timestamp until submitted. Do not invent an ETA.
    const stamp = this.writeStamps[-free];
    const windowMs = remaining || stamp == null ? 0 : Math.max(0, stamp + 60000 - this.now());
    if (cooldown && cooldown >= windowMs) return {limit,remaining:0,reason:"cooldown",waitMs:cooldown};
    return {limit,remaining:0,reason:windowMs?"quota":"reserved",waitMs:windowMs};
  }

  takeWrite() {
    this.#trim();
    this.writeStamps.push(this.now());
  }

  refundWrite() {
    this.writeStamps.pop();
  }

  leftMs() {
    return Math.max(0, this.cooldownUntil - this.now());
  }

  noteRateLimit(retryAfterMs = 0) {
    this.hits += 1;
    const wait = Math.min(this.cooldownMaxMs, this.cooldownStartMs * (2 ** Math.min(this.hits - 1, 6)));
    const requested = Number.isFinite(retryAfterMs) ? retryAfterMs : 0;
    this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + Math.max(wait, requested));
    return this.leftMs();
  }

  resetRateLimit() {
    this.hits = 0;
    this.cooldownUntil = 0;
  }
}
