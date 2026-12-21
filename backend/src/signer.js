import crypto from "node:crypto";
import { readJson } from "./utils.js";

const webcrypto = crypto.webcrypto || globalThis.crypto;

function base64Url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return Buffer.from(binary, "binary").toString("base64url");
}

export function normalizeNonce(length = 16) {
  const bytes = new Uint8Array(length);
  webcrypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(36)).join("").slice(0, length);
}

export function buildCanonicalParams(url, body) {
  const params = {};
  url.searchParams.forEach((value, key) => { params[key] = value; });
  if (body && typeof body === "object" && !Array.isArray(body)) {
    for (const [key, value] of Object.entries(body)) {
      if (value !== undefined) params[key] = value;
    }
  }
  delete params.signature;
  delete params.timestamp;
  delete params.nonce;
  return params;
}

export function serializeParams(params = {}) {
  return Object.keys(params)
    .sort()
    .map((key) => {
      const value = params[key];
      if (value === null || value === undefined) return null;
      const normalized = typeof value === "object" ? JSON.stringify(value) : String(value);
      return `${key}=${encodeURIComponent(normalized)}`;
    })
    .filter(Boolean)
    .join("&");
}

export function buildSignText(method, url, body, timestamp, nonce) {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const params = buildCanonicalParams(url, body);
  return `${String(method).toUpperCase()}${path}${serializeParams(params)}${timestamp}${nonce}`;
}

export class Signer {
  constructor(secrets, logger) {
    this.logger = logger;
    this.token = String(secrets?.token || "").trim().replace(/^Bearer\s+/i, "");
    if (!secrets?.privateKeyJwk) throw new Error("secrets 缺少 privateKeyJwk，请先运行 bootstrap");
    this.privateKeyPromise = webcrypto.subtle.importKey(
      "jwk",
      secrets.privateKeyJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    if (!this.token) throw new Error("secrets 缺少 token，请先运行 bootstrap");
  }

  static async load(file, logger) {
    const secrets = await readJson(file, null);
    if (!secrets) throw new Error(`密钥文件不存在: ${file}`);
    return new Signer(secrets, logger);
  }

  authHeader() {
    return `Bearer ${this.token}`;
  }

  /** 账号重新登录后原地更新 token 与私钥，不打断正在运行的调度 */
  setCredentials(secrets) {
    const token = String(secrets?.token || "").trim().replace(/^Bearer\s+/i, "");
    if (!secrets?.privateKeyJwk) throw new Error("secrets 缺少 privateKeyJwk");
    if (!token) throw new Error("secrets 缺少 token");
    this.token = token;
    this.privateKeyPromise = webcrypto.subtle.importKey(
      "jwk",
      secrets.privateKeyJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  }

  async signHeaders(method, url, body, timestamp = Date.now(), nonce = normalizeNonce()) {
    const privateKey = await this.privateKeyPromise;
    const signText = buildSignText(method, url, body, timestamp, nonce);
    const signature = await webcrypto.subtle.sign(
      { name: "ECDSA", hash: { name: "SHA-256" } },
      privateKey,
      new TextEncoder().encode(signText),
    );
    return {
      Authorization: this.authHeader(),
      "x-api-signature": base64Url(signature),
      "x-api-timestamp": String(timestamp),
      "x-api-nonce": nonce,
    };
  }

  async preSignPool(method, url, body, count = 3, timestamp = Date.now()) {
    const jobs = [];
    for (let index = 0; index < count; index += 1) {
      jobs.push(this.signHeaders(method, url, body, timestamp + index));
    }
    return Promise.all(jobs);
  }
}
