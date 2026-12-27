// 账号密码登录 + 签名公钥注册（替代手工导出 token 的 bootstrap 流程）
// 流程与浏览器 Console 直调接口一致：
//   1) POST /auth/login/captcha  { username, password, clientSignals } -> captchaSession（captchaRequired:false 时无需人机验证）
//   2) POST /auth/login          { username, password, _captcha: { action:"login", session } } -> token / expiresAt
//   3) POST /auth/register-signing-key { publicKey } （Bearer 新 token） -> 生成并绑定服务器私钥
//
// 注意：站点会在 /auth/login/captcha 响应里 Set-Cookie: tf_device_id=...（HttpOnly），
// 并在 login 时校验同一个设备 Cookie，否则报「登录验证已失效，请重新登录」。所以这里自带
// 一个最小 cookie 罐：captcha 拿到的 Cookie 必须原样带给 login；遇到 CAPTCHA_SESSION_INVALID/USED
// 时像前端 gy() 一样换新 session 重试一次。
import crypto from "node:crypto";
import { requestUrl } from "./net-client.js";

const webcrypto = crypto.webcrypto || globalThis.crypto;

const BROWSER_HEADERS = {
  Accept: "application/json",
  "Content-Type": "application/json",
  "Accept-Language": "zh-CN,zh;q=0.9,zh-TW;q=0.8,zh-HK;q=0.7,en-US;q=0.6,en",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0",
  Origin: "https://www.duanwuqiufenmao.top",
  Referer: "https://www.duanwuqiufenmao.top/",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-site",
};

function cookiePairs(response) {
  let list = [];
  try {
    if (typeof response.headers.getSetCookie === "function") list = response.headers.getSetCookie();
  } catch {}
  if (!Array.isArray(list)) list = [];
  return list.map((item) => String(item).split(";")[0].trim()).filter((item) => item.includes("="));
}

function mergeCookies(jar, added) {
  const map = new Map();
  for (const part of String(jar || "").split(";").map((item) => item.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq > 0) map.set(part.slice(0, eq), part.slice(eq + 1));
  }
  for (const part of added || []) {
    const eq = part.indexOf("=");
    if (eq > 0) map.set(part.slice(0, eq), part.slice(eq + 1));
  }
  return [...map.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
}

function payloadError(payload, fallback) {
  if (payload && typeof payload === "object") {
    const message = String(payload.message || payload.error || payload.msg || "").trim();
    const code = String(payload.code || payload.errorCode || payload.data?.code || "").trim();
    return { message: message || fallback, code };
  }
  return { message: fallback, code: "" };
}

function makeLoginError(prefix, payload, status) {
  const info = payloadError(payload, `HTTP ${status}`);
  const error = new Error(`${prefix}: ${info.message}${info.code ? `（${info.code}）` : ""}`);
  error.code = info.code;
  error.status = status;
  return error;
}

async function postJson(url, body, extraHeaders = {}, cookie = "", network = {}) {
  const headers = { ...BROWSER_HEADERS, ...extraHeaders };
  if (cookie) headers.Cookie = cookie;
  const response = await requestUrl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    timeoutMs: 20000,
    proxy: network?.proxy || "",
    bindIp: network?.bindIp || "",
  });
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
  return { response, payload, cookies: cookiePairs(response) };
}

export async function passwordLogin(apiBase, username, password, network = {}) {
  const base = String(apiBase || "").replace(/\/+$/, "");
  const user = String(username || "").trim();
  if (!user || !password) throw new Error("账号和密码都不能为空");

  let cookie = "";
  const attempt = async () => {
    const c1 = await postJson(`${base}/auth/login/captcha`, {
      username: user,
      password,
      clientSignals: { pageAgeMs: 60000, inputEvents: 6, interactionEvents: 40, webdriver: false, headless: false, networkTampered: false },
    }, {}, cookie, network);
    cookie = mergeCookies(cookie, c1.cookies);
    const p1 = c1.payload;
    if (!c1.response.ok || !p1 || p1.success === false) {
      throw makeLoginError("获取登录验证会话失败", p1, c1.response.status);
    }
    const d1 = p1.data || p1;
    if (d1.captchaRequired) {
      throw new Error("站点要求人机验证（captchaRequired=true，服务器出口 IP 可能被风控）；请改用浏览器登录拿 token 的方式引导该账号一次");
    }
    const session = d1.captchaSession || d1.session;
    if (!session) throw new Error("登录验证会话缺失（captchaSession 为空）");

    const c2 = await postJson(`${base}/auth/login`, {
      username: user,
      password,
      _captcha: { action: "login", session },
    }, {}, cookie, network);
    cookie = mergeCookies(cookie, c2.cookies);
    const p2 = c2.payload;
    if (!c2.response.ok || !p2 || p2.success === false) {
      throw makeLoginError("账号密码登录失败", p2, c2.response.status);
    }
    const data = p2.data || p2;
    const token = String(data.token || "").trim().replace(/^Bearer\s+/i, "");
    if (token.length < 20) throw new Error("登录响应里没有可用 token");
    return {
      token,
      expiresAt: String(data.expiresAt || ""),
      user: data.user || null,
      securityVerification: data.securityVerification || null,
      cookie,
    };
  };

  try {
    return await attempt();
  } catch (error) {
    // 与前端 gy() 一致：验证会话失效/已用过 → 拿新会话重试一次
    const retryable = error && (
      ["CAPTCHA_SESSION_INVALID", "CAPTCHA_SESSION_USED"].includes(error.code)
      || /登录验证已失效|请重新登录|验证已失效|session.*(invalid|used)/i.test(String(error.message || ""))
    );
    if (!retryable) throw error;
    return attempt();
  }
}

export async function registerSigningKey(apiBase, token, cookie = "", network = {}) {
  const base = String(apiBase || "").replace(/\/+$/, "");
  const keyPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicKeyJwk = await webcrypto.subtle.exportKey("jwk", keyPair.publicKey);
  const privateKeyJwk = await webcrypto.subtle.exportKey("jwk", keyPair.privateKey);
  const { response, payload } = await postJson(
    `${base}/auth/register-signing-key`,
    { publicKey: publicKeyJwk },
    { Authorization: `Bearer ${token}` },
    cookie,
    network,
  );
  if (!response.ok || (payload && typeof payload === "object" && payload.success === false)) {
    const message = String(payload?.message || payload?.error || "").trim();
    const code = String(payload?.code || "").trim();
    if (response.status === 409 || /已注册|不允许覆盖|already registered/i.test(message)) {
      throw new Error(`登录拿到的会话已绑定签名公钥（HTTP 409）: ${message}`.trim());
    }
    throw new Error(`注册签名公钥失败: HTTP ${response.status} ${message}${code ? `（${code}）` : ""}`.trim());
  }
  return { publicKeyJwk, privateKeyJwk };
}

// A panel slot owns the scheduler and today's progress. Never rebind it to another role.
export function checkGameAccount(accounts, slot, username, gameUserId) {
  const name = String(username || "").trim();
  if (slot?.username && name !== slot.username.trim()) throw Error("续登不能更换游戏账号，请另行添加账号");
  if (slot?.gameUserId != null && String(slot.gameUserId) !== String(gameUserId ?? "")) {
    throw Error("续登返回的游戏角色与原角色不一致，未更新登录状态");
  }
  const duplicate = accounts.some(a => a !== slot && (
    (name && a.username?.trim().toLowerCase() === name.toLowerCase()) ||
    (gameUserId != null && String(a.gameUserId ?? "") === String(gameUserId))
  ));
  if (duplicate) throw Error("该游戏账号已添加过，请在原账号上续登");
}

export function loginRole(login) {
  const user = login.user;
  return user?.id ?? user?.userId ?? user?.uid;
}

/** 一步完成：账号密码登录 + 生成并注册签名密钥 */
export async function loginAndBind(apiBase, username, password, network = {}, validate) {
  const login = await passwordLogin(apiBase, username, password, network);
  const gameUserId = loginRole(login);
  validate?.(gameUserId);
  const keys = await registerSigningKey(apiBase, login.token, login.cookie || "", network);
  return {
    gameUserId,
    token: login.token,
    expiresAt: login.expiresAt,
    username: String(username || "").trim(),
    password,
    ...keys,
  };
}
