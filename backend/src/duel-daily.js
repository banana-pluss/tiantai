import { createHash } from "node:crypto";
import { readJson, writeJsonAtomic, chinaDateKey, errorMessage } from "./utils.js";

// Only raised before the friend prepare POST. A deferred request is safe to schedule later.
export class DuelDeferred extends Error {}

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

// Persist a digest instead of duplicating the complete battle input inside each score.
const digest = (text) => createHash("sha256").update(text).digest("hex");

/** Deterministic identity of a built battle input. Object key order does not matter. */
export function fightKey(input) {
  return digest(JSON.stringify(canonical(input)));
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
  return { day, enemies: {}, scores: {} };
}

// Only replace the attacking side. In particular, never refresh the sampled
// opponent's equipment, stats or fetchedAt during a self check.
function attackingSide(input) {
  const { attacker, gangContext, mentorContext, atkEquipCtx, marriageContext, classRaw, realmCtx } = input;
  return { attacker, gangContext, mentorContext, atkEquipCtx, marriageContext, classRaw, realmCtx };
}

// Refresh only the account's attacking side. A score stays visible as history
// until the same opponent is eligible again with a different loadout.
function syncAttacker(record, input, at, target) {
  if (!input?.attacker?.user_id) return;
  const side = attackingSide(input);
  if (record.selfSide && record.selfSide.attacker.user_id !== side.attacker.user_id)
    throw Error("乐斗角色与缓存不一致");
  const hash = fightKey(side);
  if (record.selfHash && record.selfHash !== hash) record.selfVersion = (record.selfVersion || 0) + 1;
  record.selfSide = side;
  record.selfHash = hash;
  record.selfAt = at;
  record.selfTarget = target;
}

function effectiveInput(record, enemy) {
  return record.selfSide ? { ...enemy.input, ...record.selfSide } : enemy.input;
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
 * `collect({accountId, enemyId})` acquires new opponents. It calls the friend-duel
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
    this.evaluations = new Map();
    this.restoredVersions = new WeakMap();
    this.displayRows = new WeakMap();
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
    for (const score of Object.values(next.scores)) {
      if (typeof score?.inputHash === "string" && score.inputHash.startsWith("{")) score.inputHash = digest(score.inputHash);
    }
    const version = Object.values(next.scores).find(s => s?.engineVersion?.startsWith?.(this.enginePrefix))?.engineVersion;
    if (version) this.restoredVersions.set(next, version);
    const previousError = next.simulationError;
    if (previousError && next.enemies[previousError.enemyId]?.state === "ready")
      next.enemies[previousError.enemyId].simulationError = previousError;
    delete next.simulationError;
    for (const [id, enemy] of Object.entries(next.enemies)) {
      if (plain(enemy) && enemy.state === "fetching") {
        next.enemies[id] = { state: "failed", attemptedAt: Number(enemy.attemptedAt) || 0, error: INTERRUPTED };
      }
    }
    // Older versions queued the entire day. Resume only eligible targets.
    delete next.replay;
    if (next.selfHash && !next.selfSide) {
      const input = next.enemies[next.selfTarget]?.input;
      if (input?.attacker) next.selfSide = attackingSide(input);
    }
    // Upgrade older daily records which could contain several versions of our own loadout.
    if (!next.selfHash) {
      const latest = Object.entries(next.enemies)
        .filter(([, e]) => e?.state === "ready" && e.input?.attacker?.user_id)
        .sort(([, a], [, b]) => b.fetchedAt - a.fetchedAt)[0];
      if (latest) {
        for (const [id, enemy] of Object.entries(next.enemies)) {
          if (enemy.input?.attacker && enemy.input.attacker.user_id !== latest[1].input.attacker.user_id) {
            next.enemies[id] = { state: "failed", error: "角色已变化，明日重新取样" };
            delete next.scores[id];
          }
        }
        syncAttacker(next, latest[1].input, latest[1].fetchedAt, latest[0]);
      }
    }
    for (const [id, score] of Object.entries(next.scores)) {
      const input = next.enemies[id]?.input;
      if (score && !score.selfHash && input?.attacker) score.selfHash = fightKey(attackingSide(input));
    }
    return next;
  }

  #todayRecord(accountId, day = this.dayKey(this.now())) {
    const record = this.data.accounts[accountId];
    return record?.day === day ? record : null;
  }

  // Only copy changed maps. Existing snapshots stay immutable, so a late simulation
  // can verify that its input is still current before committing a result.
  #draft(accountId, day) {
    const current = this.#todayRecord(accountId, day);
    const record = current
      ? { ...current, enemies: { ...current.enemies }, scores: { ...current.scores } }
      : fresh(day);
    if (this.restoredVersions.has(current)) this.restoredVersions.set(record, this.restoredVersions.get(current));
    return { ...this.data, accounts: { ...this.data.accounts, [accountId]: record } };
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
      && score.trials === this.trials && Number.isInteger(score.wins) && Number.isInteger(score.draws)
      && score.wins >= 0 && score.draws >= 0 && score.wins + score.draws <= score.trials) {
      return {
        enemyId, state: "ready", wins: score.wins, draws: score.draws,
        ...(score.selfHash !== record.selfHash ? { stale: true } : {}),
        losses: score.trials - score.wins - score.draws, trials: score.trials,
        rate: score.wins / score.trials, seed: score.seed, engineVersion: score.engineVersion,
        snapshotAt: enemy.fetchedAt || 0, simulatedAt: score.at || 0,
      };
    }
    if (enemy.state === "failed" || enemy.state === "fetching")
      return { enemyId, state: enemy.state, error: enemy.error || "", attemptedAt: enemy.attemptedAt || 0 };
    if (enemy.simulationError)
      return { enemyId, state: "failed", retryable: true, error: enemy.simulationError.error, snapshotAt: enemy.fetchedAt || 0 };
    return { enemyId, state: "pending", snapshotAt: enemy.fetchedAt || 0 };
  }

  /** Panel-safe view; raw snapshots and tokens are never exposed. */
  view(accountId, engineVersion = this.engineVersion || this.verifiedVersion) {
    const today = this.dayKey(this.now());
    const record = this.#todayRecord(accountId, today);
    const version = engineVersion || this.restoredVersions.get(record) || "";
    // A write replaces the account record, so unchanged polls can reuse its rows.
    const cached = this.displayRows.get(record);
    let rows = [];
    if (record && cached?.version===version) rows=cached.rows;
    else if (record) {
      rows=Object.freeze(Object.keys(record.enemies).map(id=>{
        const row=this.#row(record,id,version);
        // Older releases saved the defender but kept map labels in memory only.
        const defender=record.enemies[id]?.input?.defender;
        if (String(defender?.user_id)===id && typeof defender?.nickname==="string") {
          const name=defender.nickname.trim().slice(0,80);
          if (name && name!=="角色"+id) row.nickname=name;
        }
        return Object.freeze(row);
      }));
      this.displayRows.set(record,{version,rows});
    }
    let status = "empty";
    if (!this.#configured()) status = "unconfigured";
    else if (rows.some((row) => row.state === "failed")) status = "attention";
    else if (rows.some((row) => row.state === "ready" && !row.stale)) status = "ready";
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
    const version = this.engineVersion || this.verifiedVersion || this.restoredVersions.get(record);
    const row = this.#row(record, String(enemyId), version);
    return row.state === "ready" && !row.stale && Number.isFinite(row.rate) ? row.rate : null;
  }

  // Terminal fetch failures and completed scores must not occupy preheat worker slots.
  needsEvaluation(accountId, enemyId, canPrepare = true) {
    const record = this.#todayRecord(accountId);
    const enemy = record?.enemies?.[enemyId];
    if (!enemy) return canPrepare;
    if (enemy.state !== "ready" || !plain(enemy.input)) return false;
    const error = enemy.simulationError;
    if (error && error.selfHash === record.selfHash && error.retryAt > this.now()) return false;
    const version = this.engineVersion || this.verifiedVersion || this.restoredVersions.get(record);
    const row = this.#row(record, String(enemyId), version);
    return row.state !== "ready" || row.stale === true;
  }

  selfStatus(accountId) {
    const record = this.#todayRecord(accountId);
    return { updatedAt: record?.selfAt || 0 };
  }

  selfVersion(accountId) {
    return this.#todayRecord(accountId)?.selfVersion ?? 0;
  }

  hasOpponent(accountId, enemyId) {
    return Boolean(this.#todayRecord(accountId)?.enemies[enemyId]);
  }

  async refreshSelf(accountId, fetchInput) {
    const day = this.dayKey(this.now());
    const current = this.#todayRecord(accountId, day);
    if (!current?.selfTarget) throw new DuelDeferred("今日还没有可用的对手配置，请等待首次胜率预热");
    const input = withoutSecrets(await fetchInput(current.selfTarget, day));
    if (!input?.attacker?.user_id || String(input.defender?.user_id) !== current.selfTarget)
      throw Error("乐斗准备返回的角色不匹配");
    return this.#enqueue(async () => {
      const record = this.#todayRecord(accountId);
      if (!record || record.day !== day) throw Error("游戏日或账号已变化");
      // Never overwrite a newer snapshot obtained from another opponent.
      if (record.selfHash !== current.selfHash || record.selfVersion !== current.selfVersion) return;
      const next = this.#draft(accountId, day);
      syncAttacker(next.accounts[accountId], input, this.now(), current.selfTarget);
      await this.#save(next);
    });
  }

  /** Raw input for local diagnostics/tests; not exposed through the panel API. */
  storedInput(accountId, enemyId) {
    const record = this.#todayRecord(accountId);
    const enemy = record?.enemies?.[String(enemyId)];
    return enemy?.state === "ready" && plain(enemy.input) ? structuredClone(effectiveInput(record, enemy)) : null;
  }

  forget(accountId) {
    return this.#enqueue(async () => {
      if (!this.data.accounts[accountId]) return;
      const next = { ...this.data, accounts: { ...this.data.accounts } };
      delete next.accounts[accountId];
      await this.#save(next);
    });
  }

  /**
   * Ensure the opponent's config is cached for today for `accountId`, then return the win-rate
   * row. Never throws for operational failures; inspect `state === "ready"`. Safe to call
   * repeatedly and across maps: same-day results reuse persisted input and scores.
   */
  evaluate(accountId, enemyId, cachedOnly = false) {
    const id = String(enemyId ?? "");
    if (typeof accountId !== "string" || !accountId || !/^\d+$/.test(id))
      return Promise.reject(Error("缺少账号或对手 userId"));
    const key = `${accountId}|${id}|${this.dayKey(this.now())}`;
    if (this.evaluations.has(key)) return this.evaluations.get(key);
    // Serialize claims and fetches. Worker computation runs outside the storage queue.
    const work = this.#enqueue(() => this.#prepare(accountId, id, cachedOnly))
      .then((job) => job.prepared ? this.#simulate(accountId, id, job) : job)
      .finally(() => this.evaluations.delete(key));
    this.evaluations.set(key, work);
    return work;
  }

  async #prepare(accountId, enemyId, cachedOnly) {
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
      return { enemyId, state: "failed", error: reason, engineUnavailable: true };
    }
    this.verifiedVersion = prepared.version;
    if (!this.engineVersion) this.engineVersion = prepared.version;

    const today = this.dayKey(this.now());
    const original = this.#todayRecord(accountId, today);
    const existing = original?.enemies?.[enemyId];

    // Terminal same-day failures are reported without another request.
    if (existing && existing.state !== "ready")
      return { enemyId, state: existing.state, error: existing.error || "今日配置刷新失败" };

    if (!existing) {
      if (cachedOnly) return { enemyId, state: "pending" };
      // Claim durably BEFORE the network read: a crash or rejection cannot cause a second fetch today.
      const next = this.#draft(accountId, today);
      next.accounts[accountId].enemies[enemyId] = { state: "fetching", attemptedAt: this.now() };
      await this.#save(next);
      let input;
      try {
        input = await this.collect({ accountId, enemyId, day: today });
        const previous = original?.enemies[original.selfTarget]?.input?.attacker;
        if (previous && input?.attacker && previous.user_id !== input.attacker.user_id)
          throw Error("乐斗角色与缓存不一致");
      } catch (error) {
        const reason = failure(error);
        const after = this.#draft(accountId, today);
        if (error instanceof DuelDeferred) {
          delete after.accounts[accountId].enemies[enemyId];
          await this.#save(after);
          return { enemyId, state: "pending", error: reason };
        }
        after.accounts[accountId].enemies[enemyId] = { state: "failed", attemptedAt: after.accounts[accountId].enemies[enemyId].attemptedAt, error: reason };
        await this.#save(after);
        this.#log("warn", `乐斗配置刷新失败 ${accountId}/${enemyId}: ${reason}`);
        return { enemyId, state: "failed", error: "今日配置刷新失败：" + reason };
      }
      const saved = this.#draft(accountId, today);
      if (!plain(input)) {
        saved.accounts[accountId].enemies[enemyId] = { state: "failed", attemptedAt: saved.accounts[accountId].enemies[enemyId].attemptedAt, error: "未返回完整好友乐斗配置" };
        await this.#save(saved);
        return { enemyId, state: "failed", error: "未返回完整好友乐斗配置" };
      }
      const clean = withoutSecrets(input);
      syncAttacker(saved.accounts[accountId], clean, this.now(), enemyId);
      saved.accounts[accountId].enemies[enemyId] = {
        state: "ready", attemptedAt: saved.accounts[accountId].enemies[enemyId].attemptedAt,
        fetchedAt: this.now(), input: clean,
      };
      await this.#save(saved);
    }

    return { prepared, today, current: this.#todayRecord(accountId, today) };
  }

  async #simulate(accountId, enemyId, { prepared, today, current }) {
    const enemy = current?.enemies?.[enemyId];
    if (!enemy || enemy.state !== "ready" || !plain(enemy.input))
      return { enemyId, state: "failed", error: enemy?.error || "今日配置不完整，不使用旧数据兜底" };

    // A current score for the identical input and engine is reused; otherwise recompute locally.
    const input = effectiveInput(current, enemy);
    const key = fightKey(input);
    const score = current.scores[enemyId];
    if (score && score.engineVersion === prepared.version && score.trials === prepared.trials && score.inputHash === key) {
      const row = this.#row(current, enemyId, prepared.version);
      if (row.state === "ready" && !row.stale) return row;
    }

    let result, reason;
    try {
      result = await prepared.simulate(input);
      if (!Number.isInteger(result?.wins) || !Number.isInteger(result?.draws) || !Number.isInteger(result?.seed)
        || result.trials !== prepared.trials || result.wins < 0 || result.draws < 0
        || result.wins + result.draws > result.trials) throw Error("模拟结果格式异常");
    } catch (error) {
      reason = "乐斗模拟失败：" + failure(error);
    }

    return this.#enqueue(async () => {
      const latest = this.#todayRecord(accountId);
      if (latest?.day !== today || latest.enemies[enemyId] !== enemy || latest.selfHash !== current.selfHash ||
          latest.selfVersion !== current.selfVersion)
        return { enemyId, state: "pending" };
      const after = this.#draft(accountId, today);
      const record = after.accounts[accountId];
      if (reason) {
        const prior = enemy.simulationError;
        const attempts = prior && prior.selfHash === current.selfHash ? prior.attempts + 1 : 1;
        // One immediate local retry, then back off so a broken snapshot cannot starve the queue.
        const retryAt = attempts === 1 ? 0 : this.now() + Math.min(300_000, 15_000 * 2 ** Math.min(attempts - 2, 5));
        record.enemies[enemyId] = { ...enemy, simulationError: { selfHash: current.selfHash, attempts, retryAt, error: reason } };
        // A failed local attempt must not erase the last historical estimate.
        if (record.scores[enemyId]?.selfHash === current.selfHash) delete record.scores[enemyId];
        this.#log("warn", `${reason} ${accountId}/${enemyId}`);
      } else {
        record.scores[enemyId] = {
          wins: result.wins, draws: result.draws, trials: prepared.trials, seed: result.seed,
          selfHash: current.selfHash, inputHash: key, engineVersion: prepared.version, at: this.now(),
        };
        const { simulationError, ...ready } = enemy;
        record.enemies[enemyId] = { ...ready, input };
      }
      await this.#save(after);
      return this.#row(record, enemyId, prepared.version);
    });
  }

  #log(level, message) {
    try { this.logger?.[level]?.("duel", message); } catch { /* logging must never break evaluation */ }
  }
}
