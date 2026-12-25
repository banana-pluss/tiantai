import { Pacer } from "./pacer.js";
import { refilling } from "./dungeon-stamina.js";
import { orderByWinRate, collectCandidates, contributionOk, filterByWinRate } from "./duel-preheat.js";
import {
  chinaDateKey,
  chinaHour,
  errorMessage,
  findByKeys,
  formatDuration,
  isRateLimitError,
  sleep,
} from "./utils.js";

export const ALL_MAPS = [
  { name: "开心小镇", slug: "happy_town" },
  { name: "阳光海岸", slug: "sunshine_beach" },
  { name: "云端之城", slug: "cloud_city" },
  { name: "龙脊山巅", slug: "dragon_peak" },
  { name: "深渊海沟", slug: "abyssal_trench" },
  { name: "冥界魔城", slug: "nether_fortress" },
  { name: "九天仙域", slug: "celestial_realm" },
];

class WriteBudget {
  constructor(limitPerMinute) {
    this.limit = Math.max(1, Number(limitPerMinute) || 8);
    this.stamps = [];
  }

  canTake() {
    this.#trim();
    return this.stamps.length < this.limit;
  }

  take() {
    this.#trim();
    this.stamps.push(Date.now());
  }

  refund(count = 1) {
    for (let index = 0; index < count; index += 1) this.stamps.pop();
  }

  #trim() {
    const threshold = Date.now() - 60_000;
    this.stamps = this.stamps.filter((stamp) => stamp > threshold);
  }
}

export class TerritoryRunner {
  constructor({ api, store, config, logger, pacer = null }) {
    this.api = api;
    this.store = store;
    this.logger = logger;
    this.cfg = {
      enabled: true,
      maps: ALL_MAPS,
      scanIntervalMs: 1000,
      detailTtlMs: 15000,
      mapsTtlMs: 10000,
      myTtlMs: 15000,
      logsTtlMs: 10000,
      readGapMs: 2000,
      maxDetailsPerTick: 2,
      clockSyncIntervalMs: 300000,
      zeroAttackQuietEnabled: true,
      autoRegister: true,
      skipAttackWhenHasTerritory: true,
      contributionFilterEnabled: true,
      contributionMin: 90,
      duelFilterEnabled: false,
      duelMinRate: 50,
      restEnabled: true,
      // openHourStart/openHourEnd 存的是「休战开始/休战结束」小时（默认 22:00~次日 07:00）
      openHourStart: 22,
      openHourEnd: 7,
      writeGapMs: 2000,
      maxWritesPerMinute: 8,
      maxWritesPerTick: 6,
      supplyEnabled: true,
      supplyMaxAttempts: 5,
      registerBurst: 3,
      registerRetryMs: 140,
      requestTimeoutMs: 12000,
      maxErrorBackoffMs: 10 * 60_000,
      ...(config || {}),
    };
    this.writeBudget = new WriteBudget(this.cfg.maxWritesPerMinute);
    this.pacer = pacer || new Pacer({
      readGapMs: this.cfg.readGapMs ?? 2000,
      maxWritesPerMinute: this.cfg.maxWritesPerMinute ?? 8,
      cooldownStartMs: 5000,
      cooldownMaxMs: this.cfg.maxErrorBackoffMs ?? 600000,
    });
    this.lastSummary = "";
    this.lastError = "";
    this.endpointCache = {
      maps: { at: 0, ok: false, value: null },
      my: { at: 0, ok: false, value: null },
      logs: { at: 0, ok: false, value: null },
    };
    this.lastDetail = new Map();
    this.windowClosedPauseUntil = 0;
    this.lastWriteAt = 0;
    this.staminaCache = { value: 0, at: 0 };
    this.staminaUseAt = 0;
    this.quietLoggedDate = "";
    this.lastQuietLogAt = 0;
    this.duel = null;
    this.duelAccountId = "";
    this.lastOverview = null;
  }

  /** Attach the optional win-rate service (orders ready candidates only; disabled = no-op). */
  setDuel(duel, accountId = "") {
    this.duel = duel || null;
    this.duelAccountId = String(accountId || "");
  }

  /** Shape exposed for the preheat service: same gates as #pickCandidates, no side effects. */
  duelTargets({ accountId = this.duelAccountId, now = this.nowMs() } = {}) {
    if (!this.cfg.enabled || this.cfg.autoRegister === false) return [];
    if (this.#zeroAttackQuiet()) return [];
    if (!this.lastOverview) return [];
    const mine = Array.isArray(this.lastOverview.mineList) ? this.lastOverview.mineList : [];
    const remaining = Number(this.lastOverview.attacksRemaining);
    if (mine.length > 0 && this.cfg.skipAttackWhenHasTerritory !== false) return [];
    if (Number.isFinite(remaining) && remaining <= 0) return [];
    const userSlug = this.cfg.userId ?? this.lastOverview?.userId ?? null;
    // If our own userId is unknown, treat the current occupied slot(s) as ours by map/slot/key.
    const ownKeys = new Set((Array.isArray(this.lastOverview?.mineList) ? this.lastOverview.mineList : []).map((m) => `${m.mapId ?? m.map_id}|${m.slotId ?? m.slot_id}`));
    const filterOn = this.cfg.duelFilterEnabled === true && this.duel && this.duel.enabled;
    const result = [];
    for (const [slug, detail] of this.lastDetail) {
      const slots = Array.isArray(detail.slots) ? detail.slots : [];
      const mapId = detail.id ?? slug;
      const eligible = slots.filter((slot) => {
        if (!slot || !slot.occupier) return false;
        const id = Number(slot.occupier.userId ?? slot.occupier.user_id);
        if (!Number.isSafeInteger(id) || id <= 0) return false;
        // Own candidate: identified by game userId (when known), or by our own occupied map/slot, or mine flag.
        if (userSlug && id === Number(userSlug)) return false;
        if (ownKeys.has(`${mapId}|${slot.id ?? slot.slotId}`)) return false;
        if (slot.attackedTodayByMe === true) return false;
        if (slot.is_mine === true || slot.mine === true || slot.occupier.isMine === true || slot.occupier.is_mine === true) return false;
        if (!contributionOk(slot, this.cfg)) return false;
        return true;
      });
      const mapDetail = { ...detail, id: mapId, slots: eligible };
      const list = collectCandidates({ detail: mapDetail, territory: this.cfg, userId: userSlug, now, cfg: this.cfg, attacked: this.state.attackedSlots || [], lottery: detail.lottery !== false });
      for (const item of list) {
        if (this.#slotBlocked({ id: item.slotId, name: item.name })) continue;
        // If a win-rate filter is active the candidate only makes sense when its rate exists
        // or can be computed; failed/too-low already-ready rates are skipped. Unknown rates are
        // still collected so they can be filtered once simulated.
        if (filterOn) {
          const row = this.duel.view ? this.duel.view(accountId).rows?.find((r) => r.enemyId === String(item.enemyId)) : null;
          if (row && row.state === "ready" && Number.isFinite(row.rate) && row.rate * 100 < Math.max(0, Math.min(100, Number(this.cfg.duelMinRate ?? 50)))) continue;
          if (row && row.state === "failed") continue;
        }
        result.push({ accountId, ...item, lottery: detail.lottery !== false });
        if (result.length >= 200) return result;
      }
    }
    return result;
  }

  /** Rate lookup for a candidate slot's current occupant; null when not known yet. */
  #rateOfSlot(accountId, slot) {
    const duel = this.duel;
    const occupant = slot?.occupier;
    const id = occupant && typeof occupant === "object" ? (occupant.userId ?? occupant.user_id) : null;
    if (id == null) return null;
    return duel && duel.enabled && typeof duel.rate === "function" ? duel.rate(accountId, String(id)) : null;
  }

  /**
   * Optional win-rate filter (same pattern as the contribution filter): when the switch is on
   * AND the duel service is enabled, keep only candidates whose today's ready rate percentage
   * is >= duelMinRate. Candidates without a ready rate are filtered out. If the duel service
   * is off, the filter has no effect (candidates are never wiped without rates).
   */
  #filterByDuel(picked) {
    const duel = this.duel;
    if (this.cfg.duelFilterEnabled !== true || !duel || !duel.enabled || !this.duelAccountId) return picked;
    const enemyOf = (slot) => {
      const occupant = slot?.occupier;
      return occupant && typeof occupant === "object" ? (occupant.userId ?? occupant.user_id) : null;
    };
    return filterByWinRate(picked, this.cfg, (slot) => {
      const id = enemyOf(slot);
      return id != null ? duel.rate(this.duelAccountId, String(id)) : null;
    });
  }

  /** Reorder already-approved candidates by today's ready win rate; unknown ones keep their slot. */
  #orderByDuel(picked) {
    const duel = this.duel;
    if (!duel || !duel.enabled || !this.duelAccountId) return picked;
    const enemyOf = (slot) => {
      const occupant = slot?.occupier;
      return occupant && typeof occupant === "object" ? (occupant.userId ?? occupant.user_id) : null;
    };
    if (typeof duel.order === "function") return duel.order(this.duelAccountId, picked, enemyOf);
    if (typeof duel.rate !== "function") return picked;
    return orderByWinRate(picked, (slot) => {
      const id = enemyOf(slot);
      return id != null ? duel.rate(this.duelAccountId, String(id)) : null;
    });
  }

  get state() { return this.store.get("territory"); }

  getControl() {
    const selected = new Set(this.#configuredMaps().map((item) => String(item.slug || item.name)));
    return {
      maps: ALL_MAPS.map((item) => ({ ...item, selected: selected.has(item.slug) })),
      autoRegister: this.cfg.autoRegister !== false,
      skipAttackWhenHasTerritory: this.cfg.skipAttackWhenHasTerritory !== false,
      contributionFilterEnabled: this.cfg.contributionFilterEnabled !== false,
      contributionMin: Number(this.cfg.contributionMin ?? 90),
      duelFilterEnabled: this.cfg.duelFilterEnabled === true,
      duelMinRate: Number(this.cfg.duelMinRate ?? 50),
      restEnabled: this.cfg.restEnabled !== false,
      openHourStart: Number(this.cfg.openHourStart ?? 22),
      openHourEnd: Number(this.cfg.openHourEnd ?? 7),
      writeGapMs: Number(this.cfg.writeGapMs ?? 2000),
      readGapMs: Number(this.cfg.readGapMs ?? 2000),
      detailTtlMs: Number(this.cfg.detailTtlMs ?? 15000),
      maxWritesPerMinute: Number(this.cfg.maxWritesPerMinute ?? 8),
      supplyEnabled: this.cfg.supplyEnabled !== false,
      supplyMaxAttempts: Number(this.cfg.supplyMaxAttempts ?? 5),
    };
  }

  applyControl(partial = {}) {
    if (Array.isArray(partial.maps)) this.cfg.maps = partial.maps.map((item) => ({ name: item.name, slug: item.slug }));
    const keys = [
      "autoRegister", "skipAttackWhenHasTerritory", "contributionFilterEnabled",
      "contributionMin", "duelFilterEnabled", "duelMinRate", "restEnabled", "openHourStart", "openHourEnd",
      "writeGapMs", "readGapMs", "detailTtlMs", "maxWritesPerMinute", "supplyEnabled", "supplyMaxAttempts",
    ];
    for (const key of keys) {
      if (partial[key] !== undefined && partial[key] !== null) this.cfg[key] = partial[key];
    }
    if (Number.isFinite(Number(this.cfg.maxWritesPerMinute))) {
      this.writeBudget.limit = Math.max(1, Number(this.cfg.maxWritesPerMinute));
    }
  }

  nowMs() { return this.api.nowMs(); }

  async runOnce(reason = "定时巡检") {
    if (!this.cfg.enabled) return this.cfg.scanIntervalMs;
    const started = Date.now();
    const backoffLeft = this.#cooldownLeft();
    if (backoffLeft > 0) {
      this.lastSummary = `限频冷却中：${Math.ceil(backoffLeft / 1000)}s 后继续`;
      return Math.max(1000, backoffLeft);
    }
    try {
      if (!this.#isOpenWindow()) {
        const start = Number(this.cfg.openHourStart ?? 22);
        const end = Number(this.cfg.openHourEnd ?? 7);
        this.lastSummary = `休战期（${String(start).padStart(2, "0")}:00-${String(end).padStart(2, "0")}:00）：不发任何请求`;
        // 与原版 tick 一致：休战期保持 1s 级巡检节拍（不发请求），休战结束后立刻恢复
        return Math.max(500, Number(this.cfg.scanIntervalMs) || 1000);
      }
      if (!this.#configuredMaps().length) {
        this.lastSummary = "未选择报名区域：地盘巡检不执行";
        return Math.max(1000, this.cfg.scanIntervalMs);
      }
      const quiet = this.#zeroAttackQuiet();
      if (quiet) {
        this.lastSummary = `今日次数已用完：已休眠，次日 ${quiet.hour}:00 恢复`;
        this.#logQuiet(quiet.hour);
        // 零次休眠期间若还有待结算轮次，每天只补查一次结果
        if (Object.keys(this.state.pendingRounds || {}).length) {
          const dayKey = chinaDateKey(this.nowMs());
          if (String(this.state.sleepResolvedDate || "") !== dayKey) {
            this.store.update((state) => { state.territory.sleepResolvedDate = dayKey; });
            await this.#resolvePendingRounds();
          }
        }
        // 每 60s 醒一次只重算配置（不发请求），面板改休战/恢复时间能及时生效
        return Math.min(60_000, Math.max(1000, quiet.resumeAt - Date.now()));
      }
      if (this.quietLoggedDate && this.quietLoggedDate !== chinaDateKey(this.nowMs())) {
        this.quietLoggedDate = "";
        this.logger.info("territory", "零次休眠结束：恢复地盘巡检");
      }
      const overview = await this.#fetchOverview();
      const backoffNow = this.#cooldownLeft();
      if (backoffNow > 0) {
        this.lastSummary = `限频冷却中：${Math.ceil(backoffNow / 1000)}s 后继续`;
        return Math.max(1000, backoffNow);
      }
      if (!overview.ok) {
        this.lastSummary = "总览读取失败，下拍重试";
        return Math.max(1000, this.cfg.scanIntervalMs - (Date.now() - started));
      }
      this.lastOverview = { mineList: overview.mine || [], attacksRemaining: overview.attacksRemaining, userId: overview.userId ?? null, at: Date.now() };      const today = chinaDateKey(this.nowMs());
      if (Number.isFinite(overview.attacksRemaining) &&
          (this.state.attacksRemaining !== overview.attacksRemaining || this.state.attacksRemainingDate !== today)) {
        this.store.update((state) => {
          state.territory.attacksRemaining = overview.attacksRemaining;
          state.territory.attacksRemainingDate = today;
        });
      }
      // 先结算此前报名的抽签结果；已有地盘后不再拉取任何地图详情
      await this.#resolvePendingRounds();
      const own = (overview.mine || [])[0] || null;
      if (own && this.cfg.skipAttackWhenHasTerritory !== false) {
        const ownMap = own.mapName || own.map_name || own.map || "";
        this.lastSummary = `已有地盘：${ownMap}${own.slotName ? ` - ${own.slotName}` : ""}`;
        if (this.state.errorStreak) this.store.update((state) => { state.territory.errorStreak = 0; });
        this.lastError = "";
        return Math.max(1000, this.cfg.scanIntervalMs - (Date.now() - started));
      }
      // 次数为 0（含本拍刚学到 0）时不再拉取地图详情、不报名不攻打，直接进入零次休眠
      const noAttacksNow = Number.isFinite(overview.attacksRemaining) && overview.attacksRemaining <= 0;
      if (noAttacksNow) {
        const hour = this.cfg.restEnabled !== false ? Number(this.cfg.openHourEnd ?? 7) : 0;
        this.lastSummary = `今日次数已用完：已休眠，次日 ${hour}:00 恢复`;
        this.#logQuiet(hour);
        if (this.state.errorStreak) this.store.update((state) => { state.territory.errorStreak = 0; });
        this.lastError = "";
        return Math.min(60_000, Math.max(1000, this.#nextResumeAt() - Date.now()));
      }
      const detailResults = await this.#fetchDetails(overview.maps);
      const backoffAfterDetails = this.#cooldownLeft();
      if (backoffAfterDetails > 0) {
        this.lastSummary = `限频冷却中：${Math.ceil(backoffAfterDetails / 1000)}s 后继续`;
        return Math.max(1000, backoffAfterDetails);
      }
      let registered = 0;
      let candidates = 0;
      let checked = 0;
      let writes = 0;

      for (const { map, slug, detail } of detailResults) {
        if (!detail) continue;
        const slots = Array.isArray(detail.slots) ? detail.slots : [];
        if (!Array.isArray(detail.slots)) continue;
        checked += 1;
        const picked = this.#pickCandidates(slots, overview, detail);
        candidates += picked.length;
        this.logger.debug("territory", `${map} 候选 ${picked.length}/${slots.length}`);
        if (!this.cfg.autoRegister) continue;
        // Optional win-rate filter, then ordering; both apply only to candidates that already
        // passed every gate above and only when the duel service is enabled.
        const usable = this.#filterByDuel(picked);
        if (usable.length !== picked.length)
          this.logger.debug("territory", `${map} 胜率筛选 ${usable.length}/${picked.length}（最低 ${Number(this.cfg.duelMinRate ?? 50)}%）`);
        for (const slot of this.#orderByDuel(usable)) {
          if (writes >= this.cfg.maxWritesPerTick) break;
          if (this.windowClosedPauseUntil > this.nowMs()) {
            this.logger.debug("territory", `报名窗口关闭冷却中，跳过本拍剩余报名（剩 ${Math.round((this.windowClosedPauseUntil - this.nowMs()) / 1000)}s）`);
            break;
          }
          if (this.#slotBlocked(slot)) continue;
          const lottery = detail.lottery !== false && slot.contest && slot.contest.id;
          const outcome = lottery
            ? await this.#register(slot, detail, map, slug)
            : await this.#attack(slot, detail, map, slug);
          if (outcome.skipped) continue;
          writes += 1;
          if (outcome.ok) registered += 1;
          if (outcome.windowClosed || this.#cooldownLeft() > 0 || this.windowClosedPauseUntil > this.nowMs()) break;
        }
        if (this.#cooldownLeft() > 0) break;
      }

      // 本拍写操作结束后再结算一次待抽签轮次
      await this.#resolvePendingRounds();
      if (this.state.errorStreak) this.store.update((state) => { state.territory.errorStreak = 0; });
      this.lastError = "";
      const backoffTail = this.#cooldownLeft();
      if (backoffTail > 0) {
        this.lastSummary = `限频冷却中：${Math.ceil(backoffTail / 1000)}s 后继续`;
        return Math.max(1000, backoffTail);
      }
      this.#resetRateLimit();
      const remain = Number.isFinite(overview.attacksRemaining) ? overview.attacksRemaining : "?";
      this.lastSummary = `巡检完成：查 ${checked} 区 · 报名/攻打 ${registered} · 候选 ${candidates} · 写操作 ${writes} · 剩余次数 ${remain}${this.windowClosedPauseUntil > this.nowMs() ? " · 窗口关闭停火中" : ""}`;
      if (candidates > 0 || registered > 0) this.logger.info("territory", this.lastSummary);
      else this.logger.debug("territory", this.lastSummary);
      return Math.max(1000, this.cfg.scanIntervalMs - (Date.now() - started));
    } catch (error) {
      const streak = this.state.errorStreak + 1;
      this.store.update((state) => { state.territory.errorStreak = streak; });
      this.lastError = errorMessage(error);
      if (isRateLimitError(error)) this.#noteRateLimit(error.message);
      const delay = Math.min(
        this.cfg.maxErrorBackoffMs,
        Math.max(5000, 30_000 * (2 ** Math.min(Math.max(0, streak - 1), 5)), Number(error?.retryAfterMs) || 0),
      );
      this.logger.error("territory", `${reason}失败: ${this.lastError}；${formatDuration(delay)}后重试`);
      return delay;
    }
  }

  #isOpenWindow() {
    if (this.cfg.restEnabled === false) return true;
    const start = Number(this.cfg.openHourStart ?? 22);
    const end = Number(this.cfg.openHourEnd ?? 7);
    if (start === end) return true;
    const hour = chinaHour(this.nowMs());
    // 与原版 isRestNow 一致：支持跨午夜休战（默认 22:00~次日 07:00）
    const inRest = start < end ? (hour >= start && hour < end) : (hour >= start || hour < end);
    return !inRest;
  }

  #cooldownLeft() {
    return Math.max(this.pacer.leftMs(), Number(this.state.backoffUntil || 0) - Date.now());
  }

  /** 零次休眠/恢复的可观测日志：进入休眠当天 info 一次，休眠期间每 30 分钟 debug 心跳一次 */
  #logQuiet(hour) {
    const day = chinaDateKey(this.nowMs());
    const now = Date.now();
    if (this.quietLoggedDate !== day) {
      this.quietLoggedDate = day;
      this.lastQuietLogAt = now;
      this.logger.info("territory", `今日次数已用完，已休眠：次日 ${String(hour).padStart(2, "0")}:00 恢复`);
      return;
    }
    if (now - this.lastQuietLogAt >= 30 * 60_000) {
      this.lastQuietLogAt = now;
      this.logger.debug("territory", `零次休眠中（次日 ${String(hour).padStart(2, "0")}:00 恢复）`);
    }
  }

  async #paced(task) {
    return this.pacer.paced(Number(this.cfg.readGapMs ?? 2000), task);
  }

  /** 2.1.3 对齐：今日次数用完 → 不再发任何请求，睡到次日恢复时刻（休战结束或 00:00:05） */
  #zeroAttackQuiet() {
    if (this.cfg.zeroAttackQuietEnabled === false) return null;
    const remaining = Number(this.state.attacksRemaining);
    if (!Number.isFinite(remaining) || remaining > 0) return null;
    if (String(this.state.attacksRemainingDate || "") !== chinaDateKey(this.nowMs())) return null;
    const resumeAt = this.#nextResumeAt();
    if (Date.now() >= resumeAt) return null;
    const hour = this.cfg.restEnabled !== false ? Number(this.cfg.openHourEnd ?? 7) : 0;
    return { resumeAt, hour };
  }

  #nextResumeAt() {
    const tomorrow = chinaDateKey(this.nowMs() + 24 * 3600 * 1000);
    const hour = this.cfg.restEnabled !== false ? Number(this.cfg.openHourEnd ?? 7) : 0;
    return Date.parse(`${tomorrow}T${String(hour).padStart(2, "0")}:00:05+08:00`);
  }

  #configuredMaps() {
    const configured = Array.isArray(this.cfg.maps) ? this.cfg.maps : ALL_MAPS;
    return configured.map((item) => (typeof item === "string" ? { name: item, slug: item } : item));
  }

  async #fetchOverview() {
    // 与原版 fetchOverview 一致：三个接口各自 TTL（10s / 15s / 10s），不是共用一个 8s 缓存
    const specs = [
      ["maps", "/qpet/territory/maps", "territory maps", Math.max(1000, Number(this.cfg.mapsTtlMs ?? 10000))],
      ["my", "/qpet/territory/my", "territory my", Math.max(1000, Number(this.cfg.myTtlMs ?? 15000))],
      ["logs", "/qpet/territory/logs", "territory logs", Math.max(1000, Number(this.cfg.logsTtlMs ?? 10000))],
    ];
    const fetchOne = async ([key, path, label, ttl]) => {
      const cached = this.endpointCache[key];
      if (cached && cached.ok && Date.now() - cached.at < ttl) return cached.value;
      try {
        const value = await this.#paced(() => this.api.get(path, {}, { retries: 1, label }));
        this.endpointCache[key] = { at: Date.now(), ok: value !== null, value };
        return value;
      } catch (error) {
        if (isRateLimitError(error)) this.#noteRateLimit(errorMessage(error));
        else this.logger.warn("territory", `读取 ${label} 失败: ${errorMessage(error)}`);
        return null;
      }
    };
    const [mapsRes, myRes, logsRes] = await Promise.all(specs.map(fetchOne));
    const maps = findByKeys(mapsRes, ["maps", "list"]) || [];
    const mine = findByKeys(myRes, ["mine", "list"]) || [];
    const logs = findByKeys(logsRes, ["logs", "records"]) || [];
    const attacksRemainingRaw = findByKeys(mapsRes, ["attacksRemaining", "attacks_remaining", "attacksLeft"]);
    const attacksRemaining = attacksRemainingRaw === undefined || attacksRemainingRaw === null || attacksRemainingRaw === ""
      ? NaN
      : Number(attacksRemainingRaw);
    let logIdFloor = 0;
    for (const row of Array.isArray(logs) ? logs : []) logIdFloor = Math.max(logIdFloor, Number(row?.id) || 0);
    const overview = {
      ok: mapsRes !== null,
      maps: Array.isArray(maps) ? maps : [],
      mine: Array.isArray(mine) ? mine : [],
      logs: Array.isArray(logs) ? logs : [],
      attacksRemaining: Number.isFinite(attacksRemaining) ? attacksRemaining : NaN,
      logIdFloor,
    };
    return overview;
  }

  #resolveSlug(map, mapsRes) {
    if (map.slug) return map.slug;
    const hit = mapsRes.find((row) => String(row?.name || row?.mapName || "") === String(map.name));
    return hit?.id || hit?.slug || hit?.mapId || map.name;
  }

  /** 与原版 detailTtlMs 一致：缓存 TTL 收缩到最近一次开窗时刻（不跨过 5s 报名窗口） */
  #detailCacheTtl(detail) {
    const base = Math.max(1000, Number(this.cfg.detailTtlMs ?? 15000));
    const slots = detail?.slots;
    if (!Array.isArray(slots) || !slots.length) return base;
    const now = this.nowMs();
    let soonest = Infinity;
    for (const slot of slots) {
      const opensAt = Number(slot?.contest?.opensAt) || 0;
      if (opensAt > now) soonest = Math.min(soonest, opensAt - now);
    }
    if (!Number.isFinite(soonest)) return base;
    return Math.max(500, Math.min(base, Math.floor(soonest)));
  }

  /** 与原版 detailNeedsFresh 一致：开窗前 5s ~ 关闭后 1s 强制刷新详情 */
  #detailNeedsFresh(detail) {
    const slots = detail?.slots;
    if (!Array.isArray(slots)) return false;
    const now = this.nowMs();
    return slots.some((slot) => {
      const opensAt = Number(slot?.contest?.opensAt) || 0;
      const closesAt = Number(slot?.contest?.closesAt) || 0;
      return Boolean(opensAt && closesAt && now >= opensAt - 5000 && now < closesAt + 1000);
    });
  }

  async #fetchDetails(mapsRes) {
    const baseTtl = Math.max(1000, Number(this.cfg.detailTtlMs ?? 15000));
    const now = Date.now();
    const due = this.#configuredMaps()
      .map((map) => {
        const slug = this.#resolveSlug(map, mapsRes);
        const last = Number(this.state.lastFetchAt[String(slug)] || 0);
        const cached = this.lastDetail.get(slug) || null;
        const forceFresh = cached ? this.#detailNeedsFresh(cached) : false;
        const ttl = cached ? this.#detailCacheTtl(cached) : baseTtl;
        return { map, slug, last, due: !cached || forceFresh || now - last >= ttl };
      })
      .filter((item) => item.due)
      .sort((a, b) => a.last - b.last)
      .slice(0, Math.max(1, Number(this.cfg.maxDetailsPerTick || 2)));
    const results = [];
    for (const { map, slug } of due) {
      this.state.lastFetchAt[String(slug)] = Date.now();
      try {
        const payload = await this.#paced(() => this.api.get(`/qpet/territory/map/${encodeURIComponent(slug)}`, {}, {
          retries: 1,
          timeoutMs: this.cfg.requestTimeoutMs,
          label: `地图 ${map.name}`,
        }));
        const detail = this.#unwrapDetail(payload);
        if (detail) this.lastDetail.set(slug, detail);
        results.push({ map: map.name || slug, slug, detail });
      } catch (error) {
        if (isRateLimitError(error)) this.#noteRateLimit(errorMessage(error));
        this.logger.warn("territory", `读取地图 ${map.name || slug} 失败: ${errorMessage(error)}`);
      }
    }
    return results;
  }

  #unwrapDetail(payload) {
    const data = payload?.data ?? payload;
    if (Array.isArray(data?.slots)) return data;
    for (const value of Object.values(data || {})) {
      if (value && typeof value === "object" && Array.isArray(value.slots)) return value;
    }
    return null;
  }

  #slotName(slot) {
    return String(slot?.name || slot?.slotName || "");
  }

  #slotId(slot) {
    return slot?.id ?? slot?.slotId ?? slot?.slot_id;
  }

  #ownerName(slot) {
    const occupier = slot?.occupier;
    if (occupier && typeof occupier === "object") return String(occupier.nickname || occupier.name || "");
    return String(slot?.ownerName || slot?.owner_name || "");
  }

  #slotBlocked(slot) {
    const key = String(this.#slotId(slot) || this.#slotName(slot));
    const until = Number(this.state.slotBackoffUntil[key] || 0);
    return until > Date.now();
  }

  #blockSlot(slot, ms) {
    const key = String(this.#slotId(slot) || this.#slotName(slot));
    this.store.update((state) => {
      state.territory.slotBackoffUntil[key] = Date.now() + Math.max(1000, Number(ms) || 1000);
    });
  }

  #pickCandidates(slots, overview, detail) {
    const now = this.nowMs();
    const remaining = Number(overview.attacksRemaining);
    const noAttacks = Number.isFinite(remaining) && remaining <= 0;
    const hasOwn = (overview.mine || []).length > 0;
    const stats = {};
    if (hasOwn && this.cfg.skipAttackWhenHasTerritory !== false) return [];
    return (slots || []).filter((slot) => {
      if (!slot) return false;
      if (this.cfg.contributionFilterEnabled) {
        const perHour = Number(slot.coinsPerHour ?? slot.contributionPerHour ?? slot.contribution_per_hour);
        if (Number.isFinite(perHour) && perHour < Number(this.cfg.contributionMin || 0)) return false;
      }
      if (slot.attackedTodayByMe || slot.attacked_today_by_me) return false;
      const mine = slot.is_mine === true || slot.mine === true || slot.occupier?.isMine === true || slot.occupier?.is_mine === true;
      if (mine) return false;
      if (noAttacks) return false;
      const attacked = this.state.attackedSlots || [];
      if (attacked.includes(this.#slotName(slot)) || attacked.includes(`slot:${this.#slotId(slot)}`)) return false;
      const hasOccupier = Boolean(slot.occupier && typeof slot.occupier === "object" && Object.keys(slot.occupier).length);
      const contest = slot.contest;
      // 与原版 pickSignupableSlots 一致：有 contest 走抽签报名，否则非抽签看 canAttack/空地
      if (contest) {
        const opensAt = Number(contest.opensAt) || 0;
        const closesAt = Number(contest.closesAt) || 0;
        if (opensAt && now < opensAt) return false;
        if (closesAt && now >= closesAt) return false;
        const registration = contest.myRegistration;
        if (registration?.status === "registered" && String(registration.roundId || "") === String(contest.id)) return false;
        return true;
      }
      if (!hasOccupier) return true;
      return slot.canAttack === true || slot.canAttack === 1;
    });
  }

  #noteRateLimit(message = "") {
    const wait = this.pacer.noteRateLimit();
    this.store.update((state) => {
      state.territory.backoffHits = Number(state.territory.backoffHits || 0) + 1;
      state.territory.backoffUntil = Date.now() + wait;
    });
    this.logger.warn("territory", `检测到限频${message ? `（${message}）` : ""}，全局冷却 ${formatDuration(wait)}`);
  }

  #resetRateLimit() {
    this.pacer.resetRateLimit();
    if (!this.state.backoffHits && !this.state.backoffUntil) return;
    this.store.update((state) => {
      state.territory.backoffHits = 0;
      state.territory.backoffUntil = 0;
    });
  }

  /** 识别「体力不足」并解析需要多少体力（对齐原版 parseStaminaShortage） */
  #staminaShortage(message) {
    const msg = String(message || "");
    if (!/体力不足|体力不够|体力.*不足|insufficient.*stamina/i.test(msg)) return null;
    let match = msg.match(/需要[:：]\s*(\d+)/);
    if (match) return { needed: Number(match[1]) };
    match = msg.match(/需要\s*(\d+)/);
    if (match) return { needed: Number(match[1]) };
    return { needed: 0 };
  }

  /** 写请求统一通道：预算 + 冷却 + 写间隔（对齐原版 apiWrite） */
  async #apiWrite(path, body, label) {
    if (this.#cooldownLeft() > 0) {
      return { ok: false, reason: `限频冷却中 ${Math.ceil(this.#cooldownLeft() / 1000)}s` };
    }
    if (!this.writeBudget.canTake() || !this.pacer.canWrite()) {
      return { ok: false, reason: `本分钟写请求已达上限（${this.cfg.maxWritesPerMinute}）` };
    }
    this.writeBudget.take();
    this.pacer.takeWrite();
    const wait = Math.max(0, this.lastWriteAt + Math.max(0, Number(this.cfg.writeGapMs ?? 2000)) - Date.now());
    if (wait > 0) await sleep(wait);
    this.lastWriteAt = Date.now();
    try {
      const data = await this.api.request("POST", path, { body, timeoutMs: this.cfg.requestTimeoutMs, label });
      return { ok: true, data };
    } catch (error) {
      const msg = errorMessage(error);
      if (isRateLimitError(error)) {
        this.#noteRateLimit(msg);
      } else if (/体力不足|体力不够/.test(msg)) {
        // 只有「未真正发出有效请求」的体力不足才退还额度
        this.writeBudget.refund(1);
      }
      return { ok: false, reason: msg, error };
    }
  }

  /** 读当前体力：2 秒缓存（对齐原版 driverReadStamina） */
  async #readStamina(force = false) {
    const now = Date.now();
    if (!force && this.staminaCache.value && now - this.staminaCache.at < 2000) {
      return { value: Number(this.staminaCache.value), max: 300 };
    }
    const res = await this.api.get("/qpet/character", {}, { retries: 1, label: "读取角色" });
    const body = res?.data ?? res;
    const ch = body?.data !== undefined ? body.data : body;
    const stamina = Number(ch?.stamina);
    const max = Number(ch?.max_stamina) || 300;
    const value = Number.isFinite(stamina) ? stamina : 0;
    this.staminaCache = { value, at: now };
    return { value, max };
  }

  /** 读补给库存；失败返回 null（对齐原版 driverFetchSupply） */
  async #fetchSupply() {
    const res = await this.api.get("/qpet/stamina-supply", {}, { retries: 1, label: "读取补给" });
    const body = res?.data ?? res;
    const data = body?.data !== undefined ? body.data : body;
    const items = data?.items;
    if (!items || typeof items !== "object") return null;
    const known = [
      { itemId: "stamina_bread", name: "体力面包", restore: 10 },
      { itemId: "stamina_small", name: "小瓶体力药水", restore: 20 },
      { itemId: "stamina_medium", name: "中瓶体力药水", restore: 50 },
      { itemId: "stamina_large", name: "大瓶体力药水", restore: 100 },
    ];
    return known.map((def) => {
      const raw = items[def.itemId];
      if (!raw) return null;
      const quantity = Number(raw.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) return null;
      return {
        ...def,
        quantity,
        dailyRemaining: Number.isFinite(Number(raw.dailyRemaining)) ? Number(raw.dailyRemaining) : null,
      };
    }).filter(Boolean).sort((a, b) => a.restore - b.restore);
  }

  /** 规划补给组合：允许叠加，优先大瓶但不浪费，取用后扣减库存副本（对齐原版 driverPlanSupply） */
  #planSupply(list, stamina, target, max) {
    if (!Array.isArray(list) || !list.length) return null;
    const cap = Number.isFinite(max) && max > 0 ? max : 300;
    const need = Math.max(0, target - stamina);
    if (need <= 0) return [];
    const usable = list
      .filter((e) => e.restore > 0 && e.quantity > 0 && (e.dailyRemaining === null || e.dailyRemaining > 0))
      .map((e) => ({ ...e }));
    if (!usable.length) return null;
    const plan = [];
    let cur = stamina;
    let guard = 0;
    while (cur < target && guard < 64) {
      guard += 1;
      const rest = target - cur;
      const pool = usable.filter((e) => e.quantity > 0 && cur + e.restore <= cap);
      if (!pool.length) break;
      const exact = pool.filter((e) => e.restore >= rest).sort((a, b) => a.restore - b.restore)[0];
      const pick = exact || pool.slice().sort((a, b) => b.restore - a.restore)[0];
      if (!pick) break;
      plan.push({ itemId: pick.itemId, name: pick.name, restore: pick.restore });
      pick.quantity -= 1;
      if (pick.dailyRemaining !== null) pick.dailyRemaining -= 1;
      cur += pick.restore;
    }
    return cur >= target ? plan : null;
  }

  /** 补体力到 target（对齐原版 driverRefillStamina） */
  async #refillStamina(target) {
    if (this.cfg.supplyEnabled === false) return { ok: false, reason: "未开启补充体力" };
    if (refilling.has(this.api)) return { ok:false, reason:"正在补充体力" };
    refilling.add(this.api);
    try {
      const before = await this.#readStamina(true);
      if (Number.isFinite(before.value) && before.value >= target) return { ok: true, stamina: before.value };
      const list = await this.#fetchSupply();
      if (list === null) return { ok: false, reason: "补给接口不可用" };
      const plan = this.#planSupply(list, before.value, target, before.max);
      if (!plan) {
        const stock = list.map((e) => `${e.name}×${e.quantity}`).join("、") || "空";
        return { ok: false, reason: `背包补给不足（${stock}）` };
      }
      const grouped = new Map();
      for (const item of plan) {
        const row = grouped.get(item.itemId) || { itemId: item.itemId, name: item.name, quantity: 0 };
        row.quantity += 1;
        grouped.set(item.itemId, row);
      }
      let after = before.value;
      for (const row of grouped.values()) {
        const wait = Math.max(0, 400 - (Date.now() - this.staminaUseAt));
        if (wait) await sleep(wait);
        this.staminaUseAt = Date.now();
        await this.api.post("/qpet/inventory/use", {
          itemType: "consumable",
          itemId: row.itemId,
          quantity: row.quantity,
          clientRequestId: `qpet-use-item:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
        }, { timeoutMs: this.cfg.requestTimeoutMs, label: "使用体力道具" });
        this.store.update((state) => { state.territory.stats.refills += 1; });
        await this.store.flush();
        const fresh = await this.#readStamina(true);
        if (Number.isFinite(fresh.value)) after = fresh.value;
        if (after >= target) break;
      }
      if (after >= target) return { ok: true, stamina: after };
      return { ok: false, reason: `补完仍不足 ${after}/${target}`, stamina: after };
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    } finally { refilling.delete(this.api); }
  }

  async #register(slot, detail, mapName, slug) {
    const roundId = String(slot.contest.id);
    const roundKey = String(roundId);
    const lastAt = Number(this.state.lastRegisterAtByRound[roundKey] || 0);
    if (lastAt > this.nowMs() - 8000) {
      this.logger.debug("territory", `同轮已报名，跳过重复 register：${this.#slotName(slot)} round=${roundKey}`);
      return { ok: false, skipped: true };
    }
    this.store.update((state) => {
      const recent = state.territory.lastRegisterAtByRound;
      const now = this.nowMs();
      // This map guards an eight-second retry window, not settlement history.
      for (const key of Object.keys(recent)) if (recent[key] <= now - 8000) delete recent[key];
      recent[roundKey] = now;
    });
    await this.store.flush();
    const body = { mapId: detail.id || slug, slotId: this.#slotId(slot), roundId: slot.contest.id };
    const attempt = {
      roundId,
      slotId: this.#slotId(slot),
      slotName: this.#slotName(slot),
      mapName,
      mapId: detail.id || slug,
      at: Date.now(),
    };
    this.logger.debug("territory", `register ${this.#slotName(slot)} round=${roundId} 窗口=${new Date(Number(slot.contest.opensAt) || 0).toLocaleTimeString()}~${new Date(Number(slot.contest.closesAt) || 0).toLocaleTimeString()} now=${new Date(this.nowMs()).toLocaleTimeString()}`);
    const res = await this.#apiWrite("/qpet/territory/register", body, `报名 ${this.#slotName(slot)}`);
    if (res.ok) {
      const body0 = res.data || {};
      const inner = body0.data || body0;
      const reg = inner.registration || inner;
      this.#markPendingRound(attempt);
      const cls = this.#classifyRegistration(reg?.status ? reg : { status: "registered" });
      this.logger.info("territory", `${this.#slotName(slot)} 报名已提交（${cls.text}）· 第${reg?.rank ? reg.rank : "?"}名`);
      this.#recordResult({
        mapName,
        slotName: this.#slotName(slot),
        status: cls.text,
        detail: String(reg?.message || ""),
        tone: "neutral",
        final: false,
        rank: Number.isInteger(Number(reg?.rank)) && Number(reg?.rank) > 0 ? Number(reg.rank) : null,
        roundId,
      });
      this.store.update((state) => { state.territory.stats.registers += 1; });
      await this.store.flush();
      return { ok: true };
    }
    if (res.reason && !res.reason.startsWith("限频冷却中") && !res.reason.startsWith("本分钟写请求已达上限")) {
      // 窗口关闭 = 缓存的 roundId 已过期 → 单格退避 + 全局 10s 停火 + 强制作废旧详情
      if (/本轮未开放|报名已截止|已结束|未开放/.test(String(res.reason || ""))) {
        const nextAt = Number(slot.contest.opensAt) || 0;
        const wait = nextAt > this.nowMs() ? Math.min(nextAt - this.nowMs() + 1000, 60000) : 60000;
        this.#blockSlot(slot, wait);
        this.windowClosedPauseUntil = this.nowMs() + 10000;
        this.writeBudget.refund(1);
        this.state.lastFetchAt[String(slug)] = 0;
        this.lastDetail.delete(String(slug));
        this.logger.warn("territory", `${this.#slotName(slot)} 报名窗口已关闭（旧轮次），退避 ${Math.round(wait / 1000)}s，本拍停止报名`);
        this.#recordResult({
          mapName,
          slotName: this.#slotName(slot),
          status: "报名窗口已关闭",
          detail: String(res.reason || ""),
          tone: "warning",
          final: true,
          roundId,
        });
        return { ok: false, windowClosed: true };
      }
      // 体力不足 → 补体力 → 重试一次
      const shortage = this.#staminaShortage(res.reason);
      if (shortage) {
        const need = shortage.needed || 20;
        this.logger.warn("territory", `${this.#slotName(slot)} 体力不足（需 ${need}），尝试补充体力…`);
        const refilled = await this.#refillStamina(need);
        if (refilled.ok) {
          this.logger.info("territory", `${this.#slotName(slot)} 补体力完成（${refilled.stamina}/${need}，接口），本拍重试报名`);
          const retry = await this.#apiWrite("/qpet/territory/register", body, `报名 ${this.#slotName(slot)}`);
          if (retry.ok) {
            const rb = retry.data || {};
            const ri = rb.data || rb;
            const rreg = ri.registration || ri;
            this.#markPendingRound(attempt);
            const rcls = this.#classifyRegistration(rreg?.status ? rreg : { status: "registered" });
            this.logger.info("territory", `${this.#slotName(slot)} 补体力后报名成功（${rcls.text}）`);
            this.#recordResult({
              mapName,
              slotName: this.#slotName(slot),
              status: rcls.text,
              detail: String(rreg?.message || ""),
              tone: "neutral",
              final: false,
              rank: Number.isInteger(Number(rreg?.rank)) && Number(rreg?.rank) > 0 ? Number(rreg.rank) : null,
              roundId,
            });
            this.store.update((state) => { state.territory.stats.registers += 1; });
            await this.store.flush();
            return { ok: true };
          }
          this.logger.warn("territory", `${this.#slotName(slot)} 补体力后报名仍失败：${retry.reason || "未知原因"}`);
          this.#recordResult({ mapName, slotName: this.#slotName(slot), status: "报名失败", detail: String(retry.reason || ""), tone: "warning", final: true, roundId });
          return { ok: false };
        }
        this.logger.warn("territory", `${this.#slotName(slot)} 接口补给未成功：${refilled.reason || "未知原因"}`);
      }
      this.logger.warn("territory", `${this.#slotName(slot)} 报名失败：${res.reason || "未知原因"}`);
      this.#recordResult({ mapName, slotName: this.#slotName(slot), status: "报名失败", detail: String(res.reason || ""), tone: "warning", final: true, roundId });
      return { ok: false };
    }
    this.logger.debug("territory", `register 未发出 ${this.#slotName(slot)}：${res.reason || "未知原因"}`);
    return { ok: false, skipped: true };
  }

  #markPendingRound(attempt) {
    this.store.update((state) => {
      state.territory.pendingRounds[attempt.roundId] = {
        roundId: attempt.roundId,
        slotId: attempt.slotId,
        slotName: attempt.slotName,
        mapName: attempt.mapName,
        mapId: attempt.mapId,
        at: attempt.at,
      };
    });
  }

  async #attack(slot, detail, mapName, slug) {
    const body = { mapId: detail.id || slug, slotId: this.#slotId(slot) };
    const res = await this.#apiWrite("/qpet/territory/prepare", body, `攻打 ${this.#slotName(slot)}`);
    if (!res.ok) {
      if (res.reason && !res.reason.startsWith("限频冷却中") && !res.reason.startsWith("本分钟写请求已达上限")) {
        this.logger.warn("territory", `${this.#slotName(slot)} 攻打失败：${res.reason || "未知原因"}`);
        this.#recordResult({
          mapName,
          slotName: this.#slotName(slot),
          status: "攻打失败",
          detail: String(res.reason || ""),
          tone: "warning",
          final: true,
        });
      }
      return { ok: false, skipped: !res.reason || res.reason.startsWith("限频冷却中") || res.reason.startsWith("本分钟写请求已达上限") };
    }
    const pBody = res.data || {};
    const pInner = pBody.data || pBody;
    const battleToken = pInner.battleToken || pInner.battle_token || pInner.token;
    if (pInner.isEmpty === true) {
      this.store.update((state) => {
        state.territory.stats.attacks += 1;
        state.territory.attackedSlots.push(this.#slotName(slot));
        state.territory.attackedSlots.push(`slot:${this.#slotId(slot)}`);
      });
      this.logger.info("territory", `${this.#slotName(slot)} 空地占领成功（prepare.isEmpty）`);
      this.#recordResult({
        mapName,
        slotName: this.#slotName(slot),
        status: "成功占领空地，不消耗攻击次数",
        tone: "success",
        final: true,
      });
      await this.store.flush();
      return { ok: true };
    }
    if (!battleToken) {
      this.store.update((state) => {
        state.territory.stats.attacks += 1;
        state.territory.attackedSlots.push(this.#slotName(slot));
        state.territory.attackedSlots.push(`slot:${this.#slotId(slot)}`);
      });
      this.logger.info("territory", `${this.#slotName(slot)} 已提交攻打（无战斗令牌）`);
      this.#recordResult({ mapName, slotName: this.#slotName(slot), status: "已提交攻打（无战斗令牌）", tone: "neutral", final: true });
      await this.store.flush();
      return { ok: true };
    }
    const settled = await this.#apiWrite("/qpet/territory/settle", { battleToken }, `结算 ${this.#slotName(slot)}`);
    if (!settled.ok) {
      this.logger.warn("territory", `${this.#slotName(slot)} 结算失败：${settled.reason || "未知原因"}`);
      this.#recordResult({
        mapName,
        slotName: this.#slotName(slot),
        status: "结算失败",
        detail: String(settled.reason || ""),
        tone: "warning",
        final: true,
      });
      return { ok: false };
    }
    const sBody = settled.data || {};
    const sInner = sBody.data || sBody;
    const classification = this.#classifyBattle(sInner);
    this.store.update((state) => {
      state.territory.stats.attacks += 1;
      state.territory.stats.settles += 1;
      if (classification.consumed) {
        state.territory.attackedSlots.push(this.#slotName(slot));
        state.territory.attackedSlots.push(`slot:${this.#slotId(slot)}`);
      }
    });
    this.logger.info("territory", `${this.#slotName(slot)} 攻打完成（${classification.text}）`);
    this.#recordResult({
      mapName,
      slotName: this.#slotName(slot),
      status: classification.text,
      detail: classification.detail || "",
      tone: classification.tone,
      final: true,
    });
    await this.store.flush();
    return { ok: true };
  }

  #classifyBattle(payload) {
    const data = payload?.data ?? payload;
    const inner = data?.data ?? data;
    const result = String(inner?.result || "").toLowerCase();
    const message = String(inner?.message || "");
    if (result === "win") return { consumed: true, occupied: true, text: "占领成功", tone: "success", detail: message };
    if (result === "lose") return { consumed: true, occupied: false, text: "挑战失败", tone: "warning", detail: message };
    if (result === "occupy") return { consumed: false, occupied: true, text: "占领空地", tone: "success", detail: message };
    return { consumed: false, occupied: false, text: message || `结果 ${result || "空"}`, tone: "neutral", detail: "" };
  }

  /** 报名结果的文字/色调（对齐原版 classifyRegistration） */
  #classifyRegistration(registration = {}, fallbackStatus = "") {
    const status = String(registration?.status || fallbackStatus || "").toLowerCase();
    const table = {
      registered: { text: "报名成功，截止后抽签", tone: "neutral", consumed: false },
      registering: { text: "抽签中", tone: "neutral", consumed: false },
      not_selected: { text: "未进入前十，无消耗", tone: "neutral", consumed: false },
      not_fought: { text: "前序已占领，未出战，无消耗", tone: "neutral", consumed: false },
      cancelled: { text: "本轮取消，无消耗", tone: "neutral", consumed: false },
      skipped: { text: "资格失效，未出战", tone: "neutral", consumed: false },
      win_void: { text: "地盘变化，无消耗", tone: "neutral", consumed: false },
      win: { text: "挑战成功", tone: "success", consumed: true },
      lose: { text: "挑战失败，消耗1次攻击", tone: "warning", consumed: true },
      occupy: { text: "成功占领空地，不消耗攻击次数", tone: "success", consumed: false },
    };
    return table[status] || { text: `状态 ${status || "空"}`, tone: "neutral", consumed: false };
  }

  /** 记录最近战报（按 区域+格子 覆盖，保留 3 天、最多 200 条），供面板地盘页展示 */
  #recordResult({ mapName = "", slotName = "", status = "", detail = "", tone = "neutral", final = false, rank = null, roundId = "" } = {}) {
    const map = String(mapName || "");
    const slot = String(slotName || "");
    const at = Date.now();
    this.store.update((state) => {
      const list = Array.isArray(state.territory.results) ? state.territory.results.filter((item) => item && item.key) : [];
      const key = `${map}|${slot}`;
      const prev = list.find((item) => item.key === key);
      const steps = Array.isArray(prev?.steps) ? prev.steps.slice(-23) : [];
      const statusText = String(status || prev?.status || "");
      steps.push({ at, status: statusText, detail: String(detail || ""), rank: Number.isInteger(rank) ? rank : null });
      const entry = {
        key,
        mapName: map,
        slotName: slot,
        at,
        status: statusText,
        detail: String(detail || ""),
        tone: ["success", "warning", "neutral"].includes(tone) ? tone : "neutral",
        final: Boolean(final),
        rank: Number.isInteger(rank) ? rank : (Number.isInteger(prev?.rank) ? prev.rank : null),
        roundId: String(roundId || prev?.roundId || ""),
        steps,
      };
      const next = list.filter((item) => item.key !== key);
      next.push(entry);
      const cutoff = at - 3 * 24 * 3600 * 1000;
      state.territory.results = next
        .filter((item) => Number(item.at) >= cutoff)
        .sort((a, b) => Number(b.at) - Number(a.at))
        .slice(0, 200);
    });
  }

  async #resolvePendingRounds() {
    const now = this.nowMs();
    if (!Object.keys(this.state.pendingRounds || {}).length) return;
    if (this.#cooldownLeft() > 0) return;
    if (now < Number(this.state.nextResultPollAt || 0)) return;
    this.state.nextResultPollAt = now + 5000;
    const entries = Object.entries(this.state.pendingRounds || {}).slice(0, 4);
    for (const [roundId, info] of entries) {
      if (Date.now() - Number(info.at || 0) < 3000) continue;
      try {
        const payload = await this.#paced(() => this.api.get(`/qpet/territory/round/${encodeURIComponent(roundId)}`, {}, {
          retries: 1,
          label: `轮次 ${roundId.slice(0, 8)}`,
        }));
        const data = payload?.data ?? payload;
        const status = String(data?.status || "");
        if (status === "registering") continue;
        const registration = data?.registration || {};
        const classification = this.#classifyRegistration(registration, status);
        const rankNumber = Number(registration.rank);
        const rank = Number.isInteger(rankNumber) ? rankNumber : null;
        this.logger.info("territory", `抽签结果 ${info.mapName || ""} ${info.slotName || ""}：${classification.text}${rank ? ` 第${rank}名` : ""}`);
        this.store.update((state) => {
          delete state.territory.pendingRounds[roundId];
          if (classification.consumed) {
            state.territory.attackedSlots.push(info.slotName || `slot:${info.slotId}`);
            state.territory.attackedSlots.push(`slot:${info.slotId}`);
          }
        });
        this.#recordResult({
          mapName: info.mapName || info.mapId || "",
          slotName: info.slotName || "",
          status: classification.text,
          detail: String(registration.message || ""),
          tone: classification.tone,
          final: true,
          rank,
          roundId,
        });
        await this.store.flush();
      } catch (error) {
        if (isRateLimitError(error)) this.#noteRateLimit(errorMessage(error));
        else this.logger.warn("territory", `查询轮次结果失败 ${roundId.slice(0, 8)}: ${errorMessage(error)}`);
      }
    }
  }

  getStatus() {
    return {
      summary: this.lastSummary,
      error: this.lastError,
      clockOffsetMs: this.state.clockOffsetMs,
      pendingRounds: Object.keys(this.state.pendingRounds || {}).length,
      attackedSlots: (this.state.attackedSlots || []).length,
      stats: this.state.stats,
    };
  }
}
