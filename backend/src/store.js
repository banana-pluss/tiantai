import { chinaDateKey, readJson, writeJsonAtomic } from "./utils.js";
import { statSync } from "node:fs";

// The optional disk guard refreshes this file every five minutes. Never let a
// stale warning delay writes indefinitely. Explicit flushes always bypass it.
function diskPressure() {
  if (process.platform !== "linux") return false;
  try {
    const flag = statSync("/run/tiantai-binlog/pressure");
    return Date.now() - flag.mtimeMs < 12 * 60_000;
  } catch { return false; }
}

// Only durable fields participate in change detection. Keep the document
// format compatible with older versions, even when loading a legacy snapshot.
function durableState(state) {
  const { updatedAt, ...doc } = state;
  doc.territory = { ...doc.territory, clockOffsetMs: 0, lastFetchAt: {}, nextResultPollAt: 0 };
  doc.meta = { ...doc.meta };
  delete doc.meta.jobs;
  return JSON.stringify(doc);
}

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

// Preserve the last confirmed plan or pending attempt if persistence fails.
// Other sections can change while the write is queued, so never revert the whole store.
export async function saveSection(store, key, next) {
  const previous = store.get(key);
  store.update(state => { state[key] = next; });
  try { await store.flush(); }
  catch (error) {
    store.update(state => {
      if (state[key] !== next) return;
      if (previous === undefined) delete state[key];
      else state[key] = previous;
    });
    throw error;
  }
}

export class Store {
  constructor(file, logger, { interval = 30_000, pressure = diskPressure } = {}) {
    this.file = file;
    this.logger = logger;
    this.interval = interval;
    this.deferredMs = 0;
    this.pressure = pressure;
    this.timer = null;
    this.closed = false;
    this.dirty = false;
    this.lastSaved = null;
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
      this.lastSaved = durableState(this.state);
    }
    this.resetDaily();
    await this.save();
  }

  resetDaily() {
    const date = chinaDateKey();
    let changed = false;
    for (const key of ["farm", "territory"]) {
      if (this.state[key].date !== date) {
        changed = true;
        this.state[key].date = date;
        if (key === "territory") {
          delete this.state.territory.opponentHistory;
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
      changed = true;
      const prev = chinaDateKey(Date.now() - 24 * 3600 * 1000);
      if (profit && profit.date === prev) {
        this.state.farm.yesterdayProfit = { ...profit };
      } else if (!this.state.farm.yesterdayProfit || this.state.farm.yesterdayProfit.date !== prev) {
        this.state.farm.yesterdayProfit = { date: prev, harvestIncome: 0, seedExpenses: 0, doubleExpenses: 0, accelerateExpenses: 0, updatedAt: 0 };
      }
      this.state.farm.profit = { date, harvestIncome: 0, seedExpenses: 0, doubleExpenses: 0, accelerateExpenses: 0, updatedAt: 0 };
    }
    if (changed) this.#schedule();
  }

  get(section) {
    this.resetDaily();
    return this.state[section];
  }

  update(mutator) {
    if (this.closed) throw Error("账号状态已关闭");
    this.resetDaily();
    const result = mutator(this.state);
    this.#schedule();
    return result;
  }

  #schedule() {
    if (this.closed) return;
    this.dirty = true;
    // Fixed deadline from the first mutation, even under continuous updates.
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.deferredMs + this.interval < 300_000 && this.pressure()) {
        this.deferredMs += this.interval;
        this.#schedule();
        return;
      }
      this.save().catch(() => this.logger.error("store", "状态写入失败，将重试最新状态"));
    }, this.interval);
    this.timer.unref();
  }

  async save() {
    if (this.closed) throw Error("账号状态已关闭");
    clearTimeout(this.timer);
    this.timer = null;
    this.deferredMs = 0;
    const snapshot = durableState(this.state);
    this.dirty = false;
    // Compare inside the queue. A prior write may still commit or fail, and a
    // failed response may even mean MySQL committed but the reply was lost.
    this.writeQueue = this.writeQueue.catch(() => {}).then(async () => {
      if (snapshot === this.lastSaved) return;
      const updatedAt = Date.now();
      try {
        await writeJsonAtomic(this.file, { ...JSON.parse(snapshot), updatedAt }, 0o600);
        this.lastSaved = snapshot;
        this.state.updatedAt = updatedAt;
      } catch (error) {
        this.lastSaved = null;
        this.#schedule();
        throw error;
      }
    });
    return this.writeQueue;
  }

  flush() {
    return this.dirty ? this.save() : this.writeQueue;
  }

  dispose() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
