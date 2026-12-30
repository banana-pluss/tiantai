// 每个账号独立的网络出口：直连 / 绑定本机 IP / HTTP(S) 代理（CONNECT）/ SOCKS5。
// 只用 Node 内置模块（不引入第三方依赖），供 ApiClient、账号登录、bootstrap 共用。
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_PROXY_HEADER_BYTES = 65536;

function timeoutError(message) {
  const error = new Error(message);
  error.code = "ETIMEDOUT";
  return error;
}

export function parseProxy(proxy) {
  const raw = String(proxy || "").trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("代理地址格式不正确，示例：socks5://user:pass@host:1080 或 http://host:8080");
  }
  const protocol = url.protocol.replace(":", "").toLowerCase();
  let type = "";
  if (protocol === "http") type = "http";
  else if (protocol === "https") type = "https";
  else if (["socks5", "socks5h", "socks"].includes(protocol)) type = "socks5";
  else throw new Error(`不支持的代理协议: ${protocol || "(空)"}（支持 http / https / socks5）`);
  if (!url.hostname) throw new Error("代理地址缺少主机名");
  const defaultPort = type === "socks5" ? 1080 : (type === "https" ? 443 : 80);
  const port = Number(url.port) || defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("代理端口不合法");
  return {
    type,
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port,
    username: decodeURIComponent(url.username || ""),
    password: decodeURIComponent(url.password || ""),
  };
}

export function normalizeNetwork(input = {}) {
  const proxy = String(input?.proxy ?? "").trim();
  const bindIp = String(input?.bindIp ?? "").trim();
  if (proxy) parseProxy(proxy);
  if (bindIp && net.isIP(bindIp) === 0) throw new Error(`bindIp 不是合法的 IPv4/IPv6 地址: ${bindIp}`);
  return { proxy, bindIp };
}

/** 不含凭据的安全描述（日志/页面提示用） */
export function describeNetwork(input = {}) {
  const { proxy, bindIp } = normalizeNetwork(input);
  const parts = [];
  if (proxy) {
    const parsed = parseProxy(proxy);
    parts.push(`${parsed.type}://${parsed.host}:${parsed.port}${parsed.username ? "（带认证）" : ""}`);
  }
  if (bindIp) parts.push(`绑定源 IP ${bindIp}`);
  return parts.length ? parts.join(" + ") : "直连（服务器默认出口）";
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function ipv6ToBuffer(address) {
  const clean = String(address).toLowerCase();
  let groups;
  if (clean.includes("::")) {
    const [head, tail] = clean.split("::");
    const headParts = head ? head.split(":") : [];
    const tailParts = tail ? tail.split(":") : [];
    const missing = Math.max(0, 8 - headParts.length - tailParts.length);
    groups = [...headParts, ...Array(missing).fill("0"), ...tailParts];
  } else {
    groups = clean.split(":");
  }
  const buffer = Buffer.alloc(16);
  for (let index = 0; index < 8; index += 1) {
    buffer.writeUInt16BE(Number.parseInt(groups[index] || "0", 16) & 0xffff, index * 2);
  }
  return buffer;
}

function connectTcp(host, port, { localAddress, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, localAddress: localAddress || undefined });
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(timeoutError(`连接 ${host}:${port} 超时`));
    }, timeoutMs);
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

function awaitTls(tlsSocket, timeoutMs, label = "TLS") {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      tlsSocket.removeListener("secureConnect", onSecure);
      tlsSocket.removeListener("error", onError);
    };
    const onSecure = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tlsSocket);
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      reject(timeoutError(`${label} 握手超时`));
    }, timeoutMs);
    tlsSocket.once("secureConnect", onSecure);
    tlsSocket.once("error", onError);
  });
}

function tlsOptions(targetHost, ca, servername) {
  const options = { rejectUnauthorized: true };
  const serverName = servername !== undefined ? servername : (net.isIP(targetHost) ? undefined : targetHost);
  if (serverName) options.servername = serverName;
  if (ca) options.ca = ca;
  return options;
}

function connectTlsDirect(host, port, { bindIp, timeoutMs, servername, ca }) {
  const socket = tls.connect({
    host,
    port,
    localAddress: bindIp || undefined,
    ...tlsOptions(host, ca, servername),
  });
  return awaitTls(socket, timeoutMs, `TLS ${host}`);
}

function wrapTls(rawSocket, host, { timeoutMs, servername, ca }) {
  const socket = tls.connect({
    socket: rawSocket,
    // For IP targets there is no SNI. Verify the certificate against the
    // requested host instead of the TLS wrapper's default ("localhost").
    host,
    ...tlsOptions(host, ca, servername),
  });
  return awaitTls(socket, timeoutMs, `TLS ${host}`);
}

function createSocketReader(socket) {
  let pending = Buffer.alloc(0);

  function readAvailable(timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeListener("readable", onReadable);
        socket.removeListener("end", onEnd);
        socket.removeListener("close", onClose);
        socket.removeListener("error", onError);
      };
      const onReadable = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(socket.read() || Buffer.alloc(0));
      };
      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("代理连接已关闭"));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("代理连接已关闭"));
      };
      const onError = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(timeoutError("等待代理响应超时"));
      }, timeoutMs);
      socket.once("readable", onReadable);
      socket.once("end", onEnd);
      socket.once("close", onClose);
      socket.once("error", onError);
    });
  }

  return {
    async readExactly(count, timeoutMs) {
      if (count <= 0) return Buffer.alloc(0);
      while (pending.length < count) {
        const chunk = await readAvailable(timeoutMs);
        if (chunk.length) pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      }
      const out = pending.subarray(0, count);
      pending = pending.subarray(count);
      return out;
    },
    async readUntil(marker, timeoutMs) {
      const markerBuffer = Buffer.isBuffer(marker) ? marker : Buffer.from(marker);
      for (;;) {
        const index = pending.indexOf(markerBuffer);
        if (index >= 0) {
          const end = index + markerBuffer.length;
          const out = pending.subarray(0, end);
          pending = pending.subarray(end);
          return out;
        }
        if (pending.length > MAX_PROXY_HEADER_BYTES) throw new Error("代理响应头过大");
        const chunk = await readAvailable(timeoutMs);
        if (chunk.length) pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      }
    },
    takeLeftover() {
      const rest = pending;
      pending = Buffer.alloc(0);
      return rest;
    },
  };
}

function proxyAuthHeader(proxy) {
  if (!proxy.username && !proxy.password) return null;
  return `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`, "utf8").toString("base64")}`;
}

async function connectViaHttpProxy(proxy, targetHost, targetPort, { bindIp, timeoutMs, ca, proxyServername }) {
  let socket;
  if (proxy.type === "https") {
    socket = await connectTlsDirect(proxy.host, proxy.port, {
      bindIp,
      timeoutMs,
      servername: proxyServername,
      ca,
    });
  } else {
    socket = await connectTcp(proxy.host, proxy.port, { localAddress: bindIp, timeoutMs });
  }
  const hostHeader = net.isIPv6(targetHost) ? `[${targetHost}]` : targetHost;
  const lines = [
    `CONNECT ${hostHeader}:${targetPort} HTTP/1.1`,
    `Host: ${hostHeader}:${targetPort}`,
    "Proxy-Connection: keep-alive",
  ];
  const auth = proxyAuthHeader(proxy);
  if (auth) lines.push(`Proxy-Authorization: ${auth}`);
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  const reader = createSocketReader(socket);
  let head;
  try {
    head = await reader.readUntil("\r\n\r\n", timeoutMs);
  } catch (error) {
    socket.destroy();
    throw error;
  }
  const statusLine = head.toString("latin1").split("\r\n")[0];
  const match = statusLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
  const statusCode = match ? Number(match[1]) : 0;
  if (statusCode < 200 || statusCode >= 300) {
    socket.destroy();
    throw new Error(`HTTP 代理 CONNECT 失败: ${statusLine.slice(0, 120) || "无响应"}`);
  }
  const leftover = reader.takeLeftover();
  if (leftover.length) socket.unshift(leftover);
  return socket;
}

async function connectViaSocks5(proxy, targetHost, targetPort, { bindIp, timeoutMs }) {
  const socket = await connectTcp(proxy.host, proxy.port, { localAddress: bindIp, timeoutMs });
  const reader = createSocketReader(socket);
  try {
    const methods = proxy.username ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
    const greeting = await reader.readExactly(2, timeoutMs);
    if (greeting[0] !== 0x05) throw new Error("SOCKS5 响应版本异常");
    const method = greeting[1];
    if (method === 0x02) {
      if (!proxy.username) throw new Error("SOCKS5 代理要求账号密码认证");
      const user = Buffer.from(proxy.username, "utf8");
      const pass = Buffer.from(proxy.password, "utf8");
      if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5 代理账号或密码过长");
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const authReply = await reader.readExactly(2, timeoutMs);
      if (authReply[1] !== 0x00) throw new Error("SOCKS5 账号密码认证失败");
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 代理不支持可用的认证方式（0x${method.toString(16)}）`);
    }
    let address;
    if (net.isIPv4(targetHost)) {
      address = Buffer.from([0x01, ...targetHost.split(".").map(Number)]);
    } else if (net.isIPv6(targetHost)) {
      address = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(targetHost)]);
    } else {
      const hostBuffer = Buffer.from(targetHost, "utf8");
      if (hostBuffer.length > 255) throw new Error("目标主机名过长");
      address = Buffer.concat([Buffer.from([0x03, hostBuffer.length]), hostBuffer]);
    }
    const portBuffer = Buffer.alloc(2);
    portBuffer.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBuffer]));
    const replyHead = await reader.readExactly(4, timeoutMs);
    if (replyHead[0] !== 0x05) throw new Error("SOCKS5 响应格式异常");
    if (replyHead[1] !== 0x00) throw new Error(`SOCKS5 连接目标失败（code ${replyHead[1]}）`);
    let skip = 0;
    if (replyHead[3] === 0x01) skip = 4 + 2;
    else if (replyHead[3] === 0x04) skip = 16 + 2;
    else if (replyHead[3] === 0x03) {
      const length = (await reader.readExactly(1, timeoutMs))[0];
      skip = length + 2;
    } else throw new Error("SOCKS5 地址类型异常");
    await reader.readExactly(skip, timeoutMs);
    const leftover = reader.takeLeftover();
    if (leftover.length) socket.unshift(leftover);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function openTunnel(proxy, targetHost, targetPort, options) {
  if (!proxy) return null;
  if (proxy.type === "socks5") return connectViaSocks5(proxy, targetHost, targetPort, options);
  return connectViaHttpProxy(proxy, targetHost, targetPort, options);
}

async function connectTlsTarget(host, port, { proxy, bindIp, timeoutMs, servername, ca, proxyServername }) {
  if (!proxy) return connectTlsDirect(host, port, { bindIp, timeoutMs, servername, ca });
  const tunnel = await openTunnel(proxy, host, port, { bindIp, timeoutMs, ca, proxyServername });
  return wrapTls(tunnel, host, { timeoutMs, servername, ca });
}

export function lobbyAgent(network) {
  const {proxy,bindIp}=normalizeNetwork(network);
  return new EgressHttpsAgent({proxy:parseProxy(proxy),bindIp,timeoutMs:12000});
}

class EgressHttpsAgent extends https.Agent {
  constructor(egress, reuse = false) {
    super(reuse ? {keepAlive:true, maxFreeSockets:1, timeout:5000} : {keepAlive:false});
    this.egress = egress;
  }
  createConnection(options, callback) {
    const host = options.host || options.hostname;
    const servername = options.servername || (net.isIP(host) ? undefined : host);
    connectTlsTarget(host, Number(options.port) || 443, { ...this.egress, servername })
      .then((socket) => {
        // A failed preflight may close the pool before its peer finishes TLS.
        if (this.tradeClosed) {
          socket.destroy();
          return callback(new Error("交易连接已关闭"));
        }
        callback(null, socket);
      }, (error) => callback(error));
  }
}

// Each side of a single trade owns a separate pool. Bind it on first use
// and never lend a warmed connection to the global read cache or other jobs.
const tradeAgents = new WeakMap();
export function createTradePool() {
  const pool = {
    close() {
      const agent = tradeAgents.get(pool)?.agent;
      tradeAgents.delete(pool);
      if (agent) {
        agent.tradeClosed = true;
        agent.destroy();
      }
    },
  };
  tradeAgents.set(pool, {});
  return pool;
}

function tradeAgent(url, egress, options, headers) {
  const state = tradeAgents.get(options.tradePool);
  if (!state) throw new Error("交易连接已关闭");
  const header = name => {
    const keys = Object.keys(headers).filter(key => key.toLowerCase() === name);
    if (keys.length > 1) throw new Error("交易请求头重复");
    return keys.length ? headers[keys[0]] : undefined;
  };
  if (!options.tradeAccount || header("host") !== url.host) throw new Error("交易账号或目标地址异常");
  const route = [options.tradeAccount, header("authorization"), url.origin,
    options.proxy, egress.bindIp, egress.ca, egress.proxyServername];
  if (!state.agent) {
    state.route = route;
    state.agent = new EgressHttpsAgent(egress, true);
  } else if (route.some((value, index) => value !== state.route[index])) {
    throw new Error("交易账号、目标或网络出口已变化，请重新检查");
  }
  // New sockets use this request's connect timeout if the peer closed an idle one.
  state.agent.egress.timeoutMs = egress.timeoutMs;
  return state.agent;
}

// Outside a trade, only explicitly opted-in HTTPS reads reuse a socket. Keep direct egress,
// account, origin and timeout isolated. Custom trust and tunnels stay one-shot.
const readAgents = new Map();
function httpsReadAgent(url, egress, account) {
  if (!account || egress.proxy || egress.ca) return new EgressHttpsAgent(egress);
  const key = JSON.stringify([account,url.origin,egress.bindIp,egress.timeoutMs]);
  const cached = readAgents.get(key);
  if (cached) {
    cached.expiry.refresh();
    return cached.agent;
  }
  if (readAgents.size >= 64) return new EgressHttpsAgent(egress);
  const agent = new EgressHttpsAgent(egress,true);
  // Drop the reference without interrupting any in-flight response.
  const expiry = setTimeout(()=>readAgents.delete(key),10000).unref();
  readAgents.set(key,{agent,expiry});
  return agent;
}

class EgressSocksHttpAgent extends http.Agent {
  constructor(egress) {
    super({ keepAlive: false });
    this.egress = egress;
  }
  createConnection(options, callback) {
    const host = options.host || options.hostname;
    openTunnel(this.egress.proxy, host, Number(options.port) || 80, this.egress)
      .then((socket) => callback(null, socket), (error) => callback(error));
  }
}

function buildResponse(res, buffer) {
  const raw = res.headers || {};
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    headers: {
      get(name) {
        const value = raw[String(name).toLowerCase()];
        if (Array.isArray(value)) return value.join(", ");
        return value === undefined ? null : String(value);
      },
      getSetCookie() {
        const value = raw["set-cookie"];
        if (!value) return [];
        return Array.isArray(value) ? value : [value];
      },
    },
    buffer,
    text: async () => buffer.toString("utf8"),
    json: async () => JSON.parse(buffer.toString("utf8")),
  };
}

/**
 * 发一个 HTTP(S) 请求，行为对齐之前用到的 fetch 子集：返回 { ok, status, headers.get/getSetCookie, text(), buffer }。
 * options: { method, headers, body, timeoutMs, proxy, bindIp, ca, proxyCa }
 */
export async function requestUrl(urlInput, options = {}) {
  const url = urlInput instanceof URL ? urlInput : new URL(String(urlInput));
  if (options.tradePool && url.protocol !== "https:") throw new Error("交易连接需要 HTTPS 地址");
  const method = String(options.method || "GET").toUpperCase();
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const proxy = parseProxy(options.proxy);
  const bindIp = String(options.bindIp || "").trim();
  if (bindIp && net.isIP(bindIp) === 0) throw new Error(`bindIp 不是合法的 IPv4/IPv6 地址: ${bindIp}`);

  const headers = {};
  for (const [key, value] of Object.entries(options.headers || {})) {
    if (value !== undefined && value !== null) headers[key] = String(value);
  }
  if (!hasHeader(headers, "host")) headers.Host = url.host;
  let body = null;
  if (options.body !== undefined && options.body !== null) {
    body = Buffer.isBuffer(options.body) ? options.body : Buffer.from(String(options.body), "utf8");
    if (!hasHeader(headers, "content-length")) headers["Content-Length"] = String(body.length);
  }

  const egress = {
    proxy,
    bindIp,
    timeoutMs,
    ca: options.ca || null,
    proxyServername: options.proxyServername || undefined,
  };

  return await new Promise((resolve, reject) => {
    const onResponse = (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve(buildResponse(res, Buffer.concat(chunks))));
      res.on("error", (error) => reject(error));
    };
    let request;
    try {
      if (url.protocol === "https:") {
        const agent = options.tradePool ? tradeAgent(url,egress,options,headers)
          : httpsReadAgent(url,egress,method === "GET" && options.readPool);
        request = https.request(url, { method, headers, agent, timeout: timeoutMs }, onResponse);
      } else if (url.protocol === "http:") {
        if (proxy && proxy.type === "http") {
          const auth = proxyAuthHeader(proxy);
          request = http.request({
            host: proxy.host,
            port: proxy.port,
            method,
            path: url.href,
            headers: { ...headers, Host: url.host, ...(auth ? { "Proxy-Authorization": auth } : {}) },
            localAddress: bindIp || undefined,
            timeout: timeoutMs,
          }, onResponse);
        } else if (proxy && proxy.type === "https") {
          const auth = proxyAuthHeader(proxy);
          request = https.request({
            host: proxy.host,
            port: proxy.port,
            method,
            path: url.href,
            headers: { ...headers, Host: url.host, ...(auth ? { "Proxy-Authorization": auth } : {}) },
            localAddress: bindIp || undefined,
            timeout: timeoutMs,
            ca: egress.ca || undefined,
            servername: net.isIP(proxy.host) ? undefined : proxy.host,
          }, onResponse);
        } else if (proxy && proxy.type === "socks5") {
          const agent = new EgressSocksHttpAgent(egress);
          request = http.request(url, { method, headers, agent, timeout: timeoutMs }, onResponse);
        } else {
          request = http.request(url, { method, headers, localAddress: bindIp || undefined, timeout: timeoutMs }, onResponse);
        }
      } else {
        throw new Error(`不支持的 URL 协议: ${url.protocol}`);
      }
      request.on("timeout", () => request.destroy(timeoutError(`请求超时: ${method} ${url.host}${url.pathname}`)));
      request.on("error", (error) => reject(error));
      if (body) request.write(body);
      request.end();
    } catch (error) {
      reject(error);
    }
  });
}

/** 通过给定出口访问 IP 回显服务，返回出口 IP（默认服务 ip.3322.net，服务器实测可访问） */
export async function probeEgress(networkInput = {}, { url = "https://ip.3322.net/", timeoutMs = 15000 } = {}) {
  const network = normalizeNetwork(networkInput || {});
  const response = await requestUrl(url, {
    method: "GET",
    headers: { Accept: "application/json, text/plain, */*" },
    timeoutMs,
    proxy: network.proxy,
    bindIp: network.bindIp,
  });
  const text = await response.text();
  let ip = "";
  try {
    const parsed = JSON.parse(text);
    ip = String(parsed?.ip || parsed?.origin || parsed?.address || parsed?.query || "").split(",")[0].trim();
  } catch {}
  if (!ip) {
    const match = text.match(/(?:\d{1,3}\.){3}\d{1,3}/);
    if (match) ip = match[0];
  }
  return {
    ok: response.ok,
    status: response.status,
    ip,
    text: text.slice(0, 200),
    egress: describeNetwork(network),
  };
}

export const __test = { connectTcp, connectViaSocks5, connectViaHttpProxy, connectTlsDirect, wrapTls };
