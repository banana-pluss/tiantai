import { chinaDateKey, readJson, writeJsonAtomic } from "./utils.js";

function defaultState() {
  const date = chinaDateKey();
  return {
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    farm: {
      date,
      actionToken: null,
      harvestWait: null,
      doubleHarvestWait: null,
      festivalClaimedDate: "",
      evening: { pendingDate: "", pendingMatureAt: 0, lastPlantedDate: "" },
      accountAccess: { isPremium: false, checkedAt: 0 },
      errorStreak: 0,
      stats: { harvests: 0, plants: 0, doubles: 0, accelerates: 0, festivals: 0 },
      profit: { date, harvestIncome: 0, seedExpenses: 0, doubleExpenses: 0, accelerateExpenses: 0, updatedAt: 0 },
      yesterdayProfit: { date: "", harvestIncome: 0, seedExpenses: 0, doubleExpenses: 0, accelerateExpenses: 0, updatedAt: 0 },
    },
    territory: {
      date,
      clockOffsetMs: 0,
      attackedSlots: [],
      pendingRounds: {},
      registerBackoffUntil: {},
      slotBackoffUntil: {},
      lastFetchAt: {},
      lastRegisterAtByRound: {},
      nextResultPollAt: 0,
      backoffUntil: 0,
      backoffHits: 0,
      errorStreak: 0,
      stats: { maps: 0, candidates: 0, registers: 0, attacks: 0, settles: 0, refills: 0 },
    },
    meta: {},
  };
}

export class Store {
  constructor(file, logger) {
    this.file = file;
    this.logger = logger;
    this.writeQueue = Promise.resolve();
    this.state = defaultState();
  }

  async init() {
    const loaded = await readJson(this.file, null);
    if (loaded && typeof loaded === "object") {
      this.state = {
        ...defaultState(),
        ...loaded,
        farm: { ...defaultState().farm, ...(loaded.farm || {}) },
        territory: { ...defaultState().territory, ...(loaded.territory || {}) },
      };
    }
    this.resetDaily();
    await this.save();
  }

  resetDaily() {
    const date = chinaDateKey();
    for (const key of ["farm", "territory"]) {
      if (this.state[key].date !== date) {
        this.state[key].date = date;
        if (key === "territory") {
          this.state.territory.attackedSlots = [];
          this.state.territory.stats = defaultState().territory.stats;
          this.state.territory.registerBackoffUntil = {};
          this.state.territory.slotBackoffUntil = {};
        } else {
          this.state.farm.stats = defaultState().farm.stats;
        }
      }
    }
    const profit = this.state.farm.profit;
    if (!profit || profit.date !== date) {
      const prev = chinaDateKey(Date.now() - 24 * 3600 * 1000);
      if (profit && profit.date === prev) {
        this.state.farm.yesterdayProfit = { ...profit };
      } else if (!this.state.farm.yesterdayProfit || this.state.farm.yesterdayProfit.date !== prev) {
        this.state.farm.yesterdayProfit = { date: prev, harvestIncome: 0, seedExpenses: 0, doubleExpenses: 0, accelerateExpenses: 0, updatedAt: 0 };
      }
      this.state.farm.profit = { date, harvestIncome: 0, seedExpenses: 0, doubleExpenses: 0, accelerateExpenses: 0, updatedAt: 0 };
    }
  }

  get(section) {
    this.resetDaily();
    return this.state[section];
  }

  update(mutator) {
    this.resetDaily();
    const result = mutator(this.state);
    this.state.updatedAt = Date.now();
    this.save().catch((error) => this.logger.error("store", `保存状态失败: ${error.message}`));
    return result;
  }

  save() {
    const snapshot = JSON.parse(JSON.stringify(this.state));
    this.writeQueue = this.writeQueue.catch(() => {}).then(() => writeJsonAtomic(this.file, snapshot, 0o600));
    return this.writeQueue;
  }

  async flush() {
    await this.writeQueue;
  }
}
