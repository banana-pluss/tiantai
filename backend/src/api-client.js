import { buildCanonicalParams, buildSignText, serializeParams } from "./signer.js";
import { ApiError } from "./errors.js";
import { chinaDateKey, parseTime, sleep, errorMessage, isRateLimitError } from "./utils.js";
import { normalizeNetwork, requestUrl } from "./net-client.js";

function buildQuery(params) {
  return Object.keys(params || {})
    .sort()
    .map((key) => {
      const value = params[key];
      if (value === null || value === undefined) return null;
      const normalized = typeof value === "object" ? JSON.stringify(value) : String(value);
      return `${encodeURIComponent(key)}=${encodeURIComponent(normalized)}`;
    })
    .filter(Boolean)
    .join("&");
}

export class ApiClient {
  constructor({ apiBase, signer, store, logger, network = {} }) {
    this.apiBase = String(apiBase || "https://api.duanwuqiufenmao.top/api").replace(/\/+$/, "");
    this.signer = signer;
    this.store = store;
    this.logger = logger;
    this.network = normalizeNetwork(network);
  }

  setNetwork(network = {}) {
    this.network = normalizeNetwork(network);
  }

  buildUrl(path, params = {}) {
    const normalizedPath = String(path).startsWith("/") ? String(path) : `/${path}`;
    const query = buildQuery(params);
    return new URL(`${this.apiBase}${normalizedPath}${query ? `?${query}` : ""}`);
  }

  nowMs() {
    return Date.now() + Number(this.store.get("territory").clockOffsetMs || 0);
  }

  getMetrics() {
    const day=chinaDateKey();
    if (this.metrics?.day!==day) this.metrics={day,requests:0,failed:0,limited:0,lastLimit:0,lastIssue:"",issueAt:0};
    return this.metrics;
  }

  observeServerNow(payload) {
    const serverNow = parseTime(payload?.data?.serverNow ?? payload?.serverNow);
    if (!Number.isFinite(serverNow) || serverNow <= 0) return;
    const offset = serverNow - Date.now();
    if (Math.abs(offset) > 10 * 60_000) return;
    this.store.get("territory").clockOffsetMs = offset;
  }

  async request(method, path, options = {}) {
    // Keep this request on the route whose budget was charged, even if
    // the user changes their default exit while signing the request.
    const network = this.network;
    const {
      params = {},
      body = null,
      timeoutMs = 20000,
      retries: requestedRetries = 0,
      retryDelayMs = 1500,
      headers: extraHeaders = {},
      timestamp = this.nowMs(),
      prebuiltHeaders = null,
      label = "",
    } = options;
    const normalizedMethod = String(method).toUpperCase();
    const readOnly = normalizedMethod === "GET" || normalizedMethod === "HEAD";
    // A broken connection can lose an acknowledgement after the trade was accepted.
    const retries = options.tradePool && !readOnly ? 0 : requestedRetries;
    const effectiveBody = readOnly ? null : body;
    const url = this.buildUrl(path, params);
    const headers = prebuiltHeaders
      ? { ...prebuiltHeaders }
      : await this.signer.signHeaders(normalizedMethod, url, effectiveBody, timestamp);
    const finalHeaders = {
      Accept: "application/json",
      ...headers,
      ...extraHeaders,
    };
    if (effectiveBody !== null && effectiveBody !== undefined) finalHeaders["Content-Type"] = "application/json";

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (options.tradePool && this.network !== network) throw new ApiError("交易出口已变化，请重新检查");
      const startedAt = Date.now();
      const stats = this.getMetrics();
      stats.requests++;
      try {
        if (options.tradePool) options.onTradeSend?.();
        const response = await requestUrl(url, {
          method: normalizedMethod,
          headers: finalHeaders,
          body: effectiveBody === null || effectiveBody === undefined ? undefined : JSON.stringify(effectiveBody),
          timeoutMs,
          readPool: options.readPool,
          tradePool: options.tradePool,
          tradeAccount: options.tradePool ? this : undefined,
          proxy: network.proxy,
          bindIp: network.bindIp,
        });
        const text = await response.text();
        let payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
        this.observeServerNow(payload);
        const businessMessage = payload && typeof payload === "object"
          ? (payload.message || payload.error || payload.msg)
          : "";
        if (!response.ok || (payload && typeof payload === "object" && payload.success === false)) {
          throw new ApiError(businessMessage || `HTTP ${response.status}`, {
            status: response.status,
            retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
            payload,
          });
        }
        if (!readOnly) {
          this.logger.debug("api", `${label || path} 成功 · 写请求 ${normalizedMethod} ${path} · HTTP ${response.status} · ${Date.now() - startedAt}ms`);
        }
        if (stats.issueAt<=startedAt) stats.lastIssue="";
        return payload;
      } catch (error) {
        lastError = error instanceof ApiError
          ? error
          : new ApiError(`网络请求失败: ${errorMessage(error)}`, { status: 0 });
        stats.failed++;
        if (isRateLimitError(lastError)) {
          stats.limited++;
          stats.lastLimit=Date.now();
        } else if (lastError.status===401 || lastError.status===403 || !lastError.status || lastError.status>=500) {
          stats.lastIssue=lastError.status===401?"登录失效":lastError.status===403?"访问受限":"网络异常";
          stats.issueAt=Date.now();
        }
        const retryable = !prebuiltHeaders && attempt < retries
          && (lastError.status === 0 || lastError.status >= 500)
          && !isRateLimitError(lastError);
        if (!retryable) {
          const statusPart = lastError.status ? `HTTP ${lastError.status} · ` : "";
          this.logger.warn("api", `${label || path} 失败: ${lastError.message}（${normalizedMethod} ${path} · ${statusPart}${Date.now() - startedAt}ms）`);
          throw lastError;
        }
        const delay = retryDelayMs * (2 ** attempt);
        this.logger.warn("api", `${label || path} 第 ${attempt + 1} 次失败，${delay}ms 后重试: ${lastError.message}`);
        await sleep(delay);
      }
    }
    throw lastError;
  }

  get(path, params = {}, options = {}) {
    return this.request("GET", path, { ...options, params, body: null });
  }

  post(path, body = {}, options = {}) {
    return this.request("POST", path, { ...options, body: body || {}, retries: options.retries ?? 0 });
  }

  async syncServerClock(roundId, samples = 3) {
    if (!roundId) return null;
    let best = null;
    for (let index = 0; index < samples; index += 1) {
      const before = Date.now();
      const payload = await this.get(`/qpet/territory/round/${encodeURIComponent(roundId)}`, {}, {
        retries: 1,
        label: "校时",
      });
      const after = Date.now();
      const rtt = after - before;
      const serverNow = parseTime(payload?.data?.serverNow ?? payload?.serverNow);
      if (Number.isFinite(serverNow) && (!best || rtt < best.rtt)) {
        best = { rtt, offset: serverNow - (before + rtt / 2), payload };
      }
      if (index < samples - 1) await sleep(1100);
    }
    if (!best) return null;
    this.store.get("territory").clockOffsetMs = best.offset;
    return best;
  }

  canonicalFor(method, path, params = {}, body = null, timestamp = this.nowMs()) {
    const url = this.buildUrl(path, params);
    return {
      url,
      signText: buildSignText(method, url, body, timestamp, "nonce"),
      params: buildCanonicalParams(url, body),
      serialized: serializeParams(buildCanonicalParams(url, body)),
    };
  }
}

function parseRetryAfter(value) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 0;
}
