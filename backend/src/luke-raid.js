import crypto from "node:crypto";
import { io } from "./luke-socket-client.js";
import { passwordLogin } from "./account-login.js";
import { errorMessage, readJson, writeJsonAtomic } from "./utils.js";

import { raidSession } from "./luke-session.js";

const MAX_MEMBERS = 12;
const VALID_TEAMS = new Set(["light", "dark"]);
const OPEN_DAYS = new Set([0, 2, 4]); // 北京时间：周日、周二、周四

function dateParts(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(now));
  const get = (name) => parts.find((part) => part.type === name)?.value || "";
  const weekday = ({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })[get("weekday")];
  return { weekday, date: `${get("year")}-${get("month")}-${get("day")}` };
}
function weekKey(now = Date.now()) {
  const { weekday, date } = dateParts(now);
  const mondayOffset = (weekday + 6) % 7;
  const [year, month, day] = date.split("-").map(Number);
  const monday = new Date(Date.UTC(year, month - 1, day - mondayOffset));
  return monday.toISOString().slice(0, 10);
}

function id() { return crypto.randomBytes(9).toString("base64url"); }
function ownState(root, userId) {
  const key = String(userId || "");
  const old = root.users?.[key];
  return old && typeof old === "object" ? old : { members: [], teamSizes: { light: 4, dark: 4 }, run: null, history: [], attempts: [] };
}
function publicMember(member) {
  return {
    id: member.id, username: member.username, displayName: member.displayName || member.username,
    userId: member.userId, team: VALID_TEAMS.has(member.team) ? member.team : "",
    captain: member.captain === true, level: Number(member.level) || 0,
    connected: member.connected === true, status: String(member.status || "未连接").slice(0, 80),
  };
}
function cleanText(value, fallback = "操作失败") {
  return String(value || fallback).replace(/[\r\n\t]+/g, " ").slice(0, 240);
}
function runError(message, stage = "攻坚") {
  return { message: cleanText(message), stage, at: Date.now() };
}

export function lukeRaidService({ users, storage = null, dataFile, apiBase, networkForOwner, logger, now = Date.now, socketFactory = io }) {
  const doc = storage?.globalDoc("lukeRaid") || null;
  let root = { users: {} };
  let updateQueue = Promise.resolve();
  let stopped = false;
  const active = new Map();
  const accountLocks = new Map();
  const changing = new Set();
  const save = async next => {
    if (doc) await doc.writeDocument(next);
    else await writeJsonAtomic(dataFile,next,0o600);
    root = next;
  };
  const updateUser = (userId, mutate) => {
    const task = updateQueue.catch(() => {}).then(async () => {
      if (users?.findById && !users.findById(userId)) throw Error("面板用户已移除");
      const next = { ...root, users: { ...(root.users || {}) } };
      const current = JSON.parse(JSON.stringify(ownState(next, userId)));
      next.users[String(userId)] = current;
      mutate(current);
      await save(next);
      return current;
    });
    updateQueue = task.then(() => undefined, () => undefined);
    return task;
  };
  const log = (userId, message, level = "info") => {
    const text = cleanText(message);
    updateUser(userId, (state) => {
      state.history = [{ at: now(), message: text, level }, ...(state.history || [])].slice(0, 80);

    }).catch((error) => logger?.error("lukeRaid", `保存日志失败: ${errorMessage(error)}`));
    logger?.[level === "error" ? "error" : level === "warn" ? "warn" : "info"]("lukeRaid", text);
  };
  function userView(user) {
    const state = ownState(root, user?.id);
    const run = state.run || null;
    return {
      members: (state.members || []).map(m => ({ ...publicMember(m), quota:quota(m) })),
      teamSizes: { light: Number(state.teamSizes?.light) || 0, dark: Number(state.teamSizes?.dark) || 0 },
      running: !!run && !["complete", "failed", "stopped"].includes(run.phase),
      canResume: !!active.get(run?.id)?.canSync,
      canRelease: run?.startSent === false,
      run: run ? {
        id: run.id, phase: run.phase, message: run.message || "", roomId: run.roomId || "",
        roomName: run.roomName || "", startedAt: run.startedAt || 0, updatedAt: run.updatedAt || 0,
        error: run.error || null, members: run.members || [], nodes: run.nodes || [],
      } : null,
      history: (state.history || []).slice(0, 20),
    };
  }
  async function init() {
    if (doc) root = await doc.readDocument({ users: {} });
    else root = await readJson(dataFile, { users: {} });
    if (!root || typeof root !== "object" || Array.isArray(root)) root = { users: {} };
    if (!root.users || typeof root.users !== "object" || Array.isArray(root.users)) root.users = {};
    let recovered = false;
    // Older entries had no game IDs. Only the matching run snapshot identifies participants.
    for (const state of Object.values(root.users)) {
      for (const entry of state.attempts || []) {
        if (entry.ids || !state.run || dateParts(state.run.startedAt).date !== entry.date) continue;
        entry.ids = state.members.filter(m => state.run.members?.some(row => row.id === m.id)).map(m => String(m.userId));
        entry.runId = state.run.id;
        recovered = true;
      }
    }
    const next = { ...root, users: { ...root.users } };
    for (const [userId, value] of Object.entries(next.users)) {
      if (value?.run && !["complete", "failed", "stopped", "paused"].includes(value.run.phase)) {
        next.users[userId] = { ...value, run: { ...value.run, phase: "paused", message: "服务启动时发现未结束的攻坚记录；没有重连或重建房间，请先在官网核对", updatedAt: now() } };
        recovered = true;
      }
    }
    if (recovered) await save(next);
    return service;
  }
  function quota(member) {
    const today = dateParts(now()).date, week = weekKey(now());
    const records = Object.values(root.users).flatMap(s => s.attempts || [])
      .filter(entry => entry.week === week && entry.ids?.includes(String(member.userId)));
    if (records.some(entry => entry.date === today)) return "今日已参战或待核对";
    if (records.length >= 3) return "本周已达 3 次";
    return "";
  }
  function ensureUser(user) {
    const current = users?.findById && user?.id ? users.findById(user.id) : user;
    if (!current?.id || current.enabled === false) throw Error("面板用户无权操作攻坚账号");
  }
  function currentRun(userId) { return ownState(root, userId).run || null; }
  async function ensureIdle(userId) {
    const run = currentRun(userId);
    if (run && !["complete", "failed", "stopped"].includes(run.phase)) throw Error("攻坚房间仍在运行，请先停止或确认结果");
  }
  function getMember(userId, memberId) {
    return ownState(root, userId).members.find((member) => member.id === memberId) || null;
  }
  async function add(user, input = {}) {
    ensureUser(user);
    await ensureIdle(user.id);
    const username = String(input.username || "").trim();
    const password = String(input.password || "");
    const displayName = String(input.displayName || "").trim().slice(0,40);
    if (!username || username.length > 80 || !password || password.length > 256) throw Error("请填写有效的游戏账号和密码");
    const state = ownState(root, user.id);
    if (state.members.some((member) => member.username.toLowerCase() === username.toLowerCase())) throw Error("该游戏账号已在攻坚账号池中");
    const ownerNetwork = networkForOwner(user.id);
    const credentials = await passwordLogin(apiBase, username, password, ownerNetwork);
    ensureUser(user);
    await ensureIdle(user.id);
    const latest = ownState(root, user.id);
    if (latest.members.some((member) => member.username.toLowerCase() === username.toLowerCase())) throw Error("该游戏账号已在攻坚账号池中");
    const profile = credentials.user || {};
    const userId = profile.id ?? profile.userId ?? profile.uid;
    if (userId === undefined || userId === null || String(userId).length > 80) throw Error("登录成功，但网站未返回可用的游戏用户 ID，账号没有保存");
    const member = {
      id: id(), username, password, displayName: String(displayName || profile.nickname || profile.displayName || username).slice(0, 40),
      userId, token: credentials.token, expiresAt: credentials.expiresAt,
      team: "", captain: false, level: Number(profile.level || profile.character?.level) || 0,
      gameLobbyExp: Number(profile.gameLobbyExp || 0), status: "已登录", connected: false,
    };
    await updateUser(user.id, next => {
      if (next.members.some(m => String(m.userId) === String(userId))) throw Error("该游戏角色已在攻坚池");
      for (const team of quota(member) ? [] : VALID_TEAMS) {
        const rows = next.members.filter(m => m.team === team);
        if (rows.length >= next.teamSizes[team]) continue;
        member.team = team;
        member.captain = !rows.some(m => m.captain);
        break;
      }
      next.members.push(member);
    });
    log(user.id, `攻坚账号已添加：${member.displayName}`);
    return userView(user);
  }
  async function remove(user, memberId) {
    ensureUser(user);
    await ensureIdle(user.id);
    const member = getMember(user.id, memberId);
    if (!member) throw Error("攻坚账号不存在");
    await updateUser(user.id, (state) => { state.members = state.members.filter((item) => item.id !== memberId); });
    log(user.id, `已移除攻坚账号：${member.displayName}`);
    return userView(user);
  }
  async function setTeamSizes(user, input = {}) {
    ensureUser(user);
    await ensureIdle(user.id);
    const light = Number(input.light), dark = Number(input.dark), total = light + dark;
    if (![light, dark].every((value) => Number.isInteger(value) && value >= 1 && value <= 8) || total > MAX_MEMBERS) throw Error("光队和暗队人数各为 1–8 人，总人数不得超过 12 人");
    await updateUser(user.id, (state) => { state.teamSizes = { light, dark }; });
    return userView(user);
  }
  async function autoAssign(user) {
    ensureUser(user);
    await ensureIdle(user.id);
    await updateUser(user.id, (state) => {
      const { light, dark } = state.teamSizes || {};
      const eligible = state.members.filter(m => !quota(m));
      for (const m of state.members) { m.team = ""; m.captain = false; }
      eligible.forEach((member, index) => {
        member.team = index < Number(light) ? "light" : index < Number(light) + Number(dark) ? "dark" : "";
        member.captain = false;
      });
      for (const team of VALID_TEAMS) {
        const captain = state.members.find((member) => member.team === team);
        if (captain) captain.captain = true;
      }
    });
    log(user.id, "已按设定人数自动分组，并为两队各选出首位队长；可在列表中调整");
    return userView(user);
  }
  async function assign(user, input = {}) {
    ensureUser(user);
    await ensureIdle(user.id);
    const team = String(input.team || "");
    const memberId = String(input.memberId || "");
    if (team && !VALID_TEAMS.has(team)) throw Error("队伍只能选择光队或暗队");
    const member = getMember(user.id, memberId);
    if (!member) throw Error("攻坚账号不存在");
    await updateUser(user.id, (state) => {
      const target = state.members.find((item) => item.id === memberId);
      const previousTeam = target.team;
      target.team = team;
      if (!team || previousTeam !== team) target.captain = false;
      if (input.captain === true && team) {
        for (const item of state.members) if (item.team === team) item.captain = false;
        target.captain = true;
      } else if (input.captain === false) target.captain = false;
    });
    return userView(user);
  }
  function openToday(nowValue = now()) { return OPEN_DAYS.has(dateParts(nowValue).weekday); }
  async function connectMember(user, member) {
    const network = networkForOwner(user.id) || {};
    if (network.proxy || network.bindIp) throw Error("当前攻坚 WebSocket 不支持绕过已配置的代理或绑定 IP；请先为面板用户设置直连网络出口");
    let credentials = member;
    const expires = Date.parse(member.expiresAt || "");
    if (!member.token || (Number.isFinite(expires) && expires - now() < 30 * 60 * 1000)) {
      const login = await passwordLogin(apiBase, member.username, member.password, network);
      const refreshedId = login.user?.id ?? login.user?.userId ?? login.user?.uid;
      if (String(refreshedId) !== String(member.userId)) throw Error("续登后角色身份不一致");
      credentials = { ...member, token: login.token, expiresAt: login.expiresAt || member.expiresAt };
      await updateUser(user.id, (state) => {
        const current = state.members.find((item) => item.id === member.id);
        if (current) Object.assign(current, credentials);
      });
    }
    const socketUrl = new URL(apiBase).origin;
    const socket = socketFactory(socketUrl, { transports: ["websocket", "polling"], reconnection: false, timeout: 12000 });
    const authenticated = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("游戏大厅认证超时")), 15000);
      socket.once("authenticated", (result) => {
        clearTimeout(timer);
        if (result?.success) resolve(result);
        else reject(Error(cleanText(result?.message || "游戏大厅认证失败")));
      });
      socket.once("connect_error", (error) => { clearTimeout(timer); reject(Error(`WebSocket 连接失败：${errorMessage(error)}`)); });
      socket.once("connect", () => socket.emit("authenticate", {
        token: credentials.token, userId: member.userId, username: member.username,
      }));
    });
    try {
      await authenticated;
      socket.emit("join_game_lobby");

      return socket;
    } catch (error) {
      socket.disconnect();
      throw error;
    }
  }
  function release(runId) {
    active.get(runId)?.close();
    active.delete(runId);
    for (const [key, owner] of accountLocks) if (owner === runId) accountLocks.delete(key);
  }
  async function start(user,input) {
    await ensureIdle(user.id);
    if (stopped) throw Error("攻坚服务正在关闭");
    const state = ownState(root, user.id);
    const { light, dark } = state.teamSizes || {};
    const total = Number(light) + Number(dark);
    if (total < 2 || total > MAX_MEMBERS) throw Error("两队总人数必须为 2–12 人");
    const members = state.members.filter((member) => VALID_TEAMS.has(member.team));
    if (members.length !== total) throw Error(`已分组账号数需刚好匹配两队人数（当前 ${members.length}，设定 ${total}）；未分组账号可留作备用`);
    for (const team of VALID_TEAMS) {
      const teamMembers = members.filter((member) => member.team === team);
      if (teamMembers.length !== Number(state.teamSizes[team])) throw Error(`${team === "light" ? "光" : "暗"}队人数与设定不符`);
      if (teamMembers.filter((member) => member.captain).length !== 1) throw Error(`${team === "light" ? "光" : "暗"}队需要指定且只指定一名队长`);
    }
    if (!openToday()) throw Error("光暗核心攻坚仅在北京时间周二、周四、周日开放");
    const today = dateParts(now()).date;
    const ids = members.map(m => String(m.userId));
    if (new Set(ids).size !== total) throw Error("两队中有重复的游戏角色");
    for (const member of members) {
      const reason = quota(member);
      if (reason) throw Error(member.displayName + " · " + reason);
      if (accountLocks.has(String(member.userId))) throw Error("参战角色已在另一场攻坚中");
    }
    const roomName = String(input.roomName || "天台光暗核心-" + today).trim().slice(0,20);
    if (!roomName) throw Error("请填写房间名称");
    const runId = id();
    const run = {
      id:runId, phase:"connecting", message:"正在连接攻坚账号", roomId:"", roomName,
      startedAt:now(), updatedAt:now(), pendingActions:{}, nodes:[], startSent:false,
      members:members.map(m => ({id:m.id,name:m.displayName,team:m.team,captain:m.captain}))
    };
    const update = (patch, record = false, undo = false) => updateUser(user.id, current => {
      if (current.run?.id !== runId || !active.has(runId)) throw Error("当前房间已结束");
      const message = cleanText(patch.message || current.run.message);
      Object.assign(current.run,structuredClone(patch),{updatedAt:now(),message});
      if (patch.phase === "paused" && !("error" in patch)) current.run.error = null;
      if (record) current.history = [{at:now(),message,level:"info"},...(current.history || [])].slice(0,80);
      if (undo) current.attempts = current.attempts.filter(a => a.runId !== runId);
    });
    const session = raidSession({
      members, run, now, update,
      connect: member => connectMember(user,member),
      finish: async (phase,message) => {
        try { await update({phase,message,completedAt:now(),error:null,pendingActions:{}},true); }
        catch (e) { logger?.error("lukeRaid",errorMessage(e)); }
        finally { release(runId); }
      }
    });
    for (const key of ids) accountLocks.set(key,runId);
    active.set(runId,session);
    try {
      await updateUser(user.id,current => {
        current.attempts = (current.attempts || []).filter(a => a.week === weekKey(now()));
        current.attempts.push({date:today, week:weekKey(now()), at:now(), ids, runId});
        current.run = run;
      });
      await session.start();
    } catch (error) {
      if (session.closed || !active.has(runId)) return userView(user);
      const created = session.created;
      const stage = currentRun(user.id)?.phase;
      const label = {connecting:"连接账号",creating:"创建房间",joining:"队员入房",assigning:"分队",readying:"队员准备",starting:"开战"};
      const detail = runError(errorMessage(error),label[stage] || "启动攻坚");
      session.close();
      try {
        if (currentRun(user.id)?.id === runId) await update({
          phase:created ? "paused" : "failed", error:detail,
          message:created ? "启动中断，请核对官网房间和本次参战记录" : "尚未建房，本次预占已解除",
          startSent:session.startSent
        },true,!created);
      } finally { release(runId); }
      throw Error(detail.stage + " · " + detail.message);
    }
    return userView(user);
  }
  async function control(user,action,input) {
    const run = currentRun(user.id);
    if (!run || (input.runId && input.runId !== run.id)) throw Error("房间已变化，请刷新状态");
    const session = active.get(run.id);
    if (action === "stop" && run.phase === "running" && session) {
      await session.pause();
    } else if (action === "refresh" && session?.canSync) {
      await session.sync();
    } else if (action === "resume" && run.phase === "paused" && session?.canSync) {
      await session.sync(true);
    } else if (run.phase === "paused" && ["acknowledge-ended","acknowledge-no-room"].includes(action)) {
      const undo = action === "acknowledge-no-room";
      if (undo && run.startSent !== false && (run.roomId || run.startSent)) throw Error("已提交开战或结果未知，不能解除次数");
      if (!input.runId) throw Error("请刷新页面后再确认本次房间");
      release(run.id);
      await updateUser(user.id, current => {
        if (current.run?.id !== run.id || current.run.phase !== "paused") throw Error("房间状态已更新");
        if (undo) current.attempts = (current.attempts || []).filter(a => a.runId !== run.id);
        Object.assign(current.run,{phase:"stopped",updatedAt:now(),error:null,
          message:undo ? "已核对未开战，解除本场预占" : "已核对房间结束，保留本场参战记录"});
      });
    } else throw Error("当前房间无法执行该操作，请刷新后核对状态");
    return userView(user);
  }
  async function operate(user,action,input={}) {
    ensureUser(user);
    if (stopped || changing.has(user.id)) throw Error("正在处理上一项操作，请稍后再试");
    changing.add(user.id);
    try {
      if (action === "add") return await add(user,input);
      if (action === "remove") return await remove(user,String(input.memberId || ""));
      if (action === "team-sizes") return await setTeamSizes(user,input);
      if (action === "auto-assign") return await autoAssign(user);
      if (action === "assign") return await assign(user,input);
      if (action === "start") return await start(user,input);
      return await control(user,action,input);
    } finally { changing.delete(user.id); }
  }
  async function stopAll() {
    stopped = true;
    for (const runId of [...active.keys()]) release(runId);
    await updateQueue;
    // init() marks unfinished rooms as paused before accepting new commands.
  }
  async function removeUser(userId) {
    release(currentRun(userId)?.id);
    const task = updateQueue.then(() => {
      const next = {...root,users:{...root.users}};
      delete next.users[String(userId)];
      return save(next);
    });
    updateQueue = task.catch(() => {});
    await task;
  }
  const service = { init, view:userView, operate, stopAll, removeUser, openToday };
  return service;
}
