import { createHash } from "node:crypto";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { requestUrl } from "./net-client.js";
import { loadBattleModules } from "./battle-modules.js";

// 战斗计算模块与胜率库共用同一套加载器（已知版本快速命中 + 官网发版后自动发现）。
// 秘境结算模块是官网另一个固定文件，这里保留哈希校验，失败时只影响秘境功能。
const base = "https://www.duanwuqiufenmao.top/_nuxt/";
const dataUrl = text => "data:text/javascript;base64," + Buffer.from(text).toString("base64");
async function download(file,hash) {
  const response = await requestUrl(new URL(base+file), {method:"GET",timeoutMs:15000});
  if (!response.ok) throw Error("官网战斗模块下载失败");
  const source = await response.text();
  if (createHash("sha256").update(source).digest("hex") !== hash)
    throw Error("官网战斗模块已变化，需更新适配");
  return source;
}
let loading, settlement;
async function loadCalculator(logger, options = {}) {
  if (!loading) loading = (async () => {
    const { entry, version, source } = await loadBattleModules({ logger, allowDiscover: options.allowDiscover !== false });
    logger?.info?.("boss", `官网战斗模块：${version}（${source === "discovered" ? "自动适配" : "已知版本"}）`);
    return entry;
  })().catch((error) => { loading = null; throw error; });
  return loading;
}
export async function prepareBossEngine({ logger = null, allowDiscover = true } = {}) {
  const entry = await loadCalculator(logger, { allowDiscover });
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
export async function prepareDungeonEngine({ logger = null } = {}) {
  settlement ??= download("CjvPUARG.js","a479464eacf1f5ab57ce3ce4aa7d51406df2191be0836972071a4e4e86cda7e2")
    .then(src=>import(dataUrl(src))).catch(e=>{settlement=null;throw e;});
  const [entry,official]=await Promise.all([loadCalculator(logger),settlement]);
  return async input=>{
    if (!input?.battleToken || !input.clientBattle || input.seed==null || !Array.isArray(input.teamFighters))
      throw Error("秘境战斗数据不完整");
    official.m(input.clientBattle);
    const summary=await new Promise((resolve,reject)=>{
      const worker=new Worker(new URL(import.meta.url),{workerData:{entry,input,dungeon:true},
        execArgv:[],resourceLimits:{maxOldGenerationSizeMb:128}});
      const timer=setTimeout(()=>{worker.terminate();reject(Error("秘境战斗计算超时"));},30000);
      worker.once("message",data=>{
        clearTimeout(timer);
        if(data.error)reject(Error("秘境战斗计算失败"));else resolve(data);
      });
      const failed=()=>{clearTimeout(timer);reject(Error("秘境战斗计算退出"));};
      worker.once("error",failed);
      worker.once("exit",failed);
    });
    await official.w(input.clientBattle);
    return official.p(input.clientBattle,input.battleToken,summary);
  };
}

function dungeonSummary({floorResults,floorsCleared,died}) {
  const stats=new Map();
  const count=n=>Math.min(999999999,Math.max(0,Math.floor(Number(n)||0)));
  const floorSummaries=floorResults.map(row=>{
    for(const fighter of row.teamResults||[]) {
      const id=String(fighter.userId);
      const total=stats.get(id)??{userId:fighter.userId,username:fighter.name||"玩家"+id,damageDealt:0,damageTaken:0,healingDone:0};
      for(const key of ["damageDealt","damageTaken","healingDone"])total[key]+=count(fighter[key]);
      stats.set(id,total);
    }
    return {floor:row.floor,isBoss:!!row.isBoss,won:!!row.won,monsterName:row.monsterName,
      rounds:count(row.rounds),expGained:count(row.expGained),healed:!!row.healed};
  });
  return {floorsCleared,died,floorSummaries,battleStats:[...stats.values()]};
}
if (!isMainThread) {
  try {
    const {u} = await import(workerData.entry);
    if(workerData.dungeon)parentPort.postMessage(dungeonSummary(u().runTeamDungeon(workerData.input)));
    else parentPort.postMessage({atkWon:u().executeBattle(workerData.input).atkWon});
  } catch { parentPort.postMessage({error:true}); }
}
