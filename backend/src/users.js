import crypto from "node:crypto";
import { writeJsonAtomic } from "./utils.js";
import { normalizeNetwork } from "./net-client.js";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const USERNAME_RE = /^[\w\-\u4e00-\u9fa5]{2,24}$/;
const ROLES = new Set(["admin", "user"]);

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function verifyPassword(password, encoded) {
  const parts = String(encoded || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (![n, r, p].every((value) => Number.isInteger(value) && value > 0) || n > 1 << 20) return false;
  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  if (!salt.length || !expected.length) return false;
  let actual;
  try {
    actual = crypto.scryptSync(String(password), salt, expected.length, { N: n, r, p });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// 用于用户不存在时的等时校验，避免通过响应时间枚举用户名。
const DUMMY_HASH = hashPassword("qpet-dummy-password-for-timing");

function checkPasswordPolicy(password) {
  const value = String(password ?? "");
  if (value.length < 8) throw new Error("密码至少 8 位");
  if (value.length > 128) throw new Error("密码最多 128 位");
  return value;
}

function normalizeMaxAccounts(value, fallback = 4) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(20, Math.max(1, Math.round(num)));
}

export function gameAccountLimit(user, fallback = 4) {
  if (user.role === "admin") return null;
  return Math.max(1, Number(user.maxAccounts) || Number(fallback) || 4);
}

export class UserStore {
  constructor(file, { logger = null, defaultMaxAccounts = 4, database = null } = {}) {
    this.database = database;
    this.file = file;
    this.logger = logger;
    this.defaultMaxAccounts = normalizeMaxAccounts(defaultMaxAccounts, 4);
    this.data = { version: 1, users: [] };
    this.chain = Promise.resolve();
  }

  async init() {
    const { readJson } = await import("./utils.js");
    const loaded = this.database ? {users: await this.database.load()} : await readJson(this.file, null);
    if (loaded && Array.isArray(loaded.users)) {
      this.data = {
        version: 1,
        users: loaded.users.filter((item) => item && typeof item === "object" && item.id && item.username),
      };
    }
  }

  #enqueue(fn) {
    const run = this.chain.then(async () => {
      const before = structuredClone(this.data);
      try { return await fn(); }
      catch (error) { this.data = before; throw error; }
    });
    this.chain = run.catch(() => {});
    return run;
  }

  #save(beforeCommit) {
    if (this.database) return this.database.save(this.data.users,beforeCommit);
    return writeJsonAtomic(this.file, this.data, 0o600);
  }

  async close() {
    await this.chain;
    await this.database?.close();
  }

  static publicView(user) {
    if (!user) return null;
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName || user.username,
      role: user.role,
      enabled: user.enabled !== false,
      maxAccounts: gameAccountLimit(user),
      network: {
        proxy: String(user.network?.proxy || ""),
        bindIp: String(user.network?.bindIp || ""),
      },
      createdAt: Number(user.createdAt) || 0,
      updatedAt: Number(user.updatedAt) || 0,
      lastLoginAt: Number(user.lastLoginAt) || 0,
    };
  }

  list() {
    return this.data.users.map((user) => UserStore.publicView(user));
  }

  findById(id) {
    return this.data.users.find((user) => user.id === id) || null;
  }

  findByUsername(username) {
    const key = String(username || "").trim().toLowerCase();
    if (!key) return null;
    return this.data.users.find((user) => String(user.username).toLowerCase() === key) || null;
  }

  #assertUsernameFree(username, exceptId = "") {
    const found = this.findByUsername(username);
    if (found && found.id !== exceptId) throw new Error(`用户名已存在: ${username}`);
  }

  #activeAdminCount() {
    return this.data.users.filter((user) => user.role === "admin" && user.enabled !== false).length;
  }

  create({ username, password, role = "user", displayName = "", maxAccounts, network } = {}) {
    return this.#enqueue(async () => {
      const name = String(username || "").trim();
      if (!USERNAME_RE.test(name)) throw new Error("用户名 2~24 位，只允许中文、字母、数字、下划线、短横线");
      this.#assertUsernameFree(name);
      const pass = checkPasswordPolicy(password);
      const finalRole = ROLES.has(role) ? role : "user";
      const finalNetwork = normalizeNetwork({
        proxy: network?.proxy ?? "",
        bindIp: network?.bindIp ?? "",
      });
      const user = {
        id: `u${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`,
        username: name,
        displayName: String(displayName || name).trim().slice(0, 30) || name,
        role: finalRole,
        enabled: true,
        maxAccounts: normalizeMaxAccounts(maxAccounts, this.defaultMaxAccounts),
        network: finalNetwork,
        passwordHash: hashPassword(pass),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastLoginAt: 0,
      };
      this.data.users.push(user);
      await this.#save();
      return UserStore.publicView(user);
    });
  }

  update(id, patch = {}) {
    return this.#enqueue(async () => {
      const user = this.findById(id);
      if (!user) throw new Error("用户不存在");
      const nextRole = patch.role !== undefined ? patch.role : user.role;
      if (!ROLES.has(nextRole)) throw new Error("角色只能是 admin 或 user");
      const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : user.enabled !== false;
      const wasEnabledAdmin = user.role === "admin" && user.enabled !== false;
      const willBeEnabledAdmin = nextRole === "admin" && nextEnabled;
      if (wasEnabledAdmin && !willBeEnabledAdmin && this.#activeAdminCount() <= 1) {
        throw new Error("至少要保留一个启用中的管理员");
      }
      user.role = nextRole;
      user.enabled = nextEnabled;
      if (patch.displayName !== undefined) user.displayName = String(patch.displayName || "").trim().slice(0, 30) || user.username;
      if (patch.maxAccounts !== undefined) user.maxAccounts = normalizeMaxAccounts(patch.maxAccounts, user.maxAccounts || this.defaultMaxAccounts);
      user.updatedAt = Date.now();
      await this.#save();
      return UserStore.publicView(user);
    });
  }

  deletePanelUser(actorId, body, transfer) {
    return this.#enqueue(async () => {
      const actor = this.findById(actorId);
      const target = this.findById(body.id);
      if (!actor || actor.username !== "admin" || actor.role !== "admin" || actor.enabled === false)
        throw Error("仅限主管理员 admin");
      if (!target || target.id === actor.id || target.username === "admin") throw Error("不能删除该用户");
      if (body.confirm !== target.username) throw Error("确认用户名不匹配");
      const before = this.data.users;
      // Full MySQL storage commits ownership and panel user removal together.
      const moved = await transfer(actor,target,body.count);
      this.data.users = before.filter(u => u.id !== target.id);
      try { await this.#save(moved.beforeCommit); }
      catch (err) {
        this.data.users = before;
        if (!this.database) await this.#save();
        await moved.rollback();
        throw err;
      }
      return moved.count;
    });
  }

  setPassword(id, password) {
    return this.#enqueue(async () => {
      const user = this.findById(id);
      if (!user) throw new Error("用户不存在");
      user.passwordHash = hashPassword(checkPasswordPolicy(password));
      user.updatedAt = Date.now();
      await this.#save();
      return UserStore.publicView(user);
    });
  }

  /** 设置面板用户的网络出口（该用户名下所有游戏账号共用；代理 URL 可含账号密码，users.json 为 600） */
  setNetwork(id, input = {}) {
    return this.#enqueue(async () => {
      const user = this.findById(id);
      if (!user) throw new Error("用户不存在");
      const current = user.network || {};
      const next = normalizeNetwork({
        proxy: input.proxy !== undefined ? input.proxy : current.proxy,
        bindIp: input.bindIp !== undefined ? input.bindIp : current.bindIp,
      });
      user.network = next;
      user.updatedAt = Date.now();
      await this.#save();
      return UserStore.publicView(user);
    });
  }

  verify(username, password) {
    return this.#enqueue(() => this.#verifyNow(username,password));
  }

  async #verifyNow(username, password) {
    const user = this.findByUsername(username);
    if (!user) {
      verifyPassword(String(password ?? ""), DUMMY_HASH);
      return null;
    }
    if (!verifyPassword(String(password ?? ""), user.passwordHash)) return null;
    if (user.enabled === false) return null;
    user.lastLoginAt = Date.now();
    if (this.database) await this.#save();
    else await this.#save().catch(() => {});
    return UserStore.publicView(user);
  }
}

export { verifyPassword, hashPassword };
