import { createHash } from "node:crypto";
import { requestUrl } from "./net-client.js";

// 官网（段位分区）是 Nuxt 构建，发版时 chunk 的文件名和内容会整体更换。
// 过去这里写死「文件名 + sha256」，官网一换构建就会命中「官网战斗模块已变化，需更新适配」，
// 胜率引擎直接不可用。现在改成三层策略：
//   1) 已知版本快速命中（几个请求，最快路径）；
//   2) 运行时自动发现：从当前首页拿 entry chunk，扫出真正导出 executeBattle 的战斗模块；
//   3) 用结构校验（能否导出 executeBattle）代替硬哈希判断可用性。
const base = "https://www.duanwuqiufenmao.top/_nuxt/";
const home = "https://www.duanwuqiufenmao.top/";
const dataUrl = (text) => "data:text/javascript;base64," + Buffer.from(text).toString("base64");
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** 已知可用版本：官网发版后把新版本补进来即可命中 */
export const KNOWN_VERSIONS = [
  {
    id: "2026-12-25-live",
    files: {
      "DQgXUOjD.js": "19c0d3c0f940c57be900619640fa561f77b3891d096afc922464e37e1ff1fb19",
      "Cb9yMzIU.js": "29d74724209499a2217ac2a2f25e99c7fbaebecfd32f8a36c1717df920962e95",
      "fAavF7mE.js": "d82bc6d2956cbb7da092b421aed82cc5d683661d42da213085199056f9a3f8ad",
      "B4w23FlF.js": "a5558c50c0fefabdd6a2ac327f7731983f03593a4d7b1f1c67ed7d57f842dd25",
      "B9lhbCpH.js": "aa2ca6cac4c003a126c936cbd0b7371c05ab195049cad644692892344cc7f5ac",
    },
  },
  {
    id: "2026-12-24-pinned",
    files: {
      "DRn1bzan.js": "5d3bedfea5d25ba38e90513baad24935c44b38566cb0495b18de6cefee9754f8",
      "Cb9yMzIU.js": "29d74724209499a2217ac2a2f25e99c7fbaebecfd32f8a36c1717df920962e95",
      "fAavF7mE.js": "d82bc6d2956cbb7da092b421aed82cc5d683661d42da213085199056f9a3f8ad",
      "B4w23FlF.js": "a5558c50c0fefabdd6a2ac327f7731983f03593a4d7b1f1c67ed7d57f842dd25",
      "B9lhbCpH.js": "aa2ca6cac4c003a126c936cbd0b7371c05ab195049cad644692892344cc7f5ac",
    },
  },
  {
    id: "2026-12-25-am",
    files: {
      "DRn1bzan.js": "d23e63f99f2f85e795fc15b58ddb355b0011ef52a4303f424824754a92e2050f",
      "Cb9yMzIU.js": "a70b5bc94184df6baf8db09636b38eecf38305cd9a7e0ebf546d8edc816f7b04",
      "fAavF7mE.js": "3cdff3a76f3547db360cb7d021046a01e50b44e5bf128f73bcfde41f6920c7bb",
      "B4w23FlF.js": "33cdf941d96bc7efa75ea032c9fc840d45198e91b05477d1a026b6b168f38eb1",
      "B9lhbCpH.js": "2cdcd2ae5c4762958ccf9a64b18a873c03886919a3e6f4e748584fd643c446b6",
    },
  },
];

/** 运行时发现的新版本（进程内缓存，避免重复扫描官网） */
const discovered = [];

/** 把外部传入的版本登记进快速命中列表（例如上次自动发现后持久化下来的） */
export function addKnownVersion(version) {
  if (!version || typeof version !== "object") return;
  if (!version.id || !version.files || typeof version.files !== "object") return;
  const exists = KNOWN_VERSIONS.some((item) => item.id === version.id);
  if (!exists) KNOWN_VERSIONS.unshift({ id: String(version.id), files: { ...version.files } });
}

async function fetchText(path, timeoutMs = 15000) {
  // 相对 "_nuxt/xxx.js"、绝对 "/_nuxt/xxx.js" 都能正确落到站点根路径下
  const response = await requestUrl(new URL(path, base), { method: "GET", timeoutMs });
  if (!response.ok) throw Error(`官网模块下载失败：${path}`);
  return response.text();
}

/** 从源码里找导出 `u` 的那个 chunk（战斗模块对外只暴露 u()） */
function isBattleChunk(text) {
  return /executeBattle/.test(text) && /runTeamDungeon/.test(text) && /export\s*\{[^}]*\bas u\b/.test(text);
}

/** 解析 chunk 之间的相对依赖 */
function relativeImports(text) {
  return [...new Set([...text.matchAll(/from\s*["']\.\/([^"']+)["']/g)].map((match) => match[1]))];
}

/** 把依赖替换成 data URL，得到可直接 import 的入口模块 */
function buildEntry(sources, entryFile) {
  const text = sources.get(entryFile);
  if (!text) throw Error("缺少战斗模块入口文件");
  const replaced = text.replace(/from\s*["']\.\/([^"']+)["']/g, (all, file) => {
    const dep = sources.get(file);
    if (!dep) throw Error(`未知战斗模块依赖：${file}`);
    return `from"${dataUrl(dep)}"`;
  });
  return dataUrl(replaced);
}

/** 按已知版本抓取并校验哈希；任何一份对不上就放弃这个版本 */
async function tryKnownVersion(version) {
  const sources = new Map();
  for (const [file, hash] of Object.entries(version.files)) {
    const text = await fetchText(file);
    if (sha256(text) !== hash) return null;
    sources.set(file, text);
  }
  const entryFile = [...sources.keys()].find((file) => isBattleChunk(sources.get(file)));
  if (!entryFile) return null;
  return { sources, entryFile };
}

/** 从当前官网首页自动发现战斗模块及其依赖 */
async function discover() {
  const response = await requestUrl(new URL(home), { method: "GET", timeoutMs: 15000 });
  if (!response.ok) throw Error("官网首页打开失败");
  const html = await response.text();
  const entryMatch = html.match(/<script[^>]+src=["']([^"']*_nuxt\/[^"']+\.js)["']/i);
  if (!entryMatch) throw Error("官网首页未找到前端入口脚本");
  const entryPath = entryMatch[1];
  const entryText = await fetchText(entryPath);
  const candidates = [...new Set(
    [...entryText.matchAll(/["']\.?\/([A-Za-z0-9_-]{4,}\.js)["']/g)].map((match) => match[1]),
  )].filter((name) => name !== entryPath);

  const limit = 12;
  let cursor = 0;
  let hit = null;
  const workers = Array.from({ length: Math.min(limit, candidates.length) }, async () => {
    while (cursor < candidates.length && !hit) {
      const name = candidates[cursor++];
      try {
        const text = await fetchText(name);
        if (isBattleChunk(text)) hit = { name, text };
      } catch { /* 单个 chunk 失败不影响扫描 */ }
    }
  });
  await Promise.all(workers);
  if (!hit) throw Error("官网当前构建里未找到战斗计算模块");

  const sources = new Map([[hit.name, hit.text]]);
  const queue = [...relativeImports(hit.text)];
  while (queue.length) {
    const name = queue.shift();
    if (sources.has(name)) continue;
    try {
      const text = await fetchText(name);
      sources.set(name, text);
      for (const dep of relativeImports(text)) if (!sources.has(dep)) queue.push(dep);
    } catch { /* 依赖缺失时交给结构校验报错 */ }
  }
  return { sources, entryFile: hit.name };
}

/**
 * 载入官网战斗模块，返回可直接 import 的 data URL 入口。
 * @returns {Promise<{entry:string, version:string, source:"known"|"discovered", files:Record<string,string>}>}
 */
export async function loadBattleModules({ logger = null, allowDiscover = true } = {}) {
  for (const version of [...discovered, ...KNOWN_VERSIONS]) {
    try {
      const loaded = await tryKnownVersion(version);
      if (!loaded) continue;
      return {
        entry: buildEntry(loaded.sources, loaded.entryFile),
        version: version.id,
        source: discovered.includes(version) ? "discovered" : "known",
        files: Object.fromEntries([...loaded.sources].map(([file, text]) => [file, sha256(text)])),
      };
    } catch (error) {
      logger?.warn?.("battle", `官网战斗模块 ${version.id} 不可用：${error?.message || error}`);
    }
  }

  if (!allowDiscover) {
    throw Error("官网战斗模块已更新，且未开启自动适配（winrate.autoAdapt）");
  }
  logger?.info?.("battle", "已知官网战斗模块均未命中，开始自动发现当前构建的战斗模块…");
  const loaded = await discover();
  const entry = buildEntry(loaded.sources, loaded.entryFile);
  const files = Object.fromEntries([...loaded.sources].map(([file, text]) => [file, sha256(text)]));
  const version = { id: `auto-${loaded.entryFile}`, files };
  discovered.unshift(version);
  addKnownVersion(version);
  logger?.info?.("battle", `已自动适配官网战斗模块：${loaded.entryFile}`);
  return { entry, version: version.id, source: "discovered", files };
}
