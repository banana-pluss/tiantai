import { createHash, randomInt } from "node:crypto";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { requestUrl } from "./net-client.js";

// The battle calculator is downloaded from the public site and verified against pinned hashes.
// Nothing from the site is bundled in this repository. Once prepared, simulations only send the
// given input to a local Worker; no game API is called from the Worker.
const base = "https://www.duanwuqiufenmao.top/_nuxt/";
const modules = {
  "DQgXUOjD.js": "19c0d3c0f940c57be900619640fa561f77b3891d096afc922464e37e1ff1fb19",
  "Cb9yMzIU.js": "29d74724209499a2217ac2a2f25e99c7fbaebecfd32f8a36c1717df920962e95",
  "fAavF7mE.js": "d82bc6d2956cbb7da092b421aed82cc5d683661d42da213085199056f9a3f8ad",
  "B4w23FlF.js": "a5558c50c0fefabdd6a2ac327f7731983f03593a4d7b1f1c67ed7d57f842dd25",
  "B9lhbCpH.js": "aa2ca6cac4c003a126c936cbd0b7371c05ab195049cad644692892344cc7f5ac",
};

// 1000 trials, same total as the userscript. The attacker wins ties only if the official engine
// reports a non-draw outcome; draws are kept separate and never counted as wins.
export const DUEL_TRIALS = 1000;
// v2 = friend-duel (pvp_duel) input with the userscript's fixed marriage rule.
export const ENGINE_VERSION = 2;

const dataUrl = (text) => "data:text/javascript;base64," + Buffer.from(text).toString("base64");

async function download(file, hash) {
  const response = await requestUrl(new URL(base + file), { method: "GET", timeoutMs: 20000 });
  if (!response.ok) throw Error("官网乐斗战斗模块下载失败");
  const source = await response.text();
  if (createHash("sha256").update(source).digest("hex") !== hash)
    throw Error("官网乐斗战斗模块已变化，需更新适配");
  return source;
}

async function loadEntry() {
  const downloaded = new Map(await Promise.all(Object.entries(modules).map(async ([file, hash]) => {
    return [file, await download(file, hash)];
  })));
  const entry = downloaded.get("DQgXUOjD.js").replace(/from"\.\/([^"]+)"/g, (_, file) => {
    if (!downloaded.has(file) || file === "DQgXUOjD.js") throw Error("未知乐斗战斗模块");
    return 'from"' + dataUrl(downloaded.get(file)) + '"';
  });
  const graph = {};
  for (const file of Object.keys(modules).sort()) graph[file] = downloaded.get(file);
  const rev = createHash("sha256").update(JSON.stringify(graph)).digest("hex");
  return { entry: dataUrl(entry), rev };
}

let loading = null;
// The service bounds concurrent work. Keep only a small number of idle workers
// between bursts, and discard the isolate after an error or 32 simulations.
const idle = new Set();
function acquire(entry) {
  const slot = idle.values().next().value;
  if (slot) {
    idle.delete(slot);
    clearTimeout(slot.timer);
    slot.worker.ref();
    return slot;
  }
  const worker = new Worker(new URL(import.meta.url), {
    workerData:{duel:true,entry},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:128},
  });
  const created = {worker,uses:0,timer:null,fail:null};
  const failed = () => {
    idle.delete(created);
    clearTimeout(created.timer);
    created.fail?.(Error("乐斗模拟计算退出"));
  };
  worker.on("error",failed);
  worker.on("exit",failed);
  return created;
}
function release(slot,reusable) {
  slot.fail=null;
  if (!reusable || ++slot.uses>=32 || idle.size>=2) {
    void slot.worker.terminate().catch(()=>{});
    return;
  }
  idle.add(slot);
  slot.worker.unref();
  slot.timer=setTimeout(()=>{
    idle.delete(slot);
    void slot.worker.terminate().catch(()=>{});
  },15000);
  slot.timer.unref();
}

/**
 * Prepare the pinned official duel calculator. Returns a function that runs `trials` fights for
 * one already-built battle input in a reusable Worker and resolves to {wins, draws, trials, seed}.
 * `input` must be the territory battle context; this module never contacts the territory API.
 */
export async function prepareDuelEngine({ trials = DUEL_TRIALS } = {}) {
  if (!Number.isInteger(trials) || trials < 1 || trials > 10000) throw Error("模拟场次不合法");
  loading ??= loadEntry().catch((error) => { loading = null; throw error; });
  const { entry, rev } = await loading;
  return {
    rev,
    version: "duel-engine-v" + ENGINE_VERSION + ":" + rev.slice(0, 16),
    trials,
    simulate(input, { seed = randomInt(0, 0x100000000) } = {}) {
      if (!input || typeof input !== "object" || Array.isArray(input))
        return Promise.reject(Error("缺少有效的参战快照"));
      if (!Number.isInteger(seed) || seed < 0 || seed > 0xFFFFFFFF)
        return Promise.reject(Error("模拟种子不合法"));
      return new Promise((resolve, reject) => {
        const slot = acquire(entry);
        const {worker} = slot;
        let settled = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          release(slot,fn===resolve);
          fn(value);
        };
        const timer = setTimeout(() => finish(reject, Error("乐斗模拟计算超时")), 120000);
        timer.unref?.();
        worker.once("message", (reply) => {
          if (!reply?.ok) return finish(reject, Error(reply?.error || "乐斗模拟计算失败"));
          if (reply.trials !== trials || reply.wins + reply.draws > trials)
            return finish(reject, Error("乐斗模拟返回结果异常"));
          finish(resolve, { wins: reply.wins, draws: reply.draws, trials, seed });
        });
        slot.fail = error => finish(reject,error);
        try { worker.postMessage({input,seed,trials}); }
        catch(error) { finish(reject,error); }
      });
    },
  };
}

if (!isMainThread && workerData?.duel) {
  const { u } = await import(workerData.entry);
  parentPort.on("message",({input,seed,trials})=>{
   try {
    if (typeof u !== "function") throw Error("官网乐斗引擎导出异常");
    const { executeBattle } = u();
    if (typeof executeBattle !== "function") throw Error("官网乐斗引擎不可用");
    let wins = 0;
    let draws = 0;
    for (let i = 0; i < trials; i++) {
      const trialSeed = (seed + Math.imul(0x9e3779b1, i)) >>> 0;
      const result = executeBattle({ ...input, seed: trialSeed });
      if (typeof result?.atkWon !== "boolean") throw Error("官网乐斗引擎返回结果异常");
      const isDraw = ["平局", "draw"].includes(result.resultType);
      if (isDraw) draws++;
      else if (result.atkWon) wins++;
    }
    parentPort.postMessage({ ok: true, wins, draws, trials });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String(error?.message || error).slice(0, 160) });
   }
  });
}
