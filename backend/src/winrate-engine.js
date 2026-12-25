import { randomBytes } from "node:crypto";
import os from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { loadBattleModules } from "./battle-modules.js";

// 官网战斗计算模块：不再写死文件名与哈希，命中已知版本则直接用，
// 官网发版后自动发现当前构建里的战斗模块（详见 battle-modules.js）。
let loading;
async function loadCalculator(logger, options = {}) {
  if (!loading) loading = (async () => {
    const { entry, version, source } = await loadBattleModules({ logger, allowDiscover: options.allowDiscover !== false });
    logger?.info?.("winrate", `官网战斗模块：${version}（${source === "discovered" ? "自动适配" : "已知版本"}）`);
    return { entry, version, source };
  })().catch((error) => { loading = null; throw error; });
  return loading;
}

export const WINRATE_TRIALS = 1000;

// 全局并发上限：多账号同时重算时共享（0 = 不限制）
let globalWorkerCap = 0;

/** 设置全局胜率计算并发上限（批量重算期间按 CPU 核数动态收紧） */
export function setWinRateWorkerCap(value) {
  globalWorkerCap = Math.max(0, Math.floor(Number(value) || 0));
}

/** 计算并发线程数：0=自动（CPU-1，1~4），并受全局上限约束 */
export function winRateWorkerCount(wanted = 0) {
  const n = Math.floor(Number(wanted) || 0);
  const base = n > 0 ? Math.max(1, Math.min(4, n)) : (() => {
    const cores = os.availableParallelism?.() || os.cpus().length || 4;
    return Math.max(1, Math.min(4, cores - 1));
  })();
  if (globalWorkerCap > 0) return Math.max(1, Math.min(base, globalWorkerCap));
  return base;
}

const RUN_TIMEOUT_MS = 300000;
const MAX_IDLE = 4;
/** 空闲 worker 池：官网战斗模块体积大，复用 worker 避免每组对手都重新下载解析 */
const idleWorkers = [];
let taskSeq = 0;

function spawnWorker(entry) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL(import.meta.url), {
        workerData: { entry, winrate: true },
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 160 },
      });
    } catch (error) {
      reject(Error("战斗计算线程创建失败"));
      return;
    }
    let settled = false;
    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };
    const fail = (message) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate().catch(() => {});
      reject(Error(message));
    };
    function onMessage(message) {
      if (message?.ready) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(worker);
      } else if (message?.error) fail(String(message.error));
    }
    const onError = () => fail("战斗计算失败");
    const onExit = (code) => fail(code ? "战斗计算退出" : "战斗计算线程意外结束");
    worker.on("message", onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);
  });
}

function discard(worker) {
  try { worker.terminate().catch(() => {}); } catch { /* ignore */ }
}

async function acquireWorker(entry) {
  while (idleWorkers.length) {
    const worker = idleWorkers.pop();
    try { worker.ref(); } catch { /* ignore */ }
    return worker;
  }
  return spawnWorker(entry);
}

function releaseWorker(worker) {
  if (idleWorkers.length >= MAX_IDLE) {
    discard(worker);
    return;
  }
  try { worker.unref(); } catch { /* ignore */ }
  idleWorkers.push(worker);
}

function runOnWorker(worker, payload, onBroken) {
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cleanup();
      fn(value);
    };
    function onMessage(message) {
      if (!message || message.id !== payload.id) return;
      if (message.error) finish(reject, Error(String(message.error)));
      else if (!Number.isFinite(message.wins)) finish(reject, Error("战斗计算失败"));
      else finish(resolve, { wins: message.wins, draws: message.draws || 0, trials: message.trials || 0 });
    }
    const onError = () => { onBroken(); finish(reject, Error("战斗计算失败")); };
    const onExit = (code) => { onBroken(); finish(reject, Error(code ? "战斗计算退出" : "战斗计算线程意外结束")); };
    const timer = setTimeout(() => { onBroken(); finish(reject, Error("离线计算超时")); }, RUN_TIMEOUT_MS);
    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
    worker.postMessage(payload);
  });
}

let enginePromise = null;

/**
 * 离线千场引擎：每个对手交给一个常驻 worker_thread 跑 1000 场「我 vs 对手」。
 * 引擎模块校验固定哈希（与帮派 Boss 模块同一套官网战斗计算模块）。
 */
export function prepareWinRateEngine({ logger = null, allowDiscover = true } = {}) {
  if (!enginePromise) {
    enginePromise = (async () => {
      const { entry, version, source } = await loadCalculator(logger, { allowDiscover });
      return {
        trials: WINRATE_TRIALS,
        version,
        source,
        /**
         * 跑一组对战。options 支持两种形态：
         *   run(input, 1000) —— 固定场次；
         *   run(input, { trials, quick, threshold, margin }) —— 两阶段：quick 场粗筛，
         *   距离决策阈值超过 margin 就提前定档，擦边才补满 trials 场。
         */
        async run(input, options = {}) {
          if (!input || !input.attacker || !input.defender) throw Error("对战输入不完整");
          const opts = typeof options === "number" ? { trials: options } : (options || {});
          const trials = Number.isInteger(opts.trials) && opts.trials > 0 ? opts.trials : WINRATE_TRIALS;
          const quick = Number.isInteger(opts.quick) && opts.quick > 0 ? Math.min(opts.quick, trials) : 0;
          const worker = await acquireWorker(entry);
          const id = (taskSeq += 1);
          let broken = false;
          try {
            const result = await runOnWorker(
              worker,
              {
                id, input, trials, quick,
                seed: randomBytes(4).readUInt32BE(0),
                threshold: Number.isFinite(Number(opts.threshold)) ? Number(opts.threshold) : null,
                margin: Number.isFinite(Number(opts.margin)) ? Number(opts.margin) : 0,
              },
              () => { broken = true; },
            );
            return { wins: result.wins, draws: result.draws, trials: result.trials || trials };
          } finally {
            if (!broken) releaseWorker(worker);
          }
        },
      };
    })().catch((error) => { enginePromise = null; throw error; });
  }
  return enginePromise;
}

if (!isMainThread) {
  try {
    const { u } = await import(workerData.entry);
    const execute = u().executeBattle;
    if (typeof execute !== "function") throw Error("引擎不可用");
    parentPort.on("message", (task) => {
      if (!task || typeof task !== "object") return;
      try {
        const { input, seed, trials } = task;
        // 两阶段：先跑 quick 场粗筛；离决策阈值足够远就直接定档，擦边才续跑到满场次
        const quick = Math.max(0, Math.min(Number(task.quick) || 0, trials));
        const threshold = Number.isFinite(Number(task.threshold)) ? Number(task.threshold) : null;
        const margin = Number.isFinite(Number(task.margin)) ? Number(task.margin) : 0;
        let wins = 0;
        let draws = 0;
        let played = 0;
        const play = (count) => {
          for (let i = 0; i < count; i += 1) {
            const result = execute({ ...input, seed: (seed + Math.imul(0x9e3779b1, played)) >>> 0 });
            played += 1;
            if (typeof result?.atkWon !== "boolean") throw Error("官网引擎返回结果异常");
            if (["平局", "draw"].includes(result.resultType)) draws += 1;
            else if (result.atkWon) wins += 1;
          }
        };
        if (quick > 0 && quick < trials) {
          play(quick);
          const estimate = (wins / Math.max(1, played)) * 100;
          if (threshold !== null && Math.abs(estimate - threshold) > margin) {
            parentPort.postMessage({ id: task.id, wins, draws, trials: played });
            return;
          }
          play(trials - played);
        } else {
          play(trials);
        }
        parentPort.postMessage({ id: task.id, wins, draws, trials: played });
      } catch (error) {
        parentPort.postMessage({ id: task.id, error: String(error?.message || error) });
      }
    });
    parentPort.postMessage({ ready: true });
  } catch (error) {
    parentPort.postMessage({ error: String(error?.message || error) });
  }
}
