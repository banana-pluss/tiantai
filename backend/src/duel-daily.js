import { readJson, writeJsonAtomic, chinaDateKey, errorMessage } from "./utils.js";

const INTERRUPTED = "上次刷新中断，今日不重复拉取";
const SENSITIVE = ["battleToken", "battle_token", "token", "clientRequestId", "authorization"];

function plain(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!plain(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonical(value[key]);
  }
  return out;
}

/** Deterministic identity of a built battle input. Object key order does not matter. */
export function fightKey(input) {
  return JSON.stringify(canonical(input));
}

function withoutSecrets(value) {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (!plain(value)) return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (!SENSITIVE.includes(key)) out[key] = withoutSecrets(item);
  }
  return out;
}

function fresh(day) {
  return { day, enemies: {}, scores: {}, simulationError: null };
}

function failure(error) {
  return errorMessage(error).slice(0, 200) || "未知错误";
}

/**
 * Per-game-account daily ledger for friend-duel win-rate estimation.
 *
 * Cache key is attacker game account × opponent userId × game day. It is independent of map:
 * a snapshot cached for an opponent in any map (lottery or direct attack) is reused everywhere
 * for the rest of the same day without another fetch.
 *
 * `collect({accountId, enemyId})` is the ONLY data-fetch boundary. It calls the friend-duel
 * prepare endpoint for `targetUserId` and returns the complete executeBattle input, or throws.
 * It must never submit a battle settlement; the preheat service implements rate limiting and
 * account eligibility checks.
 *
 * `engine()` prepares the pinned local calculator; `simulate(input)` only runs a local Worker.
 *
 * Daily rules: the opponent is claimed durably before `collect`; a terminal failure is not
 * retried on the same day and never falls back to yesterday's score; a new day replaces the
 * record even when the content is identical; an engine change only recomputes locally from the
 * stored same-day input.
 */
export class DuelDaily {
  constructor({
    file, logger = null, collect = null, engine = null,
    engineVersion = "", enginePrefix = "", trials = 1000, now = Date.now, dayKey = chinaDateKey,
  }) {
    this.file = file;
    this.logger = logger;
    this.collect = collect;
    this.engine = engine;
    this.engineVersion = engineVersion;
    this.enginePrefix = enginePrefix;
    this.verifiedVersion = "";
    this.trials = trials;
    this.now = now;
    this.dayKey = dayKey;
    this.data = { version: 1, accounts: {} };
    this.chain = Promise.resolve();
  }

  async init() {
    const today = this.dayKey(this.now());
    let loaded = null;
    try { loaded = await readJson(this.file, null); }
    catch (error) {
      this.#log("error", `乐斗每日记录读取失败: ${failure(error)}`);
      throw Error("乐斗每日记录无法读取，已停止初始化以保护当日记录");
    }
    const accounts = {};
    if (plain(loaded?.accounts)) {
      for (const [id, record] of Object.entries(loaded.accounts)) {
        if (plain(record) && record.day === today) accounts[id] = this.#restored(record);
      }
    }
    const next = { version: 1, accounts };
    if (JSON.stringify(loaded) !== JSON.stringify(next)) await this.#save(next);
    else this.data = next;
  }

  #restored(record) {
    const next = structuredClone(record);
    next.enemies = plain(next.enemies) ? next.enemies : {};
    next.scores = plain(next.scores) ? next.scores : {};
    next.simulationError = plain(next.simulationError) ? next.simulationError : null;
    for (const [id, enemy] of Object.entries(next.enemies)) {
      if (plain(enemy) && enemy.state === "fetching") {
        next.enemies[id] = { state: "failed", attemptedAt: Number(enemy.attemptedAt) || 0, error: INTERRUPTED };
      }
    }
    return next;
  }

  #todayRecord(accountId, day = this.dayKey(this.now())) {
    const record = this.data.accounts[accountId];
    return record?.day === day ? record : null;
  }

  #enqueue(work) {
    const run = this.chain.then(work);
    this.chain = run.catch(() => {});
    return run;
  }

  async #save(next) {
    await writeJsonAtomic(this.file, next, 0o600);
    this.data = next;
  }

  #configured() {
    return Boolean(this.collect && this.engine);
  }

  #row(record, enemyId, engineVersion = this.engineVersion) {
    const enemy = record?.enemies?.[enemyId];
    if (!enemy) return { enemyId, state: "pending" };
    const score = record.scores?.[enemyId];
    const sameEngine = score && (engineVersion ? score.engineVersion === engineVersion
      : (!this.enginePrefix || String(score.engineVersion || "").startsWith(this.enginePrefix)));
    if (sameEngine && enemy.state === "ready"
      && score.trials === this.trials && score.wins + score.draws <= score.trials) {
      return {
        enemyId, state: "ready", wins: score.wins, draws: score.draws,
        losses: score.trials - score.wins - score.draws, trials: score.trials,
        rate: score.wins / score.trials, seed: score.seed, engineVersion: score.engineVersion,
        snapshotAt: enemy.fetchedAt || 0, simulatedAt: score.at || 0,
      };
    }
    if (enemy.state === "failed" || enemy.state === "fetching")
      return { enemyId, state: enemy.state, error: enemy.error || "", attemptedAt: enemy.attemptedAt || 0 };
    if (record.simulationError?.enemyId === enemyId)
      return { enemyId, state: "failed", error: record.simulationError.error, snapshotAt: enemy.fetchedAt || 0 };
    return { enemyId, state: "pending", snapshotAt: enemy.fetchedAt || 0 };
  }

  /** Panel-safe view; raw snapshots and tokens are never exposed. */
  view(accountId, engineVersion = this.engineVersion || this.verifiedVersion) {
    const today = this.dayKey(this.now());
    const record = this.#todayRecord(accountId, today);
    let version = engineVersion;
    if (!version && record) {
      version = Object.values(record.scores || {}).find((s) => s && (!this.enginePrefix || String(s.engineVersion || "").startsWith(this.enginePrefix)))?.engineVersion || "";
    }
    const rows = record ? Object.keys(record.enemies).map((id) => this.#row(record, id, version)) : [];
    let status = "empty";
    if (!this.#configured()) status = "unconfigured";
    else if (rows.some((row) => row.state === "failed")) status = "attention";
    else if (rows.some((row) => row.state === "ready")) status = "ready";
    else if (rows.length) status = "pending";
    return {
      accountId, day: today, status, engineVersion: version || "未校验", trials: this.trials, rows,
    };
  }

  /**
   * Synchronous lookup used by territory ordering: the win rate for a same-day ready score,
   * or null when pending/failed/stale. Never fetches or starts work.
   */
  rate(accountId, enemyId) {
    const record = this.#todayRecord(accountId);
    if (!record) return null;
    const version = this.engineVersion || this.verifiedVersion
      || Object.values(record.scores || {}).find((s) => s && (!this.enginePrefix || String(s.engineVersion || "").startsWith(this.enginePrefix)))?.engineVersion || "";
    const row = this.#row(record, String(enemyId), version);
    return row.state === "ready" && Number.isFinite(row.rate) ? row.rate : null;
  }

  /** Raw input for local diagnostics/tests; not exposed through the panel API. */
  storedInput(accountId, enemyId) {
    const record = this.#todayRecord(accountId);
    const enemy = record?.enemies?.[String(enemyId)];
    return enemy?.state === "ready" && plain(enemy.input) ? structuredClone(enemy.input) : null;
  }

  forget(accountId) {
    return this.#enqueue(async () => {
      if (!this.data.accounts[accountId]) return;
      const next = structuredClone(this.data);
      delete next.accounts[accountId];
      await this.#save(next);
    });
  }

  /**
   * Ensure the opponent's config is cached for today for `accountId`, then return the win-rate
   * row. Never throws for operational failures; inspect `state === "ready"`. Safe to call
   * repeatedly and across maps: same-day results reuse persisted input and scores.
   */
  evaluate(accountId, enemyId) {
    const id = String(enemyId ?? "");
    if (typeof accountId !== "string" || !accountId || !/^\d+$/.test(id))
      return Promise.reject(Error("缺少账号或对手 userId"));
    return this.#enqueue(() => this.#evaluate(accountId, id));
  }

  async #evaluate(accountId, enemyId) {
    if (!this.#configured())
      return { enemyId, state: "failed", error: "胜率模块未就绪（缺少好友乐斗取数或官方计算引擎）" };

    let prepared;
    try {
      prepared = await this.engine();
      if (!prepared || typeof prepared.simulate !== "function" || typeof prepared.version !== "string" || !prepared.version)
        throw Error("模拟引擎不可用");
    } catch (error) {
      const reason = "模拟引擎准备失败：" + failure(error);
      this.#log("warn", reason);
      return { enemyId, state: "failed", error: reason };
    }
    this.verifiedVersion = prepared.version;
    if (!this.engineVersion) this.engineVersion = prepared.version;

    const today = this.dayKey(this.now());
    const original = this.#todayRecord(accountId, today);
    const existing = original?.enemies?.[enemyId];

    if (existing && existing.state === "ready" && plain(existing.input)) {
      // Same-day snapshot already cached (possibly from another map): never call collect again,
      // only reuse the current score or recompute locally from the stored input.
      return this.#simulate(accountId, enemyId, today, prepared);
    }

    // Terminal same-day failures are reported without another request.
    if (existing && existing.state !== "ready")
      return { enemyId, state: existing.state, error: existing.error || "今日配置刷新失败" };

    if (!existing) {
      // Claim durably BEFORE the network read: a crash or rejection cannot cause a second fetch today.
      const next = structuredClone(this.data);
      if (!next.accounts[accountId] || next.accounts[accountId].day !== today)
        next.accounts[accountId] = fresh(today);
      next.accounts[accountId].enemies[enemyId] = { state: "fetching", attemptedAt: this.now() };
      await this.#save(next);
      let input;
      try {
        input = await this.collect({ accountId, enemyId });
      } catch (error) {
        const reason = failure(error);
        const after = structuredClone(this.data);
        after.accounts[accountId].enemies[enemyId] = { state: "failed", attemptedAt: after.accounts[accountId].enemies[enemyId].attemptedAt, error: reason };
        await this.#save(after);
        this.#log("warn", `乐斗配置刷新失败 ${accountId}/${enemyId}: ${reason}`);
        return { enemyId, state: "failed", error: "今日配置刷新失败：" + reason };
      }
      const saved = structuredClone(this.data);
      if (!plain(input)) {
        saved.accounts[accountId].enemies[enemyId] = { state: "failed", attemptedAt: saved.accounts[accountId].enemies[enemyId].attemptedAt, error: "未返回完整好友乐斗配置" };
        await this.#save(saved);
        return { enemyId, state: "failed", error: "未返回完整好友乐斗配置" };
      }
      saved.accounts[accountId].enemies[enemyId] = {
        state: "ready", attemptedAt: saved.accounts[accountId].enemies[enemyId].attemptedAt,
        fetchedAt: this.now(), input: withoutSecrets(input),
      };
      saved.accounts[accountId].simulationError = null;
      await this.#save(saved);
    }

    return this.#simulate(accountId, enemyId, today, prepared);
  }

  async #simulate(accountId, enemyId, today, prepared) {
    const current = this.#todayRecord(accountId, today);
    const enemy = current?.enemies?.[enemyId];
    if (!enemy || enemy.state !== "ready" || !plain(enemy.input))
      return { enemyId, state: "failed", error: enemy?.error || "今日配置不完整，不使用旧数据兜底" };

    // A current score for the identical input and engine is reused; otherwise recompute locally.
    const key = fightKey(enemy.input);
    const score = current.scores[enemyId];
    if (score && score.engineVersion === prepared.version && score.trials === prepared.trials && score.inputHash === key)
      return this.#row(current, enemyId, prepared.version);

    let result;
    try {
      result = await prepared.simulate(enemy.input);
      if (!Number.isInteger(result?.wins) || !Number.isInteger(result?.draws) || !Number.isInteger(result?.seed)
        || result.trials !== prepared.trials || result.wins < 0 || result.draws < 0
        || result.wins + result.draws > result.trials) throw Error("模拟结果格式异常");
    } catch (error) {
      const reason = "乐斗模拟失败：" + failure(error);
      const after = structuredClone(this.data);
      after.accounts[accountId].simulationError = { enemyId, at: this.now(), error: reason };
      await this.#save(after);
      this.#log("warn", `${reason} ${accountId}/${enemyId}`);
      return { enemyId, state: "failed", error: reason, snapshotAt: enemy.fetchedAt || 0 };
    }

    const after = structuredClone(this.data);
    after.accounts[accountId].scores[enemyId] = {
      wins: result.wins, draws: result.draws, trials: prepared.trials, seed: result.seed,
      inputHash: key, engineVersion: prepared.version, at: this.now(),
    };
    after.accounts[accountId].simulationError = null;
    await this.#save(after);
    return this.#row(after.accounts[accountId], enemyId, prepared.version);
  }

  #log(level, message) {
    try { this.logger?.[level]?.("duel", message); } catch { /* logging must never break evaluation */ }
  }
}
