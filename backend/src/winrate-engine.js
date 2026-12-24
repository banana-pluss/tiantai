import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { requestUrl } from "./net-client.js";

// Use the game's published battle calculator unchanged. No game code or credentials are bundled.
// Same pinned module set as boss-engine.js: hashes are verified before use.
const base = "https://www.duanwuqiufenmao.top/_nuxt/";
const modules = {
  "Cb9yMzIU.js": "29d74724209499a2217ac2a2f25e99c7fbaebecfd32f8a36c1717df920962e95",
  "fAavF7mE.js": "d82bc6d2956cbb7da092b421aed82cc5d683661d42da213085199056f9a3f8ad",
  "B4w23FlF.js": "a5558c50c0fefabdd6a2ac327f7731983f03593a4d7b1f1c67ed7d57f842dd25",
  "B9lhbCpH.js": "aa2ca6cac4c003a126c936cbd0b7371c05ab195049cad644692892344cc7f5ac",
  "DRn1bzan.js": "5d3bedfea5d25ba38e90513baad24935c44b38566cb0495b18de6cefee9754f8"
};
const dataUrl = (text) => "data:text/javascript;base64," + Buffer.from(text).toString("base64");

async function download(file, hash) {
  const response = await requestUrl(new URL(base + file), { method: "GET", timeoutMs: 15000 });
  if (!response.ok) throw Error("官网战斗模块下载失败");
  const source = await response.text();
  if (createHash("sha256").update(source).digest("hex") !== hash) throw Error("官网战斗模块已变化，需更新适配");
  return source;
}

let loading;
async function loadCalculator() {
  if (!loading) loading = (async () => {
    const downloaded = new Map(await Promise.all(Object.entries(modules).map(async ([file, hash]) => {
      return [file, await download(file, hash)];
    })));
    const entry = downloaded.get("DRn1bzan.js").replace(/from"\.\/([^"]+)"/g, (_, file) => {
      if (!downloaded.has(file) || file === "DRn1bzan.js") throw Error("未知战斗模块");
      return 'from"' + dataUrl(downloaded.get(file)) + '"';
    });
    return dataUrl(entry);
  })().catch((error) => { loading = null; throw error; });
  return loading;
}

export const WINRATE_TRIALS = 1000;

/** 计算并发线程数：0=自动（CPU-1，1~4） */
export function winRateWorkerCount(wanted = 0) {
  const n = Math.floor(Number(wanted) || 0);
  if (n > 0) return Math.max(1, Math.min(4, n));
  const cores = os.availableParallelism?.() || os.cpus().length || 4;
  return Math.max(1, Math.min(4, cores - 1));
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
      else finish(resolve, { wins: message.wins, draws: message.draws || 0 });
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
export function prepareWinRateEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const entry = await loadCalculator();
      return {
        trials: WINRATE_TRIALS,
        async run(input, trials = WINRATE_TRIALS) {
          if (!input || !input.attacker || !input.defender) throw Error("对战输入不完整");
          if (!Number.isInteger(trials) || trials <= 0) throw Error("模拟场次无效");
          const worker = await acquireWorker(entry);
          const id = (taskSeq += 1);
          let broken = false;
          try {
            const result = await runOnWorker(
              worker,
              { id, input, trials, seed: randomBytes(4).readUInt32BE(0) },
              () => { broken = true; },
            );
            return result;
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
        let wins = 0;
        let draws = 0;
        for (let i = 0; i < trials; i += 1) {
          const result = execute({ ...input, seed: (seed + Math.imul(0x9e3779b1, i)) >>> 0 });
          if (typeof result?.atkWon !== "boolean") throw Error("官网引擎返回结果异常");
          if (["平局", "draw"].includes(result.resultType)) draws += 1;
          else if (result.atkWon) wins += 1;
        }
        parentPort.postMessage({ id: task.id, wins, draws });
      } catch (error) {
        parentPort.postMessage({ id: task.id, error: String(error?.message || error) });
      }
    });
    parentPort.postMessage({ ready: true });
  } catch (error) {
    parentPort.postMessage({ error: String(error?.message || error) });
  }
}
