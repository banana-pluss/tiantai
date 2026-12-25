import { gameAccountLimit } from "./users.js";
import http from "node:http";
import os from "node:os";
import { gzipSync } from "node:zlib";
import { errorMessage, readJson } from "./utils.js";
import { SESSION_COOKIE, SessionStore, parseCookies } from "./sessions.js";
import { describeNetwork, probeEgress, requestUrl } from "./net-client.js";
import { setWinRateWorkerCap } from "./winrate-engine.js";




export function managesAllAccounts(user) {
  return Boolean(user?.id && user.enabled !== false && user.role === "admin" && user.username === "admin");
}

export function mayManageAccount(user, acct) {
  return Boolean(user?.id && user.enabled !== false && acct && (
    managesAllAccounts(user) || acct.owner === user.id || (user.role === "admin" && !acct.owner)
  ));
}

export class Dashboard {
  constructor({ config = {}, logger, accounts = [], users = null, defaultAccountId = "main", accountManager = null, host = "127.0.0.1", port = 18082, sessions = null, egressTestUrl = "https://ip.3322.net/", egressOptionsFile = "", latencyTestUrl = "https://ip.3322.net/" }) {
    this.preview = config.previewOnly === true;
    this.fullMysql = config.fullMysql === true;
    this.logger = logger;
    this.accounts = Array.isArray(accounts) ? accounts : [];
    this.users = users;
    this.sessions = sessions || new SessionStore({ ttlMs: Math.max(1, Number(config.sessionTtlHours) || 168) * 3600 * 1000 });
    this.defaultAccountId = defaultAccountId || (this.accounts[0] && this.accounts[0].id) || "main";
    this.accountManager = accountManager;
    this.host = "127.0.0.1";
    this.port = Number(config.port || port);
    this.cookieSecure = config.cookieSecure === true;
    this.egressTestUrl = String(egressTestUrl || "https://ip.3322.net/");
    this.egressOptionsFile = egressOptionsFile || "";
    this.latencyTestUrl = String(latencyTestUrl || "https://ip.3322.net/");
    this.latencyCache = { at: 0, map: new Map() };
    this.latencyPromise = null;
    this.loginFailures = new Map();
    this.winrateRecalc = null;
    this.server = null;
  }

  /** 当前面板用户可见的其他游戏账号的胜率库摘要（不含当前选中的账号） */
  winratePeersView(user, excludeId) {
    const peers = this.userAccounts(user).filter((acct) => acct.id !== excludeId && acct.winRate?.summary);
    const accounts = peers.map((acct) => {
      const s = acct.winRate.summary();
      return {
        id: acct.id,
        name: acct.name,
        meName: s.me.name,
        hasProfile: s.me.hasProfile,
        stale: s.counts.stale,
        computed: s.counts.computed,
        missing: s.counts.missing,
        total: s.counts.total,
        job: s.job,
        progress: s.progress,
        autoRefreshEnabled: s.settings.autoRefreshEnabled,
      };
    });
    return {
      running: this.winrateRecalc?.running === true,
      staleTotal: accounts.reduce((sum, item) => sum + item.stale, 0),
      accounts,
    };
  }

  /** 胜率库诊断报告：远程排查用（服务器上不方便登录时，复制这段即可定位问题） */
  winrateDiagnose(user) {
    const accounts = this.userAccounts(user);
    const stamp = (value) => new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
    const lines = [];
    lines.push("天台 · 胜率库诊断报告");
    lines.push(`生成时间：${stamp(Date.now())}`);
    lines.push(`面板用户：${user?.username || "-"}（${user?.role || "-"}）`);
    lines.push(`服务：pid ${process.pid} · 已运行 ${Math.round(process.uptime() / 60)} 分钟`);
    let staleTotal = 0;
    for (const acct of accounts) {
      const svc = acct.winRate;
      if (!svc?.summary) {
        lines.push(`- ${acct.name}（${acct.id}）：未启用胜率库`);
        continue;
      }
      const s = svc.summary();
      const v = svc.view();
      staleTotal += s.counts.stale;
      lines.push(`- ${acct.name}（${acct.id}）`);
      lines.push(`    名单 ${s.counts.roster} · 对手配置 ${s.counts.profiles} · 已算 ${s.counts.computed} · 过期 ${s.counts.stale} · 未配置 ${s.counts.missing}`);
      lines.push(`    官网战斗模块：${v.engineVersion || "未加载"}${v.engineError ? ` · 错误：${v.engineError}` : "（正常）"}`);
      if (v.engineRetryAt) lines.push(`    引擎将在 ${stamp(v.engineRetryAt)} 自动重试适配`);
      lines.push(`    上次全量重抓：${s.settings.lastFullRefreshAt ? stamp(s.settings.lastFullRefreshAt) : "从未"}`);
      if (s.job) lines.push(`    当前任务：${s.job}`);
    }
    lines.push(`过期胜率合计：${staleTotal} 条`);
    lines.push("排查建议：");
    lines.push("1) 「官网战斗模块」为空或报错 = 官网刚发版，10 分钟内会自动重新适配；也可手动点一次「计算胜率」触发适配。");
    lines.push("2) 「过期」来自我方或对手配置变化（属性、装备、锻体等），点「重算所有账号过期胜率」一次补齐。");
    lines.push("3) 表格完全为空时按顺序点「刷新职业榜」→「补齐配置」→「计算胜率」。");
    return { text: lines.join("\n") };
  }

  /** 后台依次重算当前面板用户可见账号的过期胜率（只做本地离线模拟，不发官网快照请求） */
  recalcStaleWinrates(user) {
    if (this.winrateRecalc?.running) throw Error("已有过期胜率重算正在进行中，请等待完成");
    const candidates = this.userAccounts(user).filter((acct) => acct.winRate?.summary);
    const targets = candidates.filter((acct) => {
      if (acct.winRate.job) return false;
      const s = acct.winRate.summary();
      return s.me.hasProfile && s.counts.stale > 0;
    });
    if (!targets.length) {
      return { started: [], skipped: candidates.length, running: false, message: "没有需要重算的过期胜率" };
    }
    const state = { running: true, startedAt: Date.now(), total: targets.length, done: 0, skipped: 0, errors: [], current: [], userId: user?.id || "" };
    this.winrateRecalc = state;
    // 多账号并行重算：账号并发按 CPU 核数收敛，同时收紧每个账号的 worker 数，避免抢地盘任务被挤占
    const cores = os.availableParallelism?.() || os.cpus().length || 4;
    const accountLimit = Math.max(1, Math.min(2, Math.floor(cores / 2)));
    const workerCap = Math.max(1, Math.floor(Math.max(1, cores - 1) / accountLimit));
    (async () => {
      setWinRateWorkerCap(workerCap);
      let cursor = 0;
      const runners = Array.from({ length: Math.min(accountLimit, targets.length) }, async () => {
        while (cursor < targets.length) {
          const acct = targets[cursor++];
          const svc = acct.winRate;
          state.current.push(acct.name || acct.id);
          try {
            if (svc.job) {
              state.skipped += 1;
            } else {
              await svc.startJob("calc");
            }
          } catch (error) {
            state.skipped += 1;
            state.errors.push(`${acct.name || acct.id}: ${errorMessage(error)}`);
          }
          state.done += 1;
          state.current = state.current.filter((name) => name !== (acct.name || acct.id));
        }
      });
      await Promise.all(runners);
    })().catch((error) => {
      state.errors.push(errorMessage(error));
    }).finally(() => {
      state.running = false;
      state.current = [];
      setWinRateWorkerCap(0);
      this.logger?.info?.(
        "winrate",
        `过期胜率批量重算结束：完成 ${state.done - state.skipped}/${state.total} 个账号${state.errors.length ? `，跳过或失败 ${state.errors.length} 个（${state.errors.slice(0, 3).join("；")}）` : ""}`,
      );
    });
    return {
      started: targets.map((acct) => acct.id),
      skipped: candidates.length - targets.length,
      running: true,
      message: `已开始重算 ${targets.length} 个账号的过期胜率（并发 ${Math.min(accountLimit, targets.length)}）`,
    };
  }

  ownerView(user, acct) {
    if (!managesAllAccounts(user)) return {};
    const owner = acct.owner ? this.users.findById(acct.owner) : null;
    return { ownerId: acct.owner || "", ownerName: owner?.username || (acct.owner ? "所属用户不存在" : "未分配") };
  }

  // Notify profiles belong to the selected account's actual owner.
  profileOwner(user, url) {
    const id = url.searchParams.get("account");
    if (!id) return user;
    const acct = this.findAccountFor(user, id);
    if (!acct) throw new Error("账号不存在或无权操作");
    if (!acct.owner || acct.owner === user.id) return user;
    const owner = this.users.findById(acct.owner);
    if (!owner) throw new Error("所属面板用户不存在");
    return owner;
  }

  userAccounts(user) {
    if (!user) return [];
    return this.accounts.filter((acct) => mayManageAccount(user, acct));
  }

  findAccountFor(user, id) {
    const owned = this.userAccounts(user);
    if (!id) return owned.find((acct) => acct.id === this.defaultAccountId) || owned[0] || null;
    return owned.find((acct) => acct.id === id) || null;
  }

  meView(user) {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName || user.username,
      role: user.role,
      maxAccounts: gameAccountLimit(user),
      preview: this.preview,
      theme: this.accountManager?.themeFor?.(user.id) || "classic",
      accountCount: this.userAccounts(user).length,
      ownedCount: this.accounts.filter((acct) => acct.owner === user.id).length,
      managesAll: managesAllAccounts(user),
      network: this.networkView(user.network),
    };
  }

  networkView(input) {
    const network = {
      proxy: String(input?.proxy || ""),
      bindIp: String(input?.bindIp || ""),
    };
    let summary = "直连（服务器默认出口）";
    try { summary = describeNetwork(network); } catch { summary = "配置无效"; }
    return { ...network, summary };
  }

  /** 节点选项由管理员维护，使用本地文件或数据库。 */
  async readEgressOptions() {
    if (!this.egressOptionsFile) return [];
    try {
      const doc = await readJson(this.egressOptionsFile, null);
      const list = Array.isArray(doc) ? doc : (Array.isArray(doc?.options) ? doc.options : []);
      return list
        .filter((item) => item && typeof item.proxy === "string")
        .map((item) => ({
          label: String(item.label || item.proxy),
          proxy: String(item.proxy),
          bindIp: String(item.bindIp || ""),
        }));
    } catch {
      return [];
    }
  }

  applyLatency(option, entry) {
    return {
      ...option,
      latencyMs: entry?.latencyMs ?? null,
      latencyOk: Boolean(entry?.ok),
    };
  }

  /** 并发测每个节点的当前延迟（请求游戏接口，401 也算可达），结果缓存 2 分钟 */
  async egressOptionsWithLatency(options, { force = false } = {}) {
    const ttl = 120_000;
    const now = Date.now();
    const fresh = this.latencyCache.map.size > 0
      && now - this.latencyCache.at < ttl
      && options.every((option) => this.latencyCache.map.has(option.proxy));
    if (!force && fresh) return options.map((option) => this.applyLatency(option, this.latencyCache.map.get(option.proxy)));
    if (this.latencyPromise) {
      const map = await this.latencyPromise.catch(() => this.latencyCache.map);
      return options.map((option) => this.applyLatency(option, map.get(option.proxy)));
    }
    const map = new Map();
    const run = async () => {
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const index = cursor;
          cursor += 1;
          if (index >= options.length) return;
          const option = options[index];
          const started = Date.now();
          try {
            const response = await requestUrl(this.latencyTestUrl, {
              method: "GET",
              headers: { Accept: "application/json" },
              timeoutMs: 5000,
              proxy: option.proxy,
              bindIp: option.bindIp,
            });
            await response.text();
            map.set(option.proxy, { latencyMs: Date.now() - started, ok: true, status: response.status });
          } catch (error) {
            map.set(option.proxy, { latencyMs: null, ok: false, error: errorMessage(error) });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(8, options.length)) }, worker));
    };
    this.latencyPromise = run().then(() => {
      this.latencyCache = { at: Date.now(), map };
      return map;
    }).finally(() => {
      this.latencyPromise = null;
    });
    const resultMap = await this.latencyPromise;
    return options.map((option) => this.applyLatency(option, resultMap.get(option.proxy)));
  }

  #failureKey(request, username) {
    const ip = request.socket?.remoteAddress || "?";
    return `${ip}|${String(username || "").trim().toLowerCase()}`;
  }

  #loginBlocked(key) {
    const entry = this.loginFailures.get(key);
    if (!entry) return false;
    const now = Date.now();
    if (entry.blockedUntil) {
      if (entry.blockedUntil > now) return true;
      this.loginFailures.delete(key);
      return false;
    }
    if (now - entry.firstAt > 10 * 60 * 1000) {
      this.loginFailures.delete(key);
      return false;
    }
    return false;
  }

  #noteLoginFailure(key) {
    const now = Date.now();
    let entry = this.loginFailures.get(key);
    if (!entry || now - entry.firstAt > 10 * 60 * 1000) entry = { count: 0, firstAt: now, blockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= 5) {
      entry.count = 0;
      entry.firstAt = now;
      entry.blockedUntil = now + 5 * 60 * 1000;
    }
    this.loginFailures.set(key, entry);
    if (this.loginFailures.size > 2000) {
      for (const [itemKey, item] of this.loginFailures) {
        if ((item.blockedUntil && item.blockedUntil <= now) || now - item.firstAt > 10 * 60 * 1000) this.loginFailures.delete(itemKey);
      }
    }
  }

  sessionFor(request) {
    const token = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (!token) return null;
    const session = this.sessions.resolve(token);
    if (!session) return null;
    const user = this.users?.findById(session.userId);
    if (!user || user.enabled === false) {
      this.sessions.destroy(token);
      return null;
    }
    return { token, user };
  }

  send(response, status, body, type = "application/json; charset=utf-8", headers = {}) {
    // 日志/状态 JSON 都是几十到一百多 KB，gzip 后大约剩 1/5；只压缩文本类型
    const compressible = /^(text\/|application\/(?:json|javascript))/.test(type);
    const acceptsGzip = /\bgzip\b/.test(String(response.req?.headers?.["accept-encoding"] || ""));
    const payload = acceptsGzip && compressible && typeof body === "string" && body.length > 1024;
    if (payload) {
      body = gzipSync(Buffer.from(body, "utf8"), { level: 6 });
      headers = { ...headers, "Content-Encoding": "gzip", "Vary": "Accept-Encoding" };
    }
    response.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      ...headers,
    });
    response.end(body);
  }

  json(response, status, value, headers = {}) {
    this.send(response, status, JSON.stringify(value), "application/json; charset=utf-8", headers);
  }

  accountPayload(acct, withWinrate = true) {
    const base = typeof acct.getStatus === "function" ? acct.getStatus() : { mode: acct.mode, modeText: acct.modeText, jobs: [] };
    const state = acct.store?.state || {};
    const memory = process.memoryUsage();
    return {
      ...base,
      account: acct.id,
      localExit: acct.doc?.localExit || null,
      exitSummary: acct.api?.network || acct.network ? describeNetwork(acct.api?.network || acct.network) : "",
      name: acct.name,
      enabled: acct.enabled !== false,
      username: acct.username || "",
      tokenExpiresAt: acct.tokenExpiresAt || "",
      service: "tiantai",
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      memoryMB: Math.round(memory.rss / 1024 / 1024),
      serverTime: Date.now(),
      logCount: this.logger?.count?.({ account: acct.id }) || 0,
      farm: {
        errorStreak: Number(state.farm?.errorStreak) || 0,
        stats: state.farm?.stats || {},
        profit: state.farm?.profit || null,
        yesterdayProfit: state.farm?.yesterdayProfit || null,
        harvestWait: state.farm?.harvestWait || null,
        doubleHarvestWait: state.farm?.doubleHarvestWait || null,
        festivalClaimedDate: state.farm?.festivalClaimedDate || "",
        evening: state.farm?.evening || {},
        accountAccess: state.farm?.accountAccess ? {
          isPremium: Boolean(state.farm.accountAccess.isPremium),
          checkedAt: Number(state.farm.accountAccess.checkedAt) || 0,
          source: state.farm.accountAccess.source || "",
        } : null,
      },
      territory: {
        errorStreak: Number(state.territory?.errorStreak) || 0,
        clockOffsetMs: Number(state.territory?.clockOffsetMs) || 0,
        pendingRounds: Object.keys(state.territory?.pendingRounds || {}).length,
        attackedSlots: (state.territory?.attackedSlots || []).length,
        stats: state.territory?.stats || {},
        backoffUntil: Number(state.territory?.backoffUntil) || 0,
        results: Array.isArray(state.territory?.results) ? state.territory.results.slice(0, 30) : [],
      },
      territoryControl: acct.territoryControl?.get ? acct.territoryControl.get() : null,
      farmControl: acct.farmControl?.get ? acct.farmControl.get() : null,
      notificationControl: acct.notificationControl?.get ? acct.notificationControl.get() : null,
      winrate: withWinrate && acct.winRate?.view ? acct.winRate.view() : null,
    };
  }

  overviewPayload(user) {
    const memory = process.memoryUsage();
    const owned = this.userAccounts(user);
    return {
      service: "tiantai",
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      memoryMB: Math.round(memory.rss / 1024 / 1024),
      serverTime: Date.now(),
      logCount: this.logger?.count?.({ accounts: owned.map((acct) => acct.id), includeGlobal: user.role === "admin" }) || 0,
      defaultAccountId: owned[0]?.id || "",
      // Team rosters belong to the panel user, independently of game account ownership.
      furnace: this.accountManager?.furnace?.summary(user),
      lukeRaid: this.accountManager?.lukeRaid?.summary(user),
      accounts: owned.map((acct) => {
        const sign = this.accountManager?.activity?.view(acct);
        const boss = this.accountManager?.gangBoss?.view(acct);
        const payload = this.accountPayload(acct, false);
        const territory = payload.territoryControl;
        const tj = (payload.jobs || []).find((job) => job.name === "territory");
        return {
          id: acct.id,
          name: acct.name,
          enabled: acct.enabled !== false,
          hasSecrets: Boolean(acct.hasSecrets),
          username: payload.username || "",
          localExit: payload.localExit,
          exitSummary: payload.exitSummary,
          tokenExpiresAt: payload.tokenExpiresAt || "",
          mode: payload.mode,
          modeText: payload.modeText,
          ...this.ownerView(user, acct),
          farmEnabled: payload.farmControl ? payload.farmControl.enabled !== false : true,
          farmStats: payload.farm.stats || {},
          territoryStats: payload.territory.stats || {},
          territoryMode: !territory ? null : !territory.maps.some(m => m.selected) ? "paused" : territory.autoRegister ? "auto" : "watch",
          notifyEnabled: payload.notificationControl?.enabled,
          signin: sign && {
            enabled: sign.enabled, busy: sign.busy, ready: sign.ready, signed: sign.signed,
            progress: sign.message === "今日尚未查询" ? "" : sign.progress, message: sign.message,
          },
          boss: boss && {
            enabled: boss.enabled, busy: boss.busy, ready: boss.ready, resting: boss.resting,
            needsReview: boss.needsReview, checking: boss.checking,
            contribution: boss.contribution, limit: boss.limit, books: boss.books, inventoryBooks: boss.inventoryBooks,
          },
          territorySummary: tj && tj.detail && tj.detail.summary ? tj.detail.summary : "",
        };
      }),
    };
  }

  async handleLogin(request, response) {
    try {
      const body = await readJsonBody(request);
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (!this.users || !this.users.list().length) {
        this.json(response, 400, { ok: false, error: "还没有面板用户，请先在服务器运行 tools/user-admin.mjs 创建管理员" });
        return;
      }
      const key = this.#failureKey(request, username);
      if (this.#loginBlocked(key)) {
        this.json(response, 429, { ok: false, error: "登录尝试过于频繁，请 5 分钟后再试" });
        return;
      }
      const user = username && password ? await this.users.verify(username, password) : null;
      if (!user) {
        this.#noteLoginFailure(key);
        this.json(response, 401, { ok: false, error: "用户名或密码错误" });
        return;
      }
      this.loginFailures.delete(key);
      const token = this.sessions.create(user.id);
      this.logger?.info("dashboard", `面板用户 ${user.username} 登录成功`);
      this.json(response, 200, { ok: true, user: this.meView(user) }, {
        "Set-Cookie": this.sessions.cookie(token, { secure: this.cookieSecure }),
      });
    } catch (error) {
      this.json(response, 400, { ok: false, error: errorMessage(error) });
    }
  }

  async handleAdmin(request, response, url, user, token) {
    const method = String(request.method || "GET").toUpperCase();
    try {
      if (url.pathname === "/api/admin/users") {
        if (method === "GET") {
          this.json(response, 200, {
            users: this.users.list().map((item) => {
              const network = this.networkView(item.network);
              return {
                ...item,
                network,
                networkSummary: network.summary,
                accountCount: this.accounts.filter((acct) => acct.owner === item.id).length,
              };
            }),
          });
          return;
        }
        if (method === "POST") {
          const body = await readJsonBody(request);
          const created = await this.users.create({
            username: body.username,
            password: body.password,
            role: body.role,
            displayName: body.displayName,
            maxAccounts: body.role === "admin" ? undefined : body.maxAccounts,
            network: { proxy: body.proxy || "", bindIp: body.bindIp || "" },
          });
          this.logger?.info("users", `管理员 ${user.username} 创建用户 ${created.username}（${created.role}）`);
          this.json(response, 200, { ok: true, user: { ...created, accountCount: 0 } });
          return;
        }
        this.json(response, 405, { error: "method not allowed" });
        return;
      }
      if (url.pathname === "/api/admin/users/delete") {
        if (method !== "POST" || !managesAllAccounts(user)) {
          this.json(response,403,{error:"仅 admin 可以删除面板用户"});
          return;
        }
        const body = await readJsonBody(request);
        if (this.pendingWrites !== 1 || this.deleting) throw Error("有操作正在进行，请稍后重试");
        this.deleting = true;
        try {
          const count = await this.accountManager.deletePanelUser(user.id,body);
          this.sessions.destroyUser(body.id);
          this.logger?.info("users","admin 删除面板用户 "+body.confirm+"，接收 "+count+" 个游戏账号");
          this.json(response,200,{ok:true,count});
        } finally { this.deleting = false; }
        return;
      }

      if (url.pathname === "/api/admin/users/update") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const target = this.users.findById(String(body.id || ""));
        if (!target) throw new Error("用户不存在");
        if (target.username === "admin" && !managesAllAccounts(user)) throw Error("不能修改主管理员");
        const patch = {};
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
        if (body.role !== undefined) patch.role = String(body.role);
        if (body.displayName !== undefined) patch.displayName = String(body.displayName);
        if (body.maxAccounts !== undefined && (patch.role ?? target.role) !== "admin") {
          const num = Number(body.maxAccounts);
          if (!Number.isFinite(num)) throw new Error("配额必须是数字");
          const next = Math.min(20, Math.max(1, Math.round(num)));
          const count = this.accounts.filter((acct) => acct.owner === target.id).length;
          if (next < count) throw new Error(`该用户已有 ${count} 个游戏账号，配额不能低于 ${count}`);
          patch.maxAccounts = next;
        }
        if (target.username === "admin" && patch.role && patch.role !== "admin") throw Error("不能降级主管理员");
        if (target.id === user.id && patch.enabled === false) throw new Error("不能停用当前登录的管理员");
        const updated = await this.users.update(target.id, patch);
        if (patch.enabled === false) this.sessions.destroyUser(target.id);
        this.logger?.info("users", `管理员 ${user.username} 更新用户 ${target.username}：${JSON.stringify(patch)}`);
        this.json(response, 200, {
          ok: true,
          user: {
            ...updated,
            accountCount: this.accounts.filter((acct) => acct.owner === updated.id).length,
          },
        });
        return;
      }
      if (url.pathname === "/api/admin/users/password") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const target = this.users.findById(String(body.id || ""));
        if (!target) throw new Error("用户不存在");
        if (target.username === "admin" && !managesAllAccounts(user)) throw Error("不能修改主管理员");
        await this.users.setPassword(target.id, String(body.password || ""));
        this.sessions.destroyUser(target.id, target.id === user.id ? token : "");
        this.logger?.info("users", `管理员 ${user.username} 重置了 ${target.username} 的密码`);
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/admin/users/network") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const target = this.users.findById(String(body.id || ""));
        if (!target) throw new Error("用户不存在");
        if (target.username === "admin" && !managesAllAccounts(user)) throw Error("不能修改主管理员");
        const updated = await this.users.setNetwork(target.id, { proxy: body.proxy, bindIp: body.bindIp });
        this.accountManager?.applyUserNetwork?.(updated.id, updated.network);
        const network = this.networkView(updated.network);
        this.logger?.info("users", `管理员 ${user.username} 设置 ${target.username} 的网络出口：${network.summary}`);
        this.json(response, 200, { ok: true, user: { ...updated, network, networkSummary: network.summary } });
        return;
      }
      if (url.pathname === "/api/admin/users/network/test") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const target = this.users.findById(String(body.id || ""));
        if (!target) throw new Error("用户不存在");
        if (target.username === "admin" && !managesAllAccounts(user)) throw Error("不能修改主管理员");
        const result = await probeEgress(target.network || {}, { url: this.egressTestUrl });
        this.json(response, 200, { ok: true, user: target.username, result });
        return;
      }
      this.json(response, 404, { error: "not found" });
    } catch (error) {
      this.json(response, 400, { ok: false, error: errorMessage(error) });
    }
  }

  async handle(request, response) {
    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    const method = String(request.method || "GET").toUpperCase();

    if (method !== "GET" && method !== "HEAD") {
      const origin = request.headers.origin;
      if (origin) {
        let originHost = "";
        try {
          originHost = new URL(origin).host;
        } catch {}
        if (originHost !== String(request.headers.host || "")) {
          this.json(response, 403, { error: "跨站请求被拒绝" });
          return;
        }
      }
    }

    if (!url.pathname.startsWith("/api/")) {
      this.json(response, 404, {error:"API only"});
      return;
    }
    if (url.pathname === "/api/health") {
      this.json(response, 200, { status: "ok", apiVersion: 2, pid: process.pid, fullMysql:this.fullMysql, uptimeSec: Math.round(process.uptime()) });
      return;
    }
    if (url.pathname === "/api/login") {
      if (method !== "POST") {
        this.json(response, 405, { error: "method not allowed" });
        return;
      }
      await this.handleLogin(request, response);
      return;
    }
    if (url.pathname === "/api/logout") {
      if (method !== "POST") {
        this.json(response, 405, { error: "method not allowed" });
        return;
      }
      this.sessions.destroy(parseCookies(request.headers.cookie)[SESSION_COOKIE]);
      this.json(response, 200, { ok: true }, { "Set-Cookie": this.sessions.clearCookie({ secure: this.cookieSecure }) });
      return;
    }

    const auth = this.sessionFor(request);
    if (!auth) {
      this.json(response, 401, { ok: false, error: "unauthorized" });
      return;
    }
    const writing = method !== "GET" && method !== "HEAD";
    if (writing && this.deleting) {
      this.json(response,409,{error:"正在转移游戏账号，请稍后重试"});
      return;
    }
    if (writing) this.pendingWrites = (this.pendingWrites || 0)+1;
    const { user, token } = auth;

    try {
      if (url.pathname === "/api/egress-options") {
        this.json(response, 200, { options: await this.readEgressOptions() });
        return;
      }
      if (url.pathname === "/api/egress-options/latency") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const options = await this.readEgressOptions();
        const result = await this.egressOptionsWithLatency(options);
        this.json(response, 200, { ok: true, options: result, at: Date.now() });
        return;
      }
      if (url.pathname === "/api/me") {
        this.json(response, 200, this.meView(user));
        return;
      }
      if (url.pathname === "/api/me/theme") {
        if (method !== "POST" || this.preview) {
          this.json(response, this.preview ? 403 : 405, { error: this.preview ? "只读预览" : "method not allowed" });
          return;
        }
        const { theme } = await readJsonBody(request);
        await this.accountManager.saveTheme(user.id, theme);
        this.json(response, 200, { ok: true, theme });
        return;
      }
      if (url.pathname === "/api/me/password") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const currentPassword = String(body.currentPassword || "");
        const newPassword = String(body.newPassword || "");
        const verified = currentPassword ? await this.users.verify(user.username, currentPassword) : null;
        if (!verified) throw new Error("当前密码错误");
        await this.users.setPassword(user.id, newPassword);
        this.sessions.destroyUser(user.id, token);
        this.logger?.info("dashboard", `面板用户 ${user.username} 修改了密码`);
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/account/exit" || url.pathname === "/api/account/exit/test") {
        if (method !== "POST" || this.preview) {
          this.json(response,this.preview?403:405,{error:"当前操作不可用"});
          return;
        }
        const id = url.searchParams.get("account");
        const acct = id && this.findAccountFor(user,id);
        if (!acct) {
          this.json(response,404,{error:"游戏账号不存在或无权操作"});
          return;
        }
        const body = await readJsonBody(request);
        const port = body.port;
        let exit = null;
        if (port === 0) {
          exit = {port:0, label:"服务器直连"};
        } else if (port !== null) {
          if (!Number.isInteger(port) || port < 23000 || port > 26999) throw Error("节点端口无效");
          const proxy = "socks5://127.0.0.1:"+port;
          const node = (await this.readEgressOptions()).find(o=>o.proxy===proxy && !o.bindIp);
          if (!node) throw Error("该节点不在当前列表，请刷新");
          exit = {port, label: node.label};
        }
        if (url.pathname.endsWith("/test")) {
          const route = this.accountManager.gameNetwork(acct,exit);
          const {ip,status,ok} = await probeEgress(route,{url:this.egressTestUrl});
          if (!ok || !ip) throw Error("节点未返回有效出口 IP，请换节点重试");
          this.json(response,200,{ok:true,ip,status});
        } else {
          await this.accountManager.setLocalExit(acct,exit);
          this.json(response,200,{ok:true,exit});
        }
        return;
      }
      if (url.pathname === "/api/me/network") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const updated = await this.users.setNetwork(user.id, { proxy: body.proxy, bindIp: body.bindIp });
        this.accountManager?.applyUserNetwork?.(updated.id, updated.network);
        const network = this.networkView(updated.network);
        this.logger?.info("dashboard", `面板用户 ${user.username} 修改网络出口：${network.summary}`);
        this.json(response, 200, { ok: true, network });
        return;
      }
      if (url.pathname === "/api/me/network/test") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const result = await probeEgress(user.network || {}, { url: this.egressTestUrl });
        this.json(response, 200, { ok: true, result });
        return;
      }
      if (url.pathname.startsWith("/api/admin/")) {
        if (user.role !== "admin") {
          this.json(response, 403, { error: "需要管理员权限" });
          return;
        }
        await this.handleAdmin(request, response, url, user, token);
        return;
      }
      if (url.pathname === "/api/winrate/recalc-all") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        if (this.preview) {
          this.json(response, 403, { error: "只读预览" });
          return;
        }
        await readJsonBody(request).catch(() => ({}));
        const result = this.recalcStaleWinrates(user);
        this.json(response, 200, { ok: true, ...result });
        return;
      }
      if (url.pathname === "/api/winrate/diagnose") {
        if (method !== "GET" && method !== "HEAD") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        this.json(response, 200, { ok: true, ...this.winrateDiagnose(user) });
        return;
      }
      if (url.pathname === "/api/winrate/action" || url.pathname === "/api/winrate/settings") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        if (this.preview) {
          this.json(response, 403, { error: "只读预览" });
          return;
        }
        const body = await readJsonBody(request);
        const accountId = url.searchParams.get("account") || (body && typeof body.account === "string" ? body.account : "");
        const acct = this.findAccountFor(user, accountId);
        if (!acct) {
          this.json(response, 404, { ok: false, error: `账号不存在: ${accountId}` });
          return;
        }
        const svc = acct.winRate;
        if (!svc) {
          this.json(response, 404, { ok: false, error: "胜率库服务不可用" });
          return;
        }
        let view;
        if (url.pathname === "/api/winrate/action") {
          const action = String(body?.action || "");
          if (action === "start") svc.startJob(String(body?.job || ""));
          else if (action === "stop") svc.stopJob();
          else throw Error("无效的胜率库操作");
          view = svc.view();
        } else {
          view = await svc.updateSettings(body || {});
        }
        this.json(response, 200, { ok: true, account: acct.id, winrate: view });
        return;
      }
      if (url.pathname === "/api/gang-boss") {
        const service = this.accountManager.gangBoss;
        if (method === "GET") {
          this.json(response,200,{rows:this.userAccounts(user).map(service.view)});
          return;
        }
        if (method !== "POST") {
          this.json(response,405,{error:"method not allowed"});
          return;
        }
        const body = await readJsonBody(request);
        const id = url.searchParams.get("account");
        const a = id && this.findAccountFor(user,id);
        if (!a) {this.json(response,404,{error:"账号不存在"});return;}
        if (!["configure","refresh","run","resolve","verify"].includes(body.action)) throw Error("无效的帮派 Boss 操作");
        await service.operate(a,body.action,body);
        this.json(response,200,{ok:true,row:service.view(a)});
        return;
      }
      if (url.pathname === "/api/dungeon" || url.pathname === "/api/luke-raid" || url.pathname === "/api/furnace") {
        const service = url.pathname === "/api/dungeon" ? this.accountManager.dungeon : url.pathname === "/api/furnace" ? this.accountManager.furnace : this.accountManager.lukeRaid;
        if (!service) throw Error("组队模块尚未启动");
        if (method === "GET") {
          const wait = url.searchParams.get("wait");
          if (url.pathname === "/api/luke-raid" && (wait === "free" || wait === "fixed")) {
            this.json(response,200,await service.waitEntries(user,wait));
          } else {
            this.json(response,200,url.pathname === "/api/luke-raid" ? service.view(user,url.searchParams.get("room")) : service.view(user));
          }
          return;
        }
        if (method !== "POST" || this.preview) {
          this.json(response,this.preview?403:405,{error:this.preview?"只读预览":"method not allowed"});
          return;
        }
        const body = await readJsonBody(request);
        const view = await service.operate(user,String(body.action||""),body);
        this.json(response,200,{ok:true,...view});
        return;
      }
      if (url.pathname === "/api/signin") {
        const service = this.accountManager.activity;
        if (method === "GET") {
          this.json(response,200,{rows:this.userAccounts(user).map(service.view)});
          return;
        }
        if (method !== "POST") {
          this.json(response,405,{error:"method not allowed"});
          return;
        }
        const {action} = await readJsonBody(request);
        const id = url.searchParams.get("account");
        const a = id && this.findAccountFor(user,id);
        if (!a) {
          this.json(response,404,{error:"账号不存在"});
          return;
        }
        if (!["on","off","refresh","run"].includes(action)) throw Error("无效的签到操作");
        await service.operate(a,action);
        this.json(response,200,{ok:true,row:service.view(a)});
        return;
      }

      if (url.pathname === "/api/accounts") {
        const owned = this.userAccounts(user);
        this.json(response, 200, {
          defaultId: owned[0]?.id || "",
          accounts: owned.map((acct) => ({
            ...this.ownerView(user, acct),
            id: acct.id,
            name: acct.name,
            enabled: acct.enabled !== false,
            hasSecrets: Boolean(acct.hasSecrets),
            username: acct.username || "",
            tokenExpiresAt: acct.tokenExpiresAt || "",
          })),
        });
        return;
      }
      if (url.pathname === "/api/accounts/add") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        if (!this.accountManager?.add) {
          this.json(response, 404, { ok: false, error: "account manager not available" });
          return;
        }
        const body = await readJsonBody(request);
        const account = await this.accountManager.add(user, body);
        this.json(response, 200, { ok: true, account });
        return;
      }
      if (url.pathname === "/api/accounts/remove") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        if (!this.accountManager?.remove) {
          this.json(response, 404, { ok: false, error: "account manager not available" });
          return;
        }
        const body = await readJsonBody(request);
        const accountId = url.searchParams.get("account") || (body && typeof body.account === "string" ? body.account : "");
        if (!accountId) throw new Error("缺少 account 参数");
        const removed = await this.accountManager.remove(user, accountId);
        this.json(response, 200, { ok: true, removed });
        return;
      }
      if (url.pathname === "/api/account/login") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        if (!this.accountManager?.relogin) {
          this.json(response, 404, { ok: false, error: "account manager not available" });
          return;
        }
        const body = await readJsonBody(request);
        const accountId = url.searchParams.get("account") || (body && typeof body.account === "string" ? body.account : "");
        if (!accountId) throw new Error("请先选择要续登的游戏账号");
        const account = await this.accountManager.relogin(user, accountId, body);
        this.json(response, 200, { ok: true, account });
        return;
      }
      if (url.pathname === "/api/status") {
        const accountId = url.searchParams.get("account");
        if (accountId) {
          const acct = this.findAccountFor(user, accountId);
          if (!acct) {
            this.json(response, 404, { error: `账号不存在: ${accountId}` });
            return;
          }
          const view = this.accountPayload(acct);
          view.winratePeers = this.winratePeersView(user, acct.id);
          if (managesAllAccounts(user)) {
            const owner = acct.owner ? this.users.findById(acct.owner) : user;
            Object.assign(view, this.ownerView(user, acct), { ownerNetwork: owner ? this.networkView(owner.network) : null });
          }
          this.json(response, 200, view);
          return;
        }
        this.json(response, 200, this.overviewPayload(user));
        return;
      }
      if (url.pathname === "/api/territory/control" || url.pathname === "/api/farm/control") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const accountId = url.searchParams.get("account") || (body && typeof body.account === "string" ? body.account : "");
        const acct = this.findAccountFor(user, accountId);
        if (!acct) {
          this.json(response, 404, { ok: false, error: `账号不存在: ${accountId}` });
          return;
        }
        const control = url.pathname === "/api/farm/control" ? acct.farmControl : acct.territoryControl;
        if (!control?.save) {
          this.json(response, 404, { ok: false, error: "control not available" });
          return;
        }
        const result = await control.save(body);
        this.json(response, 200, { ok: true, account: acct.id, control: result });
        return;
      }
      if (url.pathname === "/api/notification/control") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const accountId = url.searchParams.get("account") || (body && typeof body.account === "string" ? body.account : "");
        const acct = this.findAccountFor(user, accountId);
        if (!acct) {
          this.json(response, 404, { ok: false, error: `账号不存在: ${accountId}` });
          return;
        }
        if (!acct.notificationControl?.save) {
          this.json(response, 404, { ok: false, error: "notification control not available" });
          return;
        }
        const result = await acct.notificationControl.save(body);
        this.json(response, 200, { ok: true, account: acct.id, control: result });
        return;
      }
      if (url.pathname === "/api/notify/profiles") {
        if (method !== "GET") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        this.json(response, 200, { profiles: this.accountManager?.listNotifyProfiles?.(this.profileOwner(user, url)) || [] });
        return;
      }
      if (url.pathname === "/api/notify/profiles/save") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const profile = await this.accountManager?.saveNotifyProfile?.(this.profileOwner(user, url), body);
        this.json(response, 200, { ok: true, profile });
        return;
      }
      if (url.pathname === "/api/notify/profiles/remove") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const removed = await this.accountManager?.removeNotifyProfile?.(this.profileOwner(user, url), String(body.id || ""));
        this.json(response, 200, { ok: true, removed });
        return;
      }
      if (url.pathname === "/api/notify/test") {
        if (method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const result = await this.accountManager?.testNotifyProfile?.(this.profileOwner(user, url), body);
        this.json(response, 200, { ok: true, result });
        return;
      }
      if (url.pathname === "/api/logs") {
        const accountId = url.searchParams.get("account");
        const owned = this.userAccounts(user);
        let filter;
        if (accountId) {
          const acct = this.findAccountFor(user, accountId);
          if (!acct) {
            this.json(response, 404, { error: `账号不存在: ${accountId}` });
            return;
          }
          filter = { account: acct.id };
        } else {
          filter = { accounts: owned.map((acct) => acct.id), includeGlobal: user.role === "admin" };
        }
        const rows = this.logger?.recent({
          limit: Number(url.searchParams.get("limit")) || 300,
          level: url.searchParams.get("level") || "",
          scope: url.searchParams.get("scope") || "",
          date: url.searchParams.get("date") || "",
          since: Number(url.searchParams.get("since")) || 0,
          ...filter,
        }) || [];
        this.json(response, 200, { rows, count: rows.length, latestId: rows.at(-1)?.id || 0 });
        return;
      }
      if (url.pathname === "/api/logs/dates") {
        const accountId = url.searchParams.get("account");
        const owned = this.userAccounts(user);
        let filter;
        if (accountId) {
          const acct = this.findAccountFor(user, accountId);
          if (!acct) {
            this.json(response, 404, { error: `账号不存在: ${accountId}` });
            return;
          }
          filter = { account: acct.id };
        } else {
          filter = { accounts: owned.map((acct) => acct.id), includeGlobal: user.role === "admin" };
        }
        const dates = this.logger?.dates?.(filter) || [];
        this.json(response, 200, { dates });
        return;
      }
      this.json(response, 404, { error: "not found" });
    } catch (error) {
      this.json(response, 400, { ok: false, error: errorMessage(error) });
    } finally {
      if (writing) this.pendingWrites--;
    }
  }

  async start() {
    if (this.server) return;
    this.server = http.createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        this.logger.error("dashboard", `请求失败: ${errorMessage(error)}`);
        if (!response.headersSent) this.json(response, 500, { error: "internal error" });
        else response.end();
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, this.host, () => resolve());
    });
    this.logger.info("dashboard", `API 已启动: http://${this.host}:${this.port} （面板账号登录）`);
  }

  async close() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => server.close(resolve));
  }
}

function readJsonBody(request, limit = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("请求体过大"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    request.on("error", reject);
  });
}
