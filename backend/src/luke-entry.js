import { Signer } from "./signer.js";
import { requestUrl } from "./net-client.js";
import { passwordLogin, registerSigningKey } from "./account-login.js";

function count(n) {
  if (typeof n !== "number" && (typeof n !== "string" || !/^\d+$/.test(n))) return null;
  return Number.isSafeInteger(+n) && +n >= 0 ? +n : null;
}

function limits(progress, period) {
  if (progress?.entryLimitsDisabled === true) return { unlimited:true };
  const limit = count(progress?.[period + "Limit"]);
  const used = count(progress?.[period + "Used"]);
  if (limit === null || used === null) return null;
  return { limit, remaining:Math.max(0,limit-used) };
}

export function parseEntry(payload) {
  const data = payload?.data ?? payload;
  const luke = data?.lukeEntry;
  const daily = limits(luke,"daily"), weekly = limits(luke,"weekly");
  const level = count(data?.level);
  let reason = "";
  if (!luke) reason = "官网未返回光暗资格";
  else if (level && level < 95) reason = "等级不足 95";
  else if (luke.isOpen === false) reason = "今日未开放";
  else if (daily?.remaining === 0) reason = "今日次数已用尽";
  else if (weekly?.remaining === 0) reason = "本周次数已用尽";
  else if (!daily || !weekly || luke.isOpen !== true) reason = "官网资格未确认";
  return {
    daily, weekly, level, reason,
    antuenDaily:limits(data,"daily"), antuenWeekly:limits(data,"weekly"),
    antuenClosed:data?.temporarilyClosed === true
  };
}

// Old raid accounts have a lobby token only. Upgrade that session once, keeping
// credentials in the existing private account store, never in the public view.
export async function readEntry(options) {
  return parseEntry(await readGameStatus(options,"raid"));
}

export async function readGameStatus({apiBase, member, network, now, persist, inUse, readPool}, game) {
  const path = game === "dungeon" ? "/qpet/dungeon/status" : game === "furnace" ? "/qpet/furnace/shop" : "/qpet/raid/bean-status";
  const url = new URL(apiBase.replace(/\/+$/, "") + path);
  let auth = member;
  async function renew() {
    if (inUse()) throw Error("参战中，暂不重新登录");
    const login = await passwordLogin(apiBase,member.username,member.password,network);
    const id = login.user?.id ?? login.user?.userId ?? login.user?.uid;
    if (String(id) !== String(member.userId)) throw Error("续登后角色不一致");
    const keys = await registerSigningKey(apiBase,login.token,login.cookie,network);
    const patch = { token:login.token, expiresAt:login.expiresAt, privateKeyJwk:keys.privateKeyJwk };
    await persist(patch);
    auth = { ...member,...patch };
  }
  const expires = Date.parse(auth.expiresAt || "");
  let renewed = false;
  if (!auth.token || (!inUse() && Number.isFinite(expires) && expires-now() < 1800000)) {
    await renew();
    renewed = true;
  } else if (!auth.privateKeyJwk) {
    if (inUse()) throw Error("本场结束后请刷新资格");
    try {
      const {privateKeyJwk} = await registerSigningKey(apiBase,auth.token,"",network);
      await persist({privateKeyJwk});
      auth = {...auth,privateKeyJwk};
    } catch (e) {
      if (!/HTTP (401|409)/.test(e.message)) throw e;
      await renew();
      renewed = true;
    }
  }
  async function query() {
    const headers = await new Signer(auth).signHeaders("GET",url,null);
    const response = await requestUrl(url,{
      method:"GET", headers:{...headers,Accept:"application/json"}, timeoutMs:10000,
      proxy:network.proxy, bindIp:network.bindIp, readPool
    });
    const text = await response.text();
    if (response.status === 401 && !renewed && !inUse()) {
      renewed = true;
      await renew();
      return query();
    }
    if (!response.ok) throw Error("官网查询失败 HTTP " + response.status);
    let payload;
    try { payload = JSON.parse(text); } catch { throw Error("官网返回内容无法解析"); }
    if (payload?.success === false) throw Error("官网未确认攻坚资格，请检查登录状态");
    return payload;
  }
  return query();
}
