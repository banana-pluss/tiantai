import crypto from "node:crypto";

export const SESSION_COOKIE = "qpet_sid";
const DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000;

export function parseCookies(header) {
  const result = {};
  const source = String(header || "");
  for (const part of source.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      result[name] = decodeURIComponent(raw);
    } catch {
      result[name] = raw;
    }
  }
  return result;
}

export class SessionStore {
  constructor({ ttlMs = DEFAULT_TTL_MS } = {}) {
    this.ttlMs = Math.max(60_000, Number(ttlMs) || DEFAULT_TTL_MS);
    this.sessions = new Map();
    this.lastSweepAt = 0;
  }

  #sweep(now = Date.now()) {
    if (now - this.lastSweepAt < 60_000) return;
    this.lastSweepAt = now;
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(token);
    }
  }

  create(userId) {
    const now = Date.now();
    this.#sweep(now);
    if (this.sessions.size >= 5000) {
      // 极端的会话堆积保护：淘汰最早创建的会话
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.sessions.delete(oldest);
    }
    const token = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(token, { userId, createdAt: now, expiresAt: now + this.ttlMs });
    return token;
  }

  resolve(token) {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    return session;
  }

  destroy(token) {
    if (token) this.sessions.delete(token);
  }

  destroyUser(userId, exceptToken = "") {
    for (const [token, session] of this.sessions) {
      if (session.userId === userId && token !== exceptToken) this.sessions.delete(token);
    }
  }

  cookie(token, { secure = false } = {}) {
    const maxAge = Math.floor(this.ttlMs / 1000);
    return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  clearCookie({ secure = false } = {}) {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
  }
}
