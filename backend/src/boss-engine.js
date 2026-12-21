import { createHash } from "node:crypto";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { requestUrl } from "./net-client.js";

// Use the game's published battle calculator unchanged. No game code or credentials are bundled.
const base = "https://www.duanwuqiufenmao.top/_nuxt/";
const modules = {
  "Cb9yMzIU.js": "29d74724209499a2217ac2a2f25e99c7fbaebecfd32f8a36c1717df920962e95",
  "fAavF7mE.js": "d82bc6d2956cbb7da092b421aed82cc5d683661d42da213085199056f9a3f8ad",
  "B4w23FlF.js": "a5558c50c0fefabdd6a2ac327f7731983f03593a4d7b1f1c67ed7d57f842dd25",
  "B9lhbCpH.js": "aa2ca6cac4c003a126c936cbd0b7371c05ab195049cad644692892344cc7f5ac",
  "DRn1bzan.js": "5d3bedfea5d25ba38e90513baad24935c44b38566cb0495b18de6cefee9754f8"
};
const dataUrl = text => "data:text/javascript;base64," + Buffer.from(text).toString("base64");
let loading;
export async function prepareBossEngine() {
  if (!loading) loading = (async () => {
    const downloaded = new Map(await Promise.all(Object.entries(modules).map(async ([file,hash]) => {
      const response = await requestUrl(new URL(base+file), {method:"GET",timeoutMs:15000});
      if (!response.ok) throw Error("官网战斗模块下载失败");
      const source = await response.text();
      if (createHash("sha256").update(source).digest("hex") !== hash)
        throw Error("官网战斗模块已变化，需更新适配");
      return [file, source];
    })));
    const entry = downloaded.get("DRn1bzan.js").replace(/from"\.\/([^"]+)"/g, (_,file) => {
      if (!downloaded.has(file) || file==="DRn1bzan.js") throw Error("未知战斗模块");
      return 'from"'+dataUrl(downloaded.get(file))+'"';
    });
    return dataUrl(entry);
  })().catch(error => { loading=null; throw error; });
  const entry = await loading;
  return async input => {
    if (!input || !input.attacker || !input.defender || input.seed === undefined)
      throw Error("官网挑战数据不完整");
    return new Promise((resolve,reject) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData:{entry,input}, execArgv:[], resourceLimits:{maxOldGenerationSizeMb:96}
      });
      const timer = setTimeout(() => { worker.terminate(); reject(Error("战斗计算超时")); },10000);
      worker.once("message", reply => {
        clearTimeout(timer); worker.terminate();
        if (typeof reply.atkWon!=="boolean") reject(Error("战斗计算失败"));
        else resolve(reply.atkWon);
      });
      worker.once("error", () => {clearTimeout(timer);reject(Error("战斗计算失败"));});
      worker.once("exit", code => {clearTimeout(timer);if(code)reject(Error("战斗计算退出"));});
    });
  };
}
if (!isMainThread) {
  try {
    const {u} = await import(workerData.entry);
    const result = u().executeBattle(workerData.input);
    parentPort.postMessage({atkWon:result.atkWon});
  } catch { parentPort.postMessage({error:true}); }
}
