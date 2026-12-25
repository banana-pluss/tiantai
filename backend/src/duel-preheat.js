// Win-rate preheat service for territory (all seven maps, lottery and direct attack).
//
// Responsibilities:
//  - Collect "candidates that would actually be attacked/registered", mirroring territory.js
//    gates (contribution, daily attacks, protection/opens time, own territory, lottery window).
//  - For candidates whose open window starts within `leadMinutes`, ask DuelDaily to fetch
//    (once per attacker account × opponent userId × game day) and simulate locally.
//  - Provide a synchronous read for territory ordering: ready win rate or null; never blocks
//    the territory tick, never uses yesterday's data.
//
// It calls friend prepareBattle only (through DuelDaily's friend collector), never settle,
// never territory prepare/register. It reuses the shared Pacer for request pacing/rate-limit
// cooldown and its own small worker limit (default 2).
import { DuelDaily } from "./duel-daily.js";
import { createFriendSource } from "./duel-friend-source.js";
import { readJson, writeJsonAtomic } from "./utils.js";

const DUEL_PREFIX = "duel-engine-v2:";
const ATTACKS_STOP = "今日攻击次数已用完";

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Same contribution gate as TerritoryRunner.#pickCandidates (slot.coinsPerHour ?? contributionPerHour). */
export function contributionOk(slot, cfg) {
  if (!cfg.contributionFilterEnabled) return true;
  const perHour = Number(slot.coinsPerHour ?? slot.contributionPerHour ?? slot.contribution_per_hour);
  return !Number.isFinite(perHour) || perHour >= Number(cfg.contributionMin || 0);
}

function isMine(slot, userId) {
  const occ = slot.occupier && typeof slot.occupier === "object" ? slot.occupier : null;
  return slot.is_mine === true || slot.mine === true || occ?.isMine === true || occ?.is_mine === true
    || (userId != null && Number(occ?.userId ?? occ?.user_id) === Number(userId));
}

/**
 * Candidates that could actually be used this tick. Direct maps: canAttack / not attacked today.
 * Lottery maps: contest registration window not closed and this round not registered yet.
 * Returns [{mapId, slotId, enemyId, name, opensAt}].
 */
export function collectCandidates({ detail, territory, userId, now, cfg, attacked = [], lottery = false }) {
  const out = [];
  if (!detail || !Array.isArray(detail.slots)) return out;
  const mapId = detail.id || detail.mapId;
  for (const slot of detail.slots) {
    if (!slot || !slot.occupier || typeof slot.occupier !== "object") continue;
    const enemyId = Number(slot.occupier.userId ?? slot.occupier.user_id);
    if (!Number.isSafeInteger(enemyId) || enemyId <= 0 || enemyId === Number(userId)) continue;
    const slotId = slot.id ?? slot.slotId ?? slot.slot_id;
    const slotName = String(slot.name ?? slot.slotName ?? slotId);
    if (!contributionOk(slot, cfg)) continue;
    if (slot.attackedTodayByMe === true) continue;
    const key = String(slotId ?? slotName);
    if (attacked.includes(key) || attacked.includes(slotName) || attacked.includes(`slot:${slotId}`)) continue;
    if (isMine(slot, userId)) continue;
    if (lottery) {
      const contest = slot.contest;
      if (!contest || !contest.id) continue;
      const closesAt = Number(contest.closesAt) || 0;
      const opensAt = Number(contest.opensAt) || 0;
      if (closesAt && now >= closesAt) continue;
      const reg = contest.myRegistration;
      if (reg && String(reg.roundId || "") === String(contest.id)) continue;
      out.push({ mapId, slotId, enemyId, name: slotName, opensAt: opensAt || Number(slot.attackOpensAt) || 0 });
    } else {
      const canAttack = slot.canAttack === true || slot.canAttack === 1;
      if (!canAttack) continue;
      const opensAt = Number(slot.attackOpensAt) || 0;
      out.push({ mapId, slotId, enemyId, name: slotName, opensAt });
    }
  }
  return out;
}

export class DuelService {
  constructor({
    accounts, pacer, storage = null, baseDir = "", logger = null, config = {}, engine = null,
    timer = true, now = Date.now, fetcher = null, controlFile = null,
  }) {
    this.accounts = accounts;
    this.pacer = pacer;
    this.logger = logger;
    this.cfg = {
      enabled: false,
      leadMinutes: 5,
      maxWorkers: 2,
      ...(config || {}),
    };
    this.controlFile = controlFile || (baseDir ? `${baseDir}/duel-control.json` : null);
    this.now = now;
    this.timer = timer !== false;
    this.stopped = true;
    this.tickTimer = null;
    this.active = 0;
    this.inflight = new Set();
    this.engine = engine;
    this.baseDir = baseDir;
    this.storage = storage;
    this.dataFile = storage?.globalDoc("duel") ?? (baseDir ? `${baseDir}/duel.json` : null);
    this.fetcher = fetcher;
    this.daily = null;
    this.healthy = false;
    this.lastSummary = "";
    this.starting = null;
    this.territories = new Map();
    this.hatched = false;
    this.pending = new Set();
  }

  /** Attach a TerritoryRunner whose cached details drive candidate collection. */
  registerTerritory(accountId, territory) {
    if (territory) this.territories.set(accountId, territory);
    else this.territories.delete(accountId);
  }

  /** Reorder already-approved territory candidates by today's ready win rate (sync). */
  order(accountId, candidates, enemyOf) {
    if (!this.enabled || !this.daily) return candidates;
    return orderByWinRate(candidates, (item) => {
      const id = enemyOf ? enemyOf(item) : item;
      return id != null ? this.daily.rate(accountId, String(id)) : null;
    });
  }

  /** Today's ready rate for an opponent or null; never fetches. */
  rate(accountId, enemyId) {
    if (!this.enabled || !this.daily) return null;
    return this.daily.rate(accountId, String(enemyId));
  }

  get enabled() { return this.cfg.enabled === true; }
  get leadMinutes() { return Math.max(0, Number(this.cfg.leadMinutes ?? 5)); }

  async init() {
    if (!this.dataFile) throw Error("胜率缓存存储未配置");
    if (this.controlFile) {
      try {
        const saved = await readJson(this.controlFile, null);
        if (saved && typeof saved === "object") {
          if (typeof saved.enabled === "boolean") this.cfg.enabled = saved.enabled;
          if (saved.leadMinutes !== undefined) this.cfg.leadMinutes = Math.max(0, Number(saved.leadMinutes) || 5);
          if (saved.maxWorkers !== undefined) this.cfg.maxWorkers = Math.min(4, Math.max(1, Number(saved.maxWorkers) || 2));
        }
      } catch (error) {
        this.cfg.enabled = false;
        this.#say("warn", `胜率控制文件读取失败，暂时保持关闭: ${String(error?.message || error).slice(0, 120)}`);
      }
    }
    const { prepareDuelEngine } = await import("./duel-engine.js");
    const engine = this.engine || prepareDuelEngine;
    this.daily = new DuelDaily({
      file: this.dataFile, logger: this.logger, engine,
      engineVersion: this.cfg.engineVersion || "",
      enginePrefix: DUEL_PREFIX,
      trials: 1000,
      now: this.now,
      collect: this.fetcher || ((ctx) => this.#collectFriend(ctx)),
    });
    await this.daily.init();
    return this;
  }

  // Overridable in tests; production calls friend prepareBattle via each account's api.
  async #collectFriend({ accountId, enemyId }) {
    const api = this.#apiFor(accountId);
    if (!api) throw Error("账号未登录或 API 不可用");
    return this.collectWithApi(accountId, enemyId, api);
  }

  async collectWithApi(accountId, enemyId, api) {
    // Mirror the script gate: account must have at least 10 stamina before preparing a friend duel.
    const stamina = await this.getStamina(api, accountId);
    if (!Number.isFinite(stamina) || stamina < 10) throw Error("体力不足 10 点，未发送好友乐斗准备请求");
    const pace = () => this.pacer.paced(Math.max(1600, Number(this.pacer.readGapMs) || 0), () => {});
    const source = createFriendSource({ api, pace });
    const input = await source.collect({ accountId, enemyId });
    if (Number.isSafeInteger(input?.attacker?.user_id)) this.noteSelf(accountId, input.attacker.user_id);
    return input;
  }

  async getStamina(api, accountId = null) {
    if (!api || typeof api.get !== "function") return NaN;
    const cached = this.#staminaCache(api);
    if (cached !== null) return cached;
    let res;
    try { res = await api.get("/qpet/character", {}, { retries: 0, timeoutMs: 12000, label: "读取角色体力" }); }
    catch { return NaN; }
    const data = res?.data;
    const value = Number(data?.stamina);
    if (accountId && Number.isSafeInteger(Number(data?.user_id))) this.noteSelf(accountId, Number(data.user_id));
    this.#rememberStamina(api, value);
    return Number.isFinite(value) ? value : NaN;
  }

  #staminaCache(api) {
    this._stamina ??= new WeakMap();
    const hit = this._stamina.get(api);
    if (!hit || Date.now() - hit.at > 2000) return null;
    return hit.value;
  }

  #rememberStamina(api, value) { this._stamina.set(api, { at: Date.now(), value }); }

  /** Resolve the runner's API for an account (TerritoryRunner keeps api private). */
  #apiFor(accountId) {
    const acct = this.accounts.find((a) => a.id === accountId);
    if (acct?.api) return acct.api;
    const t = this.territories.get(accountId);
    return t?.api || null;
  }

  // Shared rate-limit cooldown from territory/pacer: do not fire when recently rate-limited.
  #cooldownMs() {
    const p = this.pacer;
    if (!p) return 0;
    const fromPacer = typeof p.leftMs === "function" ? Number(p.leftMs()) || 0 : 0;
    return Math.max(0, fromPacer);
  }

  /**
   * Run one preheat pass. Called on a timer while enabled. Never throws to the timer.
   * Iterates maps' latest details (or territory fetch hook), collects candidates within the
   * lead window, and starts evaluations limited by maxWorkers and pacer cooldown.
   */
  async tick() {
    if (!this.enabled || this.stopped || !this.daily) return;
    if (this.#cooldownMs() > 0) { this.lastSummary = "限频冷却中，暂不预热"; return; }
    if (this.active >= Math.max(1, Number(this.cfg.maxWorkers) || 2)) return;
    let work;
    try { work = await this.#candidates(); }
    catch (error) { this.lastSummary = "读取候选失败：" + String(error?.message || error).slice(0, 120); return; }
    if (!work?.length) { this.lastSummary = "没有需要预热的对手"; return; }
    const now = this.now();
    const leadMs = this.leadMinutes * 60_000;
    let started = 0;
    const seen = new Set();
    for (const item of work) {
      if (this.stopped || !this.enabled) break;
      if (this.active >= Math.max(1, Number(this.cfg.maxWorkers) || 2)) break;
      if (this.#cooldownMs() > 0) break;
      const { accountId, enemyId, opensAt } = item;
      if (seen.has(`${accountId}|${enemyId}`)) continue;
      seen.add(`${accountId}|${enemyId}`);
      // Already ready today: nothing to do.
      if (this.daily.rate(accountId, enemyId) !== null) continue;
      const key = `${accountId}|${enemyId}`;
      if (this.inflight.has(key)) continue;
      // Only preheat when the open/registration window is within the lead window (or already open
      // and still usable). Candidates with unknown opensAt are preheated conservatively.
      if (opensAt && now + leadMs < opensAt) continue;
      this.active++;
      this.inflight.add(key);
      started++;
      const p = this.#evaluateOne(accountId, enemyId, item).finally(() => { this.active--; this.inflight.delete(key); });
      this.pending ??= new Set();
      this.pending.add(p);
      p.finally(() => this.pending?.delete(p));
    }
    this.lastSummary = started ? `预热启动 ${started} 个对手` : "候选已在提前量之外或已缓存";
  }

  #evaluateOne(accountId, enemyId, item) {
    const acct = this.accounts.find((a) => a.id === accountId);
    return Promise.resolve()
      .then(() => {
        if (this.stopped || !this.enabled) return null;
        if (!acct || acct.enabled === false) return null;
        if (!acct.api) return null;
        return this.daily.evaluate(accountId, String(enemyId));
      })
      .then((row) => {
        if (row && row.state === "ready")
          this.#say("info", `${item?.mapId || ""} ${item?.name || ""} → 对手 ${enemyId} 胜率 ${(row.rate * 100).toFixed(1)}%（${row.wins}/${row.trials}）`);
        else if (row && row.state === "failed")
          this.#say("warn", `对手 ${enemyId} 胜率未就绪：${row.error || "失败"}`);
      })
      .catch((error) => this.#say("warn", `预热异常：${String(error?.message || error).slice(0, 140)}`));
  }

  // Subclass/test hook: return [{accountId, enemyId, opensAt, mapId, name}].
  async #candidates() {
    if (typeof this.cfg.collectCandidates === "function") return this.cfg.collectCandidates({ now: this.now() });
    const out = [];
    for (const [accountId, runner] of this.territories) {
      const acct = this.accounts.find((a) => a.id === accountId);
      if (!acct || acct.enabled === false || !acct.api) continue;
      if (typeof runner.duelTargets !== "function") continue;
      let list = [];
      try { list = runner.duelTargets({ accountId }); } catch { list = []; }
      for (const item of list) out.push(item);
      if (out.length >= 200) break;
    }
    return out;
  }

  /** Record the game account's own userId (from /qpet/character or prepareBattle attacker) for self-exclusion. */
  noteSelf(accountId, userId) {
    if (!accountId || !Number.isSafeInteger(Number(userId))) return;
    const acct = this.accounts.find((a) => a.id === accountId);
    if (acct) acct.gameUserId = Number(userId);
    const t = this.territories.get(accountId);
    if (t) t.cfg.userId = Number(userId);
  }

  async setControl(partial = {}) {
    const prev = this.getControl();
    if (typeof partial.enabled === "boolean") this.cfg.enabled = partial.enabled;
    if (partial.leadMinutes !== undefined) this.cfg.leadMinutes = Math.min(60, Math.max(0, Number(partial.leadMinutes) || 5));
    if (partial.maxWorkers !== undefined) this.cfg.maxWorkers = Math.min(4, Math.max(1, Number(partial.maxWorkers) || 2));
    if (this.controlFile) {
      try { await writeJsonAtomic(this.controlFile, this.getControl(), 0o600); }
      catch (error) {
        this.cfg.enabled = prev.enabled;
        this.cfg.leadMinutes = prev.leadMinutes;
        this.cfg.maxWorkers = prev.maxWorkers;
        throw error;
      }
    }
    if (!this.cfg.enabled) { await this.stop(); return; }
    this.resume();
  }

  getControl() {
    return { enabled: this.enabled, leadMinutes: this.leadMinutes, maxWorkers: Math.max(1, Number(this.cfg.maxWorkers) || 2) };
  }

  /** Panel-safe status: controls + today's rows (no snapshots/tokens). */
  view(accountId) {
    if (!this.daily) return { enabled: this.enabled, leadMinutes: this.leadMinutes, status: "unconfigured", rows: [], day: "" };
    const v = this.daily.view(accountId, undefined);
    return { ...v, enabled: this.enabled, leadMinutes: this.leadMinutes, active: this.active, summary: this.lastSummary };
  }

  start() {
    if (this.stopped && this.timer && this.enabled) this.resume();
  }

  async stop() {
    this.stopped = true;
    this.hatched = false;
    if (this.tickTimer) { clearTimeout(this.tickTimer); this.tickTimer = null; }
    const pending = [...(this.pending || [])];
    if (pending.length) await Promise.allSettled(pending);
  }

  /** Explicit start after control is enabled (used by index.js once timer is allowed). */
  async resume() {
    if (!this.enabled) return;
    this.stopped = false;
    if (!this.timer || this.hatched) return;
    this.hatched = true;
    const loop = async () => {
      if (this.stopped) { this.hatched = false; return; }
      if (!this.enabled) { this.hatched = false; return; }
      try { await this.tick(); } catch (error) { this.lastSummary = String(error?.message || error).slice(0, 120); }
      if (!this.stopped && this.enabled) {
        this.tickTimer = setTimeout(loop, Math.max(500, Number(this.cfg.tickMs) || 1500));
        this.tickTimer?.unref?.();
      } else this.hatched = false;
    };
    loop();
  }

  #say(level, message) {
    try {
      if (typeof this.logger === "function") this.logger(level, message);
      else if (typeof this.logger?.log === "function") this.logger.log(level, message);
      else this.logger?.[level]?.("duel", message);
    } catch { /* logging must not throw */ }
  }
}

/** Stable descending sort: candidates with a ready win rate go before those without, ties keep order. */
export function orderByWinRate(candidates, rateOf) {
  const scored = candidates.map((item, index) => {
    const rate = rateOf ? rateOf(item) : null;
    return { item, index, rate: Number.isFinite(rate) ? rate : null };
  });
  scored.sort((a, b) => {
    const ar = a.rate === null ? -Infinity : a.rate, br = b.rate === null ? -Infinity : b.rate;
    if (ar !== br) return br - ar;
    return a.index - b.index;
  });
  return scored.map((x) => x.item);
}

/**
 * Optional win-rate filter (like the contribution filter): when enabled and the duel service
 * is on, a candidate is usable only if it has a same-day ready rate (0..1) and its percentage
 * is at least cfg.duelMinRate (0..100). Candidates with no ready rate are filtered out.
 * Disabled or duel service off => exact original candidates.
 */
export function filterByWinRate(candidates, cfg, rateOf) {
  if (!cfg?.duelFilterEnabled) return candidates;
  const min = Math.max(0, Math.min(100, Number(cfg.duelMinRate ?? 50)));
  const out = [];
  for (const item of candidates) {
    const rate = rateOf ? rateOf(item) : null;
    if (Number.isFinite(rate) && rate * 100 >= min) out.push(item);
  }
  return out;
}

export { DUEL_PREFIX };
