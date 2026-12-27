import { ApiError, SecurityVerificationError } from "./errors.js";
import { ACCELERATE_COST, CROP_ECONOMICS, DOUBLE_COST, LAND_HARVEST_BONUS_BY_LEVEL } from "./crop-economics.js";
import {
  clamp,
  chinaDateKey,
  errorMessage,
  findByKeys,
  formatDuration,
  isRateLimitError,
  isSecurityVerificationError,
  parseTime,
  randomDelay,
  randomFloat,
  randomInt,
  sleep,
  uuid,
} from "./utils.js";

const VIP_CROP_IDS = new Set([
  "quinoa", "acai", "vanilla", "matsutake", "black_truffle", "ghost_orchid",
  "kadupul", "rafflesia", "cordyceps", "tian_shan_snow",
]);

const CHRISTMAS_SNOWBELL = { id: "christmas_snowbell_carrot", name: "雪铃胡萝卜" };
const ACCELERATE_ITEM_ID = "accelerate_1h";
const CHRISTMAS_MAIN_CROPS = [
  { level: 14, id: "christmas_dragon_song_fruit", name: "龙吟圣果" },
  { level: 10, id: "christmas_dragon_lantern_lily", name: "龙灯铃兰" },
  { level: 6, id: "christmas_golden_bell_pumpkin", name: "金铃南瓜" },
  { level: 3, id: "christmas_holly_star_blossom", name: "冬青星花" },
  { level: 0, id: "christmas_snowbell_carrot", name: "雪铃胡萝卜" },
];
const CHRISTMAS_PLAN = [
  { total: 8, snowbell: 1, main: 7 },
  { total: 9, snowbell: 2, main: 7 },
  { total: 10, snowbell: 2, main: 8 },
  { total: 11, snowbell: 2, main: 9 },
  { total: 12, snowbell: 2, main: 10 },
  { total: 13, snowbell: 2, main: 11 },
];
const FESTIVAL_START = "2026-12-14";
const FESTIVAL_END = "2027-01-03";

const DEFAULT_CROP = { id: "quinoa", name: "藜麦" };
const DEFAULT_NON_PREMIUM_DAILY_CROP = { id: "blue_rose", name: "蓝玫瑰" };
const DEFAULT_NON_PREMIUM_EVENING_CROP = { id: "moon_grass", name: "月光草" };
const DEFAULT_EVENING_CROP = { id: "ghost_orchid", name: "幽灵兰" };

function sigmoidEase(progress, exponent) {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  const powered = progress ** exponent;
  return powered / (powered + (1 - progress) ** exponent);
}

function appendBezier(target, from, to, count, spread) {
  const spanX = to.x - from.x;
  const spanY = to.y - from.y;
  const length = Math.hypot(spanX, spanY) || 1;
  const normalX = -spanY / length;
  const normalY = spanX / length;
  const bow1 = randomFloat(-0.24, 0.26) * spread;
  const bow2 = randomFloat(-0.2, 0.22) * spread;
  const c1 = { x: from.x + spanX / 3 + normalX * bow1, y: from.y + spanY / 3 + normalY * bow1 };
  const c2 = { x: from.x + spanX * 2 / 3 + normalX * bow2, y: from.y + spanY * 2 / 3 + normalY * bow2 };
  for (let index = 0; index < count; index += 1) {
    const t = index / Math.max(1, count - 1);
    const inv = 1 - t;
    target.push({
      x: inv ** 3 * from.x + 3 * inv ** 2 * t * c1.x + 3 * inv * t ** 2 * c2.x + t ** 3 * to.x,
      y: inv ** 3 * from.y + 3 * inv ** 2 * t * c1.y + 3 * inv * t ** 2 * c2.y + t ** 3 * to.y,
    });
  }
}

export class FarmRunner {
  // A quick pause/resume still ends this pass. The next pass reads fresh plots.
  #pauseRequested = false;
  get #paused() { return this.#pauseRequested || !this.cfg.enabled; }

  constructor({ api, store, config, logger, notifier = null }) {
    this.api = api;
    this.store = store;
    this.logger = logger;
    this.notifier = notifier;
    this.lastRunFailed = false;
    this.cfg = {
      enabled: true,
      crop: DEFAULT_CROP,
      eveningCrop: DEFAULT_EVENING_CROP,
      eveningStartMinutes: 20 * 60,
      doubleBeforeHarvest: true,
      accelerateAfterPlant: false,
      christmasPlanEnabled: true,
      harvestWaitMaxSeconds: 60,
      doubleHarvestWaitMaxSeconds: 10,
      requestTimeoutMs: 20000,
      maxErrorBackoffMs: 10 * 60_000,
      minCycleMs: 12_000,
      maxCycleMs: 40 * 60_000,
      ...(config || {}),
    };
    this.lastSummary = null;
  }

  get state() { return this.store.get("farm"); }

  getControl() {
    return {
      enabled: this.cfg.enabled !== false,
      crop: this.cfg.crop || DEFAULT_CROP,
      eveningCrop: this.cfg.eveningCrop || DEFAULT_EVENING_CROP,
      eveningStartMinutes: Number(this.cfg.eveningStartMinutes ?? 20 * 60),
      doubleBeforeHarvest: this.cfg.doubleBeforeHarvest !== false,
      accelerateAfterPlant: this.cfg.accelerateAfterPlant === true,
      christmasPlanEnabled: this.cfg.christmasPlanEnabled !== false,
      harvestWaitMaxSeconds: Number(this.cfg.harvestWaitMaxSeconds ?? 60),
      doubleHarvestWaitMaxSeconds: Number(this.cfg.doubleHarvestWaitMaxSeconds ?? 10),
    };
  }

  applyControl(partial = {}) {
    if (partial.enabled === false) this.#pauseRequested = true;
    const keys = [
      "enabled",
      "crop", "eveningCrop", "eveningStartMinutes", "doubleBeforeHarvest",
      "accelerateAfterPlant", "christmasPlanEnabled", "harvestWaitMaxSeconds",
      "doubleHarvestWaitMaxSeconds",
    ];
    for (const key of keys) {
      if (partial[key] !== undefined && partial[key] !== null) this.cfg[key] = partial[key];
    }
  }

  async runOnce(reason = "定时检查") {
    if (!this.cfg.enabled) return 60_000;
    this.#pauseRequested = false;
    this.lastRunFailed = false;
    try {
      const delay = await this.#run(reason);
      if (this.state.errorStreak > 0) this.store.update((state) => { state.farm.errorStreak = 0; });
      return delay;
    } catch (error) {
      this.lastRunFailed = true;
      const state = this.state;
      this.store.update(() => { state.errorStreak = Number(state.errorStreak || 0) + 1; });
      if (this.notifier) await this.notifier.failure(error, "农场任务");
      if (isSecurityVerificationError(error) || error instanceof SecurityVerificationError) {
        const delay = this.#securityBackoff(state.errorStreak, error.retryAfterMs);
        this.logger.warn("farm", `接口返回安全验证，${formatDuration(delay)}后复查；任务保持开启`);
        return delay;
      }
      if (error instanceof ApiError && [401, 403].includes(error.status)) {
        this.logger.error("farm", `登录态失效或权限不足（HTTP ${error.status}），请重新 bootstrap token`);
        return 10 * 60_000;
      }
      const delay = this.#errorBackoff(state.errorStreak, error.retryAfterMs);
      this.logger.error("farm", `${reason}失败: ${errorMessage(error)}；${formatDuration(delay)}后重试`);
      return delay;
    }
  }

  async #run(reason) {
    this.#ensureProfitDay();
    this.logger.info("farm", `${reason}：读取农场…`);
    const payload = await this.#request("GET", "/farm", {}, "读取农场");
    const farm = this.#farmFromResponse(payload);
    const summary = this.#analyzeFarm(farm);
    this.lastSummary = summary;
    if (this.#paused) return 60_000;
    let access = await this.#getAccess();
    if (this.#paused) return 60_000;
    await this.#maybeFestivalDaily(summary);
    if (this.#paused) return 60_000;
    this.#syncEveningPlan(summary);

    let acted = false;
    let delay = this.#nextDelay(summary);
    let currentFarm = farm;

    if (summary.mature > 0) {
      const now = Date.now();
      const existingHarvestWait = this.state.harvestWait || null;
      const existingDoubleWait = this.state.doubleHarvestWait || null;
      const harvestWaitLive = existingHarvestWait && existingHarvestWait.until > now ? existingHarvestWait : null;
      const doubleWaitLive = existingDoubleWait && existingDoubleWait.until > now ? existingDoubleWait : null;

      if (!existingHarvestWait) {
        const waitMs = randomDelay(800, Math.max(1000, (Number(this.cfg.harvestWaitMaxSeconds) || 60) * 1000), 1.15);
        const wait = { seconds: Math.round(waitMs / 100) / 10, until: now + waitMs };
        this.store.update((state) => { state.farm.harvestWait = wait; });
        this.logger.info("farm", `发现 ${summary.mature} 块成熟，随机等待 ${wait.seconds} 秒后处理`);
        return wait.until - Date.now() + randomDelay(200, 900);
      }
      if (harvestWaitLive) {
        this.logger.info("farm", `发现 ${summary.mature} 块成熟，随机等待 ${Math.max(0, Math.ceil((harvestWaitLive.until - now) / 1000))} 秒后处理`);
        return harvestWaitLive.until - Date.now() + randomDelay(200, 900);
      }

      // harvestWait 记录存在但已到期（上一轮已经抽过等待）：不再重抽，继续双倍 / 收菜
      if (this.cfg.doubleBeforeHarvest) {
        if (doubleWaitLive) {
          this.logger.info("farm", `双倍后等待 ${formatDuration(doubleWaitLive.until - Date.now())} 再收菜`);
          return doubleWaitLive.until - Date.now() + randomDelay(200, 900);
        }
        if (!existingDoubleWait) {
          const doubled = await this.#applyDouble(farm, access);
          if (doubled > 0) {
            acted = true;
            const waitMs = randomDelay(500, Math.max(800, (Number(this.cfg.doubleHarvestWaitMaxSeconds) || 10) * 1000), 1.2);
            const wait = { seconds: Math.round(waitMs / 100) / 10, until: Date.now() + waitMs };
            this.store.update((state) => {
              state.farm.stats.doubles += doubled;
              state.farm.doubleHarvestWait = wait;
            });
            this.#recordProfit({ doubleExpenses: Math.max(0, doubled) * DOUBLE_COST });
            await this.store.flush();
            this.logger.info("farm", `双倍收获成功 ${doubled} 块，费用 ${Math.max(0, doubled) * DOUBLE_COST}，等待 ${wait.seconds} 秒后收菜`);
            return wait.until - Date.now() + randomDelay(200, 900);
          }
          if (this.#paused) return 60_000;
          // Keep this batch on the harvest path if the harvest request needs a retry.
          this.store.update((state) => { state.farm.doubleHarvestWait = { seconds: 0, until: now }; });
        }
        // existingDoubleWait 已到期（双倍等待也过了）→ 直接收菜
      }

      const batch = this.#estimateMatureBatch(farm, summary);
      const harvestResult = await this.#harvest(farm, access);
      const harvested = Number(harvestResult?.count ?? harvestResult) || 0;
      const ratio = batch.count > 0 ? harvested / batch.count : 0;
      const responseIncome = Number(harvestResult?.income);
      const harvestIncome = harvested > 0
        ? (Number.isFinite(responseIncome) ? responseIncome : Math.round(batch.harvestIncome * ratio))
        : 0;
      const seedExpenses = harvested > 0 ? Math.round(batch.seedExpenses * ratio) : 0;
      acted = true;
      if (harvested > 0) this.#recordProfit({ harvestIncome, seedExpenses });
      this.store.update((state) => {
        state.farm.stats.harvests += harvested;
        state.farm.harvestWait = null;
        state.farm.doubleHarvestWait = null;
      });
      await this.store.flush();
      if (batch.unknownCrops.length) {
        this.logger.warn("farm", `净收益：以下作物缺少固定价值，未完整计入：${batch.unknownCrops.join("、")}`);
      }
      this.logger.info("farm", `翻地收菜完成，收获 ${harvested} 块 · 收益 ${harvestIncome} · 种子 ${seedExpenses} · 今日净收益 ${this.#dailyNetProfit()}`);
      if (this.#paused) return 60_000;
      const freshPayload = await this.#request("GET", "/farm", {}, "收菜后核验");
      const freshFarm = this.#farmFromResponse(freshPayload);
      const freshSummary = this.#analyzeFarm(freshFarm);
      currentFarm = freshFarm;
      this.lastSummary = freshSummary;
      delay = this.#nextDelay(freshSummary);
    }

    if (this.#paused) return 60_000;
    if (this.state.harvestWait) this.store.update((state) => { state.farm.harvestWait = null; });
    if (this.state.doubleHarvestWait) this.store.update((state) => { state.farm.doubleHarvestWait = null; });

    if (this.lastSummary.withered > 0) {
      await this.#removeWithered(currentFarm, this.lastSummary);
      if (this.#paused) return 60_000;
      currentFarm = this.#farmFromResponse(await this.#request("GET", "/farm", {}, "清理后核验"));
      const remaining = this.#analyzeFarm(currentFarm);
      if (remaining.withered < this.lastSummary.withered) {
        acted = true;
        this.logger.info("farm", `枯萎清理后核验，剩余 ${remaining.withered} 块`);
      }
      if (remaining.withered > 0) {
        this.logger.warn("farm", `仍有 ${remaining.withered} 块枯萎地未清理，下一轮重新核对`);
      }
      this.lastSummary = remaining;
      delay = this.#nextDelay(remaining);
    }

    if (this.lastSummary.empty > 0) {
      const emptyFarm = currentFarm;
      const emptySummary = this.lastSummary;
      if (emptySummary.empty > 0) {
        await sleep(randomDelay(350, 1800));
        if (this.#paused) return 60_000;
        if (this.cfg.christmasPlanEnabled) {
          const plan = this.#christmasPlan(emptyFarm, emptySummary, access);
          if (!plan) throw new Error("圣诞定制计划未生成，已阻止普通补种");
          const planted = await this.#plantChristmas(emptyFarm, plan);
          if (planted > 0) {
            acted = true;
            this.store.update((state) => { state.farm.stats.plants += planted; });
            await this.#accelerateAfterPlant(emptyFarm, access, planted);
            await this.store.flush();
            this.logger.info("farm", `圣诞定制补种完成 ${planted} 块`);
            return randomDelay(7000, 26_000, 1.3);
          }
          return randomDelay(7000, 26_000, 1.3);
        }

        const useEvening = this.#shouldUseEveningCrop(emptySummary);
        const configured = useEvening ? this.cfg.eveningCrop : this.cfg.crop;
        const fallback = useEvening ? DEFAULT_NON_PREMIUM_EVENING_CROP : DEFAULT_NON_PREMIUM_DAILY_CROP;
        const cropped = this.#cropForAccount(configured, access, fallback);
        const planted = await this.#plant(emptyFarm, access, cropped);
        if (planted > 0) {
          acted = true;
          this.store.update((state) => {
            state.farm.stats.plants += planted;
            if (useEvening && (!this.#paused || planted >= emptySummary.empty)) {
              state.farm.evening.lastPlantedDate = state.farm.evening.pendingDate;
              state.farm.evening.pendingDate = "";
              state.farm.evening.pendingMatureAt = 0;
            }
          });
          await this.#accelerateAfterPlant(emptyFarm, access, planted);
          await this.store.flush();
          this.logger.info("farm", `补种 ${cropped.name} 完成 ${planted} 块${useEvening ? "（晚间作物）" : ""}`);
          return randomDelay(7000, 26_000, 1.3);
        }
      }
    }

    if (this.state.errorStreak) this.store.update((state) => { state.farm.errorStreak = 0; });
    const status = this.lastSummary;
    this.logger.info(
      "farm",
      `${status.withered ? "等待复查枯萎地" : "运行正常"}：空地 ${status.empty} · 生长 ${status.growing} · 成熟 ${status.mature}${status.withered ? ` · 枯萎 ${status.withered}` : ""}`,
    );
    return acted ? randomDelay(7000, 26_000, 1.3) : delay;
  }

  async #request(method, path, body, label) {
    try {
      const payload = await this.api.request(method, path, {
        body,
        retries: method === "GET" ? 2 : 0,
        timeoutMs: this.cfg.requestTimeoutMs,
        label: `farm ${label}`,
      });
      this.#rememberActionToken(payload);
      return payload;
    } catch (error) {
      if (isSecurityVerificationError(error)) {
        throw new SecurityVerificationError(error.message, { status: error.status, retryAfterMs: error.retryAfterMs });
      }
      throw error;
    }
  }

  #rememberActionToken(payload) {
    const token = this.#findActionToken(payload);
    if (!token?.token) return;
    this.store.update((state) => { state.farm.actionToken = token; });
  }

  #findActionToken(value, depth = 0) {
    if (!value || typeof value !== "object" || depth > 6) return null;
    if (value.token && (value.expiresAt || value.scope || value.action)) return value;
    const candidates = [value.actionToken, value.data?.actionToken, value.farm?.actionToken, value.data?.farm?.actionToken];
    for (const candidate of candidates) if (candidate?.token) return candidate;
    for (const child of Object.values(value)) {
      const found = this.#findActionToken(child, depth + 1);
      if (found) return found;
    }
    return null;
  }

  #syntheticTrail(now = Date.now()) {
    const width = 1440;
    const height = 900;
    const durationMs = clamp(Math.round(620 * Math.exp(0.55 * this.#normal())), 240, 2600);
    const pointCount = clamp(Math.round(durationMs * randomFloat(0.02, 0.05)), 7, 60);
    const end = { x: randomFloat(width * 0.14, width * 0.86), y: randomFloat(height * 0.16, height * 0.84) };
    const distance = randomFloat(70, Math.min(Math.hypot(width, height) * 0.45, 460));
    const angle = randomFloat(0, Math.PI * 2);
    const start = {
      x: clamp(end.x - Math.cos(angle) * distance, 6, width - 6),
      y: clamp(end.y - Math.sin(angle) * distance, 6, height - 6),
    };
    const positions = [];
    appendBezier(positions, start, end, pointCount, distance);
    const began = now - durationMs;
    const ease = randomFloat(2.1, 4.3);
    return positions.map((point, index) => {
      const progress = positions.length === 1 ? 1 : index / (positions.length - 1);
      return {
        x: Math.round(clamp(point.x, 0, width)),
        y: Math.round(clamp(point.y, 0, height)),
        t: index === 0
          ? began
          : index === positions.length - 1
            ? now
            : Math.round(began + durationMs * sigmoidEase(progress, ease) + randomFloat(-6, 6)),
      };
    });
  }

  #normal() {
    const u1 = randomFloat(0.0001, 1);
    const u2 = randomFloat(0, 1);
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }

  #proof(action) {
    const now = Date.now();
    const trail = this.#syntheticTrail(now);
    return {
      action,
      token: this.state.actionToken?.token || "",
      clientActionId: uuid(),
      startedAt: trail[0].t,
      endedAt: trail[trail.length - 1].t,
      durationMs: Math.max(1, trail[trail.length - 1].t - trail[0].t),
      visibility: "visible",
      pointerType: "mouse",
      trail,
    };
  }

  #actionBody(action, extra = {}) {
    return { ...extra, _farmProof: this.#proof(action), clientRequestId: uuid() };
  }

  #farmFromResponse(payload) {
    const farm = payload?.data?.farm || payload?.farm || payload?.data || payload;
    if (!Array.isArray(farm?.slots)) throw new Error("农场数据不完整");
    return farm;
  }

  async #getAccess() {
    const cached = this.state.accountAccess;
    if (cached?.isPremium !== null && cached?.isPremium !== undefined && Date.now() - Number(cached.checkedAt || 0) < 5 * 60_000) {
      return cached;
    }
    try {
      const payload = await this.#request("GET", "/user/profile", {}, "读取账号权限");
      const data = payload?.data ?? payload;
      const profile = data?.user || data?.profile || data;
      const raw = profile?.isPremium ?? profile?.is_premium;
      const enabled = raw === true || raw === 1 || raw === "1" || String(raw).toLowerCase() === "true";
      const access = { isPremium: enabled, checkedAt: Date.now(), source: "profile" };
      this.store.update((state) => { state.farm.accountAccess = access; });
      return access;
    } catch (error) {
      if (error instanceof SecurityVerificationError) throw error;
      if (error instanceof ApiError && [401, 403].includes(error.status)) throw error;
      this.logger.warn("farm", `账号权限读取失败，按非会员处理: ${errorMessage(error)}`);
      const access = { isPremium: false, checkedAt: Date.now(), source: "fallback" };
      this.store.update((state) => { state.farm.accountAccess = access; });
      return access;
    }
  }

  #cropId(slot) {
    return slot?.cropId || slot?.crop_id || slot?.crop?.id || "";
  }

  #harvestIncomeFromResponse(payload) {
    if (!payload || typeof payload !== "object") return NaN;
    const hit = findByKeys(payload, ["totalHarvestExp", "harvestExpGained", "expGained", "gainedExp", "rewardExp"]);
    const value = Number(hit);
    return Number.isFinite(value) && value >= 0 ? value : NaN;
  }

  #ensureProfitDay() {
    const today = chinaDateKey();
    const current = this.state.profit;
    if (current && current.date === today) return;
    const prevDay = chinaDateKey(Date.now() - 24 * 3600 * 1000);
    this.store.update((state) => {
      const cur = state.farm.profit || null;
      if (cur && cur.date === prevDay) {
        state.farm.yesterdayProfit = { ...cur };
      } else if (!state.farm.yesterdayProfit || state.farm.yesterdayProfit.date !== prevDay) {
        state.farm.yesterdayProfit = { date: prevDay, harvestIncome: 0, seedExpenses: 0, doubleExpenses: 0, accelerateExpenses: 0, updatedAt: 0 };
      }
      state.farm.profit = { date: today, harvestIncome: 0, seedExpenses: 0, doubleExpenses: 0, accelerateExpenses: 0, updatedAt: 0 };
    });
  }

  #recordProfit(changes = {}) {
    this.#ensureProfitDay();
    this.store.update((state) => {
      const p = state.farm.profit;
      p.harvestIncome += Number(changes.harvestIncome) || 0;
      p.seedExpenses += Number(changes.seedExpenses) || 0;
      p.doubleExpenses += Number(changes.doubleExpenses) || 0;
      p.accelerateExpenses += Number(changes.accelerateExpenses) || 0;
      p.updatedAt = Date.now();
    });
  }

  #dailyNetProfit(profit = this.state.profit) {
    return Number(profit?.harvestIncome || 0)
      - Number(profit?.seedExpenses || 0)
      - Number(profit?.doubleExpenses || 0)
      - Number(profit?.accelerateExpenses || 0);
  }

  #cropEconomics(cropId) {
    return CROP_ECONOMICS[cropId] || null;
  }

  #isSlotDoubled(slot) {
    const explicit = slot?.doubleExp ?? slot?.double_exp ?? slot?.doubleExpApplied
      ?? slot?.double_exp_applied ?? slot?.hasDouble ?? slot?.has_double;
    if (typeof explicit === "boolean") return explicit;
    if (Number.isFinite(Number(explicit))) return Number(explicit) > 0;
    const effects = Array.isArray(slot?.effects) ? slot.effects : [];
    return effects.some((effect) => String(effect?.type ?? effect?.name ?? effect).toLowerCase().includes("double"));
  }

  #landLevelFromValue(value) {
    if (value && typeof value === "object") {
      return this.#landLevelFromValue(value.level ?? value.landLevel ?? value.land_level ?? value.soilLevel ?? value.soil_level);
    }
    const direct = Number(value);
    if (Number.isFinite(direct) && direct >= 1 && direct <= 9) return Math.round(direct);
    const match = String(value ?? "").match(/(?:lv\.?\s*)?([1-9])/i);
    return match ? Number(match[1]) : NaN;
  }

  #slotLandLevel(slot, farm, slotIndex) {
    const landLevels = Array.isArray(farm?.landLevels)
      ? farm.landLevels
      : (Array.isArray(farm?.land_levels) ? farm.land_levels : []);
    const slotIdentity = slot?.index ?? slot?.slotIndex ?? slot?.slot_index ?? slot?.id;
    const matchingEntry = slotIdentity == null ? null : landLevels.find((entry) => {
      if (!entry || typeof entry !== "object") return false;
      return String(entry.slotIndex ?? entry.slot_index ?? entry.index ?? entry.slotId ?? entry.slot_id ?? "") === String(slotIdentity);
    });
    const candidates = [
      slot?.landLevel, slot?.land_level, slot?.soilLevel, slot?.soil_level, slot?.plotLevel, slot?.plot_level,
      slot?.land?.level, slot?.soil?.level, matchingEntry, landLevels[slotIndex],
      farm?.landLevel, farm?.land_level, farm?.soilLevel, farm?.soil_level,
      farm?.currentLandLevel, farm?.current_land_level, farm?.land?.level, landLevels[0],
    ];
    for (const candidate of candidates) {
      const level = this.#landLevelFromValue(candidate);
      if (Number.isFinite(level)) return level;
    }
    const landType = String(
      slot?.landType ?? slot?.land_type ?? slot?.soilType ?? slot?.soil_type ?? slot?.plotType ?? slot?.plot_type
      ?? slot?.soil?.name ?? slot?.land?.name ?? farm?.landType ?? farm?.land_type ?? farm?.land?.name ?? "",
    ).toLowerCase();
    const namedLevels = [
      [9, ["神恩田", "divine"]], [8, ["星辉田", "starlight"]], [7, ["玉脉田", "jade"]], [6, ["沃金田", "gold"]],
      [5, ["灵壤田", "spirit"]], [4, ["黑土田", "黑土", "black"]], [3, ["红土地", "红土", "red"]],
      [2, ["肥沃土地", "肥沃", "fertile"]], [1, ["普通土地", "普通", "normal"]],
    ];
    for (const [level, names] of namedLevels) {
      if (names.some((name) => landType.includes(name))) return level;
    }
    return 1;
  }

  #slotHarvestMultiplier(slot, farm, slotIndex) {
    const multiplierCandidates = [
      slot?.harvestMultiplier, slot?.harvest_multiplier, slot?.expMultiplier, slot?.exp_multiplier,
      slot?.soil?.harvestMultiplier, slot?.land?.harvestMultiplier, farm?.harvestMultiplier,
      farm?.harvest_multiplier, farm?.land?.harvestMultiplier,
    ];
    for (const candidate of multiplierCandidates) {
      const multiplier = Number(candidate);
      if (Number.isFinite(multiplier) && multiplier > 0 && multiplier <= 5) return multiplier;
    }
    const bonusCandidates = [
      slot?.harvestBonusPercent, slot?.harvest_bonus_percent, slot?.soil?.harvestBonusPercent,
      slot?.land?.harvestBonusPercent, farm?.harvestBonusPercent, farm?.harvest_bonus_percent,
      farm?.landHarvestBonusPercent, farm?.land_harvest_bonus_percent, farm?.land?.harvestBonusPercent,
    ];
    for (const candidate of bonusCandidates) {
      const bonus = Number(candidate);
      if (Number.isFinite(bonus) && bonus >= 0 && bonus <= 400) return 1 + bonus / 100;
    }
    const level = this.#slotLandLevel(slot, farm, slotIndex);
    return 1 + (LAND_HARVEST_BONUS_BY_LEVEL[level] || 0) / 100;
  }

  #estimateMatureBatch(farm, summary) {
    const slots = Array.isArray(farm?.slots) ? farm.slots : [];
    const matureSlots = slots
      .map((slot, slotIndex) => ({ slot, slotIndex }))
      .filter((item) => this.#slotTime(item.slot, summary.serverNow).state === "mature");
    const result = { count: matureSlots.length, harvestIncome: 0, seedExpenses: 0, unknownCrops: [] };
    for (const { slot, slotIndex } of matureSlots) {
      const cropId = this.#cropId(slot);
      const economics = this.#cropEconomics(cropId);
      if (!economics) {
        result.unknownCrops.push(cropId || "未知作物");
        continue;
      }
      const doubled = this.#isSlotDoubled(slot);
      result.harvestIncome += Math.round(economics.harvest * (doubled ? 2 : 1) * this.#slotHarvestMultiplier(slot, farm, slotIndex));
      result.seedExpenses += economics.seedCost;
    }
    result.unknownCrops = [...new Set(result.unknownCrops)];
    return result;
  }

  #slotTime(slot, serverNow) {
    const cropId = this.#cropId(slot);
    if (!cropId) return { state: "empty", remainingMs: NaN, matureAt: NaN };
    // 与 4.0.7 的 getSlotTiming 一致：不看 slot.state，一律用 plantedAt + growthMinutes 推算成熟时间
    // （站点接口只给 state + plantedAt + growthMinutes，state 可能是旧值/不准）。
    const plantedAt = parseTime(slot?.plantedAt || slot?.planted_at || "");
    const growthMinutes = Number(slot?.growthMinutes ?? slot?.growth_minutes ?? slot?.crop?.growthMinutes);
    if (!Number.isFinite(plantedAt) || !Number.isFinite(growthMinutes)) {
      return { state: "growing", remainingMs: NaN, matureAt: NaN };
    }
    const matureAt = plantedAt + growthMinutes * 60_000;
    const remaining = matureAt - serverNow;
    if (remaining > 0) return { state: "growing", remainingMs: remaining, matureAt };
    if (-remaining > 24 * 60 * 60_000) return { state: "withered", remainingMs: remaining, matureAt };
    return { state: "mature", remainingMs: remaining, matureAt };
  }

  #analyzeFarm(farm) {
    const serverNow = parseTime(farm?.serverTime ?? farm?.server_time) || Date.now();
    const summary = {
      empty: 0,
      growing: 0,
      mature: 0,
      withered: 0,
      nearestRemainingMs: Infinity,
      nearestMatureAt: NaN,
      latestMatureAt: NaN,
      serverNow,
    };
    for (const slot of farm.slots || []) {
      const timing = this.#slotTime(slot, serverNow);
      summary[timing.state] += 1;
      if (timing.state === "growing" && Number.isFinite(timing.remainingMs) && timing.remainingMs < summary.nearestRemainingMs) {
        summary.nearestRemainingMs = timing.remainingMs;
        if (Number.isFinite(timing.matureAt)) summary.nearestMatureAt = timing.matureAt;
      }
      if (timing.state === "mature" && Number.isFinite(timing.matureAt)) {
        if (!Number.isFinite(summary.nearestMatureAt) || timing.matureAt < summary.nearestMatureAt) summary.nearestMatureAt = timing.matureAt;
        if (!Number.isFinite(summary.latestMatureAt) || timing.matureAt > summary.latestMatureAt) summary.latestMatureAt = timing.matureAt;
      }
    }
    return summary;
  }

  #slotsByState(farm, state, serverNow) {
    const slots = Array.isArray(farm?.slots) ? farm.slots : [];
    return slots
      .map((slot, arrayIndex) => ({ slot, arrayIndex, slotIndex: Number(slot?.slotIndex ?? slot?.slot_index ?? slot?.index ?? arrayIndex) }))
      .filter((item) => this.#slotTime(item.slot, serverNow).state === state);
  }

  #cropForAccount(crop, access, fallback) {
    const normalized = { ...(crop || DEFAULT_CROP) };
    if (access?.isPremium || !VIP_CROP_IDS.has(normalized.id)) return normalized;
    this.logger.warn("farm", `${normalized.name || normalized.id} 为会员作物，当前按 ${fallback.name} 处理`);
    return { ...fallback };
  }

  #doubleRejected(error) {
    return error instanceof ApiError && error.status === 400 &&
      !(error instanceof SecurityVerificationError) && !isRateLimitError(error) &&
      /没有可使用双倍经验卡|(?:已使用|已生效).{0,8}双倍|双倍.{0,8}(?:已使用|已生效)|(?:余额|经验|金币|双倍经验卡)(?:不足|不够)/.test(error.message);
  }

  async #applyDouble(farm, access) {
    const summary = this.#analyzeFarm(farm);
    const targets = this.#slotsByState(farm, "mature", summary.serverNow)
      .filter((item) => !this.#isSlotDoubled(item.slot));
    if (!targets.length) return 0;
    if (access?.isPremium) {
      try {
        const payload = await this.#request("POST", "/farm/actions/double-exp-all", this.#actionBody("double-exp-all"), "双倍收获");
        return Number(payload?.data?.count ?? payload?.count ?? 0);
      } catch (error) {
        if (this.#doubleRejected(error)) {
          this.logger.info("farm", `跳过一键双倍，继续收菜 · ${error.message}`);
          return 0;
        }
        if (!(error instanceof ApiError) || ![400, 403].includes(error.status) || !/会员|vip|premium|一键.*专属/i.test(error.message)) throw error;
        this.store.update((state) => { state.farm.accountAccess = { isPremium: false, checkedAt: Date.now(), source: "batch-denied" }; });
      }
    }
    let count = 0;
    for (const [index, item] of targets.entries()) {
      if (this.#paused) break;
      try {
        await this.#request("POST", `/farm/slots/${item.slotIndex}/item`, this.#actionBody("use-item", { itemId: "double_exp" }), "逐地块双倍");
        count += 1;
      } catch (error) {
        if (!this.#doubleRejected(error)) throw error;
        this.logger.info("farm", `第 ${item.slotIndex} 号地块跳过双倍 · ${error.message}`);
        if (/(不足|不够)/.test(error.message)) break;
      }
      if (index < targets.length - 1) await sleep(randomInt(250, 900));
    }
    return count;
  }

  async #removeWithered(farm, summary) {
    const targets = this.#slotsByState(farm, "withered", summary.serverNow);
    for (const [index, item] of targets.entries()) {
      if (this.#paused) break;
      try {
        await this.#request("POST", `/farm/slots/${item.slotIndex}/remove`, this.#actionBody("remove"), "清理枯萎");
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 400 || error instanceof SecurityVerificationError ||
            isRateLimitError(error) || !/未枯萎|没有枯萎|非枯萎|没有作物|地块为空|只有枯萎/.test(error.message)) throw error;
        this.logger.warn("farm", `第 ${item.slotIndex} 号地块清理被拒绝，稍后刷新 · ${error.message}`);
      }
      if (index < targets.length - 1) await sleep(randomInt(250, 900));
    }
  }

  async #harvest(farm, access) {
    if (access?.isPremium) {
      try {
        const payload = await this.#request("POST", "/farm/actions/explore-harvest-all", this.#actionBody("explore-harvest-all"), "批量翻地收菜");
        const count = Number(payload?.data?.harvestCount ?? payload?.data?.count ?? payload?.count ?? 0);
        return { count, income: this.#harvestIncomeFromResponse(payload) };
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 403].includes(error.status) || !/会员|vip|premium|一键.*专属/i.test(error.message)) throw error;
        this.store.update((state) => { state.farm.accountAccess = { isPremium: false, checkedAt: Date.now(), source: "batch-denied" }; });
      }
    }
    const summary = this.#analyzeFarm(farm);
    const targets = this.#slotsByState(farm, "mature", summary.serverNow);
    const canExplore = farm?.explorationStatus?.canExplore !== false
      && farm?.exploration_status?.can_explore !== false;
    let harvested = 0;
    let income = 0;
    let incomeKnown = false;
    for (const item of targets) {
      if (this.#paused) break;
      const alreadyExplored = item.slot?.alreadyExploredByVisitor === true
        || item.slot?.already_explored_by_visitor === true;
      if (canExplore && !alreadyExplored) {
        try {
          await this.#request("POST", `/farm/slots/${item.slotIndex}/explore`, this.#actionBody("friend-explore"), "好友翻地");
          // 翻地和收获之间留一点间隔，否则站点会返回「操作处理中，请勿重复提交」
          await sleep(randomInt(180, 650));
        } catch (error) {
          if (!/已翻|已经.*翻|不能翻|无需翻|没有.*翻|already.*explor/i.test(errorMessage(error))) throw error;
        }
      }
      if (this.#paused) break;
      const payload = await this.#request("POST", `/farm/slots/${item.slotIndex}/harvest`, this.#actionBody("harvest"), "收获");
      const gained = this.#harvestIncomeFromResponse(payload);
      if (Number.isFinite(gained)) {
        income += gained;
        incomeKnown = true;
      }
      harvested += 1;
      await sleep(randomInt(250, 900));
    }
    return { count: harvested, income: incomeKnown ? income : NaN };
  }

  async #plant(farm, access, crop) {
    if (access?.isPremium) {
      try {
        const payload = await this.#request("POST", "/farm/actions/plant-all", this.#actionBody("plant-all", { cropId: crop.id }), "批量补种");
        return Number(payload?.data?.count ?? payload?.count ?? 0);
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 403].includes(error.status) || !/会员|vip|premium|一键.*专属/i.test(error.message)) throw error;
        this.store.update((state) => { state.farm.accountAccess = { isPremium: false, checkedAt: Date.now(), source: "batch-denied" }; });
      }
    }
    const summary = this.#analyzeFarm(farm);
    const targets = this.#slotsByState(farm, "empty", summary.serverNow);
    let count = 0;
    for (const item of targets) {
      if (this.#paused) break;
      await this.#request("POST", `/farm/slots/${item.slotIndex}/plant`, this.#actionBody("plant", { cropId: crop.id }), "逐地块补种");
      count += 1;
      await sleep(randomInt(250, 900));
    }
    return count;
  }

  #christmasPlan(farm, summary, access) {
    const emptySlots = this.#slotsByState(farm, "empty", summary.serverNow);
    const unlocked = Number(farm?.unlockedSlots ?? farm?.unlocked_slots) || 0;
    const total = unlocked > 0 ? unlocked : emptySlots.length;
    const exact = CHRISTMAS_PLAN.find((row) => row.total === total);
    const target = exact || (total <= 0 ? { snowbell: 0, main: 0 } : total <= 8 ? { snowbell: 1, main: total - 1 } : { snowbell: 2, main: total - 2 });
    if (!target.snowbell && !target.main) return null;
    const level = Number(findByKeys(farm, ["level", "farmLevel", "userLevel"]) || this.cfg.level || 14);
    const mainCrop = CHRISTMAS_MAIN_CROPS.find((crop) => level >= crop.level) || CHRISTMAS_MAIN_CROPS[CHRISTMAS_MAIN_CROPS.length - 1];
    // 只按「已有雪铃数量」补缺口，其余空地全部种主作物（主作物集合不含雪铃本身）
    const liveSlots = (Array.isArray(farm?.slots) ? farm.slots : []).slice(0, unlocked > 0 ? unlocked : undefined);
    const matches = (slot, crop) => this.#cropId(slot) === crop.id
      || String(slot?.cropName || slot?.crop_name || "") === crop.name;
    const existingSnowbell = liveSlots.filter((slot) => matches(slot, CHRISTMAS_SNOWBELL)).length;
    const missingSnowbell = Math.max(0, target.snowbell - existingSnowbell);
    const snowbellCount = Math.min(missingSnowbell, emptySlots.length);
    const mainCount = Math.max(0, emptySlots.length - snowbellCount);
    return {
      crops: [
        { ...CHRISTMAS_SNOWBELL, candidates: [CHRISTMAS_SNOWBELL.id], count: snowbellCount },
        { ...mainCrop, candidates: CHRISTMAS_MAIN_CROPS.filter((crop) => crop.level <= mainCrop.level).map((crop) => crop.id), count: mainCount },
      ].filter((crop) => crop.count > 0),
      emptySlots,
    };
  }

  async #plantChristmas(farm, plan) {
    let index = 0;
    for (const crop of plan.crops) {
      for (let offset = 0; offset < crop.count && index < plan.emptySlots.length; offset += 1, index += 1) {
        const item = plan.emptySlots[index];
        let lastError;
        for (const cropId of crop.candidates || [crop.id]) {
          if (this.#paused) return index;
          try {
            await this.#request("POST", `/farm/slots/${item.slotIndex}/plant`, this.#actionBody("plant", { cropId }), "圣诞补种");
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            if (!(/作物|等级|level|不存在|无效|不支持|会员|vip/i.test(errorMessage(error)) && error?.status === 400)) throw error;
          }
        }
        if (lastError) throw lastError;
        await sleep(randomInt(250, 900));
      }
    }
    return index;
  }

  #isSlotAccelerated(slot) {
    const used = Array.isArray(slot?.usedItemIds) ? slot.usedItemIds
      : (Array.isArray(slot?.used_item_ids) ? slot.used_item_ids : []);
    if (used.some((id) => String(id) === ACCELERATE_ITEM_ID)) return true;
    const explicit = slot?.usedAccelerate ?? slot?.used_accelerate ?? slot?.accelerated;
    if (explicit === true || Number(explicit) > 0) return true;
    const effects = Array.isArray(slot?.effects) ? slot.effects : [];
    return effects.some((effect) => String(effect?.type ?? effect?.id ?? effect?.name ?? effect)
      .toLowerCase().includes("acceler"));
  }

  async #accelerateAfterPlant(farm, access, plantedCount) {
    if (this.#paused || !(plantedCount > 0 && this.cfg.accelerateAfterPlant)) return 0;
    if (access?.isPremium) {
      try {
        const payload = await this.#request("POST", "/farm/actions/accelerate-all", this.#actionBody("accelerate-all"), "批量加速");
        const count = Number(payload?.data?.count ?? payload?.count ?? 0);
        const cost = Math.max(0, Number(payload?.data?.totalCost ?? count * ACCELERATE_COST) || 0);
        this.store.update((state) => { state.farm.stats.accelerates += count; });
        if (count > 0) {
          this.#recordProfit({ accelerateExpenses: cost });
          this.logger.info("farm", `加速成功 ${count} 块，费用 ${cost}，今日净收益 ${this.#dailyNetProfit()}`);
        }
        return count;
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 403].includes(error.status) || !/会员|vip|premium|一键.*专属/i.test(error.message)) {
          this.logger.warn("farm", `加速失败: ${errorMessage(error)}`);
          return 0;
        }
      }
    }
    if (this.#paused) return 0;
    const freshPayload = await this.#request("GET", "/farm", {}, "加速前刷新");
    const freshFarm = this.#farmFromResponse(freshPayload);
    const summary = this.#analyzeFarm(freshFarm);
    // 加速所有生长中且未加速过的地块（不是只加速刚种的 N 块）
    const targets = this.#slotsByState(freshFarm, "growing", summary.serverNow)
      .filter((item) => !this.#isSlotAccelerated(item.slot));
    let count = 0;
    for (const item of targets) {
      if (this.#paused) break;
      try {
        await this.#request("POST", `/farm/slots/${item.slotIndex}/item`, this.#actionBody("use-item", { itemId: ACCELERATE_ITEM_ID }), "逐地块加速");
        count += 1;
      } catch (error) {
        if (/加速|已使用|无需|不能|不可|accelerat/i.test(errorMessage(error))) continue;
        throw error;
      }
      if (count < targets.length) await sleep(randomInt(250, 900));
    }
    this.store.update((state) => { state.farm.stats.accelerates += count; });
    if (count > 0) {
      const cost = count * ACCELERATE_COST;
      this.#recordProfit({ accelerateExpenses: cost });
      this.logger.info("farm", `加速成功 ${count} 块，费用 ${cost}，今日净收益 ${this.#dailyNetProfit()}`);
    }
    return count;
  }

  async #maybeFestivalDaily(summary) {
    const today = chinaDateKey(summary.serverNow);
    if (today < FESTIVAL_START || today > FESTIVAL_END) return;
    if (this.state.festivalClaimedDate === today) return;
    try {
      await this.#request("POST", "/farm/festival/daily", this.#actionBody("festival-daily"), "领取今日铃礼");
      this.logger.info("farm", "今日铃礼已领取");
    } catch (error) {
      if (!/已领取|已领过|重复|已经/.test(errorMessage(error))) throw error;
      this.logger.info("farm", "今日铃礼今日已领取过");
    }
    this.store.update((state) => { state.farm.festivalClaimedDate = today; state.farm.stats.festivals += 1; });
    await this.store.flush();
  }

  #isEveningMature(timestamp, serverNow) {
    if (!Number.isFinite(timestamp)) return false;
    const date = new Date(timestamp);
    const beijing = new Date(date.getTime() + 8 * 60 * 60_000);
    const minutes = beijing.getUTCHours() * 60 + beijing.getUTCMinutes();
    return minutes >= Number(this.cfg.eveningStartMinutes ?? 1200) && minutes < 1440 && timestamp >= serverNow - 24 * 60 * 60_000;
  }

  #syncEveningPlan(summary) {
    this.store.update((state) => {
      const plan = state.farm.evening;
      const today = chinaDateKey(summary.serverNow);
      if (plan.pendingDate && (plan.pendingDate < today ||
          !this.#isEveningMature(plan.pendingMatureAt, summary.serverNow) ||
          chinaDateKey(plan.pendingMatureAt) !== plan.pendingDate)) {
        plan.pendingDate = "";
        plan.pendingMatureAt = 0;
      }
      const trigger = summary.mature > 0 ? summary.latestMatureAt : summary.nearestMatureAt;
      if (Number.isFinite(trigger) && this.#isEveningMature(trigger, summary.serverNow)) {
        const triggerDate = chinaDateKey(trigger);
        if (triggerDate >= today && triggerDate !== plan.lastPlantedDate && (!plan.pendingDate || trigger < plan.pendingMatureAt)) {
          plan.pendingDate = triggerDate;
          plan.pendingMatureAt = trigger;
        }
      }
    });
  }

  #shouldUseEveningCrop(summary) {
    const plan = this.state.evening || {};
    const today = chinaDateKey(summary.serverNow);
    return plan.pendingDate === today && plan.lastPlantedDate !== today &&
      plan.pendingMatureAt <= summary.serverNow && this.#isEveningMature(plan.pendingMatureAt, summary.serverNow);
  }

  #errorBackoff(streak, retryAfterMs = 0) {
    const base = 30_000;
    const capped = Math.min(this.cfg.maxErrorBackoffMs, base * (2 ** Math.min(Math.max(0, streak - 1), 5)));
    return Math.max(5000, Math.min(this.cfg.maxErrorBackoffMs, Math.max(capped, Number(retryAfterMs) || 0)));
  }

  #securityBackoff(streak, retryAfterMs = 0) {
    return this.#errorBackoff(streak, retryAfterMs);
  }

  #nextDelay(summary) {
    if (!Number.isFinite(summary.nearestRemainingMs)) return randomDelay(24 * 60_000, 40 * 60_000);
    const grace = randomDelay(1500, 40_000, 2.2);
    return clamp(summary.nearestRemainingMs + grace, Number(this.cfg.minCycleMs) || 12_000, Number(this.cfg.maxCycleMs) || 40 * 60_000);
  }
}
