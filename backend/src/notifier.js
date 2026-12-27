import crypto from "node:crypto";
import { errorMessage } from "./utils.js";

const webcrypto = crypto.webcrypto || globalThis.crypto;
const WEBHOOK_TOKEN_RE = /^[A-Za-z0-9_-]{10,256}$/;
const SECRET_RE = /^SEC[A-Za-z0-9_-]{10,256}$/;

function clean(value, max = 300) {
  return String(value || "")
    .replace(/[\r\n\t\u0000-\u001f]/g, " ")
    .replace(/Bearer\s+\S+/gi, "[凭证已隐藏]")
    .replace(/https?:\/\/\S+/gi, "[链接已隐藏]")
    .replace(/(?:access_token|secret|token|password)\s*[:=]\s*[^\s,;]+/gi, "[凭证已隐藏]")
    .slice(0, max);
}

/** 钉钉群 Webhook 只能是 https://oapi.dingtalk.com/robot/send?access_token=…，返回规范化 URL 或 null */
export function parseDingTalkWebhook(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "oapi.dingtalk.com" || url.port) return null;
  if (url.username || url.password || url.pathname !== "/robot/send") return null;
  const token = url.searchParams.get("access_token");
  if (!WEBHOOK_TOKEN_RE.test(token || "")) return null;
  for (const key of url.searchParams.keys()) {
    if (key !== "access_token") return null;
  }
  const canonical = new URL("https://oapi.dingtalk.com/robot/send");
  canonical.searchParams.set("access_token", token);
  return canonical;
}

/** 加签密钥格式：SEC 开头，与农场版本 4.0.7 校验一致 */
export function validDingTalkSecret(value) {
  return SECRET_RE.test(String(value || ""));
}

export class Notifier {
  constructor({ config = {}, secrets = {}, logger, accountLabel = "" }) {
    this.logger = logger;
    this.accountLabel = String(accountLabel || "");
    this.cooldownMs = 15 * 60_000;
    this.lastSentAt = 0;
    this.incident = null;
    this.enabled = false;
    this.webhook = "";
    this.secret = "";
    this.label = "";
    this.keyword = "农场";
    this.applyConfig({ config, secrets, accountLabel });
  }

  validWebhook(value) {
    return parseDingTalkWebhook(value);
  }

  /** 面板保存后热更新，无需重启；更换目标时清空冷却与故障计数 */
  applyConfig({ config = {}, secrets = {}, accountLabel } = {}) {
    const nextWebhook = secrets && secrets.webhook !== undefined ? String(secrets.webhook || "").trim() : this.webhook;
    const nextSecret = secrets && secrets.secret !== undefined ? String(secrets.secret || "").trim() : this.secret;
    const destinationChanged = nextWebhook !== this.webhook || nextSecret !== this.secret;
    if (config && typeof config === "object") {
      this.enabled = Boolean(config.enabled);
      this.notifyLandLoss = config.landLoss === true;
      if (config.label !== undefined) this.label = String(config.label || "").slice(0, 40);
      if (config.keyword !== undefined) this.keyword = String(config.keyword || "").trim().slice(0, 30) || "农场";
    }
    this.webhook = nextWebhook;
    this.secret = nextSecret;
    if (accountLabel !== undefined) this.accountLabel = String(accountLabel || "");
    if (destinationChanged) {
      this.lastSentAt = 0;
      this.incident = null;
    }
  }

  async signedUrl(timestamp = Date.now()) {
    const url = this.validWebhook(this.webhook);
    if (!url) throw new Error("钉钉 webhook 配置无效");
    if (!this.secret) return url.href;
    const key = await webcrypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(this.secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = new Uint8Array(await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}\n${this.secret}`)));
    url.searchParams.set("timestamp", String(timestamp));
    url.searchParams.set("sign", Buffer.from(signature).toString("base64"));
    return url.href;
  }

  #message(type, message, action, now) {
    const title = type === "recovery" ? "已恢复" : type === "test" ? "通知测试" : "异常提醒";
    const lines = [`${clean(this.keyword, 30) || "农场"} · ${title}`];
    if (this.label) lines.push(`设备备注：${clean(this.label, 40)}`);
    if (this.accountLabel) lines.push(`账号：${clean(this.accountLabel, 60)}`);
    lines.push(`时间：${new Date(now).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`);
    lines.push(`操作：${clean(action, 80)}`);
    if (type === "test") lines.push("信息：连接测试成功。此消息由你手动触发，未执行农场操作。");
    else lines.push(`信息：${clean(message, 600)}`);
    return lines.join("\n");
  }

  async #deliver(type, message, action, now = Date.now()) {
    const response = await fetch(await this.signedUrl(now), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "text", text: { content: this.#message(type, message, action, now) }, at: { isAtAll: false } }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.errcode !== 0) throw new Error(payload?.errmsg || `HTTP ${response.status}`);
  }

  async send(type, message, action = "任务异常") {
    if (!this.enabled) return;
    const now = Date.now();
    if (now - this.lastSentAt < this.cooldownMs) return;
    if (!this.validWebhook(this.webhook)) {
      this.logger.warn("notify", "钉钉 webhook 配置无效，跳过通知");
      return;
    }
    try {
      await this.#deliver(type, message, action, now);
      this.lastSentAt = now;
      this.logger.info("notify", `${type === "recovery" ? "恢复" : "异常"}通知已送达`);
    } catch (error) {
      this.logger.warn("notify", `通知发送失败: ${errorMessage(error)}`);
    }
  }

  async landLoss(places) {
    if (!this.enabled || !this.notifyLandLoss || !this.validWebhook(this.webhook)) return;
    try {
      await this.#deliver("land", "巡检发现已失去地盘 " + places, "抢地盘");
      this.logger.info("notify", "地盘丢失提醒已送达");
    } catch (error) {
      this.logger.warn("notify", "地盘丢失提醒发送失败：" + errorMessage(error));
    }
  }

  async failure(error, action = "农场操作") {
    this.incident = { startedAt: this.incident?.startedAt || Date.now(), count: Number(this.incident?.count || 0) + 1 };
    await this.send("failure", `${errorMessage(error)}（累计 ${this.incident.count} 次）`, action);
  }

  async recovery() {
    if (!this.incident) return;
    const startedAt = this.incident.startedAt;
    this.incident = null;
    await this.send("recovery", `故障持续 ${Math.max(1, Math.round((Date.now() - startedAt) / 60_000))} 分钟`, "定时复查");
  }

  /** 手动测试：不要求已启用，也不占异常通知冷却；返回 { ok, message } */
  async test() {
    if (!this.validWebhook(this.webhook)) {
      const message = "请先填写并保存有效的 Webhook 地址";
      this.logger.warn("notify", `钉钉测试失败: ${message}`);
      return { ok: false, message };
    }
    try {
      await this.#deliver("test", "", "通知测试", Date.now());
      this.logger.info("notify", "钉钉测试消息已送达");
      return { ok: true, message: "测试消息已送达钉钉群。" };
    } catch (error) {
      const message = errorMessage(error);
      this.logger.warn("notify", `钉钉测试失败: ${message}`);
      return { ok: false, message };
    }
  }
}
