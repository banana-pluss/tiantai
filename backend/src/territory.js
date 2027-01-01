import { appendReport, observeLand, rememberOpponents, describeOpponents } from "./territory-history.js";
import { randomUUID } from "node:crypto";
import { Pacer, pacerFor, reserveWrites } from "./pacer.js";
import { refilling } from "./dungeon-stamina.js";
import {
  collectCandidates, contributionOk, eligibleSlot, filterByWinRate, isLotterySlot, isOwnedSlot, normalizeDuelMinRate, occupantId, orderByWinRate,
} from "./duel-preheat.js";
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

function personalRows(payload) {
  const body = payload?.data ?? payload;
  const data = body?.data ?? body;
  const rows = Array.isArray(data) ? data : [data?.mine, data?.list].find(Array.isArray);
  if ([payload, body, data].some(part => part?.error || part?.success === false || part?.ok === false)) return null;
  return rows ?? null;
}

// The dashboard only needs labels and rates from the personal list, never the raw game response.
function personalHoldings(rows, maps, checkedAt) {
  if (!rows) return null;
  const label = (...values) => values.find(v => typeof v === "string" && v.trim())?.trim().slice(0, 80) || "";
  const plots = [];
  for (const row of rows) {
    const id = row?.mapId ?? row?.map_id ?? row?.map?.id;
    const raw = label(row?.mapName, row?.map_name, row?.map?.name, row?.map);
    const map = id == null ? null : maps.find(m => String(m?.id ?? m?.mapId ?? m?.slug) === String(id));
    const known = ALL_MAPS.find(m => [id, raw, map?.slug, row?.map?.slug].includes(m.slug));
    const mapName = known?.name || label(raw, map?.name, map?.mapName);
    const slotId = row?.slotId ?? row?.slot_id ?? row?.slot?.id;
    const slotName = label(row?.slotName, row?.slot_name, row?.slot?.name, row?.name) ||
      (/^\d{1,12}$/.test(String(slotId)) ? `地块 #${slotId}` : "");
    if (!mapName && !slotName) return null;
    const rate = row.coinsPerHour ?? row.coins_per_hour ?? row.contributionPerHour ??
      row.contribution_per_hour ?? row.slot?.coinsPerHour ?? row.slot?.contributionPerHour;
    const perHour = (typeof rate === "number" || typeof rate === "string") &&
      /^\d+(\.\d+)?$/.test(String(rate)) && Number.isFinite(+rate) ? +rate : null;
    plots.push({ mapName, slotName, perHour });
  }
  return { checkedAt, plots };
}

const roundOutcomes = new Set(["not_selected", "not_fought", "cancelled", "skipped", "win_void", "win", "lose", "occupy"]);
const supplyLeadMs = 30_000;
const registrationStamina = 25;
const rejected = value => value?.success === false || value?.ok === false || !!value?.error;
function remainingCount(payload) {
  const raw = findByKeys(payload, ["attacksRemaining", "attacks_remaining", "attacksLeft"]);
  const count = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

export class TerritoryRunner {
  constructor({ api, store, config, logger, pacer = null, notifier = null }) {
    this.api = api;
    this.store = store;
    this.logger = logger;
    this.notifier = notifier;
    this.skips = null;
    this.missedRead = true;
    this.occupationUntil = 0;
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
      smartOrder: false,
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
    this.cfg.duelMinRate = normalizeDuelMinRate(this.cfg.duelMinRate);
    this.writeBudget = new Pacer({ maxWritesPerMinute: this.cfg.maxWritesPerMinute });
    this.roundPolls = new Map();
    this.attacking = false;
    this.pacerSource = pacer || new Pacer({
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
    this.detailVersions = new WeakMap();
    this.windowClosedPauseUntil = 0;
    this.lastWriteAt = 0;
    this.staminaCache = { value: 0, at: 0 };
    this.staminaUseAt = 0;
    this.supplyAttempts = 0;
    this.registrationNeeds = new Map();
    this.nextSupplyCheckAt = 0;
    this.quietLoggedDate = "";
    this.lastQuietLogAt = 0;
    this.duel = null;
    this.duelAccountId = "";
    this.lastOverview = null;
    this.holdings = null;
  }

  get pacer() { return pacerFor(this.pacerSource, this); }

  /** Attach the optional win-rate service (orders ready candidates only; disabled = no-op). */
  setDuel(duel, accountId = "") {
    this.duel = duel || null;
    this.duelAccountId = String(accountId || "");
  }

  canRefreshDuelSelf() {
    return this.#isOpenWindow() && !this.#cooldownLeft() && !this.state.pendingAttack;
  }

  /** Shape exposed for the preheat service: same gates as #pickCandidates, no side effects. */
  duelTargets({ accountId = this.duelAccountId, now = this.nowMs() } = {}) {
    if (!this.cfg.enabled || !this.cfg.autoRegister || !this.#isOpenWindow(now) || this.#zeroAttackQuiet()) return [];
    if (!this.lastOverview || this.#cooldownLeft() > 0 || this.state.pendingAttack) return [];
    if (this.lastOverview.day && this.lastOverview.day !== chinaDateKey(now)) return [];
    const { mineList: mine = [], attacksRemaining, userId } = this.lastOverview;
    if ((mine.length || this.lastOverview.mineUnknown || now < this.occupationUntil) && this.cfg.skipAttackWhenHasTerritory !== false) return [];
    if (!(attacksRemaining > 0)) return [];
    const ownKeys = new Set(mine.map((m) => `${m.mapId ?? m.map_id}|${m.slotId ?? m.slot_id}`));
    const result = [];
    const version = this.duel?.selfVersion?.(accountId);
    for (const map of this.#configuredMaps()) {
      const slug = this.#resolveSlug(map, this.lastOverview.maps || []);
      const detail = this.lastDetail.get(slug);
      // Only a new map observation can nominate targets after a loadout change.
      if (!detail || (this.detailVersions.has(detail) && this.detailVersions.get(detail) !== version)) continue;
      const list = collectCandidates({
        detail: { ...detail, id: detail.id ?? detail.mapId ?? slug }, userId: this.cfg.userId ?? userId,
        now, cfg: this.cfg, attacked: this.state.attackedSlots || [], ownKeys,
      });
      for (const item of list) {
        if (!this.#slotBlocked({ id: item.slotId, name: item.name })) result.push({ accountId, ...item });
      }
    }
    return result;
  }

  // Keep the last observed labels when ownership changes. Never store the raw occupier.
  #rememberOpponents() {
    const labels = new Map();
    for (const map of this.#configuredMaps()) {
      const slug = this.#resolveSlug(map, this.lastOverview.maps || []);
      const slots = this.lastDetail.get(slug)?.slots;
      if (!Array.isArray(slots)) continue;
      for (const slot of slots) {
        const id = occupantId(slot);
        if (id == null) continue;
        const key = String(id);
        const label = labels.get(key) || { nickname: "", locations: [] };
        label.nickname ||= this.#ownerName(slot);
        const location = [map.name || slug, this.#slotName(slot).slice(0, 80)].filter(Boolean).join(" · ");
        if (location && !label.locations.includes(location)) label.locations.push(location);
        labels.set(key, label);
      }
    }
    rememberOpponents(this.store, this.detailDay, labels);
  }

  describeOpponents(rows) {
    return describeOpponents(rows, this.state.opponentHistory, chinaDateKey(this.nowMs()));
  }

  // Read each opponent's daily rate once, after all ordinary eligibility gates.
  #attackQueue(groups) {
    const { duel, duelAccountId: accountId } = this;
    if (!accountId || !(duel?.enabledFor?.(accountId) ?? duel?.enabled)) return groups.flat();
    const rates = new Map();
    const rateOf = ({ slot }) => {
      const id = occupantId(slot);
      if (id == null) return null;
      if (!rates.has(id)) rates.set(id, duel.rate(accountId, String(id)));
      return rates.get(id);
    };
    const eligible = groups.map(group => filterByWinRate(group, this.cfg, rateOf));
    if (this.cfg.duelFilterEnabled) {
      for (let i=0; i<groups.length; i++) {
        const missing = groups[i].filter(item=>!Number.isFinite(rateOf(item))).length;
        this.skips.missing += missing;
        this.skips.rate += groups[i].length - eligible[i].length - missing;
      }
    }
    if (!this.cfg.smartOrder) return eligible.flatMap(group => orderByWinRate(group, rateOf));
    // Compare only maps fetched together. Missing yield follows complete scores,
    // then unknown rates. Stable ties retain the original inspection order.
    return eligible.flat().map(item => {
      const { slot } = item;
      const rate = rateOf(item);
      const hourly = Number(slot.coinsPerHour ?? slot.contributionPerHour ?? slot.contribution_per_hour ?? NaN);
      const known = Number.isFinite(rate);
      const complete = known && Number.isFinite(hourly) && hourly >= 0;
      return { item, tier: complete ? 2 : known ? 1 : 0, score: complete ? rate * hourly : known ? rate : 0 };
    }).sort((a,b) => b.tier - a.tier || b.score - a.score).map(entry => entry.item);
  }

  get state() { return this.store.get("territory"); }

  getControl() {
    const selected = new Set(this.#configuredMaps().map((item) => String(item.slug || item.name)));
    return {
      attackReview: this.attacking ? null : this.state.pendingAttack ?? null,
      maps: ALL_MAPS.map((item) => ({ ...item, selected: selected.has(item.slug) })),
      autoRegister: this.cfg.autoRegister !== false,
      skipAttackWhenHasTerritory: this.cfg.skipAttackWhenHasTerritory !== false,
      contributionFilterEnabled: this.cfg.contributionFilterEnabled !== false,
      contributionMin: Number(this.cfg.contributionMin ?? 90),
      smartOrder: this.cfg.smartOrder === true,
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
      "contributionMin", "smartOrder", "duelFilterEnabled", "duelMinRate", "restEnabled", "openHourStart", "openHourEnd",
      "writeGapMs", "readGapMs", "detailTtlMs", "maxWritesPerMinute", "supplyEnabled", "supplyMaxAttempts",
    ];
    for (const key of keys) {
      if (partial[key] !== undefined && partial[key] !== null) this.cfg[key] = partial[key];
    }
    this.cfg.duelMinRate = normalizeDuelMinRate(this.cfg.duelMinRate);
    if (Number.isFinite(Number(this.cfg.maxWritesPerMinute))) {
      this.writeBudget.maxWritesPerMinute = Math.max(1, Number(this.cfg.maxWritesPerMinute));
    }
  }

  async acknowledgeAttack(id) {
    const pending = this.state.pendingAttack;
    if (!id || !pending || pending.id !== id || this.attacking) throw Error("待核对的攻打记录已变化，请刷新");
    this.attacking = true;
    try {
      const previous = this.state.results;
      this.#recordResult({ ...pending, status:"已人工核对", tone:"neutral", final:true });
      this.store.update(state => { delete state.territory.pendingAttack; });
      this.#invalidateOverview();
      this.lastDetail.clear();
      try { await this.store.flush(); }
      catch (error) {
        this.store.update(state => {
          state.territory.pendingAttack = pending;
          state.territory.results = previous;
        });
        throw error;
      }
    } finally { this.attacking = false; }
  }

  #invalidateOverview() {
    this.endpointCache.maps.ok = this.endpointCache.my.ok = false;
    this.lastOverview = null;
  }

  #canBegin(slug) {
    const now = this.nowMs(), overview = this.lastOverview;
    return this.cfg.enabled && this.cfg.autoRegister && this.#isOpenWindow(now) &&
      overview?.day === chinaDateKey(now) && overview.attacksRemaining > 0 &&
      overview.duelVersion === this.duel?.selfVersion?.(this.duelAccountId) &&
      (this.cfg.skipAttackWhenHasTerritory === false || (!overview.mineUnknown && !overview.mineList.length && now >= this.occupationUntil)) &&
      this.#configuredMaps().some(map => this.#resolveSlug(map, overview.maps) === slug);
  }

  nowMs() { return this.api.nowMs(); }

  async runOnce(reason = "定时巡检") {
    if (!this.cfg.enabled || this.attacking) return this.cfg.scanIntervalMs;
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
      if (this.state.pendingAttack) {
        await this.#resolvePendingRounds();
        this.lastSummary = "攻打结果待核对，暂停新的报名与攻打";
        return Math.max(5000, this.cfg.scanIntervalMs);
      }
      const quiet = this.#zeroAttackQuiet();
      if (quiet) {
        this.lastSummary = `今日次数已用完：已休眠，次日 ${quiet.hour}:00 恢复`;
        this.#logQuiet(quiet.hour);
        // 零次休眠期间只查待结算轮次，避免排在第一批之后的轮次整天无人处理。
        await this.#resolvePendingRounds();
        return Math.min(60_000, Math.max(1000, quiet.resumeAt - Date.now()));
      }
      if (this.quietLoggedDate && this.quietLoggedDate !== chinaDateKey(this.nowMs())) {
        this.quietLoggedDate = "";
        this.logger.info("territory", "零次休眠结束：恢复地盘巡检");
      }
      await this.#resolvePendingRounds();
      const overview = await this.#fetchOverview();
      const backoffNow = this.#cooldownLeft();
      if (backoffNow > 0) {
        this.lastSummary = `限频冷却中：${Math.ceil(backoffNow / 1000)}s 后继续`;
        return Math.max(1000, backoffNow);
      }
      if (!overview.ok) {
        this.#invalidateOverview();
        this.lastSummary = "总览读取失败，下拍重试";
        return Math.max(1000, this.cfg.scanIntervalMs - (Date.now() - started));
      }
      const today = chinaDateKey(this.nowMs());
      if (this.detailDay !== today) {
        this.detailDay = today;
        this.lastDetail.clear();
        this.registrationNeeds.clear();
        this.nextSupplyCheckAt = 0;
      }
      this.lastOverview = { day: today, mineList: [...overview.mine], mineUnknown: !this.holdings,
        attacksRemaining: overview.attacksRemaining, maps: overview.maps };
      if (Number.isFinite(overview.attacksRemaining) &&
          (this.state.attacksRemaining !== overview.attacksRemaining || this.state.attacksRemainingDate !== today)) {
        this.store.update((state) => {
          state.territory.attacksRemaining = overview.attacksRemaining;
          state.territory.attacksRemainingDate = today;
        });
      }
      if (!this.holdings && this.cfg.skipAttackWhenHasTerritory !== false) {
        this.lastSummary = "个人地盘信息未确认，暂停报名与攻打";
        return Math.max(1000, this.cfg.scanIntervalMs);
      }
      if (!Number.isFinite(overview.attacksRemaining)) {
        this.lastSummary = "可用次数未确认，暂停报名与攻打";
        return Math.max(1000, this.cfg.scanIntervalMs);
      }
      const own = (overview.mine || [])[0] || null;
      if (own && this.cfg.skipAttackWhenHasTerritory !== false) {
        const plot = this.holdings?.plots[0] || own;
        this.lastSummary = "已有地盘：" + [plot.mapName || plot.map_name, plot.slotName || plot.slot_name].filter(Boolean).join(" - ");
        if (this.state.errorStreak) this.store.update((state) => { state.territory.errorStreak = 0; });
        this.lastError = "";
        return Math.max(1000, this.cfg.scanIntervalMs - (Date.now() - started));
      }
      if (this.cfg.skipAttackWhenHasTerritory !== false && this.nowMs() < this.occupationUntil) {
        this.lastSummary = "刚刚占领地盘，等待个人地盘列表同步，暂停报名与攻打";
        return Math.max(1000, this.cfg.scanIntervalMs);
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
      if (detailResults.length && this.duel) this.#rememberOpponents();
      const backoffAfterDetails = this.#cooldownLeft();
      if (backoffAfterDetails > 0) {
        this.lastSummary = `限频冷却中：${Math.ceil(backoffAfterDetails / 1000)}s 后继续`;
        return Math.max(1000, backoffAfterDetails);
      }
      // A fresh map may already show ownership while the personal list still lags.
      if (this.cfg.skipAttackWhenHasTerritory !== false &&
          detailResults.some(({detail}) => Array.isArray(detail?.slots) && detail.slots.some(isOwnedSlot))) {
        this.#noteOccupation();
        this.lastSummary = "地图显示已有地盘，等待个人地盘列表同步，暂停报名与攻打";
        return Math.max(1000, this.cfg.scanIntervalMs);
      }
      let registered = 0;
      let candidates = 0;
      const groups = [];
      let checked = 0;
      let writes = 0;
      this.supplyAttempts = 0;

      if (detailResults.length) this.skips = {at:Date.now(),contribution:0,rate:0,missing:0,stamina:0,cooldown:0,budget:0,expired:0};
      for (const { map, slug, detail } of detailResults) {
        if (!detail) continue;
        const slots = Array.isArray(detail.slots) ? detail.slots : [];
        if (!Array.isArray(detail.slots)) continue;
        checked += 1;
        const picked = this.#pickCandidates(slots, overview);
        candidates += picked.length;
        this.logger.debug("territory", `${map} 候选 ${picked.length}/${slots.length}`);
        if (!this.cfg.autoRegister) continue;
        groups.push(picked.map(slot => ({ slot, detail, map, slug })));
      }
      // A self refresh can invalidate the entire ranking during a write gap
      // or the final ownership read. Never submit that queue with old rates.
      if (!this.lastOverview) return Math.max(1000, this.cfg.scanIntervalMs);
      this.lastOverview.duelVersion = this.duel?.selfVersion?.(this.duelAccountId);
      const queue = this.#attackQueue(groups);
      const filtered = this.cfg.autoRegister ? candidates - queue.length : 0;
      for (const [index, { slot, detail, map, slug }] of queue.entries()) {
        if (writes >= this.cfg.maxWritesPerTick) { this.skips.budget += queue.length - index; break; }
        if (!this.#canBegin(slug)) break;
        if (this.windowClosedPauseUntil > this.nowMs()) {
          this.logger.debug("territory", `报名窗口关闭冷却中，跳过本拍剩余报名（剩 ${Math.round((this.windowClosedPauseUntil - this.nowMs()) / 1000)}s）`);
          break;
        }
        if (this.#slotBlocked(slot)) { this.skips.cooldown++; continue; }
        // Earlier writes can consume the remaining time in a lottery window.
        const now = this.nowMs();
        if (!eligibleSlot(slot, { cfg: this.cfg, now, attacked: this.state.attackedSlots || [] })) {
          if (Number(slot.contest?.closesAt) > 0 && now >= Number(slot.contest.closesAt)) {
            this.skips.expired++;
            const roundId = String(slot.contest.id);
            if (isLotterySlot(detail, slot) && !Object.hasOwn(this.state.pendingRounds, roundId)) {
              this.#missedWindow({ mapName:map, slotName:this.#slotName(slot), roundId }, "排队时报名窗口已截止");
            }
          }
          continue;
        }
        const outcome = isLotterySlot(detail, slot)
          ? await this.#register(slot, detail, map, slug)
          : await this.#attack(slot, detail, map, slug);
        if (outcome.expired) {
          this.skips.expired++;
          if (outcome.submitted) writes++;
          continue;
        }
        if (outcome.paused) {
          this.lastSummary = outcome.reason;
          this.logger.info("territory", this.lastSummary);
          return Math.max(1000, this.cfg.scanIntervalMs);
        }
        if (outcome.skipped) { this.skips.budget++; continue; }
        writes += 1;
        if (outcome.ok) registered += 1;
        if (this.state.pendingAttack) break;
        if (outcome.remaining != null) overview.attacksRemaining = outcome.remaining;
        if (outcome.occupied && this.cfg.skipAttackWhenHasTerritory !== false) break;
        if (!overview.attacksRemaining) break;
        if (outcome.windowClosed || this.#cooldownLeft() > 0 || this.windowClosedPauseUntil > this.nowMs()) break;
      }

      // Open windows always have priority over preparing a future registration.
      if (!writes && !this.state.pendingAttack) await this.#prepareRegistration(detailResults);

      // 本拍写操作结束后再结算一次待抽签轮次
      await this.#resolvePendingRounds();
      if (this.state.pendingAttack) {
        this.lastSummary = "攻打结果待核对，暂停新的报名与攻打";
        return Math.max(5000, this.cfg.scanIntervalMs);
      }
      if (this.state.errorStreak) this.store.update((state) => { state.territory.errorStreak = 0; });
      this.lastError = "";
      const backoffTail = this.#cooldownLeft();
      if (backoffTail > 0) {
        this.lastSummary = `限频冷却中：${Math.ceil(backoffTail / 1000)}s 后继续`;
        return Math.max(1000, backoffTail);
      }
      this.#resetRateLimit();
      const remain = Number.isFinite(overview.attacksRemaining) ? overview.attacksRemaining : "?";
      this.lastSummary = `巡检完成：查 ${checked} 区 · 报名/攻打 ${registered} · 候选 ${candidates}${filtered ? ` · 胜率筛选后 ${candidates - filtered}` : ""} · 写操作 ${writes} · 剩余次数 ${remain}${this.windowClosedPauseUntil > this.nowMs() ? " · 窗口关闭停火中" : ""}`;
      if (checked && this.skips.expired) this.lastSummary += " · 报名窗口已截止 " + this.skips.expired + " 个";
      if (candidates > 0 || registered > 0) this.logger.info("territory", this.lastSummary);
      else this.logger.debug("territory", this.lastSummary);
      return Math.max(1000, this.cfg.scanIntervalMs - (Date.now() - started));
    } catch (error) {
      const streak = (this.state.errorStreak || 0) + 1;
      this.store.update((state) => { state.territory.errorStreak = streak; });
      this.lastError = errorMessage(error);
      const delay = Math.min(
        this.cfg.maxErrorBackoffMs,
        Math.max(5000, 30_000 * (2 ** Math.min(Math.max(0, streak - 1), 5)), Number(error?.retryAfterMs) || 0),
      );
      this.logger.error("territory", `${reason}失败: ${this.lastError}；${formatDuration(delay)}后重试`);
      return delay;
    }
  }

  #isOpenWindow(now = this.nowMs()) {
    if (this.cfg.restEnabled === false) return true;
    const start = Number(this.cfg.openHourStart ?? 22);
    const end = Number(this.cfg.openHourEnd ?? 7);
    if (start === end) return true;
    const hour = chinaHour(now);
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

  async #request(task) {
    // A response can arrive after the account has switched exits.
    const pacer = this.pacer;
    try { return await task(); }
    catch (error) {
      if (isRateLimitError(error)) this.#noteRateLimit(error, pacer);
      throw error;
    }
  }

  async #paced(task, urgent = false) {
    const pacer = this.pacer;
    return pacer.paced(Number(this.cfg.readGapMs ?? 2000), () =>
      pacer === this.pacer ? this.#request(task) : this.#paced(task, urgent), { urgent });
  }

  /** 次数用完后只复查已报名的抽签，次日恢复巡检。 */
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

  async #readEndpoint([key, path, label, ttl], urgent = false) {
    const cached = this.endpointCache[key];
    if (ttl > 0 && cached?.ok && cached.day === chinaDateKey(this.nowMs()) && Date.now() - cached.at < ttl) return cached.value;
    try {
      const value = await this.#paced(() => this.api.get(path, {}, { retries: 1, label }), urgent);
      this.endpointCache[key] = { at: Date.now(), day: chinaDateKey(this.nowMs()), ok: value !== null, value };
      return value;
    } catch (error) {
      if (!isRateLimitError(error)) this.logger.warn("territory", `读取 ${label} 失败: ${errorMessage(error)}`);
      return null;
    }
  }

  async #fetchOverview() {
    const day = chinaDateKey(this.nowMs());
    // 与原版 fetchOverview 一致：三个接口各自 TTL（10s / 15s / 10s），不是共用一个 8s 缓存
    const specs = [
      ["maps", "/qpet/territory/maps", "territory maps", Math.max(1000, Number(this.cfg.mapsTtlMs ?? 10000))],
      ["my", "/qpet/territory/my", "territory my", Math.max(1000, Number(this.cfg.myTtlMs ?? 15000))],
      ["logs", "/qpet/territory/logs", "territory logs", Math.max(1000, Number(this.cfg.logsTtlMs ?? 10000))],
    ];
    const [mapsRes, myRes, logsRes] = await Promise.all(specs.map(spec => this.#readEndpoint(spec)));
    const maps = findByKeys(mapsRes, ["maps", "list"]) || [];
    const rows = personalRows(myRes);
    const mine = rows ?? [];
    const logs = findByKeys(logsRes, ["logs", "records"]) || [];
    if (day !== chinaDateKey(this.nowMs())) {
      // Never turn yesterday's last zero into an all-day pause after midnight.
      this.#invalidateOverview();
      return {ok:false};
    }
    let logIdFloor = 0;
    for (const row of Array.isArray(logs) ? logs : []) logIdFloor = Math.max(logIdFloor, Number(row?.id) || 0);
    const overview = {
      ok: !!mapsRes && ![mapsRes, mapsRes.data, mapsRes.data?.data].some(rejected),
      maps: Array.isArray(maps) ? maps : [],
      mine: Array.isArray(mine) ? mine : [],
      logs: Array.isArray(logs) ? logs : [],
      attacksRemaining: remainingCount(mapsRes) ?? NaN,
      logIdFloor,
    };
    this.#observePersonal(rows, overview.maps);
    if (!overview.ok || !Number.isFinite(overview.attacksRemaining)) this.endpointCache.maps.ok = false;
    return overview;
  }

  #observePersonal(rows, maps) {
    this.holdings = personalHoldings(rows, maps, this.endpointCache.my.at);
    if (this.holdings?.plots.length) this.occupationUntil = 0;
    if (!this.holdings) this.missedRead = true;
    const observation = this.holdings && {...this.holdings, keys:rows.map(row=>{
      const map=row.mapId ?? row.map_id ?? row.map?.id;
      const slot=row.slotId ?? row.slot_id ?? row.slot?.id;
      return map!=null && slot!=null ? JSON.stringify([String(map),String(slot)]) : "";
    })};
    const change = observeLand(this.state.land, observation, this.missedRead ? 0 : Math.max(60000, this.cfg.myTtlMs * 2 || 0));
    if (change) {
      this.missedRead = false;
      this.store.update(state => { state.territory.land = change.next; });
      if (change.lost.length) {
        const places = change.lost.join("、");
        this.logger.warn("territory", "巡检发现地盘丢失：" + places);
        this.#recordResult({slotName:places, status:"地盘丢失",detail:"个人地盘列表中已无该地块，时间为巡检发现时间",tone:"warning",final:true});
        void this.notifier?.landLoss?.(places);
      }
    }
    if (!this.holdings) this.endpointCache.my.ok = false;
  }

  // Battle and draw results may arrive before the personal list updates.
  #noteOccupation() {
    this.occupationUntil = this.nowMs() + Math.max(1000, Math.min(15000, Number(this.cfg.myTtlMs) || 15000));
    this.endpointCache.my.ok = false;
  }

  // Bypass the patrol cache after waiting for the write slot, including on retries.
  async #checkOwnership(slug, contest, requireEmpty = false) {
    const closesAt = Number(contest?.closesAt);
    const blocked = () => {
      if (!this.#canBegin(slug) || this.#cooldownLeft()) {
        return { ok:false, paused:true, reason:"报名与攻打条件已变化，停止本轮操作" };
      }
      // 截止时间只属于当前地块。其他候选可能仍在报名中。
      if (closesAt > 0 && this.nowMs() >= closesAt) return { ok:false, expired:true, reason:"报名窗口已截止" };
      return null;
    };
    const pause = blocked();
    if (pause) return pause;
    if (!requireEmpty && this.cfg.skipAttackWhenHasTerritory === false) return null;
    const overview = this.lastOverview;
    const payload = await this.#readEndpoint(["my", "/qpet/territory/my", "复查个人地盘", 0], !requireEmpty && closesAt > 0);
    const rows = personalRows(payload);
    if (overview !== this.lastOverview || overview.day !== chinaDateKey(this.nowMs())) {
      this.endpointCache.my.ok = false;
      return { ok:false, paused:true, reason:"巡检状态已变化，暂停报名与攻打" };
    }
    this.#observePersonal(rows, overview.maps);
    overview.mineUnknown = !this.holdings;
    overview.mineList = rows ? [...rows] : [];
    if (!this.holdings) return { ok:false, paused:true, reason:"个人地盘信息未确认，暂停报名与攻打" };
    const plot = this.holdings.plots[0];
    if (plot) return { ok:false, paused:true, reason:"已有地盘：" + [plot.mapName, plot.slotName].filter(Boolean).join(" - ") };
    return blocked();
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
    // A cached target can bring the map read forward, never authorize item use.
    return slots.some((slot) => {
      const opensAt = Number(slot?.contest?.opensAt) || 0;
      const closesAt = Number(slot?.contest?.closesAt) || 0;
      return Boolean(opensAt && closesAt && now >= opensAt - 5000 && now < closesAt + 1000) ||
        (now >= this.nextSupplyCheckAt && this.#upcomingRegistration(detail, slot, now));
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
        if (detail) {
          this.lastDetail.set(slug, detail);
          this.detailVersions.set(detail, this.duel?.selfVersion?.(this.duelAccountId));
        }
        results.push({ map: map.name || slug, slug, detail });
      } catch (error) {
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
    const name = occupier?.nickname || occupier?.name || slot?.ownerName || slot?.owner_name;
    return typeof name === "string" ? name.trim().slice(0, 80) : "";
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

  #pickCandidates(slots, overview) {
    if (overview.mine.length && this.cfg.skipAttackWhenHasTerritory !== false) return [];
    if (Number.isFinite(overview.attacksRemaining) && overview.attacksRemaining <= 0) return [];
    const gates = { cfg: this.cfg, now: this.nowMs(), attacked: this.state.attackedSlots || [] };
    const withoutContribution = { ...gates, cfg: { ...this.cfg, contributionFilterEnabled:false } };
    return slots.filter(slot => {
      if (!eligibleSlot(slot, withoutContribution)) return false;
      if (contributionOk(slot,this.cfg)) return true;
      if (this.cfg.autoRegister) this.skips.contribution++;
      return false;
    });
  }

  #noteRateLimit(error, pacer) {
    const wait = pacer.noteRateLimit(error.retryAfterMs);
    if (pacer === this.pacer) this.store.update((state) => {
      state.territory.backoffHits = Number(state.territory.backoffHits || 0) + 1;
      state.territory.backoffUntil = Date.now() + wait;
    });
    this.logger.warn("territory", `检测到限频（${errorMessage(error)}），同出口冷却 ${formatDuration(wait)}`);
  }

  #resetRateLimit() {
    const pacer = this.pacer;
    if (pacer.leftMs() > 0) return;
    pacer.resetRateLimit();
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

  #reserveBudget(count) {
    const account = reserveWrites(this.writeBudget, count);
    if (!account) return null;
    let pacer = this.pacer, shared = reserveWrites(pacer, count);
    if (!shared) {
      account.release();
      return null;
    }
    return {
      take: () => {
        // If the route changed between prepare and settle, reserve the
        // outstanding writes on the new exit before spending any of them.
        const current = this.pacer;
        if (current !== pacer) {
          const replacement = reserveWrites(current, count);
          if (!replacement) return false;
          shared.release();
          shared = replacement;
          pacer = current;
        }
        account.take();
        shared.take();
        count--;
        return true;
      },
      release() { account.release(); shared.release(); },
    };
  }

  /** 写请求统一通道：预算 + 冷却 + 写间隔（对齐原版 apiWrite） */
  async #apiWrite(path, body, label, slug, reserved, contest) {
    const wait = Math.max(0, this.lastWriteAt + Math.max(0, Number(this.cfg.writeGapMs ?? 2000)) - Date.now());
    if (wait > 0) await sleep(wait);
    // A submitted battle must still be settled after the user pauses patrol.
    if (path !== "/qpet/territory/settle") {
      if (!reserved && (!this.writeBudget.canWrite() || !this.pacer.canWrite())) {
        return { ok:false, skipped:true, reason:"本分钟写请求已达上限" };
      }
      const pause = await this.#checkOwnership(slug, contest);
      if (pause) return pause;
    }
    if (this.#cooldownLeft() > 0) {
      return { ok: false, reason: `限频冷却中 ${Math.ceil(this.#cooldownLeft() / 1000)}s` };
    }
    if (reserved) {
      if (!reserved.take()) return { ok:false, skipped:true, reason:"切换后的出口写入额度不足" };
    } else {
      if (!this.writeBudget.canWrite() || !this.pacer.canWrite()) {
        return { ok: false, reason: `本分钟写请求已达上限（${this.cfg.maxWritesPerMinute}）` };
      }
      this.writeBudget.takeWrite();
      this.pacer.takeWrite();
    }
    this.lastWriteAt = Date.now();
    try {
      const data = await this.#request(() => this.api.request("POST", path, { body, timeoutMs: this.cfg.requestTimeoutMs, label }));
      return { ok: true, data };
    } catch (error) {
      const msg = errorMessage(error);
      return { ok: false, reason: msg, error };
    }
  }

  /** 读当前体力：2 秒缓存（对齐原版 driverReadStamina） */
  async #readStamina(force = false) {
    const now = Date.now();
    if (!force && this.staminaCache.value && now - this.staminaCache.at < 2000) {
      return { value: Number(this.staminaCache.value), max: 300 };
    }
    const res = await this.#request(() => this.api.get("/qpet/character", {}, { retries: 1, label: "读取角色" }));
    const body = res?.data ?? res;
    const ch = body?.data !== undefined ? body.data : body;
    const value = Number(ch?.stamina);
    const max = Math.min(300, Number(ch?.max_stamina ?? ch?.maxStamina ?? 300));
    if (ch?.stamina == null || ch.stamina === "" || !Number.isSafeInteger(value) || value < 0 ||
        !Number.isSafeInteger(max) || max <= 0) throw Error("未确认体力或上限");
    this.staminaCache = { value, at: now };
    return { value, max };
  }

  /** 读补给库存；失败返回 null（对齐原版 driverFetchSupply） */
  async #fetchSupply() {
    const res = await this.#request(() => this.api.get("/qpet/stamina-supply", {}, { retries: 1, label: "读取补给" }));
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
      const stock = Number(raw.quantity), remaining = Number(raw.dailyRemaining ?? stock);
      if (!Number.isSafeInteger(stock) || stock <= 0 || !Number.isSafeInteger(remaining) || remaining <= 0) return null;
      if (raw.restore != null && Number(raw.restore) !== def.restore) return null;
      return { ...def, quantity: Math.min(stock, remaining) };
    }).filter(Boolean).sort((a, b) => a.restore - b.restore);
  }

  // One request per item type. Plan the entire refill before spending anything.
  #planSupply(list, stamina, target, max) {
    const attempts = Math.floor(this.cfg.supplyMaxAttempts) - this.supplyAttempts;
    if (!(attempts > 0)) return null;
    const plans = new Map([[stamina, []]]);
    for (const item of list) {
      for (const [at, rows] of [...plans]) {
        if (rows.length >= attempts || at >= target) continue;
        for (let n = 1; n <= item.quantity && at + n * item.restore <= max; n++) {
          const total = at + n * item.restore;
          const previous = plans.get(total);
          if (!previous || rows.length + 1 <= previous.length)
            plans.set(total, [...rows, { itemId: item.itemId, quantity: n }]);
          if (total >= target) break;
        }
      }
    }
    const best = [...plans.keys()].filter(total => total >= target).sort((a,b) => a-b)[0];
    return plans.get(best) ?? null;
  }

  #upcomingRegistration(detail, slot, now) {
    const opensAt = Number(slot?.contest?.opensAt);
    if (!(opensAt > now && opensAt <= now + supplyLeadMs) || !isLotterySlot(detail, slot) ||
        !(Number(slot.contest.closesAt) > opensAt) || !this.cfg.autoRegister || !this.cfg.supplyEnabled ||
        !this.cfg.duelFilterEnabled || !this.duelAccountId ||
        !(this.duel?.enabledFor?.(this.duelAccountId) ?? this.duel?.enabled)) return false;
    const enemy = occupantId(slot);
    if (!enemy || enemy === Number(this.cfg.userId) || this.#slotBlocked(slot) ||
        Object.hasOwn(this.state.pendingRounds, slot.contest.id) ||
        !eligibleSlot(slot, { cfg:this.cfg, now, attacked:this.state.attackedSlots || [], preheat:true })) return false;
    return filterByWinRate([slot], this.cfg, () => this.duel.rate(this.duelAccountId, String(enemy))).length > 0;
  }

  async #prepareRegistration(details) {
    const now = this.nowMs();
    if (!details.length || !this.cfg.duelFilterEnabled || !this.cfg.supplyEnabled ||
        now < this.nextSupplyCheckAt || now < this.windowClosedPauseUntil ||
        now < this.occupationUntil || this.#cooldownLeft() || !this.holdings || this.holdings.plots.length ||
        details.some(({detail}) => detail?.slots?.some(isOwnedSlot))) return;
    let first;
    for (const { detail, slug } of details) {
      if (!detail || !this.#canBegin(slug) || this.detailVersions.get(detail) !== this.lastOverview.duelVersion) continue;
      for (const slot of detail.slots) {
        if (!this.#upcomingRegistration(detail, slot, now)) continue;
        const opensAt = Number(slot.contest.opensAt);
        if (!first || opensAt < first.opensAt) first = { detail, slug, slot, opensAt };
      }
    }
    if (!first) return;
    const { detail, slug, slot, opensAt } = first;
    // One account-level check covers all overlapping plots. Do not keep
    // spending items if inventory use succeeds but its acknowledgement is lost.
    this.nextSupplyCheckAt = opensAt;
    const valid = () => this.lastDetail.get(slug) === detail && !this.state.pendingAttack &&
      this.#canBegin(slug) && this.#upcomingRegistration(detail, slot, this.nowMs());
    const result = await this.#refillStamina(registrationStamina, slug, null, slot.contest, valid);
    const name = this.#slotName(slot);
    if (result.ok) {
      if (this.registrationNeeds.get(slug)?.needed <= result.after) this.registrationNeeds.delete(slug);
      const change = result.before === result.after ? `体力充足（${result.after}）` : `已补充体力 ${result.before} → ${result.after}`;
      this.logger.info("territory", `${name} 报名前检查：${change}，等待开窗`);
    } else {
      this.logger.warn("territory", `${name} 报名前未完成补给：${result.reason}`);
    }
  }

  /** 提前补给只核对体力，开窗后的提交仍走正常巡检和报名流程。 */
  async #refillStamina(target, slug, retry, contest, valid = null) {
    if (!this.#canBegin(slug) || this.cfg.supplyEnabled === false) return { ok: false, reason: "已暂停报名或补充体力" };
    if (refilling.has(this.api)) return { ok:false, reason:"正在补充体力" };
    refilling.add(this.api);
    let budget;
    try {
      const before = await this.#readStamina(true);
      if (before.value >= target) return { ok:true, before:before.value, after:before.value, result:await retry?.() };
      if (valid && !valid()) return { ok:false, reason:"已开窗或候选条件变化" };
      const list = await this.#fetchSupply();
      if (list === null) return { ok: false, reason: "补给接口不可用" };
      const plan = this.#planSupply(list, before.value, target, before.max);
      if (!plan) {
        const stock = list.map((e) => `${e.name}×${e.quantity}`).join("、") || "空";
        return { ok: false, reason: `库存、每日额度或补给次数不足（${stock}）` };
      }
      // Don't spend items when the follow-up registration would be blocked.
      budget = this.#reserveBudget(plan.length + 1);
      if (!budget) return { ok: false, reason: "写入额度不足以完成补给和报名" };
      let after = before.value;
      for (const row of plan) {
        const wait = Math.max(0, 400 - (Date.now() - this.staminaUseAt));
        if (wait) await sleep(wait);
        const pause = await this.#checkOwnership(slug, contest, !!valid);
        if (pause) return pause;
        if (valid && !valid()) return { ok:false, reason:"已开窗或候选条件变化" };
        // Another personal read is mandatory after use. Don't spend an item
        // when even the earliest possible next check is outside this round.
        if (this.cfg.skipAttackWhenHasTerritory !== false && Number(contest?.closesAt) > 0 &&
            this.nowMs() + Math.max(0, this.pacer.lastReadAt + Number(this.cfg.readGapMs) - Date.now()) >= Number(contest.closesAt)) {
          return { ok:false, expired:true, reason:"报名窗口将在下次地盘复查前截止，未使用补给" };
        }
        if (this.cfg.supplyEnabled === false ||
            this.supplyAttempts >= Math.floor(this.cfg.supplyMaxAttempts))
          return { ok: false, reason: "补给条件已变化或次数已达上限" };
        if (!budget.take()) return {ok:false,reason:"切换后的出口写入额度不足"};
        this.supplyAttempts++;
        this.staminaUseAt = Date.now();
        await this.#request(() => this.api.post("/qpet/inventory/use", {
          itemType: "consumable",
          itemId: row.itemId,
          quantity: row.quantity,
          clientRequestId: `qpet-use-item:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
        }, { timeoutMs: this.cfg.requestTimeoutMs, label: "使用体力道具" }));
        this.store.update((state) => { state.territory.stats.refills += 1; });
        await this.store.flush();
        const fresh = await this.#readStamina(true);
        if (Number.isFinite(fresh.value)) after = fresh.value;
        if (after >= target) break;
      }
      if (after >= target) return { ok:true, before:before.value, after, result:await retry?.(budget) };
      return { ok: false, reason: `补完仍不足 ${after}/${target}`, stamina: after };
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    } finally { budget?.release(); refilling.delete(this.api); }
  }

  #missedWindow(attempt, reason) {
    this.#recordResult({ ...attempt, status:"未报名（窗口已截止）", detail:reason, tone:"warning", final:true });
  }

  async #register(slot, detail, mapName, slug) {
    const roundId = String(slot.contest.id);
    if (Object.hasOwn(this.state.pendingRounds, roundId)) return { ok: false, skipped: true };
    const lastAt = Number(this.state.lastRegisterAtByRound[roundId] || 0);
    if (lastAt > this.nowMs() - 8000) return { ok: false, skipped: true };
    const slotName = this.#slotName(slot);
    const body = { mapId: detail.id || slug, slotId: this.#slotId(slot), roundId: slot.contest.id };
    const attempt = { ...body, roundId, slotName, mapName, at:Date.now(), day:chinaDateKey(this.nowMs()) };
    this.store.update((state) => {
      const recent = state.territory.lastRegisterAtByRound;
      const now = this.nowMs();
      for (const key of Object.keys(recent)) if (recent[key] <= now - 8000) delete recent[key];
      recent[roundId] = now;
      // Keep the actual round, not just its short-lived duplicate guard, across a restart.
      state.territory.pendingRounds[roundId] = attempt;
    });
    const clear = () => this.store.update(state => { delete state.territory.pendingRounds[roundId]; });
    try { await this.store.flush(); }
    catch (error) { clear(); throw error; }

    const submit = reserved => this.#apiWrite("/qpet/territory/register", body, `报名 ${slotName}`, slug, reserved, slot.contest);
    // A failed registration plus two more ownership reads can exceed a short window.
    // Use only a recent, explicit requirement from this account and map. Re-read
    // stamina and inventory, and retain the normal ownership and quota checks.
    const hint = this.registrationNeeds.get(slug);
    const preflight = this.cfg.supplyEnabled !== false && Number(slot.contest.closesAt) > this.nowMs() &&
      hint?.until > this.nowMs();
    let res;
    if (preflight) {
      const ready = await this.#refillStamina(hint.needed, slug, submit, slot.contest);
      if (ready.ok) res = ready.result;
      else if (ready.paused || ready.expired) res = ready;
      else this.logger.warn("territory", `${slotName} 报名前补给未完成：${ready.reason}`);
    }
    res ??= await submit();
    const rejection = res.error ? res.reason : "";
    const shortage = this.#staminaShortage(rejection);
    if (shortage && !preflight) {
      const need = shortage.needed || 20;
      this.logger.warn("territory", `${slotName} 体力不足（需 ${need}），尝试补充体力…`);
      const refilled = await this.#refillStamina(need, slug, submit, slot.contest);
      if (refilled.paused || refilled.expired) res = refilled;
      else if (refilled.ok) res = refilled.result;
      else this.logger.warn("territory", `${slotName} 接口补给未成功：${refilled.reason}`);
      if (res.expired && shortage.needed > 0 && shortage.needed <= 300) {
        this.registrationNeeds.set(slug, { needed:shortage.needed, until:this.nowMs() + 10 * 60_000 });
      }
    }
    if (res.ok) {
      this.registrationNeeds.delete(slug);
      const inner = res.data?.data?.data ?? res.data?.data ?? res.data;
      const reg = inner?.registration ?? inner;
      const cls = this.#classifyRegistration(reg, "registered");
      if (cls.occupied) this.#noteOccupation();
      this.logger.info("territory", `${slotName} 报名已提交（${cls.text}）· 第${reg?.rank || "?"}名`);
      this.#recordResult({
        ...attempt, status:cls.text, detail:String(reg?.message || ""), tone:"neutral", final:false,
        rank:Number.isInteger(Number(reg?.rank)) && Number(reg.rank) > 0 ? Number(reg.rank) : null,
      });
      const remaining = remainingCount(res.data);
      this.store.update((state) => {
        state.territory.stats.registers += 1;
        if (this.lastOverview?.day !== chinaDateKey(this.nowMs())) return;
        if (remaining != null && remaining < this.lastOverview.attacksRemaining) {
          state.territory.attacksRemaining = this.lastOverview.attacksRemaining = remaining;
          this.endpointCache.maps.ok = false;
        }
      });
      await this.store.flush();
      return { ok:true, occupied:cls.occupied, remaining:this.lastOverview?.attacksRemaining };
    }
    if (shortage) this.skips.stamina++;
    const windowClosed = /本轮未开放|报名已截止|已结束|未开放/.test(res.reason || "");
    const status = res.error?.status;
    const definite = status > 0 && status < 500 && status !== 408;
    if (res.error && !definite && !windowClosed && !this.#staminaShortage(res.reason)) {
      this.logger.warn("territory", `${slotName} 报名回执未确认，等待查询轮次结果`);
      this.#recordResult({ ...attempt, status:"报名待确认", detail:"未收到明确回执，将查询抽签结果", tone:"warning", final:false });
      await this.store.flush();
      return { ok:false };
    }
    clear();
    if (shortage && !res.error) {
      // The first POST was explicitly rejected even if a local guard stopped
      // the refill or retry. Keep that response when removing the pending round.
      const detail = `${rejection}。未能重试：${res.reason}`;
      this.logger.warn("territory", `${slotName} 报名失败：${detail}`);
      this.#recordResult({ ...attempt, status:"报名失败（体力不足）", detail, tone:"warning", final:true });
    }
    if (res.paused || res.expired) {
      if (res.expired && !shortage) this.#missedWindow(attempt, "提交前复查：" + res.reason);
      if (!shortage) this.store.update(state => { delete state.territory.lastRegisterAtByRound[roundId]; });
      await this.store.flush();
      return { ...res, submitted: Boolean(shortage) };
    }
    if (windowClosed) {
      const nextAt = Number(slot.contest.opensAt) || 0;
      const wait = nextAt > this.nowMs() ? Math.min(nextAt - this.nowMs() + 1000, 60000) : 60000;
      this.#blockSlot(slot, wait);
      this.windowClosedPauseUntil = this.nowMs() + 10000;
      this.state.lastFetchAt[String(slug)] = 0;
      this.lastDetail.delete(String(slug));
    }
    if (res.error) {
      this.logger.warn("territory", `${slotName} 报名失败：${res.reason}`);
      this.#recordResult({ ...attempt, status:windowClosed?"报名窗口已关闭":"报名失败", detail:res.reason, tone:"warning", final:true });
    }
    await this.store.flush();
    return { ok:false, skipped:!res.error && !shortage, windowClosed };
  }

  async #attack(slot, detail, mapName, slug) {
    // Acquire both slots in each budget before prepare. Even an apparently
    // empty plot can acquire a defender between the scan and the write.
    const reserved = this.#reserveBudget(2);
    if (!reserved) return { ok: false, skipped: true };
    const slotName = this.#slotName(slot), slotId = this.#slotId(slot);
    const body = { mapId: detail.id || slug, slotId };
    const pending = { id: randomUUID(), at: Date.now(), day:chinaDateKey(this.nowMs()), mapName, slotName, slotId };
    this.attacking = true;
    try {
      // A crash after submission must not cause a second prepare on restart.
      // No battle token is needed to review the result on the game site.
      this.store.update(state => { state.territory.pendingAttack = pending; });
      try { await this.store.flush(); }
      catch (error) {
        // No prepare was sent. A storage outage must not create a phantom battle.
        this.store.update(state => { delete state.territory.pendingAttack; });
        throw error;
      }
      const res = await this.#apiWrite("/qpet/territory/prepare", body, `攻打 ${slotName}`, slug, reserved);
      if (!res.ok) {
        const status = res.error?.status;
        if (res.error && !(status > 0 && status < 500 && status !== 408))
          return await this.#unconfirmedAttack(pending, "开战回执未确认");
        this.store.update(state => { delete state.territory.pendingAttack; });
        if (res.error) {
          if (this.#staminaShortage(res.reason)) this.skips.stamina++;
          this.logger.warn("territory", `${slotName} 攻打失败：${res.reason}`);
          this.#recordResult({ mapName, slotName, status:"攻打失败", detail:res.reason, tone:"warning", final:true });
        }
        await this.store.flush();
        return res.paused ? res : { ok: false, skipped: !res.error };
      }

      if ([res.data,res.data?.data,res.data?.data?.data].some(rejected))
        return await this.#unconfirmedAttack(pending, "开战回执未确认");
      const p = res.data?.data?.data ?? res.data?.data ?? res.data;
      const battleToken = p?.battleToken || p?.battle_token || p?.token;
      let classification, reported = remainingCount(res.data);
      if (p?.isEmpty === true) {
        classification = { consumed:false, occupied:true, text:"成功占领空地，不消耗攻击次数", tone:"success" };
      } else {
        const result = battleToken
          ? await this.#apiWrite("/qpet/territory/settle", { battleToken }, `结算 ${slotName}`, slug, reserved)
          : res;
        classification = result.ok && this.#classifyBattle(result.data);
        if (!classification) return await this.#unconfirmedAttack(pending, "战斗结算未确认");
        reported = remainingCount(result.data) ?? reported;
      }
      const { consumed, occupied } = classification;
      this.store.update(state => {
        const territory = state.territory;
        delete territory.pendingAttack;
        territory.stats.attacks += 1;
        if (battleToken && !p.isEmpty) territory.stats.settles += 1;
        if (this.lastOverview?.day !== chinaDateKey(this.nowMs())) return;
        territory.attackedSlots.push(slotName, `slot:${slotId}`);
        // The overview can predate a simultaneous game action or lottery settlement.
        const estimate = this.lastOverview.attacksRemaining - Number(consumed);
        this.lastOverview.attacksRemaining = territory.attacksRemaining = Math.min(estimate, reported ?? estimate);
        if (occupied) this.lastOverview.mineList.push({ mapName, slotName });
      });
      this.endpointCache.maps.ok = this.endpointCache.my.ok = false;
      if (occupied) this.#noteOccupation();
      this.logger.info("territory", `${slotName} 攻打完成（${classification.text}）`);
      this.#recordResult({ ...pending, status:classification.text, detail:classification.detail, tone:classification.tone, final:true });
      await this.store.flush();
      return { ok:true, remaining:this.lastOverview?.attacksRemaining, occupied };
    } finally {
      reserved.release();
      this.attacking = false;
    }
  }

  async #unconfirmedAttack(pending, reason) {
    this.#invalidateOverview();
    const detail = reason + "，已暂停自动报名与攻打，请核对官网";
    this.logger.warn("territory", pending.slotName + " " + detail);
    this.#recordResult({ ...pending, status:"攻打待核对", detail, tone:"warning", final:false });
    await this.store.flush();
    return { ok:false };
  }

  #classifyBattle(payload) {
    const data = payload?.data ?? payload;
    const inner = data?.data ?? data;
    if ([payload,data,inner].some(rejected)) return null;
    const result = String(inner?.result || "").toLowerCase();
    const message = String(inner?.message || "");
    if (result === "win") return { consumed: true, occupied: true, text: "占领成功", tone: "success", detail: message };
    if (result === "lose") return { consumed: true, occupied: false, text: "挑战失败", tone: "warning", detail: message };
    if (result === "occupy") return { consumed: false, occupied: true, text: "占领空地", tone: "success", detail: message };
    return null;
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
      win: { occupied:true, text: "挑战成功", tone: "success", consumed: true },
      lose: { text: "挑战失败，消耗1次攻击", tone: "warning", consumed: true },
      occupy: { occupied:true, text: "成功占领空地，不消耗攻击次数", tone: "success", consumed: false },
    };
    return table[status] || { text: `状态 ${status || "空"}`, tone: "neutral", consumed: false };
  }

  /** 同一游戏日的同一地块合并进度，保留 3 天、最多 200 条。 */
  #recordResult({ mapName = "", slotName = "", status = "", detail = "", tone = "neutral", final = false, rank = null, roundId = "",
    day = chinaDateKey(this.nowMs()), at:startedAt } = {}) {
    const map = String(mapName || "");
    const slot = String(slotName || "");
    const received = Date.now();
    const at = day !== chinaDateKey(this.nowMs()) && Number(startedAt) > 0 ? Number(startedAt) : received;
    this.store.update((state) => {
      const list = Array.isArray(state.territory.results) ? state.territory.results.filter((item) => item && item.key) : [];
      const legacyKey = `${map}|${slot}`;
      const key = `${day}|${legacyKey}`;
      const prev = list.find(item => item.key === key || (item.key === legacyKey && item.at && chinaDateKey(item.at) === day));
      const steps = Array.isArray(prev?.steps) ? prev.steps.slice(-23) : [];
      const statusText = String(status || prev?.status || "");
      steps.push({ at:received, status: statusText, detail: String(detail || ""), rank: Number.isInteger(rank) ? rank : null });
      const entry = {
        key,
        day,
        mapName: map,
        slotName: slot,
        at,
        status: statusText,
        detail: String(detail || ""),
        tone: ["success", "warning", "neutral"].includes(tone) ? tone : "neutral",
        final: Boolean(final),
        rank: Number.isInteger(rank) ? rank : (prev?.roundId === roundId && Number.isInteger(prev.rank) ? prev.rank : null),
        roundId: String(roundId || prev?.roundId || ""),
        steps,
      };
      appendReport(state.territory,entry);
      const next = list.filter((item) => item !== prev);
      next.push(entry);
      const cutoff = received - 3 * 24 * 3600 * 1000;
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
    // Numeric round IDs always enumerate in ascending order. Poll the least
    // recently checked eligible entries so an older failing batch cannot starve the rest.
    const entries = Object.entries(this.state.pendingRounds)
      .filter(([id, info]) => Date.now() - Number(info.at || 0) >= 3000 && (this.roundPolls.get(id)?.next || 0) <= now)
      .sort(([a], [b]) => (this.roundPolls.get(a)?.last || 0) - (this.roundPolls.get(b)?.last || 0))
      .slice(0, 4);
    for (const [roundId, info] of entries) {
      if (this.#cooldownLeft() > 0) break;
      const poll = this.roundPolls.get(roundId) ?? { failures:0 };
      poll.last = now;
      this.roundPolls.set(roundId, poll);
      try {
        const payload = await this.#paced(() => this.api.get(`/qpet/territory/round/${encodeURIComponent(roundId)}`, {}, {
          retries: 1,
          label: `轮次 ${roundId.slice(0, 8)}`,
        }));
        const data = payload?.data?.data ?? payload?.data ?? payload;
        const registration = data?.registration || {};
        const status = String(registration.status || data?.status || "").toLowerCase();
        if ([payload,payload?.data,data,registration].some(rejected) ||
            (data?.roundId != null && String(data.roundId) !== roundId) ||
            (registration.roundId != null && String(registration.roundId) !== roundId))
          throw Error("轮次信息未确认");
        if (["registering","registered"].includes(status) || data?.status === "registering") {
          poll.failures = 0;
          continue;
        }
        if (!roundOutcomes.has(status)) throw Error("未收到明确的抽签结果");
        const classification = this.#classifyRegistration(registration, status);
        const rankNumber = Number(registration.rank);
        const rank = Number.isInteger(rankNumber) ? rankNumber : null;
        this.logger.info("territory", `抽签结果 ${info.mapName || ""} ${info.slotName || ""}：${classification.text}${rank ? ` 第${rank}名` : ""}`);
        const day = info.day || (Number.isFinite(Number(info.at)) ? chinaDateKey(Number(info.at)) : "");
        const currentDay = day === chinaDateKey(this.nowMs());
        this.store.update((state) => {
          delete state.territory.pendingRounds[roundId];
          if (classification.consumed && currentDay) {
            state.territory.attackedSlots.push(info.slotName || `slot:${info.slotId}`);
            state.territory.attackedSlots.push(`slot:${info.slotId}`);
          }
        });
        this.roundPolls.delete(roundId);
        if (currentDay && (classification.consumed || classification.occupied)) this.#invalidateOverview();
        if (currentDay && classification.occupied) this.#noteOccupation();
        this.#recordResult({
          day: day || chinaDateKey(this.nowMs()),
          at: info.at,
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
        poll.failures++;
        poll.next = this.nowMs() + Math.min(300_000, 5000 * 2 ** Math.min(poll.failures, 6));
        if (!isRateLimitError(error)) this.logger.warn("territory", `查询轮次结果失败 ${roundId.slice(0, 8)}: ${errorMessage(error)}`);
      }
    }
  }

  getStatus() {
    const holdings = this.holdings;
    const stale = !holdings || Date.now() - holdings.checkedAt > Math.max(60000, Number(this.cfg.myTtlMs || 15000) * 2);
    return {
      summary: this.lastSummary,
      skips: this.skips && chinaDateKey(this.skips.at) === chinaDateKey() ? this.skips : null,
      holdings: holdings && { ...holdings, stale },
      attacksRemaining: Number.isFinite(this.state.attacksRemaining) &&
        this.state.attacksRemainingDate === chinaDateKey(this.nowMs()) ? this.state.attacksRemaining : null,
      error: this.lastError,
      clockOffsetMs: this.state.clockOffsetMs,
      pendingRounds: Object.keys(this.state.pendingRounds || {}).length,
      attackedSlots: (this.state.attackedSlots || []).length,
      stats: this.state.stats,
    };
  }
}
