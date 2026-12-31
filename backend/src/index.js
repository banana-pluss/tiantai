import path from "node:path";
import { promises as fs } from "node:fs";
import { Dashboard, mayManageAccount } from "./dashboard.js";
import { ApiClient } from "./api-client.js";
import { CROP_CATALOG } from "./crops.js";
import { FarmRunner } from "./farm.js";
import { Logger } from "./logger.js";
import { Notifier } from "./notifier.js";
import { NotifyProfileStore } from "./notify-profiles.js";
import { scheduleBackups } from "./task-backup.js";
import { PacerPool } from "./pacer.js";
import { Scheduler } from "./scheduler.js";
import { Signer } from "./signer.js";
import { Store } from "./store.js";
import { ALL_MAPS, TerritoryRunner } from "./territory.js";
import { errorMessage, readJson, writeJsonAtomic } from "./utils.js";
import { checkGameAccount, loginAndBind, loginRole, passwordLogin, registerSigningKey } from "./account-login.js";
import { UserStore, gameAccountLimit } from "./users.js";
import { normalizeNetwork } from "./net-client.js";

import { activityService } from "./activity.js";
import { gangBossService } from "./gang-boss.js";
import { towerService } from "./tower.js";
import { warehouseService } from "./warehouse.js";
import { gangTradeService } from "./gang-trade.js";
import { cultivationService } from "./cultivation.js";
import { dungeonService } from "./dungeon.js";
import { raidAccounts } from "./raid-accounts.js";
import { furnaceService } from "./furnace.js";
import { lukeRaidService } from "./luke-raid.js";
import { DuelService, normalizeDuelMinRate } from "./duel-preheat.js";
import { prepareDuelEngine } from "./duel-engine.js";

function parseArgs(argv) {
  const args = { config: "config.json", command: "start" };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--config" && argv[index + 1]) args.config = argv[++index];
    else if (value === "bootstrap") args.command = "bootstrap";
  }
  return args;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepMerge(base, override) {
  if (!isPlainObject(base)) return override;
  if (!isPlainObject(override)) return base;
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    merged[key] = isPlainObject(value) && isPlainObject(base[key]) ? deepMerge(base[key], value) : value;
  }
  return merged;
}

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function pickCrop(value, fallback) {
  if (!value) return fallback;
  const raw = typeof value === "string" ? { id: value } : value;
  const id = String(raw.id || "").trim();
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(id)) throw new Error("作物 ID 不合法（只允许字母、数字、下划线）");
  const hit = CROP_CATALOG.find((item) => item.id === id);
  return { id, name: hit ? hit.name : String(raw.name || id).slice(0, 40) };
}

function accountDefs(config, baseDir) {
  if (Array.isArray(config.accounts)) {
    return config.accounts.map((item, index) => {
      const id = String(item?.id || `acc${index + 1}`).replace(/[^A-Za-z0-9_-]/g, "") || `acc${index + 1}`;
      return {
        id,
        name: String(item?.name || id),
        enabled: item?.enabled !== false,
        owner: String(item?.owner || ""),
        dir: path.resolve(baseDir, item?.dir || path.join("accounts", id)),
        legacy: false,
      };
    });
  }
  return [{ id: "main", name: "主号", enabled: true, owner: "", dir: baseDir, legacy: true }];
}

function territoryFromConfig(runtime) {
  const cfg = runtime.territory || {};
  const configured = Array.isArray(cfg.maps) ? cfg.maps : ALL_MAPS;
  const selected = new Set(configured.map((item) => String(typeof item === "string" ? item : item?.slug || item?.name)));
  return {
    maps: ALL_MAPS.map((item) => ({ ...item, selected: selected.has(item.slug) })),
    autoRegister: cfg.autoRegister !== false,
    skipAttackWhenHasTerritory: cfg.skipAttackWhenHasTerritory !== false,
    contributionFilterEnabled: cfg.contributionFilterEnabled !== false,
    contributionMin: Number(cfg.contributionMin ?? 90),
    smartOrder: cfg.smartOrder === true,
    duelFilterEnabled: cfg.duelFilterEnabled === true,
    duelMinRate: normalizeDuelMinRate(cfg.duelMinRate),
    restEnabled: cfg.restEnabled !== false,
    openHourStart: Number(cfg.openHourStart ?? 22),
    openHourEnd: Number(cfg.openHourEnd ?? 7),
    writeGapMs: Number(cfg.writeGapMs ?? 2000),
    readGapMs: Number(cfg.readGapMs ?? 2000),
    detailTtlMs: Number(cfg.detailTtlMs ?? 15000),
    maxWritesPerMinute: Number(cfg.maxWritesPerMinute ?? 8),
    supplyEnabled: cfg.supplyEnabled !== false,
    supplyMaxAttempts: Number(cfg.supplyMaxAttempts ?? 5),
  };
}

function farmFromConfig(runtime) {
  const cfg = runtime.farm || {};
  return {
    enabled: cfg.enabled !== false,
    crop: cfg.crop || { id: "quinoa", name: "藜麦" },
    eveningCrop: cfg.eveningCrop || { id: "ghost_orchid", name: "幽灵兰" },
    eveningStartMinutes: Number(cfg.eveningStartMinutes ?? 20 * 60),
    doubleBeforeHarvest: cfg.doubleBeforeHarvest !== false,
    accelerateAfterPlant: cfg.accelerateAfterPlant === true,
    christmasPlanEnabled: cfg.christmasPlanEnabled !== false,
    harvestWaitMaxSeconds: Number(cfg.harvestWaitMaxSeconds ?? 60),
    doubleHarvestWaitMaxSeconds: Number(cfg.doubleHarvestWaitMaxSeconds ?? 10),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "bootstrap") {
    await import("./bootstrap.js");
    return;
  }

  const configPath = path.resolve(args.config);
  const boot = await readJson(configPath, null);
  if (!boot) throw new Error(`找不到配置文件: ${configPath}，先 cp config.example.json config.json`);
  const baseDir = path.dirname(configPath);
  const mysql = boot.users?.mysql;
  let storage = null;
  if (boot.runtimeVersion || mysql?.runtime) {
    if (boot.runtimeVersion !== 1 || !mysql?.runtime || process.env.QPET_PREVIEW === "1") throw Error("运行库配置不完整");
    storage = await (await import("./mysql-runtime.js")).openRuntime(mysql,baseDir);
  }
  const config = storage ? await storage.config() : boot;
  if (config.previewOnly && process.env.QPET_PREVIEW !== "1") throw Error("请用 preview.mjs 启动只读预览");
  // 日志跟随当前存储模式。config.logFile=false 可关闭持久化。
  const logFile = config.logFile === false ? "" : path.resolve(baseDir, config.logFile || "logs/qpet.log");
  const rootLogger = new Logger(config.logLevel || "info", config.logRingSize || 1600, {
    file: logFile,
    storage,
    maxBytes: config.logMaxBytes,
  });
  if (logFile) await rootLogger.init();
  const db = config.users?.mysql;
  const database = db?.enabled === true
    ? await (await import("./mysql-store.js")).openUsers(db,baseDir) : null;
  const users = new UserStore(path.resolve(baseDir, config.usersFile || "users.json"), {
    database,
    logger: rootLogger,
    defaultMaxAccounts: Number(config.maxAccountsPerUser) || 4,
  });
  try { await users.init(); }
  catch (error) { await users.close(); throw error; }
  if (storage && config.accounts.some(a=>a.owner && !users.findById(a.owner))) throw Error("游戏账号归属无效");
  const notifyProfiles = new NotifyProfileStore(
    storage?.globalDoc("profiles") ?? path.resolve(baseDir, config.notificationProfilesFile || "notify-profiles.json"),
    rootLogger,
  );
  await notifyProfiles.init();
  const resolve = (value, fallback) => path.resolve(baseDir, value || fallback);
  const globalApiBase = String(config.apiBase || "https://api.duanwuqiufenmao.top/api");

  const legacyTerritory = config.territory || {};
  const pacer = new PacerPool({
    readGapMs: Number(config.rateLimit?.readGapMs ?? legacyTerritory.readGapMs ?? 2000),
    maxWritesPerMinute: Number(config.rateLimit?.maxWritesPerMinute ?? legacyTerritory.maxWritesPerMinute ?? 8),
    cooldownStartMs: Number(config.rateLimit?.cooldownStartMs ?? 5000),
    cooldownMaxMs: Number(config.rateLimit?.cooldownMaxMs ?? 60000),
  });

  let duel = null;
  const accounts = [];
  for (const def of accountDefs(config, baseDir)) {
    accounts.push(await createAccount(def));
  }

  const duelConfig = { enabled: false, leadMinutes: 5, maxWorkers: 2 };
  duel = await new DuelService({
    accounts, pacer, storage,
    baseDir, config: duelConfig, logger: rootLogger.scoped("duel", "乐斗胜率"),
    engine: prepareDuelEngine,
    timer: config.previewOnly !== true,
  }).init();
  for (const acct of accounts) {
    if (acct.territory) {
      acct.territory.setDuel(duel, acct.id);
      duel.registerTerritory(acct.id, acct.territory);
    }
  }
  if (config.previewOnly !== true) duel.start();

  function findAccountById(id) {
    if (!id) return accounts.find((item) => item.enabled) || accounts[0] || null;
    return accounts.find((item) => item.id === id) || null;
  }

  /** 未指定独立出口时跟随面板用户，无属主/旧布局用根 config.network。 */
  function networkForOwner(ownerId) {
    const owner = ownerId ? users.findById(ownerId) : null;
    if (owner) return normalizeNetwork(owner.network || {});
    return normalizeNetwork(config.network || {});
  }

  function gameNetwork(acct, exit = acct.doc?.localExit) {
    if (!exit) return networkForOwner(acct.owner);
    if (exit.port === 0) return normalizeNetwork({});
    if (!Number.isInteger(exit.port) || exit.port < 23000 || exit.port > 26999) throw Error("本机节点端口无效");
    return normalizeNetwork({proxy:"socks5://127.0.0.1:"+exit.port});
  }

  function networkFollowers(user) {
    return accounts.filter(a => !a.doc?.localExit &&
      (a.owner === user.id || (!a.owner && user.role === "admin")));
  }

  function syncUserNetwork(userId, network) {
    const user = users.findById(userId);
    if (!user) return;
    const normalized = normalizeNetwork(network || {});
    for (const acct of networkFollowers(user)) {
      acct.network = normalized;
      acct.api?.setNetwork(normalized);
    }
  }

  let stopping = false;
  function startAccount(acct) {
    if (stopping || !acct?.scheduler) return;
    acct.scheduler.start().catch((error) => acct.logger.error("scheduler", `调度异常退出: ${errorMessage(error)}`));
  }

  function ownerKeyForAccount(acct) {
    if (acct?.owner) return String(acct.owner);
    const fallback = users.list().find((item) => item.role === "admin") || users.list()[0];
    return fallback?.id || "_shared";
  }

  /** 解析当前生效的钉钉通知配置：选了配置库里的 profile 就用 profile，否则回退账号/根配置 + secrets */
  function resolveNotifierArgs(acct) {
    const cfg = acct.runtime.notification || {};
    const baseSecrets = acct.notifySecrets || {};
    const profile = cfg.profileId ? notifyProfiles.get(ownerKeyForAccount(acct), cfg.profileId) : null;
    if (profile) {
      return {
        config: { enabled: cfg.enabled === true, landLoss:cfg.landLoss === true, label: profile.label || "", keyword: profile.keyword || "农场" },
        secrets: { webhook: profile.webhook, secret: profile.secret || "" },
      };
    }
    return {
      config: { enabled: cfg.enabled === true, landLoss:cfg.landLoss === true, label: cfg.label || "", keyword: cfg.keyword || "农场" },
      secrets: baseSecrets,
    };
  }

  function applyNotifier(acct) {
    if (!acct?.notifier) return;
    const args = resolveNotifierArgs(acct);
    acct.notifier.applyConfig({ ...args, accountLabel: acct.name });
  }

  function refreshOwnerNotifiers(ownerKey) {
    for (const acct of accounts) {
      if (ownerKeyForAccount(acct) === ownerKey) applyNotifier(acct);
    }
  }

  async function bootAccount(acct) {
    if (acct.scheduler) {
      acct.scheduler.stop();
      acct.scheduler = null;
    }
    acct.farm = null;
    acct.territory = null;
    duel?.registerTerritory(acct.id, null);
    acct.signer = null;
    acct.notifier = null;
    acct.mode = "waiting-bootstrap";
    acct.modeText = "：等待 token 与签名密钥，任务未启动";

    let network;
    try {
      network = gameNetwork(acct);
      acct.network = network;
    } catch (error) {
      acct.mode = "error";
      acct.modeText = `：网络出口配置无效：${errorMessage(error)}`;
      acct.logger.error("main", `网络出口配置无效，账号不启动: ${errorMessage(error)}`);
      return;
    }

    let secrets = await readJson(acct.secretsPath, null);
    if (!secrets) {
      acct.hasSecrets = false;
      acct.username = "";
      acct.tokenExpiresAt = "";
      acct.logger.warn("main", "未找到登录凭据，任务等待登录");
      return;
    }
    acct.hasSecrets = true;
    acct.username = secrets.username || acct.username || "";
    acct.gameUserId = secrets.gameUserId;
    acct.tokenExpiresAt = secrets.expiresAt || "";
    function acceptRole(role) {
      try {
        checkGameAccount(accounts.filter(other => other.mode === "ready"), acct, acct.username, role);
        return true;
      } catch (error) {
        acct.mode = "error";
        acct.modeText = "：" + errorMessage(error);
        acct.logger.warn("main", acct.modeText);
        return false;
      }
    }
    if (!acceptRole(acct.gameUserId)) return;

    if (secrets.username && secrets.password) {
      const exp = Date.parse(secrets.expiresAt || "");
      const needsRenew = !secrets.token || (Number.isFinite(exp) && exp - Date.now() < 24 * 3600 * 1000);
      if (needsRenew) {
        try {
          const apiBase = acct.runtime.apiBase || globalApiBase;
          const login = await passwordLogin(apiBase, secrets.username, secrets.password, network);
          const gameUserId = loginRole(login);
          // An identity conflict must never fall back to the previous session.
          if (!acceptRole(gameUserId)) return;
          const keys = await registerSigningKey(apiBase, login.token, "", network);
          secrets = { ...secrets, gameUserId, token: login.token, ...keys, expiresAt: login.expiresAt || secrets.expiresAt, updatedAt: Date.now() };
          await writeJsonAtomic(acct.secretsPath, secrets, 0o600);
          acct.gameUserId = gameUserId;
          acct.tokenExpiresAt = secrets.expiresAt || "";
          acct.logger.info("main", `token 已过期/临期，已用保存的账号密码续登（到期 ${secrets.expiresAt || "未知"}）`);
        } catch (error) {
          acct.logger.warn("main", `续登失败（继续用旧 token）: ${errorMessage(error)}`);
        }
      }
    }

    try {
      const signer = new Signer(secrets, acct.logger);
      acct.signer = signer;
      const api = new ApiClient({ apiBase: acct.runtime.apiBase, signer, store: acct.store, logger: acct.logger, network });
      acct.api = api;
      acct.notifySecrets = { webhook: secrets.webhook || "", secret: secrets.secret || "" };
      const notifyArgs = resolveNotifierArgs(acct);
      const notifier = new Notifier({ ...notifyArgs, logger: acct.logger, accountLabel: acct.name });
      acct.notifier = notifier;
      acct.farm = new FarmRunner({ api, store: acct.store, config: acct.runtime.farm, logger: acct.logger, notifier });
      acct.territory = new TerritoryRunner({ api, notifier, store: acct.store, config: acct.runtime.territory, logger: acct.logger, pacer });
      if (duel) {
        acct.territory.setDuel(duel, acct.id);
        duel.registerTerritory(acct.id, acct.territory);
      }
      if (acct.enabled !== false) {
        acct.scheduler = new Scheduler({ store: acct.store, logger: acct.logger, notifier });
        acct.scheduler.add("farm", acct.farm, true);
        acct.scheduler.add("territory", acct.territory, true);
        acct.mode = "ready";
        acct.modeText = "：纯签名接口模式";
        acct.logger.info("main", `天台服务已启动${acct.modeText}`);
      } else {
        acct.mode = "disabled";
        acct.modeText = "：账号已在 accounts 配置中停用";
      }
    } catch (error) {
      acct.mode = "error";
      acct.modeText = `：初始化失败：${errorMessage(error)}`;
      acct.logger.error("main", `初始化失败: ${errorMessage(error)}`);
    }
  }

  async function createAccount(def) {
    const logger = rootLogger.scoped(def.id, def.name);
    const docPath = storage ? storage.document(def.id,"config") : def.legacy ? configPath : path.join(def.dir, "config.json");
    const doc = def.legacy ? config : await readJson(docPath, {});
    const runtime = deepMerge({
      apiBase: globalApiBase,
      logLevel: config.logLevel,
      farm: config.farm || {},
      territory: config.territory || {},
      notification: config.notification || {},
    }, {
      farm: isPlainObject(doc?.farm) ? doc.farm : {},
      territory: isPlainObject(doc?.territory) ? doc.territory : {},
      notification: isPlainObject(doc?.notification) ? doc.notification : {},
    });

    const secretsPath = storage ? storage.document(def.id,"secrets") : def.legacy ? resolve(config.secretsFile, "secrets.json") : path.join(def.dir, "secrets.json");
    const statePath = storage ? storage.document(def.id,"state") : def.legacy ? resolve(config.stateFile, "state.json") : path.join(def.dir, "state.json");
    const store = new Store(statePath, logger);
    await store.init();

    const acct = {
      id: def.id,
      name: def.name,
      enabled: def.enabled,
      owner: def.owner || "",
      legacy: def.legacy,
      dir: def.dir,
      docPath,
      doc,
      runtime,
      secretsPath,
      statePath,
      store,
      logger,
      mode: "waiting-bootstrap",
      modeText: "：等待 token 与签名密钥，任务未启动",
      scheduler: null,
      farm: null,
      territory: null,
      api: null,
      network: null,
      signer: null,
      notifier: null,
      notifySecrets: {},
      hasSecrets: false,
      username: "",
      tokenExpiresAt: "",
    };

    acct.notificationControl = {
      get: () => {
        const cfg = acct.runtime.notification || {};
        const ownerKey = ownerKeyForAccount(acct);
        const profiles = notifyProfiles.list(ownerKey);
        const selected = cfg.profileId ? profiles.find((item) => item.id === cfg.profileId) || null : null;
        return {
          enabled: cfg.enabled === true,
          landLoss: cfg.landLoss === true,
          profileId: selected ? selected.id : "",
          label: selected ? selected.label : (cfg.label || ""),
          keyword: selected ? selected.keyword : (cfg.keyword || "农场"),
          profiles: notifyProfiles.list(ownerKey),
        };
      },
      save: async (input = {}) => {
        const next = { ...(acct.runtime.notification || {}) };
        if (typeof input.enabled === "boolean") next.enabled = input.enabled;
        if (typeof input.landLoss === "boolean") next.landLoss = input.landLoss;
        if (input.profileId !== undefined) {
          const id = String(input.profileId || "");
          if (id) {
            const profile = notifyProfiles.get(ownerKeyForAccount(acct), id);
            if (!profile) throw new Error("钉钉通知配置不存在，或不属于当前账号所属用户");
            next.profileId = id;
            next.label = profile.label || "";
            next.keyword = profile.keyword || "农场";
          } else {
            next.profileId = "";
          }
        }
        acct.doc.notification = next;
        acct.runtime.notification = next;
        await writeJsonAtomic(acct.docPath, acct.doc, 0o640);
        applyNotifier(acct);
        const profile = next.profileId ? notifyProfiles.get(ownerKeyForAccount(acct), next.profileId) : null;
        logger.info(
          "main",
          `钉钉通知：${next.enabled === true ? "开启" : "关闭"} · 配置 ${profile ? `${profile.name}（${profile.id}）` : "未选择（使用旧 webhook 配置或未配置）"}`,
        );
        return acct.notificationControl.get();
      },
    };

    acct.farmControl = {
      get: () => ({ ...(acct.farm ? acct.farm.getControl() : farmFromConfig(acct.runtime)), crops: CROP_CATALOG }),
      save: async (input = {}) => {
        const base = acct.farm ? acct.farm.getControl() : farmFromConfig(acct.runtime);
        const next = { ...(acct.runtime.farm || {}) };
        if (typeof input.enabled === "boolean") next.enabled = input.enabled;
        if (input.crop !== undefined) next.crop = pickCrop(input.crop, base.crop);
        if (input.eveningCrop !== undefined) next.eveningCrop = pickCrop(input.eveningCrop, base.eveningCrop);
        if (input.eveningStartMinutes !== undefined) next.eveningStartMinutes = clampNumber(input.eveningStartMinutes, 0, 1439, base.eveningStartMinutes);
        if (typeof input.doubleBeforeHarvest === "boolean") next.doubleBeforeHarvest = input.doubleBeforeHarvest;
        if (typeof input.accelerateAfterPlant === "boolean") next.accelerateAfterPlant = input.accelerateAfterPlant;
        if (typeof input.christmasPlanEnabled === "boolean") next.christmasPlanEnabled = input.christmasPlanEnabled;
        if (input.harvestWaitMaxSeconds !== undefined) next.harvestWaitMaxSeconds = clampNumber(input.harvestWaitMaxSeconds, 1, 300, base.harvestWaitMaxSeconds);
        if (input.doubleHarvestWaitMaxSeconds !== undefined) next.doubleHarvestWaitMaxSeconds = clampNumber(input.doubleHarvestWaitMaxSeconds, 1, 60, base.doubleHarvestWaitMaxSeconds);
        const normalized = {
          enabled: next.enabled !== false,
          crop: next.crop || base.crop,
          eveningCrop: next.eveningCrop || base.eveningCrop,
          eveningStartMinutes: Number(next.eveningStartMinutes ?? base.eveningStartMinutes),
          doubleBeforeHarvest: next.doubleBeforeHarvest !== false,
          accelerateAfterPlant: next.accelerateAfterPlant === true,
          christmasPlanEnabled: next.christmasPlanEnabled !== false,
          harvestWaitMaxSeconds: Number(next.harvestWaitMaxSeconds ?? base.harvestWaitMaxSeconds),
          doubleHarvestWaitMaxSeconds: Number(next.doubleHarvestWaitMaxSeconds ?? base.doubleHarvestWaitMaxSeconds),
        };
        Object.assign(next, normalized);
        acct.doc.farm = next;
        acct.runtime.farm = next;
        await writeJsonAtomic(acct.docPath, acct.doc, 0o640);
        acct.farm?.applyControl(normalized);
        logger.info(
          "main",
          `农场任务 ${normalized.enabled ? "开启" : "暂停"} · 补种 ${normalized.crop.name}（${normalized.crop.id}） · 晚间 ${normalized.eveningCrop.name}@${String(Math.floor(normalized.eveningStartMinutes / 60)).padStart(2, "0")}:${String(normalized.eveningStartMinutes % 60).padStart(2, "0")} · 双倍 ${normalized.doubleBeforeHarvest ? "开" : "关"} · 加速 ${normalized.accelerateAfterPlant ? "开" : "关"} · 圣诞定制 ${normalized.christmasPlanEnabled ? "开" : "关"} · 成熟等待上限 ${normalized.harvestWaitMaxSeconds}s · 双倍后等待上限 ${normalized.doubleHarvestWaitMaxSeconds}s`,
        );
        return acct.farmControl.get();
      },
    };

    acct.territoryControl = {
      get: () => (acct.territory ? acct.territory.getControl() : territoryFromConfig(acct.runtime)),
      save: async (input = {}) => {
        const known = new Set(ALL_MAPS.map((item) => item.slug));
        const wanted = Array.isArray(input.slugs) ? [...new Set(input.slugs.map(String))] : null;
        if (!wanted) throw new Error("slugs 必须是数组");
        const unknown = wanted.filter((slug) => !known.has(slug));
        if (unknown.length) throw new Error(`未知区域: ${unknown.join("、")}`);
        const maps = ALL_MAPS.filter((item) => wanted.includes(item.slug)).map(({ name, slug }) => ({ name, slug }));
        const next = { ...(acct.runtime.territory || {}), maps };
        if (typeof input.autoRegister === "boolean") next.autoRegister = input.autoRegister;
        if (typeof input.skipAttackWhenHasTerritory === "boolean") next.skipAttackWhenHasTerritory = input.skipAttackWhenHasTerritory;
        if (typeof input.contributionFilterEnabled === "boolean") next.contributionFilterEnabled = input.contributionFilterEnabled;
        if (typeof input.smartOrder === "boolean") next.smartOrder = input.smartOrder;
        if (typeof input.duelFilterEnabled === "boolean") next.duelFilterEnabled = input.duelFilterEnabled;
        if (typeof input.restEnabled === "boolean") next.restEnabled = input.restEnabled;
        if (typeof input.supplyEnabled === "boolean") next.supplyEnabled = input.supplyEnabled;
        const numericKeys = [
          ["contributionMin", 0, 10000, 90],
          ["openHourStart", 0, 23, 22],
          ["openHourEnd", 0, 23, 7],
          ["writeGapMs", 0, 60000, 2000],
          ["readGapMs", 300, 10000, 2000],
          ["detailTtlMs", 5000, 60000, 15000],
          ["maxWritesPerMinute", 1, 60, 8],
          ["supplyMaxAttempts", 1, 60, 5],
        ];
        for (const [key, min, max, fallback] of numericKeys) {
          if (input[key] !== undefined) next[key] = clampNumber(input[key], min, max, Number(next[key] ?? fallback));
        }
        next.duelMinRate = normalizeDuelMinRate(input.duelMinRate, normalizeDuelMinRate(next.duelMinRate));
        acct.doc.territory = next;
        acct.runtime.territory = next;
        await writeJsonAtomic(acct.docPath, acct.doc, 0o640);
        acct.territory?.applyControl(next);
        logger.info(
          "main",
          `抢地盘设置已保存：${maps.length ? maps.map((item) => item.name).join("、") : "未选任何区域（地盘巡检不执行）"} · 报名与攻打 ${next.autoRegister !== false ? "开" : "关"} · 已有地盘暂停 ${next.skipAttackWhenHasTerritory !== false ? "开" : "关"} · 贡献筛选 ${next.contributionFilterEnabled !== false ? `${next.contributionMin ?? 90}+` : "关"} · 胜率筛选 ${next.duelFilterEnabled === true ? `${next.duelMinRate}%+` : "关"} · 智能排序 ${next.smartOrder ? "开" : "关"} · 休战期 ${next.restEnabled !== false ? `${next.openHourStart ?? 22}-${next.openHourEnd ?? 7}时` : "关"} · 读间隔 ${next.readGapMs ?? 2000}ms · 详情缓存 ${next.detailTtlMs ?? 15000}ms`,
        );
        return acct.territoryControl.get();
      },
    };

    await bootAccount(acct);
    acct.getStatus = () => ({ mode: acct.mode, modeText: acct.modeText, jobs: acct.scheduler?.getStatus() || [] });
    return acct;
  }

  const activity = activityService(accounts,users,{pacer,timer:config.previewOnly!==true});
  const warehouse = warehouseService(accounts, users, pacer, { blocked: a => gangTrade.busy.has(a) });
  const gangTrade = gangTradeService(accounts, users, pacer, {
    blocked: a => warehouse.busy.has(a) || cultivation.busy.has(a),
  });
  const cultivation = cultivationService(accounts, users, pacer, {
    timer: config.previewOnly !== true, blocked: a => gangTrade.busy.has(a),
  });
  const inventoryBusy = a => warehouse.busy.has(a) || gangTrade.busy.has(a) || cultivation.busy.has(a);
  const reservations=new Set();
  const available=user=>accounts.filter(a=>mayManageAccount(user,a));
  const linked=raidAccounts({users,available,apiBase:globalApiBase,reservations});
  const gangBoss=gangBossService(accounts,users,pacer,{blocked:a=>tower.busy.has(a)});
  const tower=towerService(accounts,users,pacer,{timer:config.previewOnly!==true,
    blocked:a=>reservations.has("game:"+a.id)?"该账号正在执行组队任务":gangBoss.busy.has(a)?"该账号正在挑战帮派 Boss":false,
    reserve:a=>linked.reserve([{accountId:a.id}])});
  const dungeon = await dungeonService({
    users,storage,networkForOwner,logger:rootLogger,apiBase:globalApiBase,
    timer:config.previewOnly!==true,
    available,reservations,dataFile:path.join(baseDir,"dungeon.json")
  });
  const furnace = await furnaceService({
    linked,
    users,storage,networkForOwner,logger:rootLogger,apiBase:globalApiBase,
    dataFile:path.join(baseDir,"furnace.json")
  });
  const lukeRaid = await lukeRaidService({
    linked,
    users,
    storage,
    dataFile: path.join(baseDir,"luke-raid.json"),
    apiBase: globalApiBase,
    networkForOwner,
    logger: rootLogger,
  }).init();
  async function transferAccounts(actor,target,count) {
    const owned = accounts.filter(a => a.owner === target.id);
    const defs = (config.accounts || []).filter(d => d.owner === target.id);
    if (owned.length !== count || defs.length !== count || owned.some(a => a.legacy || dungeon.busy(a) || activity.busy.has(a) || gangBoss.busy.has(a) || tower.busy.has(a) || inventoryBusy(a)))
      throw Error("账号数量已变化或正在执行任务，请刷新后重新确认");
    const change = async (owner) => {
      if (!count) return;
      const next = config.accounts.map(d => defs.includes(d) ? {...d,owner} : d);
      if (!storage) await writeJsonAtomic(configPath,{...config,accounts:next},0o640);
      config.accounts = next;
      for (const a of owned) {
        a.owner = owner;
        a.network = gameNetwork(a);
        a.api?.setNetwork(a.network);
        applyNotifier(a);
      }
    };
    const previous = config.accounts;
    async function rollback() {
      if (!count) return;
      if (!storage) await writeJsonAtomic(configPath,{...config,accounts:previous},0o640);
      config.accounts = previous;
      for (const a of owned) {
        a.owner = target.id;
        a.network = gameNetwork(a);
        a.api?.setNetwork(a.network);
        applyNotifier(a);
      }
    }
    try { await change(actor.id); }
    catch (err) { await rollback(); throw err; }
    return {count,rollback,beforeCommit:storage ? conn=>storage.transfer(conn,target.id,actor.id,count) : undefined};
  }

  let additions = Promise.resolve();
  function changeAccount(user,id,action) {
    const acct=accountManager.ownedBy(user,id);
    const job=additions.then(async()=>{
      if(!acct||accountManager.ownedBy(user,id)!==acct)throw Error("账号不存在或已变更");
      if(acct.savingExit||dungeon.busy(acct)||activity.busy.has(acct)||gangBoss.busy.has(acct)||tower.busy.has(acct)||inventoryBusy(acct))
        throw Error("账号正在保存或执行任务，请稍后再试");
      acct.changing=true;
      try{return await action();}
      finally{acct.changing=false;}
    });
    additions=job.catch(()=>{});
    return job;
  }
  const themeFile = storage?.globalDoc("themes") ?? path.join(baseDir, "themes.json");
  const choices = new Set(["classic", "garden", "night", "workbench", "pixel"]);
  let themes = await readJson(themeFile, {});
  let themeWrites = Promise.resolve();
  const accountManager = {
    themeFor(id) {
      return choices.has(themes?.[id]) ? themes[id] : "classic";
    },
    saveTheme(id, theme) {
      if (!choices.has(theme)) throw Error("无效的主题");
      // Both stores persist a single document. Merge only after the previous write settles.
      const write = themeWrites.then(async () => {
        const next = { ...themes, [id]: theme };
        for (const key of Object.keys(next)) {
          if (next[key] === "classic" || !users.findById(key)) delete next[key];
        }
        await writeJsonAtomic(themeFile, next);
        themes = next;
      });
      themeWrites = write.catch(() => {});
      return write;
    },
    activity,
    gangBoss,
    tower,
    warehouse,
    gangTrade,
    cultivation,
    duel,
    lukeRaid,
    furnace,
    dungeon,
    async deletePanelUser(actorId,body) {
      activity.paused = true;
      gangBoss.paused = true;
      tower.paused = true;
      cultivation.paused = true;
      try {
        const count=await users.deletePanelUser(actorId,body,transferAccounts);
        await dungeon.removeUser(body.id);
        await furnace.removeUser(body.id);
        await lukeRaid.removeUser(body.id);
        return count;
      }
      finally { activity.paused = false; gangBoss.paused = false; tower.paused = false; cultivation.paused = false; }
    },
    ownedBy(user, accountId) {
      if (!user || !accountId) return null;
      const owned = accounts.filter((acct) => mayManageAccount(user, acct));
      return owned.find((acct) => acct.id === accountId) || null;
    },
    add(user,input) {
      const job = additions.then(()=>this.addOne(user,input));
      additions = job.catch(()=>{});
      return job;
    },
    async addOne(user, input = {}) {
      if (!user) throw new Error("请先登录面板");
      const username = String(input.username || "").trim();
      const password = String(input.password || "");
      if (!username || !password) throw new Error("账号和密码都要填");
      const owned = accounts.filter((acct) => acct.owner === user.id || (user.role === "admin" && !acct.owner));
      const quota = gameAccountLimit(user, config.maxAccountsPerUser);
      if (quota !== null && owned.length >= quota) {
        throw new Error(`每个面板账号最多添加 ${quota} 个游戏账号（当前已有 ${owned.length} 个），请先移除一个或联系管理员调整上限`);
      }
      checkGameAccount(accounts, null, username);
      const usedIds = new Set(accounts.map((acct) => acct.id));
      let num = accounts.length + 1;
      let id = `acc${num}`;
      while (usedIds.has(id)) { num += 1; id = `acc${num}`; }
      const name = String(input.name || "").trim() || `账号${num}`;
      const apiBase = globalApiBase;
      const network = networkForOwner(user.id);
      const secrets = await loginAndBind(apiBase, username, password, network,
        role => checkGameAccount(accounts, null, username, role));
      secrets.createdAt = Date.now();
      const dir = path.join(baseDir, "accounts", id);
      const def = {id,name,enabled:true,owner:user.id};
      if (storage) await storage.add(def,secrets);
      else {
        await fs.mkdir(dir, { recursive: true, mode: 0o750 });
        await fs.chmod(dir, 0o750).catch(() => {});
        await writeJsonAtomic(path.join(dir, "secrets.json"), secrets, 0o600);
      }
      config.accounts = Array.isArray(config.accounts) ? config.accounts : [];
      config.accounts.push(def);
      if (!storage) await writeJsonAtomic(configPath, config, 0o640);
      const acct = await createAccount({ id, name, enabled: true, owner: user.id, dir, legacy: false });
      accounts.push(acct);
      startAccount(acct);
      acct.logger.info("main", `新账号已添加并登录成功：${name}（${id}） / ${username}，token 到期 ${secrets.expiresAt || "未知"}`);
      return { id: acct.id, name: acct.name, username, mode: acct.mode, tokenExpiresAt: secrets.expiresAt || "" };
    },
    relogin(user, accountId, input) {
      return changeAccount(user,accountId,()=>this.reloginOne(user,accountId,input));
    },
    async reloginOne(user, accountId, input = {}) {
      const acct = this.ownedBy(user, accountId);
      if (!acct) throw new Error(`账号不存在: ${accountId || ""}`);
      const existing = (await readJson(acct.secretsPath, null)) || {};
      const username = String(input.username || "").trim() || existing.username || acct.username || "";
      checkGameAccount(accounts, acct, username, acct.gameUserId);
      if (existing.username && existing.username !== username) throw Error("续登不能更换游戏账号，请另行添加账号");
      const password = String(input.password || "") || existing.password || "";
      if (!username || !password) throw new Error("该账号没有保存账号密码，请填写账号和密码");
      const apiBase = acct.runtime.apiBase || globalApiBase;
      const network = acct.doc?.localExit ? gameNetwork(acct) : networkForOwner(acct.owner || user.id);
      const secrets = await loginAndBind(apiBase, username, password, network,
        role => checkGameAccount(accounts, acct, username, role));
      if (this.ownedBy(user,accountId) !== acct || dungeon.busy(acct)||tower.busy.has(acct)||inventoryBusy(acct)) throw Error("账号或任务状态已变化，请稍后重试");
      const merged = { ...existing, ...secrets, updatedAt: Date.now(), createdAt: existing.createdAt || Date.now() };
      await writeJsonAtomic(acct.secretsPath, merged, 0o600);
      acct.username = username;
      acct.gameUserId = merged.gameUserId;
      acct.tokenExpiresAt = merged.expiresAt || "";
      acct.hasSecrets = true;
      if (acct.signer) {
        acct.signer.setCredentials(merged);
        acct.logger.info("main", `账号密码登录成功，已更新 token/签名密钥（到期 ${merged.expiresAt || "未知"}），调度不停`);
      } else {
        await bootAccount(acct);
        startAccount(acct);
        acct.logger.info("main", `账号密码登录成功，任务已启动（到期 ${merged.expiresAt || "未知"}）`);
      }
      return { id: acct.id, name: acct.name, username, mode: acct.mode, tokenExpiresAt: merged.expiresAt || "" };
    },
    async setUserNetwork(user, { proxy, bindIp }) {
      const inherited = networkFollowers(user);
      if (inherited.some(a => a.changing || a.savingExit || inventoryBusy(a)))
        throw Error("账号正在更新或执行仓库、交易、紫府悟道任务，请稍后再改网络出口");
      for (const a of inherited) a.savingExit = true;
      try {
        const updated = await users.setNetwork(user.id, { proxy, bindIp });
        syncUserNetwork(updated.id, updated.network);
        return updated;
      } finally {
        for (const a of inherited) a.savingExit = false;
      }
    },
    gameNetwork,
    async setLocalExit(acct, exit) {
      if (acct.legacy || acct.savingExit || acct.changing) throw Error("旧版单账号或正在保存，暂不能更改");
      if (dungeon.busy(acct)) throw Error("组队任务中，请稍后再试");
      if (inventoryBusy(acct)) throw Error("共享仓库、帮派交易或紫府悟道执行中，请稍后重试");
      if (activity.busy.has(acct) || gangBoss.busy.has(acct)||tower.busy.has(acct)) throw Error("签到、帮派 Boss 或自动爬塔执行中，请稍后重试");
      acct.savingExit = true;
      const old = acct.doc.localExit;
      try {
        acct.doc.localExit = exit;
        await writeJsonAtomic(acct.docPath, acct.doc, 0o640);
      } catch (e) {
        acct.doc.localExit = old;
        throw e;
      } finally { acct.savingExit = false; }
      acct.network = gameNetwork(acct);
      acct.api?.setNetwork(acct.network);
    },
    listNotifyProfiles(user) {
      if (!user) throw new Error("请先登录面板");
      return notifyProfiles.list(user.id);
    },
    async saveNotifyProfile(user, input = {}) {
      if (!user) throw new Error("请先登录面板");
      const profile = await notifyProfiles.save(user.id, input);
      refreshOwnerNotifiers(user.id);
      rootLogger.info("notify", `面板用户 ${user.username} 保存钉钉通知配置「${profile.name}」（${profile.id}）`);
      return profile;
    },
    async removeNotifyProfile(user, id) {
      if (!user) throw new Error("请先登录面板");
      const removed = await notifyProfiles.remove(user.id, id);
      for (const acct of accounts) {
        if (ownerKeyForAccount(acct) !== user.id) continue;
        const cfg = acct.runtime.notification || {};
        if (cfg.profileId !== removed.id) continue;
        const next = { ...cfg, profileId: "" };
        acct.doc.notification = next;
        acct.runtime.notification = next;
        await writeJsonAtomic(acct.docPath, acct.doc, 0o640);
        applyNotifier(acct);
      }
      refreshOwnerNotifiers(user.id);
      rootLogger.info("notify", `面板用户 ${user.username} 删除钉钉通知配置「${removed.name}」（${removed.id}）`);
      return removed;
    },
    async testNotifyProfile(user, input = {}) {
      if (!user) throw new Error("请先登录面板");
      let webhook = String(input.webhook || "").trim();
      let secret = String(input.secret || "").trim();
      let label = String(input.label || "").slice(0, 40);
      let keyword = String(input.keyword || "").trim().slice(0, 30) || "农场";
      if (input.id) {
        const profile = notifyProfiles.get(user.id, input.id);
        if (!profile && !webhook) throw new Error("通知配置不存在");
        if (profile) {
          if (!webhook) webhook = profile.webhook;
          // 面板出于安全不回显加签密钥：留空时沿用已保存的密钥（仅当目标 webhook 未变）
          if (!secret && webhook === profile.webhook) secret = profile.secret || "";
          if (!label) label = profile.label || "";
          if (!String(input.keyword || "").trim()) keyword = profile.keyword || "农场";
        }
      }
      const notifier = new Notifier({
        config: { enabled: true, label, keyword },
        secrets: { webhook, secret },
        logger: rootLogger.scoped("notify", "通知测试"),
        accountLabel: user.username,
      });
      const result = await notifier.test();
      return result;
    },
    remove(user,accountId){
      return changeAccount(user,accountId,()=>this.removeOne(user,accountId));
    },
    async removeOne(user, accountId) {
      const acct = this.ownedBy(user, accountId);
      if (!acct) throw new Error(`账号不存在: ${accountId || ""}`);
      if (acct.legacy) throw new Error("旧单账号布局不支持从面板移除");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      await acct.store.flush();
      await duel.forgetAccount(acct.id, true);
      if (storage) await storage.remove(acct.id,stamp);
      acct.scheduler?.stop();
      acct.store.dispose();
      const index = accounts.indexOf(acct);
      if (index >= 0) accounts.splice(index, 1);
      config.accounts = (Array.isArray(config.accounts) ? config.accounts : []).filter((item) => item.id !== acct.id);
      if (storage) {
        rootLogger.info("main", "游戏账号已移入数据库回收站",acct.id);
        return {id:acct.id,name:acct.name,trashDir:"MySQL"};
      }
      await writeJsonAtomic(configPath, config, 0o640);
      const trashDir = path.join(baseDir, "trash", `${acct.id}-${stamp}`);
      await fs.mkdir(path.dirname(trashDir), { recursive: true });
      await fs.rename(acct.dir, trashDir);
      rootLogger.info("main", `游戏账号已移除：${acct.name}（${acct.id}），原目录已移入 ${trashDir}`);
      return { id: acct.id, name: acct.name, trashDir };
    },
  };

  const defaultAccountId = (accounts.find((item) => item.enabled) || accounts[0] || { id: "main" }).id;
  const dashboard = new Dashboard({
    config: {...config.dashboard, previewOnly: config.previewOnly === true,fullMysql:!!storage},
    logger: rootLogger,
    accounts,
    users,
    defaultAccountId,
    accountManager,
    egressTestUrl: config.egressTestUrl || "https://ip.3322.net/",
    egressOptionsFile: storage?.globalDoc("egress") ?? path.resolve(baseDir, config.egressOptionsFile || "egress-options.json"),
    latencyTestUrl: `${String(globalApiBase).replace(/\/+$/, "")}/qpet/territory/maps`,
  });
  if (config.dashboard?.enabled !== false) await dashboard.start();

  const backup = config.previewOnly ? null : scheduleBackups({baseDir,storage,accounts,duel},rootLogger);
  accountManager.backupStatus = backup?.status;
  for (const acct of accounts) startAccount(acct);

  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    rootLogger.info("main", `收到 ${signal}，正在停止…`);
    const draining = Promise.allSettled([
      ...accounts.map(acct => acct.scheduler?.stop()), dashboard.close(),
      backup?.stop(), activity.stop(), gangBoss.stop(), tower.stop(), warehouse.stop(), gangTrade.stop(), cultivation.stop(),
      dungeon.stopAll(), furnace.stopAll(), lukeRaid.stopAll(), duel.stop(),
    ]);
    // Flush immediately, then capture anything completed by in-flight jobs.
    // Leave headroom within systemd's 30 second stop timeout.
    const flushAll = () => Promise.allSettled(accounts.map(acct => acct.store.flush()));
    const deadline = new Promise(resolve => setTimeout(resolve, 18_000, null));
    const jobs = await Promise.race([Promise.all([draining, flushAll()]).then(([jobs]) => jobs), deadline]);
    if (!jobs || jobs.some(job => job.status === "rejected")) {
      rootLogger.warn("main", "部分任务未能正常结束，正在保存最新状态");
    }
    const writes = await flushAll();
    const failed = writes.filter(write => write.status === "rejected").length;
    if (failed) rootLogger.error("main", `${failed} 个账号的状态写入失败，请检查数据库和磁盘`);
    await users.close();
    await rootLogger.flush();
    await storage?.close();
    process.exit(failed ? 1 : 0);
  };
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });

  if (!accounts.some((acct) => acct.scheduler)) {
    rootLogger.info("main", "服务保持运行以便查看状态，可在面板登录游戏账号");
  }
}

main().catch((error) => {
  process.stderr.write(error?.sql ? "数据库操作失败 " + (error.code || "")+"\n" : `${error?.stack || error}\n`);
  process.exit(1);
});
