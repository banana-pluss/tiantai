import { createHash } from "node:crypto";
import { errorMessage, isRateLimitError, readJson, writeJsonAtomic } from "./utils.js";
import { prepareWinRateEngine, winRateWorkerCount, WINRATE_TRIALS } from "./winrate-engine.js";

// 两阶段模拟：先粗筛 quick 场，离决策阈值足够远就定档，擦边才跑满 full 场
const WIN_RATE_QUICK_TRIALS = 200;
const WIN_RATE_QUICK_MARGIN = 10;
// 实测与模拟偏差告警：样本数与偏差阈值
const WIN_RATE_DRIFT_SAMPLES = 20;
const WIN_RATE_DRIFT_LIMIT = 8;

/** 九职业（与官网 getRanking(classId) 一致） */
export const WIN_RATE_CLASSES = {
  blade_master: "剑魂",
  striker: "散打",
  nen_master: "气功师",
  berserker: "狂战士",
  elementalist: "元素师",
  crusader: "圣骑士",
  asura: "阿修罗",
  ranger: "漫游枪手",
  launcher: "枪炮师",
};

/** 请求节奏：gap=相邻请求起跑最小间隔，concurrency=同时进行中的请求数上限 */
export const WIN_RATE_SPEED_PRESETS = {
  safe: { gap: 1600, concurrency: 1, label: "稳健 1.6s/次 · 1 并发" },
  standard: { gap: 800, concurrency: 2, label: "标准 0.8s/次 · 2 并发" },
  fast: { gap: 450, concurrency: 3, label: "快速 0.45s/次 · 3 并发" },
};

const DEFAULT_SETTINGS = {
  speed: "standard",
  workers: 0,
  quickTrials: 0,
  autoRefreshEnabled: false,
  autoRefreshDays: 3,
  autoRefreshCalc: true,
  lastFullRefreshAt: 0,
};

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeSettings(input = {}) {
  const s = { ...DEFAULT_SETTINGS, ...(input && typeof input === "object" ? input : {}) };
  return {
    speed: Object.hasOwn(WIN_RATE_SPEED_PRESETS, s.speed) ? s.speed : "standard",
    workers: Math.max(0, Math.min(4, Math.floor(Number(s.workers) || 0))),
    // 两阶段粗筛场次：0 = 关闭（每组固定 1000 场）；>0 时先粗筛该场次，擦边再补满
    quickTrials: (() => {
      const n = Math.floor(Number(s.quickTrials));
      return Number.isFinite(n) && n >= 50 && n <= 500 ? n : 0;
    })(),
    autoRefreshEnabled: s.autoRefreshEnabled === true,
    autoRefreshDays: (() => {
      const n = Math.floor(Number(s.autoRefreshDays));
      return Number.isFinite(n) && n >= 1 && n <= 14 ? n : 3;
    })(),
    autoRefreshCalc: s.autoRefreshCalc !== false,
    lastFullRefreshAt: Math.max(0, Number(s.lastFullRefreshAt) || 0),
  };
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isDeepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 单账号状态：只有我方快照 + 胜率 + 设置；职业榜与对手快照在全局共享区 */
function defaultAccountState() {
  return {
    settings: normalizeSettings({}),
    me: 0,
    meName: "",
    meProfile: null,
    scores: {},
    outcomes: {},
    alerts: [],
  };
}

function defaultShared() {
  return {
    roster: { players: [], updated: 0 },
    profiles: {},
  };
}

function normalizeProfile(raw) {
  if (!isPlainObject(raw) || !isPlainObject(raw.data)) return null;
  if (typeof raw.hash !== "string" || !raw.hash) return null;
  return {
    id: raw.id,
    data: raw.data,
    stamp: Number(raw.stamp) || 0,
    hash: raw.hash,
  };
}

function normalizeAccountState(raw) {
  const base = defaultAccountState();
  if (!isPlainObject(raw)) return base;
  const outcomes = isPlainObject(raw.outcomes) ? raw.outcomes : {};
  const alerts = Array.isArray(raw.alerts) ? raw.alerts.slice(0, 20) : [];
  return {
    settings: normalizeSettings(raw.settings),
    me: Number(raw.me) || 0,
    meName: String(raw.meName || ""),
    meProfile: normalizeProfile(raw.meProfile),
    scores: isPlainObject(raw.scores) ? raw.scores : {},
    outcomes,
    alerts,
  };
}

function legacyAccount(raw) {
  return isPlainObject(raw) && (raw.roster !== undefined || raw.profiles !== undefined || raw.me === undefined);
}

function legacyFlatScores(raw, meId) {
  const scores = isPlainObject(raw?.scores) ? raw.scores : {};
  const nested = meId ? scores[String(meId)] : null;
  if (isPlainObject(nested)) return nested;
  const flat = {};
  for (const [key, value] of Object.entries(scores)) {
    if (Array.isArray(value)) flat[key] = value;
  }
  return flat;
}

/**
 * 把旧的「每账号各自一份名单+快照+胜率」文档升级为：
 *   shared = { roster, profiles }（全局共享职业榜与对手快照）
 *   accounts[id] = { settings, me, meName, meProfile, scores }（我方快照与胜率按账号区分）
 * 升级是幂等的，重复启动不会改动已升级的数据。
 */
function normalizeStoreDoc(doc) {
  let changed = false;
  if (!isPlainObject(doc.accounts)) {
    doc.accounts = {};
    changed = true;
  }
  if (!isPlainObject(doc.shared)) {
    doc.shared = defaultShared();
    changed = true;
  }
  const shared = doc.shared;
  if (!isPlainObject(shared.roster) || !Array.isArray(shared.roster.players)) {
    shared.roster = { players: [], updated: 0 };
    changed = true;
  } else if (!Number.isFinite(Number(shared.roster.updated))) {
    shared.roster.updated = 0;
    changed = true;
  }
  if (!isPlainObject(shared.profiles)) {
    shared.profiles = {};
    changed = true;
  }
  for (const [key, row] of Object.entries(shared.profiles)) {
    const profile = normalizeProfile(row);
    if (!profile) {
      delete shared.profiles[key];
      changed = true;
    } else if (!isDeepEqual(profile, row)) {
      shared.profiles[key] = profile;
      changed = true;
    }
  }

  let bestRoster = { players: shared.roster.players, updated: Number(shared.roster.updated) || 0 };
  for (const [accountId, raw] of Object.entries(doc.accounts)) {
    if (!legacyAccount(raw)) {
      const normalized = normalizeAccountState(raw);
      if (!isDeepEqual(normalized, raw)) {
        doc.accounts[accountId] = normalized;
        changed = true;
      }
      continue;
    }
    changed = true;
    const lr = isPlainObject(raw.roster) && Array.isArray(raw.roster.players) ? raw.roster : null;
    const lp = isPlainObject(raw.profiles) ? raw.profiles : {};
    let meId = Number(lr?.me) || 0;
    if (!meId) {
      const nestedKey = Object.keys(isPlainObject(raw.scores) ? raw.scores : {}).find((key) => isPlainObject(raw.scores[key]));
      meId = Number(nestedKey) || 0;
    }
    const meName = String(lr?.meName || "");
    const updated = Number(lr?.updated) || 0;
    if (lr && lr.players.length && (!bestRoster.players.length || updated > bestRoster.updated)) {
      bestRoster = { players: lr.players, updated };
    }
    for (const [pid, row] of Object.entries(lp)) {
      if (meId && String(pid) === String(meId)) continue; // 我方（attacker）快照按账号保存，不放进共享区
      const profile = normalizeProfile(row);
      if (!profile) continue;
      const existing = shared.profiles[String(pid)];
      if (!existing || (Number(profile.stamp) || 0) > (Number(existing.stamp) || 0)) {
        shared.profiles[String(pid)] = profile;
      }
    }
    doc.accounts[accountId] = {
      settings: normalizeSettings(raw.settings),
      me: meId,
      meName,
      meProfile: meId ? normalizeProfile(lp[String(meId)]) : null,
      scores: legacyFlatScores(raw, meId),
    };
  }
  const nextRoster = { players: bestRoster.players, updated: Number(bestRoster.updated) || 0 };
  if (!isDeepEqual(shared.roster, nextRoster)) {
    shared.roster = nextRoster;
    changed = true;
  }
  return changed;
}

/**
 * 胜率库文档存储：全量 MySQL 模式下写入运行库 settings（label=winrate，加密），
 * 文件模式写入 data 目录 winrate.json；与通知配置/熔炉/光暗等模块同一套路。
 * 文档内 shared 为全局共享的职业榜与对手快照；accounts 按游戏账号保存我方快照、胜率与设置。
 */
export async function createWinRateStore({ storage = null, file, logger = null }) {
  const target = storage?.globalDoc("winrate") ?? file;
  let doc = await readJson(target, null);
  if (!isPlainObject(doc)) doc = {};
  const migrated = normalizeStoreDoc(doc);
  let writing = Promise.resolve();
  let dirty = migrated;
  let revision = 0;
  function markDirty() {
    dirty = true;
    revision += 1;
  }
  function flush() {
    const task = writing.catch(() => {}).then(async () => {
      if (!dirty) return;
      dirty = false;
      try {
        await writeJsonAtomic(target, doc);
      } catch (error) {
        dirty = true;
        throw error;
      }
    });
    writing = task.catch(() => {});
    return task;
  }
  return {
    doc,
    shared: doc.shared,
    get revision() { return revision; },
    state(accountId) {
      const raw = doc.accounts[accountId];
      if (!isPlainObject(raw) || legacyAccount(raw) || !raw.settings || !isPlainObject(raw.scores)) {
        doc.accounts[accountId] = normalizeAccountState(raw);
      }
      const state = doc.accounts[accountId];
      if (!isPlainObject(state.scores)) state.scores = {};
      if (!isPlainObject(state.settings)) state.settings = normalizeSettings({});
      return state;
    },
    markDirty,
    flush,
    async remove(accountId) {
      if (!Object.hasOwn(doc.accounts, accountId)) return;
      delete doc.accounts[accountId];
      markDirty();
      await flush();
    },
  };
}

const duelDecode = (value) => (typeof value === "string" ? JSON.parse(value) : value);

function arrayField(value, field) {
  const data = duelDecode(value);
  if (!Array.isArray(data)) throw Error(field + "格式异常");
  return data;
}

export function sha256Json(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** 从 prepareBattle 的快照里抽取用于模拟的单方数据（与油猴版一致） */
export function extractSide(data, isAttack, player) {
  const raw = isAttack ? data.attacker : data.defender;
  if (data.isPVE !== false || data.meridianScene !== "pvp_duel" || raw?.user_id !== player.id || raw.nickname !== player.name) {
    throw Error("角色或场景已变化，请刷新职业榜");
  }
  const { user_id, nickname, level, str_attr, agi_attr, spd_attr, max_hp } = raw;
  if (![max_hp, str_attr, agi_attr, spd_attr].every(Number.isFinite) || max_hp <= 0) throw Error("角色属性不完整");
  const weapons = arrayField(raw.weapons, "武器").map((w) => {
    if (typeof w === "string") return { name: w, enhance: 0, beads: [] };
    const beads = arrayField(w.beads ?? [], "魂珠");
    if (!w.name || beads.some((b) => !b?.type || !Number.isInteger(b.level))) throw Error("武器或魂珠不完整");
    return { ...w, beads };
  });
  const fighter = { user_id, nickname, level, str_attr, agi_attr, spd_attr, max_hp, weapons, skills: arrayField(raw.skills, "技能") };
  if (raw.meridian) {
    const m = duelDecode(raw.meridian);
    if (m.scene !== "pvp_duel") throw Error("紫府场景异常");
    fighter.meridian = { ...m, slots: arrayField(m.slots, "紫府") };
  }
  if (raw.mercenarySnapshot) {
    const m = duelDecode(raw.mercenarySnapshot);
    if (m.scene !== "pvp_duel") throw Error("佣兵场景异常");
    fighter.mercenarySnapshot = { ...m };
    if (m.assist) fighter.mercenarySnapshot.assist = { ...m.assist, books: arrayField(m.assist.books, "天书") };
  }
  return {
    fighter,
    gang: (isAttack ? data.gangContext : data.defGangContext) ?? null,
    mentor: (isAttack ? data.mentorContext : data.defMentorContext) ?? null,
    equipment: (isAttack ? data.atkEquipCtx : data.defEquipCtx) ?? null,
    ...(isAttack ? { marriage: data.marriageContext ?? null, classRaw: data.classRaw ?? null, realm: data.realmCtx ?? null } : {}),
  };
}

export function battleInput(attacker, defender) {
  return {
    isPVE: false,
    meridianScene: "pvp_duel",
    attacker: attacker.fighter,
    defender: defender.fighter,
    gangContext: attacker.gang,
    defGangContext: defender.gang,
    mentorContext: attacker.mentor,
    defMentorContext: defender.mentor,
    atkEquipCtx: attacker.equipment,
    defEquipCtx: defender.equipment,
    marriageContext: attacker.marriage ?? null,
    classRaw: attacker.classRaw ?? null,
    realmCtx: attacker.realm ?? null,
  };
}

/** 极简并发池：最多 concurrency 个 worker 并行处理 items；shouldAbort 返回 true 时尽快收手 */
async function runPool(items, concurrency, worker, shouldAbort) {
  let next = 0;
  const size = Math.max(1, Math.min(Number(concurrency) || 1, items.length || 1));
  const runners = [];
  for (let i = 0; i < size; i += 1) {
    runners.push((async () => {
      while (true) {
        if (shouldAbort?.()) return;
        const index = next;
        next += 1;
        if (index >= items.length) return;
        await worker(items[index], index);
      }
    })());
  }
  await Promise.all(runners);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 单个游戏账号的胜率库视图：
 * - 全局共享：职业榜（九职业名单）与对手快照（defender 侧），所有游戏账号复用同一份；
 * - 按账号区分：我方快照（attacker 侧）、「我 vs 对手」胜率、请求节奏/并发/定时重抓设置。
 */
export class WinRateService {
  constructor({ account, store, logger, pacer = null, autoAdapt = true }) {
    this.account = account;
    this.store = store;
    this.logger = logger;
    // 与抢地盘共用同一条限频预算：写请求优先，胜率快照让路
    this.pacer = pacer;
    // 官网发版后是否允许自动发现新的战斗模块（可用 config.winrate.autoAdapt=false 关闭）
    this.autoAdapt = autoAdapt !== false;
    this.data = store.state(account.id);
    this.job = null;
    this.stop = false;
    this.progress = { label: "", done: 0, total: 0, message: "", reused: 0, startedAt: 0 };
    this.nextSlotAt = 0;
    this.engine = null;
    this.engineReady = false;
    this.engineError = "";
    this.engineVersion = "";
    this.engineRetryAt = 0;
    this.nameIndexCache = null;
    this.flushCounter = 0;
    this.lastFlushAt = 0;
    this.autoRetryAt = 0;
    this.startedAt = Date.now();
  }

  get settings() { return this.data.settings; }
  get roster() { return this.store.shared.roster; }
  get profiles() { return this.store.shared.profiles; }
  get myProfile() { return this.data.meProfile; }
  get scores() { return this.data.scores; }

  speedPreset() {
    return WIN_RATE_SPEED_PRESETS[this.settings.speed] || WIN_RATE_SPEED_PRESETS.standard;
  }

  invalidate() { this.nameIndexCache = null; }

  async persist(immediate = false) {
    this.store.markDirty();
    this.flushCounter += 1;
    if (!immediate && this.flushCounter < 15 && Date.now() - this.lastFlushAt < 8000) return;
    this.flushCounter = 0;
    this.lastFlushAt = Date.now();
    try {
      await this.store.flush();
    } catch (error) {
      this.logger?.warn("winrate", `胜率数据写入失败（稍后重试）: ${errorMessage(error)}`);
    }
  }

  #api() {
    if (!this.account?.api || !this.account?.signer || this.account.hasSecrets === false) {
      throw Error("游戏账号未登录或未启动，请先在面板「续登」后再操作胜率库");
    }
    return this.account.api;
  }

  /** 请求起跑排队：按当前节奏的间隔分配下一次请求的起跑时刻 */
  #acquireSlot() {
    const now = Date.now();
    const at = Math.max(now, this.nextSlotAt);
    this.nextSlotAt = at + this.speedPreset().gap;
    const wait = at - now;
    return wait <= 0 ? Promise.resolve() : sleep(wait);
  }

  async #request(task, label = "") {
    await this.#acquireSlot();
    if (this.stop) throw Error("已暂停");
    await this.#waitBudget();
    let payload;
    try {
      payload = await task(this.#api());
    } catch (error) {
      if (isRateLimitError(error)) {
        // 官网按 IP 限频：所有账号一起退避，避免继续叠加请求
        this.pacer?.noteRateLimit?.();
        this.logger?.warn("winrate", `官网限频，胜率库请求退避：${errorMessage(error)}`);
      }
      throw error;
    }
    if (!payload || payload.success === false) {
      const message = payload?.message || payload?.error || `${label || "官网接口"}未返回有效数据，请稍后重试`;
      if (/限频|过于频繁|too many|rate limit/i.test(String(message))) this.pacer?.noteRateLimit?.();
      throw Error(message);
    }
    return payload.data !== undefined ? payload.data : payload;
  }

  /** 写请求优先：抢地盘/帮派正在写、或官网限频冷却中时，胜率快照请求先让路 */
  async #waitBudget() {
    const pacer = this.pacer;
    if (!pacer?.readBlocked) return;
    for (let i = 0; i < 900; i += 1) {
      if (!pacer.readBlocked()) return;
      await sleep(Math.min(2000, Math.max(300, pacer.leftMs?.() || 500)));
      if (this.stop) throw Error("已暂停");
    }
  }

  // ---- 三个基础任务 ----

  async jobRanks() {
    const me = await this.#request((api) => api.get("/qpet/character", {}, { retries: 1, label: "胜率库-角色" }), "读取角色");
    if (!me || !Number.isSafeInteger(Number(me.user_id))) throw Error("读取账号信息失败，请稍后重试");
    const classEntries = Object.entries(WIN_RATE_CLASSES);
    const preset = this.speedPreset();
    this.progress.total = classEntries.length;
    this.progress.label = `读取九职业榜（${preset.label}）`;
    const rowsByClass = new Array(classEntries.length);
    await runPool(classEntries, preset.concurrency, async ([cls, name], index) => {
      if (this.stop) return;
      const rows = await this.#request((api) => api.get("/qpet/ranking", { classId: cls }, { retries: 1, label: `胜率库-${name}榜` }), `${name}榜`);
      if (!Array.isArray(rows) || !rows.length) throw Error(name + "榜暂不可用，已保留原名单");
      rowsByClass[index] = { cls, name, rows };
      this.progress.done += 1;
    }, () => this.stop);
    if (this.stop) return;
    const players = [];
    const ids = new Set();
    for (const item of rowsByClass) {
      if (!item) throw Error("职业榜数据不完整，已保留原名单");
      const { cls, name, rows } = item;
      for (const row of rows.slice(0, 50)) {
        const id = row.user_id;
        const rank = Number(row.rank_num);
        if (!Number.isSafeInteger(id) || ids.has(id) || !row.pet_name || !Number.isInteger(rank) || rank < 1 || rank > 50) {
          throw Error(name + "榜排名或身份异常，已保留原名单");
        }
        ids.add(id);
        players.push({ id, rank, name: row.pet_name, cls, level: row.level });
      }
    }
    // 共享职业榜更新：掉榜或改名的玩家，清掉共享对手快照，并清理所有账号里对应的旧胜率
    const oldPlayers = Array.isArray(this.roster.players) ? this.roster.players : [];
    const oldName = new Map(oldPlayers.map((p) => [String(p.id), p?.name || ""]));
    const renamed = new Set();
    for (const p of players) {
      const key = String(p.id);
      if (oldName.has(key) && oldName.get(key) !== p.name) renamed.add(key);
    }
    for (const key of Object.keys(this.profiles)) {
      if (!ids.has(Number(key)) || renamed.has(key)) delete this.profiles[key];
    }
    // 清理所有游戏账号里已掉榜或已改名玩家的旧胜率（共享快照变化后各账号的胜率复用判定会一并失效）
    for (const accountId of Object.keys(this.store.doc.accounts)) {
      const state = this.store.state(accountId);
      for (const key of Object.keys(state.scores)) {
        if (!ids.has(Number(key)) || renamed.has(key)) delete state.scores[key];
      }
    }
    this.store.shared.roster = { players, updated: Date.now() };
    this.data.me = Number(me.user_id);
    this.data.meName = String(me.nickname || "");
    this.invalidate();
    this.progress.message = `已更新职业榜 ${players.length} 人`;
    this.logger?.info("winrate", `${this.progress.message}（全局共享，未请求任何对战）`);
    await this.persist(true);
  }

  async jobProfiles(full = false, options = {}) {
    const refreshMe = options.refreshMe === true;
    const scheduled = options.scheduled === true;
    const players = Array.isArray(this.roster?.players) ? this.roster.players : [];
    if (!players.length) throw Error("名单为空：请先点「刷新职业榜」");
    const me = await this.#request((api) => api.get("/qpet/character", {}, { retries: 1, label: "胜率库-角色" }), "读取角色");
    const ownId = Number(me?.user_id);
    const ownName = String(me?.nickname || "");
    if (!Number.isSafeInteger(ownId) || !ownName) throw Error("读取账号信息失败，请稍后重试");
    const own = { id: ownId, name: ownName };
    if (this.data.me && Number(this.data.me) !== ownId) throw Error("读取账号已变化，请重新刷新职业榜");
    if (!this.data.me) {
      this.data.me = ownId;
      this.data.meName = ownName;
    } else if (this.data.meName !== ownName) {
      this.logger?.info("winrate", `账号 ${this.account?.name || this.data.me} 角色名已更新：${this.data.meName} → ${ownName}`);
      this.data.meName = ownName;
    }
    const meId = Number(this.data.me);
    const opponents = players.filter((p) => Number(p.id) !== meId);
    const targets = opponents.filter((p) => full || !this.profiles[String(p.id)]);
    // 共享缓存里对手快照已齐全，但需要本账号的我方快照（首次配置，或定时任务强制刷新）：借任意一名对手抓一次快照
    const needMe = !this.data.meProfile || refreshMe;
    if (!full && needMe && !targets.length) {
      const opponent = opponents[0];
      if (opponent) targets.push(opponent);
    }
    if (!targets.length) {
      this.progress.message = scheduled
        ? "共享对手配置较新，且本账号我方快照已是最新"
        : full ? "名单里没有可抓取的对手，请先刷新职业榜" : "对手配置已齐全，可直接点「计算胜率」";
      return { ok: 0, failed: 0, total: 0 };
    }
    if (!Number.isFinite(Number(me.stamina)) || Number(me.stamina) < 10) throw Error("当前体力不足 10 点，未消耗道具");
    await this.#prepareEngine();
    const preset = this.speedPreset();
    this.progress.total = targets.length;
    this.progress.done = 0;
    this.progress.label = `${full ? "全量重抓配置" : scheduled ? "刷新我方快照（共享对手配置较新）" : needMe ? "读取我方与对手配置" : "读取对战配置"}（${preset.label}）`;
    let failed = 0;
    let okCount = 0;
    let lastFail = "";
    let fatal = null;
    await runPool(targets, preset.concurrency, async (p) => {
      if (fatal) return;
      try {
        const data = await this.#request(
          (api) => api.post("/qpet/battle/prepare", { isNpc: false, targetUserId: p.id }, { timeoutMs: 20000, label: `胜率库-快照 ${p.name}` }),
          "读取对战快照",
        );
        const stamp = Date.now();
        const a = extractSide(data, true, own);
        const d = extractSide(data, false, p);
        const meRow = { id: a.fighter.user_id, data: a, stamp, hash: sha256Json(a) };
        const defRow = { id: d.fighter.user_id, data: d, stamp, hash: sha256Json(d) };
        this.data.meProfile = meRow;
        // 只有仍在本轮名单里的对手快照写入全局共享缓存
        if (players.some((q) => q.id === p.id)) this.profiles[String(defRow.id)] = defRow;
        this.invalidate();
        okCount += 1;
        this.progress.done += 1;
        await this.persist();
      } catch (error) {
        if (this.stop) return;
        lastFail = errorMessage(error);
        if (/账号|体力|暂停|已切换|切换|未登录/.test(lastFail)) {
          fatal = fatal || error;
          return;
        }
        failed += 1;
        this.progress.done += 1;
      }
    }, () => this.stop || !!fatal);
    if (fatal) throw fatal;
    if (this.stop) return { ok: okCount, failed, total: targets.length, stopped: true };
    const skippedOpponents = scheduled ? Math.max(0, opponents.length - targets.length) : 0;
    this.progress.message = full
      ? `全量重抓完成：成功 ${okCount}/${targets.length}${failed ? `，失败 ${failed}（${lastFail}）` : ""}；对手快照已写入共享缓存，未提交战斗结算`
      : scheduled
        ? `定时重抓完成：共享对手配置较新，跳过 ${skippedOpponents} 名对手快照重抓，已刷新我方快照${failed ? `，失败 ${failed}（${lastFail}）` : ""}；未提交战斗结算`
        : `配置已补齐：成功 ${okCount}，失败 ${failed}${failed ? `（${lastFail}）` : ""}；对手快照写入共享缓存，未提交战斗结算`;
    this.logger?.info("winrate", this.progress.message);
    await this.persist(true);
    return { ok: okCount, failed, total: targets.length, skippedOpponents };
  }

  async jobCalc() {
    const meId = Number(this.data.me);
    const meProfile = this.data.meProfile;
    if (!meId || !meProfile) throw Error("缺少我的配置快照：请先点「补齐配置」或「全量重抓」");
    const engine = this.engineReady && this.engine ? this.engine : await this.#prepareEngine();
    if (!engine) throw Error(this.engineError || "官网战斗引擎不可用，请稍后重试");
    this.engine = engine;
    const players = Array.isArray(this.roster?.players) ? this.roster.players : [];
    const defenders = players.filter((p) => Number(p.id) !== meId && this.profiles[String(p.id)]);
    if (!defenders.length) throw Error("还没有任何对手配置，请先点「补齐配置」");
    const myHash = meProfile.hash;
    const values = this.data.scores;
    const engineVersion = this.engineVersion || "";
    const decision = this.#decisionThreshold();
    const concurrency = winRateWorkerCount(this.settings.workers);
    this.progress.total = defenders.length;
    this.progress.done = 0;
    this.progress.reused = 0;
    const quick = Number(this.settings.quickTrials) || 0;
    this.progress.label = `离线计算（${concurrency} 并发 · ${quick ? `粗筛 ${quick} 场，擦边补满 ${WINRATE_TRIALS} 场` : `每组 ${WINRATE_TRIALS} 场`}）`;
    let fatal = null;
    await runPool(defenders, concurrency, async (d) => {
      if (fatal) return;
      try {
        const profile = this.profiles[String(d.id)];
        const old = values[String(d.id)];
        // 复用条件：配置指纹一致、引擎版本一致（官网换版后旧结果必须重算）、
        // 实际场次与当前粗筛设置一致（改了两阶段设置就重算一次）
        if (Array.isArray(old) && old[3] === myHash && old[4] === profile.hash
          && old[5] === engineVersion && (Number(old[6]) || WINRATE_TRIALS) === (quick || WINRATE_TRIALS)) {
          this.progress.reused += 1;
          this.progress.done += 1;
          return;
        }
        const result = await this.engine.run(battleInput(meProfile.data, profile.data), {
          quick: Number(this.settings.quickTrials) || 0,
          trials: WINRATE_TRIALS,
          threshold: decision.threshold,
          margin: decision.margin,
        });
        if (this.stop) return;
        const played = Number(result.trials) || WINRATE_TRIALS;
        values[String(d.id)] = [result.wins, result.draws, Date.now(), myHash, profile.hash, engineVersion, played];
        this.progress.done += 1;
        await this.persist();
      } catch (error) {
        if (this.stop) return;
        fatal = fatal || error;
      }
    }, () => this.stop || !!fatal);
    if (fatal) throw fatal;
    if (this.stop) return;
    // 清掉已不在名单/配置里的旧分数键，避免账号数据无限增长
    const validIds = new Set(defenders.map((p) => String(p.id)));
    for (const key of Object.keys(values)) {
      if (!validIds.has(key)) delete values[key];
    }
    this.invalidate();
    this.progress.message = `胜率已算完 ${this.progress.done} 组（复用 ${this.progress.reused} 组），可开启胜率过滤`;
    this.logger?.info("winrate", this.progress.message);
    await this.persist(true);
  }

  /** 共享对手快照是否仍在有效期内：全部对手都有快照，且最旧的快照也在本账号重抓间隔（按天）之内 */
  #sharedProfilesFresh() {
    const players = Array.isArray(this.roster?.players) ? this.roster.players : [];
    if (!players.length) return false;
    const meId = Number(this.data.me);
    const opponents = players.filter((p) => Number(p.id) !== meId);
    if (!opponents.length) return true;
    const days = Math.max(1, Number(this.settings.autoRefreshDays) || 3);
    const cutoff = Date.now() - days * 86400000;
    return opponents.every((p) => {
      const profile = this.profiles[String(p.id)];
      return !!profile && (Number(profile.stamp) || 0) >= cutoff;
    });
  }

  /**
   * 全量重抓：手动触发时始终重抓全部对手快照；定时触发（auto=true）时若全局共享对手快照仍在有效期内，
   * 跳过对手快照重抓，只刷新我方快照并按指纹重算过期胜率。
   */
  async jobFullRefresh(auto = false) {
    if (!(this.roster?.players || []).length) {
      this.progress.label = "名单为空，先刷新职业榜";
      await this.jobRanks();
    }
    if (this.stop) return;
    let stats;
    if (auto && this.#sharedProfilesFresh()) {
      this.logger?.info("winrate", `定时重抓：共享对手配置仍在有效期内（${Math.max(1, Number(this.settings.autoRefreshDays) || 3)} 天），跳过对手快照重抓，仅刷新我方快照`);
      stats = await this.jobProfiles(false, { refreshMe: true, scheduled: true });
    } else {
      stats = await this.jobProfiles(true);
    }
    if (this.stop || !stats || stats.stopped) return;
    if (stats.total > 0 && stats.ok === 0) throw Error(`重抓失败：${this.progress.message || "请稍后重试"}`);
    this.settings.lastFullRefreshAt = Date.now();
    await this.persist(true);
    if (this.settings.autoRefreshCalc !== false) {
      this.progress.label = "重抓完成，开始重算胜率";
      await this.jobCalc();
    }
  }

  // ---- 任务调度 ----

  startJob(kind, options = {}) {
    if (!["ranks", "profiles", "calc", "refresh"].includes(kind)) throw Error("未知的胜率库任务");
    if (this.job) throw Error("已有胜率库任务进行中，请等待完成或先暂停");
    this.#api();
    this.stop = false;
    this.job = kind;
    this.progress = {
      label: kind === "ranks" ? "准备刷新职业榜" : kind === "profiles" ? "准备补齐配置" : kind === "refresh" ? "准备全量重抓" : "准备计算胜率",
      done: 0,
      total: 0,
      message: "",
      reused: 0,
      startedAt: Date.now(),
    };
    this.logger?.info("winrate", `开始任务：${this.progress.label}`);
    const task = (async () => {
      try {
        if (kind === "ranks") await this.jobRanks();
        else if (kind === "profiles") await this.jobProfiles(false);
        else if (kind === "refresh") await this.jobFullRefresh(options.auto === true);
        else await this.jobCalc();
      } catch (error) {
        if (!this.stop) {
          this.progress.message = errorMessage(error);
          this.logger?.error("winrate", `胜率库任务失败：${this.progress.message}`);
        }
      } finally {
        if (this.stop) {
          this.progress.message = kind === "calc"
            ? "已暂停，进度已保存；再点「计算胜率」续算"
            : kind === "refresh"
              ? "已暂停；再点「立即全量重抓」或对应按钮继续"
              : kind === "profiles"
                ? "已暂停，进度已保存；再点「补齐配置」继续"
                : "已暂停";
        }
        this.stop = false;
        this.job = null;
        await this.persist(true);
      }
    })();
    return task;
  }

  stopJob() {
    if (!this.job) return false;
    this.stop = true;
    return true;
  }

  updateSettings(patch = {}) {
    const next = { ...this.settings };
    if (patch.speed !== undefined) {
      if (!Object.hasOwn(WIN_RATE_SPEED_PRESETS, patch.speed)) throw Error("未知的请求节奏档位");
      next.speed = patch.speed;
    }
    if (patch.workers !== undefined) next.workers = clampNumber(patch.workers, 0, 4, 0);
    // 两阶段粗筛场次：0 = 关闭（每组固定 1000 场）
    if (patch.quickTrials !== undefined) next.quickTrials = clampNumber(patch.quickTrials, 0, 500, 0);
    if (typeof patch.autoRefreshEnabled === "boolean") next.autoRefreshEnabled = patch.autoRefreshEnabled;
    if (patch.autoRefreshDays !== undefined) next.autoRefreshDays = clampNumber(patch.autoRefreshDays, 1, 14, 3);
    if (typeof patch.autoRefreshCalc === "boolean") next.autoRefreshCalc = patch.autoRefreshCalc;
    this.data.settings = normalizeSettings(next);
    this.store.markDirty();
    this.logger?.info(
      "winrate",
      `胜率库设置已保存：节奏 ${WIN_RATE_SPEED_PRESETS[this.data.settings.speed].label} · 计算并发 ${winRateWorkerCount(this.data.settings.workers)} 路 · 两阶段粗筛 ${this.data.settings.quickTrials ? `${this.data.settings.quickTrials} 场` : "关"} · 定时全量重抓 ${this.data.settings.autoRefreshEnabled ? `每 ${this.data.settings.autoRefreshDays} 天` : "关"} · 重抓后重算 ${this.data.settings.autoRefreshCalc ? "开" : "关"}`,
    );
    return this.store.flush().then(() => this.view());
  }

  /** 定时全量重抓检查（由主进程每分钟调用） */
  /** 准备战斗引擎：官网发版后会自动重新适配；失败时记录错误并安排 10 分钟后重试 */
  async #prepareEngine() {
    if (this.engineReady && this.engine) return this.engine;
    try {
      const engine = await prepareWinRateEngine({ logger: this.logger, allowDiscover: this.autoAdapt });
      this.engine = engine;
      this.engineReady = true;
      const changed = this.engineVersion !== (engine.version || "");
      this.engineVersion = engine.version || "";
      this.engineError = "";
      this.engineRetryAt = 0;
      if (changed) this.invalidate();
      return engine;
    } catch (error) {
      this.engineReady = false;
      this.engineError = errorMessage(error);
      this.engineRetryAt = Date.now() + 10 * 60 * 1000;
      this.logger?.warn("winrate", `官网战斗引擎准备失败（10 分钟后自动重试）：${this.engineError}`);
      return null;
    }
  }

  /** 引擎恢复后自动补算过期胜率（受「重抓后自动重算」开关控制） */
  async #healEngine() {
    const engine = await this.#prepareEngine();
    if (!engine) return;
    const counts = this.summary().counts;
    if (counts.stale <= 0) return;
    if (this.settings.autoRefreshCalc === false) return;
    if (this.job) return;
    this.logger?.info("winrate", `官网战斗引擎已恢复（${this.engineVersion}），自动重算 ${counts.stale} 条过期胜率`);
    try {
      this.startJob("calc");
    } catch (error) {
      this.logger?.warn("winrate", `自动重算未开始：${errorMessage(error)}`);
    }
  }

  autoTick() {
    // 引擎自愈：官网发版导致引擎不可用时，后台自动重新适配并补算过期胜率
    if (this.engineError && !this.job && Date.now() >= this.engineRetryAt) {
      void this.#healEngine();
    }
    const s = this.settings;
    if (s.autoRefreshEnabled !== true) return;
    if (this.job) return;
    if (!this.account?.api) return;
    if (Date.now() < this.autoRetryAt) return;
    const last = Number(s.lastFullRefreshAt) || 0;
    if (Date.now() - last < s.autoRefreshDays * 86400000) return;
    this.autoRetryAt = Date.now() + 30 * 60 * 1000;
    this.logger?.info("winrate", `已到定时全量重抓时间（每 ${s.autoRefreshDays} 天，上次 ${last ? new Date(last).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "从未执行"}），自动开始`);
    try {
      this.startJob("refresh", { auto: true });
    } catch (error) {
      this.logger?.warn("winrate", `定时全量重抓未能开始：${errorMessage(error)}`);
    }
  }

  // ---- 实测回灌与偏差告警 ----

  /** 记录一条真实攻打结果（我方视角）：用于校准离线模拟 */
  recordOutcome({ id = "", name = "", won = null } = {}) {
    if (won === null || won === undefined) return;
    const key = String(id || name || "").trim();
    if (!key) return;
    if (!isPlainObject(this.data.outcomes)) this.data.outcomes = {};
    const row = isPlainObject(this.data.outcomes[key]) ? this.data.outcomes[key] : { wins: 0, losses: 0, at: 0, name: "" };
    if (won) row.wins = (Number(row.wins) || 0) + 1;
    else row.losses = (Number(row.losses) || 0) + 1;
    row.at = Date.now();
    if (name) row.name = String(name);
    this.data.outcomes[key] = row;
    this.#checkOutcomeDrift(key, row);
    this.invalidate();
    void this.persist();
  }

  /** 实测与模拟偏差过大（通常意味着官网改版或模拟失真）→ 标记重算并告警 */
  #checkOutcomeDrift(key, row) {
    const total = (Number(row.wins) || 0) + (Number(row.losses) || 0);
    if (total < WIN_RATE_DRIFT_SAMPLES) return;
    const arr = this.data.scores?.[key];
    if (!Array.isArray(arr)) return;
    const trials = Number(arr[6]) || WINRATE_TRIALS;
    const simulated = (Number(arr[0]) / Math.max(1, trials)) * 100;
    const observed = ((Number(row.wins) || 0) / total) * 100;
    const diff = Math.abs(simulated - observed);
    if (diff < WIN_RATE_DRIFT_LIMIT) return;
    delete this.data.scores[key];
    if (!Array.isArray(this.data.alerts)) this.data.alerts = [];
    this.data.alerts.unshift({
      id: key,
      name: String(row.name || key),
      simulated: Math.round(simulated * 10) / 10,
      observed: Math.round(observed * 10) / 10,
      samples: total,
      at: Date.now(),
      text: `实测 ${observed.toFixed(1)}% 与模拟 ${simulated.toFixed(1)}% 偏差 ${diff.toFixed(1)} 个点，已标记重算`,
    });
    if (this.data.alerts.length > 20) this.data.alerts.length = 20;
    this.logger?.warn("winrate", `胜率偏差告警：${row.name || key} 实测 ${observed.toFixed(1)}% vs 模拟 ${simulated.toFixed(1)}%，已标记重算`);
  }

  /** 单个对手的实测统计 */
  #observedRow(id) {
    const row = this.data.outcomes?.[id];
    if (!row) return null;
    const wins = Number(row.wins) || 0;
    const losses = Number(row.losses) || 0;
    const total = wins + losses;
    return { wins, losses, samples: total, rate: total ? Math.round((wins / total) * 1000) / 10 : null };
  }

  /** 实测样本汇总 */
  #outcomeStats() {
    const outcomes = this.data.outcomes || {};
    let samples = 0;
    let wins = 0;
    for (const row of Object.values(outcomes)) {
      const w = Number(row?.wins) || 0;
      const l = Number(row?.losses) || 0;
      wins += w;
      samples += w + l;
    }
    return { samples, wins, losses: samples - wins, rate: samples ? Math.round((wins / samples) * 1000) / 10 : null };
  }

  // ---- 攻打过滤 ----

  #territoryConfig() {
    return this.account?.runtime?.territory || {};
  }

  /** 两阶段模拟的决策阈值：与抢地盘的胜率门槛一致，缺省 55% */
  #decisionThreshold() {
    const cfg = this.#territoryConfig();
    const threshold = clampNumber(cfg.winRateMinPercent, 0, 100, 55);
    return { threshold, margin: WIN_RATE_QUICK_MARGIN };
  }

  /** 名称 → 胜率记录（含是否过期），按胜率库文档修订号缓存；共享或本账号数据变动后自动重建 */
  #buildNameIndex() {
    const myHash = this.data.meProfile?.hash;
    const engineVersion = this.engineVersion || "";
    const rosterName = new Map((this.roster?.players || []).map((p) => [String(p.id), p?.name || ""]));
    const byName = new Map();
    const byId = new Map();
    for (const [defRaw, arr] of Object.entries(this.data.scores || {})) {
      if (!Array.isArray(arr)) continue;
      const wins = Number(arr[0]);
      if (!Number.isFinite(wins)) continue;
      const prof = this.profiles[String(defRaw)];
      const name = String(prof?.data?.fighter?.nickname || rosterName.get(String(defRaw)) || "").trim();
      const trials = Number(arr[6]) || WINRATE_TRIALS;
      // 引擎版本不一致 = 官网换过构建，旧结果不再可信
      const stale = !prof || arr[3] !== myHash || arr[4] !== prof.hash || (engineVersion ? arr[5] !== engineVersion : false);
      const row = { rate: Math.round((wins / Math.max(1, trials)) * 1000) / 10, stale, trials };
      if (name) {
        const list = byName.get(name) || [];
        list.push(row);
        byName.set(name, list);
      }
      byId.set(String(defRaw), row);
    }
    return { byName, byId };
  }

  /**
   * 攻打判定：开关关闭 → 放行；空占领者 → 放行；
   * 有记录且未过期 → 胜率严格大于阈值才放行；无记录/过期 → 看「无胜率记录时也打」。
   */
  decide(occupierName, occupierId = "") {
    const cfg = this.#territoryConfig();
    if (cfg.winRateFilterEnabled !== true) return { allowed: true, state: "off" };
    const name = String(occupierName || "").trim();
    const id = String(occupierId || "").trim();
    if (!name && !id) return { allowed: true, state: "empty" };
    const threshold = clampNumber(cfg.winRateMinPercent, 0, 100, 55);
    const allowUnknown = cfg.winRateAllowUnknown === true;
    const revision = this.store.revision;
    if (!this.nameIndexCache || this.nameIndexCache.revision !== revision) {
      this.nameIndexCache = { revision, map: this.#buildNameIndex() };
    }
    const index = this.nameIndexCache.map;
    // 优先按玩家 ID 命中（同名玩家不会串号）；昵称兜底时同名多条只认唯一未过期的一条，避免误判
    let row = id ? index.byId.get(id) : null;
    let matchedBy = row ? "id" : "";
    if (!row && name) {
      const candidates = index.byName.get(name) || [];
      const fresh = candidates.filter((item) => !item.stale);
      if (candidates.length === 1) { row = candidates[0]; matchedBy = "name"; }
      else if (fresh.length === 1) { row = fresh[0]; matchedBy = "name"; }
      else if (candidates.length > 1) { row = { stale: true, rate: null, trials: 0 }; matchedBy = "ambiguous"; }
    }
    if (row && !row.stale && Number.isFinite(row.rate)) {
      return { allowed: row.rate > threshold, state: "fresh", rate: row.rate, trials: row.trials, matchedBy };
    }
    return { allowed: allowUnknown, state: row?.stale ? "stale" : "unknown", rate: row?.rate ?? null, trials: row?.trials ?? 0 };
  }

  // ---- 面板视图 ----

  /** 轻量摘要：给「其他账号过期统计 / 批量重算」用，不构建明细行 */
  summary() {
    const meId = Number(this.data.me);
    const meProfile = this.data.meProfile;
    const myHash = meProfile?.hash;
    const players = Array.isArray(this.roster?.players) ? this.roster.players : [];
    const scores = this.data.scores || {};
    let total = 0;
    let computed = 0;
    let stale = 0;
    let missing = 0;
    let profiles = 0;
    for (const p of players) {
      if (Number(p.id) === meId) continue;
      total += 1;
      const prof = this.profiles[String(p.id)];
      if (!prof) {
        missing += 1;
        continue;
      }
      profiles += 1;
      const arr = scores[String(p.id)];
      if (Array.isArray(arr)) {
        const sameEngine = !this.engineVersion || arr[5] === this.engineVersion;
        if (arr[3] === myHash && arr[4] === prof.hash && sameEngine) computed += 1;
        else stale += 1;
      }
    }
    const outcomes = this.data.outcomes || {};
    let samples = 0;
    let observedWins = 0;
    for (const row of Object.values(outcomes)) {
      const w = Number(row?.wins) || 0;
      const l = Number(row?.losses) || 0;
      samples += w + l;
      observedWins += w;
    }
    return {
      me: { id: meId, name: String(this.data.meName || ""), hasProfile: !!meProfile },
      counts: { roster: players.length, profiles, computed, stale, missing, total },
      outcomes: { samples, wins: observedWins, losses: samples - observedWins },
      alerts: (this.data.alerts || []).slice(0, 5),
      job: this.job,
      progress: { label: this.progress.label, done: this.progress.done, total: this.progress.total },
      settings: {
        autoRefreshEnabled: this.settings.autoRefreshEnabled,
        autoRefreshDays: this.settings.autoRefreshDays,
        autoRefreshCalc: this.settings.autoRefreshCalc,
      },
    };
  }

  view() {
    const meId = Number(this.data.me);
    const meProfile = this.data.meProfile;
    const myHash = meProfile?.hash;
    const players = Array.isArray(this.roster?.players) ? this.roster.players : [];
    const scores = this.data.scores || {};
    const rows = [];
    for (const p of players) {
      if (Number(p.id) === meId) continue;
      const prof = this.profiles[String(p.id)];
      const arr = scores[String(p.id)];
      let rate = null;
      let stale = false;
      let trials = WINRATE_TRIALS;
      if (Array.isArray(arr) && prof) {
        trials = Number(arr[6]) || WINRATE_TRIALS;
        rate = Math.round((Number(arr[0]) / Math.max(1, trials)) * 1000) / 10;
        stale = arr[3] !== myHash || arr[4] !== prof.hash || (this.engineVersion ? arr[5] !== this.engineVersion : false);
      }
      const observed = this.#observedRow(String(p.id));
      rows.push({
        id: p.id,
        name: String(prof?.data?.fighter?.nickname || p.name || ""),
        cls: p.cls || "",
        clsName: WIN_RATE_CLASSES[p.cls] || "",
        rank: p.rank ?? null,
        level: prof?.data?.fighter?.level ?? p.level ?? "",
        rate,
        stale,
        trials,
        observed,
        hasProfile: !!prof,
      });
    }
    const cfg = this.#territoryConfig();
    const threshold = clampNumber(cfg.winRateMinPercent, 0, 100, 55);
    const enabled = cfg.winRateFilterEnabled === true;
    const allowUnknown = cfg.winRateAllowUnknown === true;
    const computed = rows.filter((r) => r.rate !== null && !r.stale).length;
    const staleCount = rows.filter((r) => r.stale).length;
    const missing = rows.filter((r) => !r.hasProfile).length;
    const profiles = rows.filter((r) => r.hasProfile).length;
    for (const row of rows) {
      let willAttack = false;
      if (row.rate !== null && !row.stale) willAttack = row.rate > threshold;
      else willAttack = allowUnknown;
      row.willAttack = enabled ? willAttack : null;
    }
    return {
      job: this.job,
      stopping: this.stop,
      progress: { ...this.progress },
      settings: { ...this.settings },
      speed: this.speedPreset(),
      workerCount: winRateWorkerCount(this.settings.workers),
      filter: { enabled, minPercent: threshold, allowUnknown },
      engineReady: this.engineReady,
      engineError: this.engineError,
      engineVersion: this.engineVersion,
      engineRetryAt: this.engineError ? this.engineRetryAt : 0,
      outcomes: this.#outcomeStats(),
      alerts: (this.data.alerts || []).slice(0, 5),
      me: { id: meId, name: String(this.data.meName || ""), hasProfile: !!meProfile, updated: Number(meProfile?.stamp) || 0 },
      roster: { me: meId, meName: this.data.meName || "", updated: Number(this.roster?.updated) || 0, count: players.length },
      counts: {
        roster: players.length,
        profiles,
        computed,
        stale: staleCount,
        missing,
        total: rows.length,
      },
      rows,
    };
  }
}
