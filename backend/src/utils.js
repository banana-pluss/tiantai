import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const webcrypto = crypto.webcrypto || globalThis.crypto;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

export function isEntry(importMetaUrl) {
  return Boolean(process.argv[1]) && importMetaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
}

export function clamp(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, number));
}

export function randomFloat(min, max) {
  const values = new Uint32Array(1);
  webcrypto.getRandomValues(values);
  return min + (values[0] / 4294967296) * (max - min);
}

export function randomInt(min, max) {
  const low = Math.ceil(Number(min) || 0);
  const high = Math.floor(Number(max) || low);
  if (high <= low) return low;
  return low + Math.floor(randomFloat(0, high - low + 1));
}

export function randomDelay(minMs, maxMs, skew = 1) {
  const min = Number(minMs) || 0;
  const max = Number(maxMs) || min;
  const value = min + (max - min) * Math.pow(randomFloat(0, 1), Math.max(0.1, Number(skew) || 1));
  return Math.round(value);
}

export function uuid() {
  return crypto.randomUUID();
}

export function parseTime(value) {
  if (value === null || value === undefined || value === "") return NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  const source = String(value).trim();
  if (!source) return NaN;
  if (/^\d+$/.test(source)) return Number(source);
  const isoLike = source.includes("T") ? source : source.replace(" ", "T");
  const normalized = /[zZ]|[+\-]\d{2}:\d{2}$/.test(isoLike) ? isoLike : `${isoLike}Z`;
  const parsed = Date.parse(normalized);
  if (Number.isFinite(parsed)) return parsed;
  const fallback = Date.parse(source);
  return Number.isFinite(fallback) ? fallback : NaN;
}

const chinaDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const chinaHourFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  hourCycle: "h23",
});

export function chinaDateKey(timestamp = Date.now()) {
  const parts = chinaDateFormatter.formatToParts(new Date(timestamp));
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function chinaHour(timestamp = Date.now()) {
  const parts = chinaHourFormatter.formatToParts(new Date(timestamp));
  return Number(parts.find((part) => part.type === "hour")?.value || 0);
}

export function formatTime(timestamp = Date.now(), withSeconds = false) {
  const date = new Date(timestamp);
  const pad = (value) => String(value).padStart(2, "0");
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return withSeconds ? `${base}:${pad(date.getSeconds())}` : base;
}

export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return `${minutes}分${rest}秒`;
  return `${Math.floor(minutes / 60)}小时${minutes % 60}分`;
}

export function redact(input) {
  return String(input ?? "")
    .replace(/(Bearer\s+)\S+/gi, "$1[已隐藏]")
    .replace(/(access_token=)[^&\s"']+/gi, "$1[已隐藏]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[已隐藏]@")
    .replace(/("?(?:token|secret|webhook|password|privateKeyJwk)"?\s*[:=]\s*"?)[^",\s}]+/gi, "$1[已隐藏]")
    .replace(/[A-Za-z0-9_\-]{40,}(?:\.[A-Za-z0-9_\-]{20,}){2}/g, "[令牌已隐藏]");
}

export function errorMessage(error) {
  if (error instanceof Error) return redact(error.message || error.name);
  if (error && typeof error === "object") {
    const message = error.message || error.error || error.msg || error.reason;
    if (message) return redact(message);
  }
  return redact(error);
}

export async function readJson(file, fallback = null) {
  if (file?.readDocument) return file.readDocument(fallback);
  try {
    const text = await fs.readFile(file, "utf8");
    return JSON.parse(text);
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

export async function writeJsonAtomic(file, value, mode = 0o600) {
  if (file?.writeDocument) return file.writeDocument(value);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await fs.writeFile(temporary, text, { mode });
  await fs.chmod(temporary, mode);
  await fs.rename(temporary, file);
  await fs.chmod(file, mode);
}

export function isSecurityVerificationError(error) {
  return /安全验证|人机验证|验证码|captcha|security verification|human verification/i.test(String(error?.message || error));
}

export function isRateLimitError(error) {
  return error?.status === 429
    || /请求过于频繁|操作过于频繁|请稍后再试|请勿频繁|过于频繁|稍后再试|too.?many|rate.?limit/i.test(String(error?.message || ""));
}

export function unwrapData(payload, ...keys) {
  let current = payload;
  for (const key of keys) {
    if (current && typeof current === "object" && Object.hasOwn(current, key)) current = current[key];
    else if (current && typeof current === "object" && current.data && Object.hasOwn(current.data, key)) current = current.data[key];
    else return null;
  }
  return current;
}

export function findByKeys(object, keys, depth = 0) {
  if (!object || typeof object !== "object" || depth > 6) return undefined;
  for (const key of keys) {
    if (object[key] !== undefined && object[key] !== null) return object[key];
  }
  for (const value of Object.values(object)) {
    const hit = findByKeys(value, keys, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}
