import { promises as fsp } from "node:fs";
import path from "node:path";
import { formatTime, redact } from "./utils.js";

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

export class Logger {
  constructor(level = "info", ringSize = 800, options = {}) {
    this.level = ["debug", "info", "warn", "error"].includes(level) ? level : "info";
    this.levels = { debug: 10, info: 20, warn: 30, error: 40 };
    this.ringSize = Math.max(100, Number(ringSize) || 800);
    this.entries = [];
    this.sequence = 0;
    this.file = options && options.file ? String(options.file) : "";
    this.storage = options.storage;
    this.maxBytes = Math.max(64 * 1024, Number(options?.maxBytes) || DEFAULT_MAX_BYTES);
    this.queue = Promise.resolve();
    this.fileBytes = 0;
  }

  /** 加载历史日志（重启后仍能看到之前的记录），只回填最近 ringSize 条 */
  async init() {
    if (!this.file) return;
    let text = "";
    if (this.storage) text = await this.storage.history();
    else {
      try {
        await fsp.mkdir(path.dirname(this.file), { recursive: true });
        text = await fsp.readFile(this.file, "utf8");
      } catch { return; }
    }
    const lines = text.split(/\r?\n/).filter(Boolean);
    const loaded = [];
    for (const line of lines.slice(-this.ringSize)) {
      try {
        const item = JSON.parse(line);
        if (!item || typeof item !== "object" || !item.id) continue;
        loaded.push({
          id: Number(item.id) || 0,
          at: Number(item.at) || 0,
          time: String(item.time || formatTime(Number(item.at) || Date.now(), true)),
          level: ["debug", "info", "warn", "error"].includes(item.level) ? item.level : "info",
          prefix: { debug: "DEBUG", info: "INFO", warn: "WARN", error: "ERROR" }[item.level] || "INFO",
          scope: String(item.scope || ""),
          account: String(item.account || ""),
          accountName: String(item.accountName || ""),
          message: String(item.message || ""),
        });
      } catch {}
    }
    // 按 id 去重（防止重复启动时重复载入）
    const seen = new Set();
    this.entries = loaded.filter((entry) => {
      if (!entry.id || seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    }).slice(-this.ringSize);
    this.sequence = this.entries.reduce((max, entry) => Math.max(max, entry.id), 0);
    this.fileBytes = Buffer.byteLength(text, "utf8");
  }

  #persist(entry) {
    if (!this.file) return;
    const line = `${JSON.stringify({
      id: entry.id,
      at: entry.at,
      time: entry.time,
      level: entry.level,
      scope: entry.scope,
      account: entry.account,
      accountName: entry.accountName,
      message: entry.message,
    })}\n`;
    const bytes = Buffer.byteLength(line, "utf8");
    this.queue = this.queue.then(async () => {
      if (this.storage) {
        const rotate = this.fileBytes + bytes > this.maxBytes;
        try {
          await this.storage.log(line,rotate);
          this.fileBytes = (rotate ? 0 : this.fileBytes) + bytes;
        } catch {
          process.stderr.write("MySQL 日志保存失败，请检查数据库连接和磁盘空间\n");
        }
        return;
      }
      try {
        if (this.fileBytes + bytes > this.maxBytes) {
          const rotated = `${this.file}.1`;
          try { await fsp.rename(this.file, rotated); } catch {}
          this.fileBytes = 0;
        }
        await fsp.appendFile(this.file, line, { encoding: "utf8", mode: 0o600 });
        this.fileBytes += bytes;
      } catch {}
    });
  }

  push(account, level, scope, parts, accountName = "") {
    const message = parts.map((part) => {
      if (typeof part === "string") return redact(part);
      if (part instanceof Error) return redact(part.message);
      try {
        return redact(JSON.stringify(part));
      } catch {
        return redact(String(part));
      }
    }).join(" ");
    const prefix = { debug: "DEBUG", info: "INFO", warn: "WARN", error: "ERROR" }[level];
    const entry = {
      id: ++this.sequence,
      at: Date.now(),
      time: formatTime(Date.now(), true),
      level,
      prefix,
      scope,
      account: account || "",
      accountName: accountName || "",
      message,
    };
    this.entries.push(entry);
    if (this.entries.length > this.ringSize) this.entries.splice(0, this.entries.length - this.ringSize);
    this.#persist(entry);
    if (this.levels[level] < this.levels[this.level]) return;
    const tag = account ? `${accountName || account}/` : "";
    process.stdout.write(`${entry.time} [${prefix}] [${tag}${scope}] ${message}\n`);
  }

  log(level, scope, ...parts) { this.push("", level, scope, parts); }
  debug(scope, ...parts) { this.log("debug", scope, ...parts); }
  info(scope, ...parts) { this.log("info", scope, ...parts); }
  warn(scope, ...parts) { this.log("warn", scope, ...parts); }
  error(scope, ...parts) { this.log("error", scope, ...parts); }

  /** 返回带账号标签的 logger，接口与 Logger 相同（debug/info/warn/error）；
   *  accountName 为账号备注（仅用于展示，过滤仍按 account id） */
  scoped(account, accountName = "") {
    const self = this;
    return {
      debug(scope, ...parts) { self.push(account, "debug", scope, parts, accountName); },
      info(scope, ...parts) { self.push(account, "info", scope, parts, accountName); },
      warn(scope, ...parts) { self.push(account, "warn", scope, parts, accountName); },
      error(scope, ...parts) { self.push(account, "error", scope, parts, accountName); },
    };
  }

  recent({ limit = 300, level = "", scope = "", since = 0, date = "", account = "", accounts = null, includeGlobal = false } = {}) {
    // 倒序扫描、凑够 limit 条即停：仅有新日志（since）或只看某天时不必遍历整个 ring
    const max = Math.max(1, Math.min(1000, Number(limit) || 300));
    const allowed = !account && Array.isArray(accounts) ? new Set(accounts) : null;
    const cutoff = Number(since) || 0;
    const day = date ? String(date) : "";
    const picked = [];
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.entries[i];
      if (cutoff && entry.id <= cutoff) break;
      if (account) {
        if (entry.account !== account) continue;
      } else if (allowed) {
        if (!allowed.has(entry.account) && !(includeGlobal && !entry.account)) continue;
      }
      if (level && entry.level !== level) continue;
      if (scope && entry.scope !== scope) continue;
      if (day && String(entry.time || "").slice(0, 10) !== day) continue;
      picked.push(entry);
      if (picked.length >= max) break;
    }
    picked.reverse();
    return picked.map((entry) => ({
      id: entry.id,
      at: entry.at,
      time: entry.time,
      level: entry.level,
      scope: entry.scope,
      account: entry.account || "",
      accountName: entry.accountName || "",
      message: entry.message,
    }));
  }

  /** 仅统计条数（面板状态里的 logCount），不做 JSON 映射 */
  count({ account = "", accounts = null, includeGlobal = false } = {}) {
    const allowed = !account && Array.isArray(accounts) ? new Set(accounts) : null;
    let total = 0;
    for (const entry of this.entries) {
      if (account) {
        if (entry.account === account) total += 1;
      } else if (allowed) {
        if (allowed.has(entry.account) || (includeGlobal && !entry.account)) total += 1;
      } else {
        total += 1;
      }
    }
    return total;
  }

  flush() {
    return this.queue;
  }

  /** 当前账号范围内有日志的日期（最新在前），供面板日期选择/日历使用 */
  dates({ account = "", accounts = null, includeGlobal = false } = {}) {
    let rows = this.entries;
    if (account) rows = rows.filter((entry) => entry.account === account);
    else if (Array.isArray(accounts)) {
      const allowed = new Set(accounts);
      rows = rows.filter((entry) => allowed.has(entry.account) || (includeGlobal && !entry.account));
    }
    const counts = new Map();
    for (const entry of rows) {
      const day = String(entry.time || "").slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      counts.set(day, (counts.get(day) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
      .map(([date, count]) => ({ date, count }));
  }
}
