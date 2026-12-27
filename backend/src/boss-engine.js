import { createHash } from "node:crypto";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { requestUrl } from "./net-client.js";

// Use the game's published battle calculator unchanged. No game code or credentials are bundled.
const base = "https://www.duanwuqiufenmao.top/_nuxt/";
const modules = {
  "Cb9yMzIU.js": "29d74724209499a2217ac2a2f25e99c7fbaebecfd32f8a36c1717df920962e95",
  "fAavF7mE.js": "d82bc6d2956cbb7da092b421aed82cc5d683661d42da213085199056f9a3f8ad",
  "B4w23FlF.js": "a5558c50c0fefabdd6a2ac327f7731983f03593a4d7b1f1c67ed7d57f842dd25",
  "B9lhbCpH.js": "aa2ca6cac4c003a126c936cbd0b7371c05ab195049cad644692892344cc7f5ac"
};
const calculators = {
  boss:["DRn1bzan.js","5d3bedfea5d25ba38e90513baad24935c44b38566cb0495b18de6cefee9754f8"],
  tower:["DQgXUOjD.js","19c0d3c0f940c57be900619640fa561f77b3891d096afc922464e37e1ff1fb19"]
};
const dataUrl = text => "data:text/javascript;base64," + Buffer.from(text).toString("base64");
async function download(file,hash) {
  const response = await requestUrl(new URL(base+file), {method:"GET",timeoutMs:15000});
  if (!response.ok) throw Error("官网战斗模块下载失败");
  const source = await response.text();
  if (createHash("sha256").update(source).digest("hex") !== hash)
    throw Error("官网战斗模块已变化，需更新适配");
  return source;
}
let settlement;
const loading = new Map();
async function loadCalculator(kind="boss") {
  if (!loading.has(kind)) loading.set(kind,(async () => {
    const [main,digest]=calculators[kind];
    const downloaded = new Map(await Promise.all(Object.entries({...modules,[main]:digest}).map(async ([file,hash]) => {
      return [file, await download(file,hash)];
    })));
    const entry = downloaded.get(main).replace(/from"\.\/([^"]+)"/g, (_,file) => {
      if (!downloaded.has(file) || file===main) throw Error("未知战斗模块");
      return 'from"'+dataUrl(downloaded.get(file))+'"';
    });
    return dataUrl(entry);
  })().catch(error => { loading.delete(kind); throw error; }));
  return loading.get(kind);
}
export const prepareBossEngine=()=>prepareSingle("boss");
export const prepareTowerEngine=()=>prepareSingle("tower");
async function prepareSingle(kind) {
  const entry = await loadCalculator(kind);
  return async input => {
    if (!input || !input.attacker || !input.defender || input.seed === undefined)
      throw Error("官网挑战数据不完整");
    return new Promise((resolve,reject) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData:{entry,input,kind}, execArgv:[], resourceLimits:{maxOldGenerationSizeMb:96}
      });
      const timer = setTimeout(() => { worker.terminate(); reject(Error("战斗计算超时")); },10000);
      worker.once("message", reply => {
        clearTimeout(timer); worker.terminate();
        if (typeof reply.atkWon!=="boolean") reject(Error("战斗计算失败"));
        else resolve(kind==="tower"?reply:reply.atkWon);
      });
      worker.once("error", () => {clearTimeout(timer);reject(Error("战斗计算失败"));});
      worker.once("exit", code => {clearTimeout(timer);if(code)reject(Error("战斗计算退出"));});
    });
  };
}
export async function prepareDungeonEngine() {
  settlement ??= download("CjvPUARG.js","a479464eacf1f5ab57ce3ce4aa7d51406df2191be0836972071a4e4e86cda7e2")
    .then(src=>import(dataUrl(src))).catch(e=>{settlement=null;throw e;});
  const [entry,official]=await Promise.all([loadCalculator(),settlement]);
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
    else {
      const result=u().executeBattle(workerData.input);
      const {atkWon,atkRemainingHp,defRemainingHp}=result;
      parentPort.postMessage(workerData.kind==="tower" ?
        {atkWon,resultType:result.result||result.resultType,atkRemainingHp,defRemainingHp} : {atkWon});
    }
  } catch { parentPort.postMessage({error:true}); }
}
