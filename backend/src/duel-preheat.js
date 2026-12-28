import { availableParallelism } from "node:os";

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
import { DuelDaily, DuelDeferred } from "./duel-daily.js";
import { createFriendSource } from "./duel-friend-source.js";
import { Pacer, pacerFor } from "./pacer.js";
import { readJson, writeJsonAtomic, isRateLimitError, chinaDateKey } from "./utils.js";

const DUEL_PREFIX = "duel-engine-v2:";
const DEFAULT_REFRESH = 30;
const validMinutes = n => Number.isInteger(n) && n >= 1 && n <= 1440;

// Panel and simulation both use tenths of a percentage point (1000 trials).
export function normalizeDuelMinRate(value, fallback = 50) {
  if (typeof value === "string" && value.trim()) value = Number(value);
  if (!Number.isFinite(value)) return fallback;
  return Math.round(Math.min(100, Math.max(0, Number(value))) * 10) / 10;
}

/** Same contribution gate as TerritoryRunner.#pickCandidates (slot.coinsPerHour ?? contributionPerHour). */
export function contributionOk(slot, cfg) {
  if (!cfg.contributionFilterEnabled) return true;
  const perHour = Number(slot.coinsPerHour ?? slot.contributionPerHour ?? slot.contribution_per_hour);
  return !Number.isFinite(perHour) || perHour >= Number(cfg.contributionMin || 0);
}

export function occupantId(slot) {
  const id = Number(slot?.occupier?.userId ?? slot?.occupier?.user_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function isLotterySlot(detail, slot) {
  return detail.lottery !== false && Boolean(slot.contest?.id);
}

export function isOwnedSlot(slot) {
  return slot?.isMine === true || slot?.is_mine === true || slot?.mine === true ||
    slot?.occupier?.isMine === true || slot?.occupier?.is_mine === true;
}

// Use the same eligibility checks for the preheat queue and the actual territory tick.
// Only preheat may look ahead to a future registration or attack window.
export function eligibleSlot(slot, { cfg, now, attacked, preheat = false }) {
  if (!slot || !contributionOk(slot, cfg)) return false;
  if (slot.attackedTodayByMe || slot.attacked_today_by_me) return false;
  if (isOwnedSlot(slot)) return false;
  const slotId = slot.id ?? slot.slotId ?? slot.slot_id;
  const name = String(slot.name || slot.slotName || "");
  if (attacked.includes(name) || attacked.includes(`slot:${slotId}`)) return false;
  const contest = slot.contest;
  if (contest) {
    if (!preheat && Number(contest.opensAt) > now) return false;
    if (Number(contest.closesAt) && now >= Number(contest.closesAt)) return false;
    const reg = contest.myRegistration;
    return !(reg?.status === "registered" && String(reg.roundId || "") === String(contest.id));
  }
  if (!slot.occupier || typeof slot.occupier !== "object" || !Object.keys(slot.occupier).length) return true;
  return slot.canAttack === true || slot.canAttack === 1 || (preheat && Number(slot.attackOpensAt) > now);
}

export function collectCandidates({ detail, userId, now, cfg, attacked = [], ownKeys = new Set() }) {
  const out = [];
  if (!Array.isArray(detail?.slots)) return out;
  const mapId = detail.id ?? detail.mapId;
  const gates = { cfg, now, attacked, preheat: true };
  for (const slot of detail.slots) {
    const enemyId = occupantId(slot);
    if (!enemyId || enemyId === Number(userId) || !eligibleSlot(slot, gates)) continue;
    const slotId = slot.id ?? slot.slotId ?? slot.slot_id;
    if (ownKeys.has(`${mapId}|${slotId}`)) continue;
    const lottery = isLotterySlot(detail, slot);
    const opensAt = Number(slot.contest?.opensAt) || Number(slot.attackOpensAt) || 0;
    out.push({ mapId, slotId, enemyId, name: String(slot.name ?? slot.slotName ?? slotId), opensAt, lottery });
  }
  return out;
}

export class DuelService {
  constructor({
    accounts, pacer, storage = null, baseDir = "", logger = null, config = {}, engine = null,
    timer = true, now = Date.now, fetcher = null, controlFile = null,
  }) {
    this.accounts = accounts;
    this.pacer = pacer ?? new Pacer();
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
    const memory = process.constrainedMemory?.();
    this.workerCap = Math.max(1,Math.min(4, availableParallelism()-1,
      memory ? Math.floor(memory/384/1024/1024) : 4));
    this.inflight = new Set();
    this.pausedAccounts = new Map();
    this.engineRetryAt = 0;
    this.engine = engine;
    this.baseDir = baseDir;
    this.storage = storage;
    this.dataFile = storage?.globalDoc("duel") ?? (baseDir ? `${baseDir}/duel.json` : null);
    this.fetcher = fetcher;
    this.daily = null;
    this.accountEnabled = new Map();
    this.intervals = new Map();
    this.refreshing = new Map();
    this.refreshErrors = new Map();
    this.controlWrites = Promise.resolve();
    this.lastSummary = "";
    this.territories = new Map();
    this.hatched = false;
    this.pending = new Set();
  }

  /** Attach a TerritoryRunner whose cached details drive candidate collection. */
  registerTerritory(accountId, territory) {
    if (territory) this.territories.set(accountId, territory);
    else this.territories.delete(accountId);
  }

  // A panel account id can be reused after removal or bound to a different game login.
  async forgetAccount(accountId, removed = false) {
    const runner = this.territories.get(accountId);
    if (runner) {
      runner.lastOverview = null;
      runner.holdings = null;
      runner.lastDetail.clear();
      runner.opponentLabels?.clear();
      for (const entry of Object.values(runner.endpointCache || {})) entry.ok = false;
      delete runner.cfg.userId;
      this._stamina?.delete(runner.api);
    }
    this.pausedAccounts.delete(accountId);
    this.refreshErrors.delete(accountId);
    if (removed) this.territories.delete(accountId);
    await this.daily.forget(accountId);
    if (removed && (this.accountEnabled.has(accountId) || this.intervals.has(accountId)))
      await this.setControl({ enabled: null }, accountId);
  }

  /** Reorder already-approved territory candidates by today's ready win rate (sync). */
  order(accountId, candidates, enemyOf) {
    if (!this.enabledFor(accountId) || !this.daily) return candidates;
    return orderByWinRate(candidates, (item) => {
      const id = enemyOf ? enemyOf(item) : item;
      return id != null ? this.daily.rate(accountId, String(id)) : null;
    });
  }

  /** Today's ready rate for an opponent or null; never fetches. */
  rate(accountId, enemyId) {
    if (!this.enabledFor(accountId) || !this.daily) return null;
    return this.daily.rate(accountId, String(enemyId));
  }

  // The old file's enabled flag remains the default for accounts without an override.
  enabledFor(accountId) { return this.accountEnabled.get(accountId) ?? (this.cfg.enabled === true); }
  get enabled() { return this.cfg.enabled === true || [...this.accountEnabled.values()].includes(true); }
  get leadMinutes() { return Math.max(0, Number(this.cfg.leadMinutes ?? 5)); }

  async init() {
    if (!this.dataFile) throw Error("胜率缓存存储未配置");
    if (this.controlFile) {
      try {
        const saved = await readJson(this.controlFile, null);
        if (saved && typeof saved === "object") {
          if (typeof saved.enabled === "boolean") this.cfg.enabled = saved.enabled;
          for (const [id, minutes] of Object.entries(saved.selfRefreshMinutes || {})) {
            if (validMinutes(minutes)) this.intervals.set(id, minutes);
          }
          for (const [id, enabled] of Object.entries(saved.accounts || {})) {
            if (typeof enabled === "boolean") this.accountEnabled.set(id, enabled);
          }
          if (Number.isFinite(saved.leadMinutes)) this.cfg.leadMinutes = Math.min(60, Math.max(0, saved.leadMinutes));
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
      refreshDue: (id, at, now) => this.#refreshDue(id, at, now),
    });
    await this.daily.init();
    return this;
  }

  // Overridable in tests; production calls friend prepareBattle via each account's api.
  async #collectFriend({ accountId, enemyId, day }) {
    const api = this.#apiFor(accountId);
    if (!api) throw new DuelDeferred("账号未登录或 API 不可用");
    return this.collectWithApi(accountId, enemyId, api, day);
  }

  #pacerFor(accountId, api) {
    const account = this.accounts.find(a => a.id === accountId);
    return pacerFor(this.pacer, { api: api ?? account?.api ?? this.territories.get(accountId)?.api, network: account?.network });
  }

  // Leave enough of this exit's budget for a normal territory prepare + settle.
  #canPrepare(pacer) {
    const limit = pacer.maxWritesPerMinute || 1;
    return !pacer.canWrite || pacer.canWrite(Math.min(3, limit));
  }

  async collectWithApi(accountId, enemyId, api, day = chinaDateKey(this.now()), selfOnly = false) {
    const runner = this.territories.get(accountId);
    const pacer = this.#pacerFor(accountId, api);
    const check = () => {
      if (this.stopped || !this.enabledFor(accountId) || pacer.leftMs?.() > 0 || this.#paused(accountId))
        throw new DuelDeferred("胜率预热已暂停");
      if (this.#pacerFor(accountId, api) !== pacer) throw new DuelDeferred("账号出口已变更");
      if (day !== chinaDateKey(this.now()) || runner !== this.territories.get(accountId))
        throw new DuelDeferred("游戏日或账号已变化");
      const withinLead = (item) => item.enemyId === Number(enemyId) && item.opensAt <= this.now() + this.leadMinutes * 60_000;
      if (selfOnly && (this.#apiFor(accountId) !== api || runner?.canRefreshDuelSelf?.() === false))
        throw new DuelDeferred("休战、冷却或攻打中，暂不刷新");
      if (runner && (runner.api !== api || (!selfOnly && !runner.duelTargets().some(withinLead))))
        throw new DuelDeferred("候选已变化");
      if (!this.#canPrepare(pacer)) throw new DuelDeferred("写请求额度已用完");
    };
    try {
      check();
      const stamina = await this.getStamina(api, accountId);
      if (!Number.isFinite(stamina) || stamina < 10) {
        const reason = Number.isFinite(stamina) ? "体力不足 10 点" : "暂时无法读取体力";
        this.pausedAccounts.set(accountId, { until: this.now() + 30_000, reason });
        throw new DuelDeferred(reason);
      }
      const pace = () => pacer.paced(Math.max(1600, Number(pacer.readGapMs) || 0), () => {
        check();
        pacer.takeWrite?.();
      });
      const source = createFriendSource({ api, pace });
      const input = await source.collect({ accountId, enemyId });
      if (runner !== this.territories.get(accountId) || day !== chinaDateKey(this.now()) ||
          (selfOnly && (this.#apiFor(accountId) !== api || !this.enabledFor(accountId))))
        throw new DuelDeferred("游戏日或账号已变化");
      const ownId = this.accounts.find(a => a.id === accountId)?.gameUserId;
      if (ownId && Number(ownId) !== input.attacker.user_id) throw Error("乐斗角色不匹配");
      this.noteSelf(accountId, input.attacker.user_id);
      return input;
    } catch (error) {
      if (isRateLimitError(error)) pacer.noteRateLimit?.(error.retryAfterMs);
      throw error;
    }
  }

  #paused(accountId) {
    const pause = this.pausedAccounts.get(accountId);
    return pause?.until > this.now() ? pause.reason : "";
  }

  async getStamina(api, accountId = null) {
    if (!api || typeof api.get !== "function") return NaN;
    const cached = this.#staminaCache(api);
    if (cached !== null) return cached;
    const pacer = this.#pacerFor(accountId, api);
    let res;
    try {
      res = await pacer.paced(pacer.readGapMs, () => {
        if (this.stopped || !this.enabledFor(accountId) || pacer.leftMs?.() > 0 || this.#pacerFor(accountId,api)!==pacer)
          throw new DuelDeferred("胜率预热已暂停");
        return api.get("/qpet/character", {}, { retries: 0, timeoutMs: 12000, label: "读取角色体力" });
      });
    } catch (error) {
      if (error instanceof DuelDeferred) throw error;
      if (isRateLimitError(error)) pacer.noteRateLimit?.(error.retryAfterMs);
      return NaN;
    }
    const data = res?.data?.data ?? res?.data ?? res;
    const value = Number(data?.stamina);
    if (accountId && Number.isSafeInteger(Number(data?.user_id))) this.noteSelf(accountId, Number(data.user_id));
    this.#rememberStamina(api, value);
    return Number.isFinite(value) ? value : NaN;
  }

  #staminaCache(api) {
    this._stamina ??= new WeakMap();
    const hit = this._stamina.get(api);
    if (!hit || this.now() - hit.at > 2000) return null;
    return hit.value;
  }

  #rememberStamina(api, value) { this._stamina.set(api, { at: this.now(), value }); }

  /** Resolve the runner's API for an account (TerritoryRunner keeps api private). */
  #apiFor(accountId) {
    const acct = this.accounts.find((a) => a.id === accountId);
    if (acct?.api) return acct.api;
    const t = this.territories.get(accountId);
    return t?.api || null;
  }

  replayVersion(accountId) {
    return this.daily?.replayVersion(accountId) ?? 0;
  }

  #refreshDue(id, updatedAt, now) {
    if (now < updatedAt + (this.intervals.get(id) ?? DEFAULT_REFRESH) * 60000) return false;
    // Don't continually reset a long batch at short refresh intervals.
    // A local simulation in retry backoff must not block the next refresh.
    return !this.daily.pendingReplay(id).some(enemy => this.daily.needsEvaluation(id, enemy, false));
  }

  refreshSelf(accountId) {
    if (this.refreshing.has(accountId)) return this.refreshing.get(accountId);
    const acct = this.accounts.find(a => a.id === accountId);
    if (this.stopped || !this.enabledFor(accountId)) throw Error("请先开启胜率预热与排序");
    if (!acct?.api || acct.enabled === false) throw Error("请先登录并启用游戏账号");
    const api = acct.api;
    const job = this.daily.refreshSelf(accountId, (enemyId, day) =>
      this.collectWithApi(accountId, enemyId, api, day, true)
    ).then(() => {
      this.refreshErrors.delete(accountId);
    }).catch(error => {
      const message = error instanceof DuelDeferred ? error.message : "自身配置刷新失败，请稍后重试";
      const retryMinutes = error instanceof DuelDeferred ? 1 : (this.intervals.get(accountId) ?? DEFAULT_REFRESH);
      if (acct.api === api) this.refreshErrors.set(accountId, {
        message, retryAt: this.now() + retryMinutes * 60000, at: this.now(),
      });
      throw Error(message);
    }).finally(() => {
      this.refreshing.delete(accountId);
      this.pending.delete(job);
    });
    this.pending.add(job);
    this.refreshing.set(accountId, job);
    return job;
  }

  #selfWork(now, candidates) {
    const replay = [];
    for (const acct of this.accounts) {
      const id = acct.id;
      if (!this.enabledFor(id) || !acct.api || acct.enabled === false) continue;
      const { updatedAt } = this.daily.selfStatus(id);
      if (!updatedAt) continue;
      for (const enemyId of this.daily.pendingReplay(id))
        replay.push({ accountId: id, enemyId, cachedOnly: true });
      if (this.refreshing.size >= this.cfg.maxWorkers ||
          !this.#refreshDue(id, updatedAt, now) ||
          this.refreshing.has(id) || this.refreshErrors.get(id)?.retryAt > now ||
          this.#paused(id) || this.territories.get(id)?.canRefreshDuelSelf?.() === false) continue;
      const pacer = this.#pacerFor(id);
      if (pacer.leftMs?.() > 0 || !this.#canPrepare(pacer)) continue;
      // A new opponent already supplies both sides. Don't spend another prepare on the same tick.
      if (this.engineRetryAt <= now && candidates.some(item => item.accountId === id &&
          (!item.opensAt || item.opensAt <= now + this.leadMinutes * 60000) &&
          !this.daily.hasOpponent(id, item.enemyId))) continue;
      void this.refreshSelf(id).catch(() => {});
    }
    return replay;
  }

  /**
   * Run one preheat pass. Called on a timer while enabled. Never throws to the timer.
   * Iterates maps' latest details (or territory fetch hook), collects candidates within the
   * lead window, and starts evaluations limited by maxWorkers and pacer cooldown.
   */
  async tick() {
    if (!this.enabled || this.stopped || !this.daily) return;
    const limit=Math.min(this.workerCap,Math.max(1, Number(this.cfg.maxWorkers) || 2));
    let work;
    try { work = await this.#candidates() || []; }
    catch (error) { this.lastSummary = "读取候选失败：" + String(error?.message || error).slice(0, 120); return; }
    if (this.stopped) return;
    const replay = this.#selfWork(this.now(), work);
    if (this.engineRetryAt > this.now() || this.active >= limit) return;
    if (replay.length) work = [...work, ...replay];
    if (!work?.length) { this.lastSummary = "没有需要预热的对手"; return; }
    const now = this.now();
    const leadMs = this.leadMinutes * 60_000;
    let started = 0;
    for (const item of work) {
      if (this.stopped || this.active >= limit) break;
      const { accountId, enemyId, opensAt } = item;
      if (!this.enabledFor(accountId) || (!item.cachedOnly && this.#paused(accountId))) continue;
      if (opensAt && now + leadMs < opensAt) continue;
      const pacer = this.#pacerFor(accountId);
      if (!item.cachedOnly && pacer.leftMs?.() > 0) continue;
      const key = `${accountId}|${enemyId}`;
      if (this.inflight.has(key) || !this.daily.needsEvaluation(accountId, String(enemyId), this.#canPrepare(pacer))) continue;
      this.active++;
      this.inflight.add(key);
      started++;
      const p = this.#evaluateOne(accountId, enemyId, item).finally(() => { this.active--; this.inflight.delete(key); });
      this.pending.add(p);
      p.finally(() => this.pending?.delete(p));
    }
    this.lastSummary = started ? `预热启动 ${started} 个对手` : "候选已在提前量之外或已缓存";
  }

  #evaluateOne(accountId, enemyId, item) {
    const acct = this.accounts.find((a) => a.id === accountId);
    return Promise.resolve()
      .then(() => {
        if (this.stopped || !this.enabledFor(accountId) || (!item.cachedOnly && this.#paused(accountId))) return null;
        if (!acct || acct.enabled === false) return null;
        if (!acct.api) return null;
        return this.daily.evaluate(accountId, String(enemyId), item.cachedOnly);
      })
      .then((row) => {
        if (row && row.state === "ready")
          this.#say("info", `${item?.mapId || ""} ${item?.name || ""} → 对手 ${enemyId} 胜率 ${(row.rate * 100).toFixed(1)}%（${row.wins}/${row.trials}）`);
        else if (row && row.state === "failed") {
          if (row.engineUnavailable) this.engineRetryAt = this.now() + 30_000;
          this.#say("warn", `对手 ${enemyId} 胜率未就绪：${row.error || "失败"}`);
        }
      })
      .catch((error) => this.#say("warn", `预热异常：${String(error?.message || error).slice(0, 140)}`));
  }

  // Subclass/test hook: return [{accountId, enemyId, opensAt, mapId, name}].
  async #candidates() {
    if (typeof this.cfg.collectCandidates === "function") return this.cfg.collectCandidates({ now: this.now() });
    const out = [];
    const accounts = new Map(this.accounts.map((account) => [account.id, account]));
    for (const [accountId, runner] of this.territories) {
      if (!this.enabledFor(accountId) || this.#paused(accountId)) continue;
      const acct = accounts.get(accountId);
      if (!acct || acct.enabled === false || !acct.api) continue;
      if (typeof runner.duelTargets !== "function") continue;
      let list = [];
      try { list = runner.duelTargets({ accountId }); } catch { list = []; }
      for (const item of list) out.push(item);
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

  setControl(partial = {}, accountId = null) {
    const write = this.controlWrites.then(async () => {
      const control = this.getControl();
      const accounts = new Map(this.accountEnabled);
      const intervals = new Map(this.intervals);
      if (accountId && (partial.enabled === null || partial.customRefresh === false)) intervals.delete(accountId);
      else if (accountId && (partial.customRefresh !== undefined || partial.refreshMinutes !== undefined)) {
        if (partial.customRefresh !== true || !validMinutes(partial.refreshMinutes))
          throw Error("请勾选自定义间隔并输入 1 至 1440 的整数分钟");
        intervals.set(accountId, partial.refreshMinutes);
      }
      if (accountId && partial.enabled === null) accounts.delete(accountId);
      if (typeof partial.enabled === "boolean") {
        if (accountId) accounts.set(accountId, partial.enabled);
        else control.enabled = partial.enabled;
      }
      if (Number.isFinite(partial.leadMinutes)) control.leadMinutes = Math.min(60, Math.max(0, partial.leadMinutes));
      if (Number.isFinite(partial.maxWorkers)) control.maxWorkers = Math.min(4, Math.max(1, Math.floor(partial.maxWorkers)));
      if (this.controlFile) {
        await writeJsonAtomic(this.controlFile, { ...control, accounts: Object.fromEntries(accounts),
          selfRefreshMinutes: Object.fromEntries(intervals) }, 0o600);
      }
      Object.assign(this.cfg, control);
      this.accountEnabled = accounts;
      this.intervals = intervals;
      if (this.enabled) this.resume();
      else await this.stop();
    });
    this.controlWrites = write.catch(() => {});
    return write;
  }

  getControl(accountId = null) {
    const control = { enabled: this.enabledFor(accountId), leadMinutes: this.leadMinutes, maxWorkers: Math.max(1, Number(this.cfg.maxWorkers) || 2) };
    if (!accountId) return control;
    return { ...control, customRefresh: this.intervals.has(accountId), refreshMinutes: this.intervals.get(accountId) ?? DEFAULT_REFRESH };
  }

  /** Panel-safe status: controls + today's rows (no snapshots/tokens). */
  view(accountId) {
    const enabled = this.enabledFor(accountId);
    const view = this.daily?.view(accountId) ?? { status: "unconfigured", rows: [], day: "" };
    const active = [...this.inflight].filter((key) => key.startsWith(`${accountId}|`)).length;
    let summary = "";
    if (enabled) {
      const pacer = this.#pacerFor(accountId);
      if (pacer.leftMs?.() > 0) summary = "限频冷却中，暂不预热";
      else if (this.engineRetryAt > this.now()) summary = "模拟引擎暂不可用，稍后重试";
      else if (this.#paused(accountId)) summary = this.#paused(accountId) + "，稍后重试";
      else if (active) summary = `正在预热 ${active} 个对手`;
      else if (!this.#canPrepare(pacer)) summary = "等待写入额度，优先保障地盘请求";
    }
    const rows = this.territories.get(accountId)?.describeOpponents?.(view.rows) ?? view.rows;
    const self = this.daily?.selfStatus(accountId);
    const issue = this.refreshErrors.get(accountId);
    return { ...view, rows, ...this.getControl(accountId), active, summary, self: {
      ...self, refreshing: this.refreshing.has(accountId),
      error: issue && issue.at > self?.updatedAt && issue.at >= Date.parse(view.day + "T00:00:00+08:00") ? issue.message : "",
    } };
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
  // Compare fractions directly. For example, 580 / 1000 * 100 is just below 58 in JS.
  const min = Math.round(normalizeDuelMinRate(cfg.duelMinRate) * 10) / 1000;
  const out = [];
  for (const item of candidates) {
    const rate = rateOf ? rateOf(item) : null;
    if (Number.isFinite(rate) && rate >= min && rate <= 1) out.push(item);
  }
  return out;
}

export { DUEL_PREFIX };
