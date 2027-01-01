import { gameAccountLimit } from "./users.js";
import http from "node:http";
import { createHash } from "node:crypto";
import { landStats, reportsForDay } from "./territory-history.js";
import { gzipSync } from "node:zlib";
import { errorMessage, readJson } from "./utils.js";
import { SESSION_COOKIE, SessionStore, parseCookies } from "./sessions.js";
import { describeNetwork, probeEgress, requestUrl } from "./net-client.js";




// Only the requesting browser keeps the previous body. Re-check authorization and
// hash the current panel-safe data before omitting a section from a poll.
export function statusDelta(view, params) {
  const tags={}, unchanged=[];
  for (const key of ["accounts","farmControl","territoryControl","duel","territory"]) {
    if (!view[key]) continue;
    const tag=createHash("sha256").update(JSON.stringify(view[key])).digest("hex").slice(0,24);
    tags[key]=tag;
    if (params.get(key+"Tag")===tag) {
      delete view[key];
      unchanged.push(key);
    }
  }
  return {...view,tags,unchanged};
}

function accountIssues(payload,metrics,state) {
  if (payload.mode==="disabled") return [];
  const issues=new Set();
  if (payload.mode==="waiting-bootstrap") issues.add("待登录");
  if (payload.mode==="error") issues.add(payload.modeText||"启动失败");
  if (Date.parse(payload.tokenExpiresAt)<=Date.now()) issues.add("登录已到期");
  if (metrics?.lastIssue) issues.add(metrics.lastIssue);
  if (payload.mode==="ready" && state.farm?.errorStreak>0) issues.add("农场任务异常");
  if (payload.mode==="ready" && state.territory?.errorStreak>0) issues.add("抢地盘任务异常");
  for (const j of payload.jobs||[]) {
    const name=j.name==="farm"?"农场":"抢地盘";
    if (j.startedAt && Date.now()-j.startedAt>180000) issues.add(name+"运行超 3 分钟");
    if (j.nextAt && !j.startedAt && Date.now()-j.nextAt>180000) issues.add(name+"调度延迟");
    if (j.lastError||j.detail?.error) issues.add(name+"任务异常");
  }
  return [...issues];
}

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
    this.server = null;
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
      ...(process.env.TIANTAI_WINDOWS_VERSION ? {windowsLocal:true} : {}),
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

  #accountBase(acct) {
    const base = typeof acct.getStatus === "function" ? acct.getStatus() : { mode: acct.mode, modeText: acct.modeText, jobs: [] };
    return {
      ...base,
      account: acct.id,
      localExit: acct.doc?.localExit || null,
      exitSummary: acct.api?.network || acct.network ? describeNetwork(acct.api?.network || acct.network) : "",
      name: acct.name,
      enabled: acct.enabled !== false,
      username: acct.username || "",
      tokenExpiresAt: acct.tokenExpiresAt || "",
    };
  }

  accountPayload(acct, { includeDuel = true, page = "" } = {}) {
    const view = {
      ...this.#accountBase(acct),
      service: "tiantai",
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      memoryMB: Math.round(process.memoryUsage.rss() / 1024 / 1024),
      serverTime: Date.now(),
      logCount: this.logger?.count?.({ account: acct.id }) || 0,
      duel: includeDuel && this.accountManager?.duel?.view ? this.accountManager.duel.view(acct.id) : null,
      notificationControl: (!page || page==="notify") && acct.notificationControl?.get ? acct.notificationControl.get() : null,
    };
    if (page && page !== "farm" && page !== "territory") return view;
    const state = acct.store?.state || {};
    return {
      ...view,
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
        income: landStats(state.territory || {}),
        results: (!page || page==="territory") && Array.isArray(state.territory?.results) ? [...state.territory.results].sort((a,b)=>b.at-a.at).slice(0, 30) : [],
      },
      territoryControl: acct.territoryControl?.get ? acct.territoryControl.get() : null,
      farmControl: acct.farmControl?.get ? acct.farmControl.get() : null,
    };
  }

  overviewPayload(user, page = "") {
    const owned = this.userAccounts(user);
    return {
      service: "tiantai",
      version: process.env.TIANTAI_WINDOWS_VERSION || "",
      backup: managesAllAccounts(user) ? this.accountManager?.backupStatus : undefined,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      memoryMB: Math.round(process.memoryUsage.rss() / 1024 / 1024),
      serverTime: Date.now(),
      logCount: this.logger?.count?.({ accounts: owned.map((acct) => acct.id), includeGlobal: user.role === "admin" }) || 0,
      defaultAccountId: owned[0]?.id || "",
      // Team rosters belong to the panel user, independently of game account ownership.
      furnace: !page||page==="overview" ? this.accountManager?.furnace?.summary(user) : undefined,
      lukeRaid: !page||page==="overview" ? this.accountManager?.lukeRaid?.summary(user) : undefined,
      accounts: owned.map((acct) => {
        if (page && page!=="overview") {
          const brief={id:acct.id,name:acct.name,mode:acct.mode,modeText:acct.modeText,username:acct.username,...this.ownerView(user,acct)};
          if (page==="network") {
            brief.localExit=acct.doc?.localExit || null;
            brief.exitSummary=acct.api?.network || acct.network ? describeNetwork(acct.api?.network || acct.network) : "";
          }
          if (page==="territory") {
            const d=acct.getStatus?.().jobs?.find(job=>job.name==="territory")?.detail;
            const h=acct.mode==="ready"?d?.holdings:null;
            const first=h&&!h.stale&&h.plots[0];
            brief.territoryHoldings=h;
            brief.territoryHeld=first?[first.mapName,first.slotName].filter(Boolean).join(" · "):"";
            brief.attacksRemaining=acct.mode==="ready"?d?.attacksRemaining:null;
          }
          return brief;
        }
        const sign = this.accountManager?.activity?.view(acct);
        const boss = this.accountManager?.gangBoss?.view(acct);
        // The overview already has process and log totals. Avoid scanning the log ring per account.
        const payload = this.#accountBase(acct);
        const state = acct.store?.state || {};
        const metrics=acct.api?.getMetrics?.();
        const territory = acct.territoryControl?.get?.();
        const tj = (payload.jobs || []).find((job) => job.name === "territory");
        const holdings = tj?.detail?.holdings;
        const held = payload.mode === "ready" && holdings && !holdings.stale && holdings.plots[0];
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
          farmEnabled: acct.farmControl?.get?.()?.enabled !== false,
          farmStats: state.farm?.stats || {},
          profit: state.farm?.profit || null,
          metrics,
          issues: accountIssues(payload,metrics,state),
          landIncome: landStats(state.territory || {}),
          territoryStats: state.territory?.stats || {},
          territoryHoldings: payload.mode === "ready" ? holdings ?? null : null,
          attacksRemaining: payload.mode === "ready" ? tj?.detail?.attacksRemaining ?? null : null,
          territoryHeld: held ? [held.mapName, held.slotName].filter(Boolean).join(" · ") : "",
          territoryMode: !territory ? null : !territory.maps.some(m => m.selected) ? "paused" : territory.autoRegister ? "auto" : "watch",
          notifyEnabled: acct.runtime?.notification?.enabled === true,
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
        const updated = await this.accountManager.setUserNetwork(target, body);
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
        const updated = await this.accountManager.setUserNetwork(user, body);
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
      if (url.pathname === "/api/cultivation") {
        const service = this.accountManager.cultivation;
        if (method === "GET") {
          this.json(response, 200, service.view(user, url.searchParams.get("mode")));
          return;
        }
        if (method !== "POST" || this.preview) {
          this.json(response, this.preview ? 403 : 405, { error: this.preview ? "只读预览" : "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const current = this.sessionFor(request);
        if (!current) {
          this.json(response, 401, {ok:false, error:"unauthorized"});
          return;
        }
        await service.operate(current.user, body);
        this.json(response, 200, {ok:true});
        return;
      }
      if (url.pathname === "/api/gang-trade") {
        const service = this.accountManager.gangTrade;
        if (method === "GET") {
          this.json(response, 200, service.view(user));
          return;
        }
        if (method !== "POST" || this.preview) {
          this.json(response, this.preview ? 403 : 405, { error: this.preview ? "只读预览" : "method not allowed" });
          return;
        }
        const body = await readJsonBody(request);
        const current = this.sessionFor(request);
        if (!current) {
          this.json(response, 401, { ok: false, error: "unauthorized" });
          return;
        }
        this.json(response, 200, await service.operate(current.user, body));
        return;
      }
      if (url.pathname === "/api/warehouse") {
        const service = this.accountManager.warehouse;
        if (method === "GET") {
          this.json(response, 200, service.view(this.userAccounts(user)));
          return;
        }
        if (method !== "POST" || this.preview) {
          this.json(response, this.preview ? 403 : 405, { error: this.preview ? "只读预览" : "method not allowed" });
          return;
        }
        const body = await readJsonBody(request, 65536);
        const current = this.sessionFor(request);
        if (!current) {
          this.json(response, 401, { ok: false, error: "unauthorized" });
          return;
        }
        service.start(this.userAccounts(current.user), body);
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/tower") {
        const service=this.accountManager.tower;
        if(method==="GET"){
          this.json(response,200,{rows:this.userAccounts(user).map(service.view)});
          return;
        }
        if(method!=="POST"||this.preview){
          this.json(response,this.preview?403:405,{error:this.preview?"只读预览":"method not allowed"});
          return;
        }
        const body=await readJsonBody(request);
        const id=url.searchParams.get("account");
        const acct=id&&this.findAccountFor(user,id);
        if(!acct){this.json(response,404,{error:"账号不存在"});return;}
        if(!["configure","token","refresh","run","pause","resolve"].includes(body.action))throw Error("无效的爬塔操作");
        await service.operate(acct,body.action,body);
        this.json(response,200,{ok:true,row:service.view(acct)});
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
        if (method !== "POST" || this.preview) {
          this.json(response,this.preview?403:405,{error:this.preview?"只读预览":"method not allowed"});
          return;
        }
        const {action} = await readJsonBody(request);
        const id = url.searchParams.get("account");
        const a = id && this.findAccountFor(user,id);
        if (!a) {
          this.json(response,404,{error:"账号不存在"});
          return;
        }
        if (!["on","off","refresh","run","tournamentOn","tournamentOff","tournamentRun"].includes(action))
          throw Error("无效的签到操作");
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
        const page=url.searchParams.get("view") || "";
        const respond = view => this.json(response,200,page?statusDelta(view,url.searchParams):view);
        const accountId = url.searchParams.get("account");
        if (accountId) {
          const acct = this.findAccountFor(user, accountId);
          if (!acct) {
            this.json(response, 404, { error: `账号不存在: ${accountId}` });
            return;
          }
          const view = this.accountPayload(acct,{page,includeDuel:!page||page==="territory"});
          if (page==="territory" && view.farmControl) delete view.farmControl.crops;
          if (page==="farm") view.duel=this.accountManager?.duel?.getControl?.(acct.id) || null;
          if (page==="territory") {
            const day=url.searchParams.get("reportDay");
            if (day) view.territory.results=reportsForDay(acct.store?.state?.territory,day);
            view.territory.reportDay=day||"";
          }
          if (managesAllAccounts(user)) {
            const owner = acct.owner ? this.users.findById(acct.owner) : user;
            Object.assign(view, this.ownerView(user, acct), { ownerNetwork: owner ? this.networkView(owner.network) : null });
          }
          respond(view);
          return;
        }
        respond(this.overviewPayload(user,page));
        return;
      }
      if (url.pathname === "/api/duel/control") {
        if (method !== "GET" && method !== "POST") {
          this.json(response, 405, { error: "method not allowed" });
          return;
        }
        const body = method === "POST" ? await readJsonBody(request) : {};
        const accountId = url.searchParams.get("account") || (typeof body.account === "string" ? body.account : "");
        const acct = this.findAccountFor(user, accountId);
        if (!acct || (method === "POST" && !accountId)) {
          this.json(response, 404, { error: "游戏账号不存在或无权操作" });
          return;
        }
        const duel = this.accountManager?.duel;
        if (method === "POST") {
          if (this.preview || !duel?.setControl) {
            this.json(response, 403, { error: "只读预览，无法修改胜率设置" });
            return;
          }
          if ((body.leadMinutes !== undefined || body.maxWorkers !== undefined) && !managesAllAccounts(user)) {
            this.json(response, 403, { error: "仅主管理员可修改全站预热时间和并发数" });
            return;
          }
          if (body.action === "refresh-self") {
            await duel.refreshSelf(acct.id);
            this.json(response, 200, { ok: true });
            return;
          }
          const patch = { leadMinutes: body.leadMinutes, maxWorkers: body.maxWorkers,
            customRefresh: body.customRefresh, refreshMinutes: body.refreshMinutes };
          if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
          await duel.setControl(patch, acct.id);
        }
        this.json(response, 200, { ok: true, duel: duel?.getControl(acct.id) || { enabled: false, leadMinutes: 5 } });
        return;
      }
      if (url.pathname === "/api/territory/control" || url.pathname === "/api/farm/control") {
        if (this.preview) {
          this.json(response, 403, { error: "只读预览，无法修改账号设置" });
          return;
        }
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
        if (url.pathname === "/api/territory/control" && body.action === "acknowledge-attack") {
          if (this.preview) {
            this.json(response, 403, {error:"只读预览"});
            return;
          }
          if (!accountId || body.confirm !== true || !acct.territory) throw Error("请先选择账号并核对本场结果");
          await acct.territory.acknowledgeAttack(body.attackId);
          this.json(response, 200, {ok:true, account:acct.id, control:control.get()});
          return;
        }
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
