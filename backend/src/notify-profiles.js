import crypto from "node:crypto";
import { readJson, writeJsonAtomic } from "./utils.js";
import { parseDingTalkWebhook, validDingTalkSecret } from "./notifier.js";

const MAX_PROFILES_PER_OWNER = 20;

function cleanLine(value, max) {
  return String(value ?? "").replace(/[\r\n\t\u0000-\u001f]/g, " ").trim().slice(0, max);
}

function view(profile) {
  return {
    id: profile.id,
    name: profile.name,
    webhook: profile.webhook,
    label: profile.label || "",
    keyword: profile.keyword || "农场",
    hasSecret: Boolean(profile.secret),
    createdAt: Number(profile.createdAt) || 0,
    updatedAt: Number(profile.updatedAt) || 0,
  };
}

/** 钉钉通知配置库：按面板用户（账号属主）保存，同一面板用户名下的游戏账号可复用/修改同一份配置 */
export class NotifyProfileStore {
  constructor(file, logger = null) {
    this.file = file;
    this.logger = logger;
    this.data = { version: 1, owners: {} };
    this.chain = Promise.resolve();
  }

  async init() {
    const loaded = await readJson(this.file, null);
    if (loaded && typeof loaded === "object" && loaded.owners && typeof loaded.owners === "object") {
      const owners = {};
      for (const [owner, list] of Object.entries(loaded.owners)) {
        if (!Array.isArray(list)) continue;
        owners[owner] = list.filter((item) => item && typeof item === "object" && item.id && item.webhook);
      }
      this.data = { version: 1, owners };
    }
  }

  #enqueue(fn) {
    const run = this.chain.then(async () => {
      const previous = structuredClone(this.data);
      try { return await fn(); }
      catch (e) { this.data = previous; throw e; }
    });
    this.chain = run.catch(() => {});
    return run;
  }

  #list(owner) {
    const key = String(owner || "_shared");
    if (!Array.isArray(this.data.owners[key])) this.data.owners[key] = [];
    return this.data.owners[key];
  }

  list(owner) {
    return this.#list(owner).map(view);
  }

  get(owner, id) {
    if (!id) return null;
    return this.#list(owner).find((item) => item.id === String(id)) || null;
  }

  save(owner, input = {}) {
    return this.#enqueue(async () => {
      const key = String(owner || "_shared");
      const list = this.#list(key);
      const id = cleanLine(input.id, 40);
      const existing = id ? list.find((item) => item.id === id) : null;
      if (id && !existing) throw new Error("通知配置不存在");
      if (!existing && list.length >= MAX_PROFILES_PER_OWNER) {
        throw new Error(`每个面板用户最多保存 ${MAX_PROFILES_PER_OWNER} 份钉钉通知配置`);
      }
      const webhookRaw = input.webhook !== undefined ? input.webhook : existing?.webhook;
      const webhook = parseDingTalkWebhook(webhookRaw);
      if (!webhook) throw new Error("请填写钉钉群 https://oapi.dingtalk.com/robot/send?access_token=… 地址");
      // 换了通知地址但没填新密钥：旧密钥一定对不上，清空避免“签名不匹配”
      const webhookChanged = Boolean(existing && webhook.href !== existing.webhook);
      let secret = existing?.secret || "";
      if (input.clearSecret === true) secret = "";
      else if (webhookChanged && String(input.secret || "").trim() === "") secret = "";
      else if (input.secret !== undefined && String(input.secret).trim() !== "") {
        const value = String(input.secret).trim();
        if (!validDingTalkSecret(value)) throw new Error("加签密钥格式不正确（应为 SEC 开头）；未开启加签请留空");
        secret = value;
      }
      const name = cleanLine(input.name, 30) || cleanLine(existing?.name, 30) || "钉钉通知";
      const label = cleanLine(input.label, 40);
      const keyword = cleanLine(input.keyword, 30) || "农场";
      const now = Date.now();
      const next = {
        id: existing?.id || `np${now.toString(36)}${crypto.randomBytes(2).toString("hex")}`,
        name,
        webhook: webhook.href,
        secret,
        label,
        keyword,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      if (existing) Object.assign(existing, next);
      else list.push(next);
      await writeJsonAtomic(this.file, this.data, 0o600);
      return view(next);
    });
  }

  remove(owner, id) {
    return this.#enqueue(async () => {
      const key = String(owner || "_shared");
      const list = this.#list(key);
      const index = list.findIndex((item) => item.id === String(id || ""));
      if (index < 0) throw new Error("通知配置不存在");
      const [removed] = list.splice(index, 1);
      await writeJsonAtomic(this.file, this.data, 0o600);
      return view(removed);
    });
  }

  /** 内部使用：取包含加签密钥的完整配置（供发送消息/测试） */
  resolve(owner, id) {
    return this.get(owner, id);
  }
}
