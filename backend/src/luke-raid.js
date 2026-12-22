import crypto from "node:crypto";
import { io } from "./luke-socket-client.js";
import { passwordLogin } from "./account-login.js";
import { errorMessage, readJson, writeJsonAtomic, chinaDateKey } from "./utils.js";

const MAX_MEMBERS = 12;
const VALID_TEAMS = new Set(["light", "dark"]);
const OPEN_DAYS = new Set([0, 2, 4]); // 北京时间：周日、周二、周四
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  let writeQueue = Promise.resolve();
  let updateQueue = Promise.resolve();
  let stopped = false;
  const active = new Map();
  const accountLocks = new Map();
  const startingUsers = new Set();
  const save = (next) => {
    root = next;
    const snapshot = JSON.parse(JSON.stringify(next));
    writeQueue = writeQueue.catch(() => {}).then(async () => {
      if (doc) return doc.writeDocument(snapshot);
      await writeJsonAtomic(dataFile, snapshot, 0o600);
    });
    return writeQueue;
  };
  const updateUser = (userId, mutate) => {
    const task = updateQueue.catch(() => {}).then(async () => {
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
      if (state.run) state.run.message = text;
    }).catch((error) => logger?.error("lukeRaid", `保存日志失败: ${errorMessage(error)}`));
    logger?.[level === "error" ? "error" : level === "warn" ? "warn" : "info"]("lukeRaid", text);
  };
  function userView(user) {
    const state = ownState(root, user?.id);
    const run = state.run || null;
    return {
      members: (state.members || []).map(publicMember),
      teamSizes: { light: Number(state.teamSizes?.light) || 0, dark: Number(state.teamSizes?.dark) || 0 },
      running: !!run && !["complete", "failed", "stopped"].includes(run.phase),
      canResume: !!run && !!active.get(run.id) && [...active.get(run.id).sockets.values()].every((socket) => socket.connected),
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
  function ensureUser(user) {
    if (!user?.id || user.enabled === false) throw Error("面板用户无权操作攻坚账号");
  }
  function currentRun(userId) { return ownState(root, userId).run || null; }
  async function ensureIdle(userId, allowStartReservation = false) {
    if (!allowStartReservation && startingUsers.has(userId)) throw Error("攻坚正在启动，请稍后再管理账号池");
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
    const displayName = String(input.displayName || username).trim().slice(0, 40) || username;
    if (!username || username.length > 80 || !password || password.length > 256) throw Error("请填写有效的游戏账号和密码");
    const state = ownState(root, user.id);
    if (state.members.length >= MAX_MEMBERS) throw Error(`攻坚账号最多 ${MAX_MEMBERS} 个`);
    if (state.members.some((member) => member.username.toLowerCase() === username.toLowerCase())) throw Error("该游戏账号已在攻坚账号池中");
    const ownerNetwork = networkForOwner(user.id);
    const credentials = await passwordLogin(apiBase, username, password, ownerNetwork);
    await ensureIdle(user.id);
    if (startingUsers.has(user.id)) throw Error("攻坚启动中，请稍后再管理账号池");
    const latest = ownState(root, user.id);
    if (latest.members.length >= MAX_MEMBERS) throw Error(`攻坚账号最多 ${MAX_MEMBERS} 个`);
    if (latest.members.some((member) => member.username.toLowerCase() === username.toLowerCase())) throw Error("该游戏账号已在攻坚账号池中");
    const profile = credentials.user || {};
    const userId = profile.id ?? profile.userId ?? profile.uid;
    if (userId === undefined || userId === null || String(userId).length > 80) throw Error("登录成功，但网站未返回可用的游戏用户 ID，账号没有保存");
    const member = {
      id: id(), username, password, displayName: String(profile.nickname || profile.displayName || displayName).slice(0, 40),
      userId, token: credentials.token, expiresAt: credentials.expiresAt,
      team: "", captain: false, level: Number(profile.level || profile.character?.level) || 0,
      gameLobbyExp: Number(profile.gameLobbyExp || 0), status: "已登录", connected: false,
    };
    await updateUser(user.id, (next) => next.members.push(member));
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
      if (state.members.length < Number(light) + Number(dark)) throw Error("账号数量不足，请先添加够两队人数");
      state.members.forEach((member, index) => {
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
  function statusMessage(error, stage) { return runError(errorMessage(error), stage); }

  function eventWait(socket, wanted, emitName, payload, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.off(wanted, onWanted);
        socket.off("game_error", onError);
        socket.off("raid_error", onError);
      };
      const finish = (fn, value) => { if (settled) return; settled = true; cleanup(); fn(value); };
      const onWanted = (value) => finish(resolve, value);
      const onError = (value) => {
        const error = Error(cleanText(value?.message || value?.error || "游戏服务器拒绝操作"));
        error.explicit = true;
        finish(reject, error);
      };
      const timer = setTimeout(() => {
        const error = Error(`等待 ${wanted} 超时，操作结果待核对`);
        error.uncertain = true;
        finish(reject, error);
      }, timeoutMs);
      socket.once(wanted, onWanted);
      socket.once("game_error", onError);
      socket.once("raid_error", onError);
      socket.emit(emitName, payload);
    });
  }
  async function connectMember(user, member) {
    const network = networkForOwner(user.id) || {};
    if (network.proxy || network.bindIp) throw Error("当前攻坚 WebSocket 不支持绕过已配置的代理或绑定 IP；请先为面板用户设置直连网络出口");
    let credentials = member;
    const expires = Date.parse(member.expiresAt || "");
    if (!member.token || (Number.isFinite(expires) && expires - now() < 30 * 60 * 1000)) {
      const login = await passwordLogin(apiBase, member.username, member.password, network);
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
      socket.emit("game_get_rooms", { userId: member.userId, forceRefresh: true });
      return socket;
    } catch (error) {
      socket.disconnect();
      throw error;
    }
  }
  function closeSockets(runId) {
    const session = active.get(runId);
    if (!session) return;
    session.closed = true;
    clearTimeout(session.driveTimer);
    for (const socket of session.sockets.values()) socket.disconnect();
    for (const member of session.members || []) {
      if (accountLocks.get(member.username.toLowerCase()) === runId) accountLocks.delete(member.username.toLowerCase());
    }
    active.delete(runId);
  }
  async function setRun(userId, mutate) {
    return updateUser(userId, (state) => { if (state.run) { mutate(state.run, state); state.run.updatedAt = now(); } });
  }
  async function pause(runId, message, error = null) {
    const session = active.get(runId);
    if (!session) return;
    await setRun(session.userId, (run) => {
      run.phase = "paused";
      run.message = cleanText(message);
      run.error = error;
    });
    log(session.userId, message, "warn");
  }
  function startDrive(session) {
    if (session.driveTimer || session.driving || session.closed) return;
    session.driveTimer = setTimeout(() => {
      session.driveTimer = null;
      driveRoutes(session).catch((error) => pause(session.runId, `路线控制失败：${errorMessage(error)}`, statusMessage(error, "路线控制")));
    }, 350);
  }
  function captainMember(state, team) { return state.members.find((member) => member.team === team && member.captain) || null; }
  function roomState(session, payload) {
    const state = payload?.state || payload?.raidState || payload;
    if (!state || typeof state !== "object" || !state.mapInstance?.nodes) return;
    session.raidState = state;
    const nodes = state.mapInstance.nodes;
    setRun(session.userId, (run) => {
      run.phase = ["complete", "completed"].includes(state.phase) || state.completed ? "complete" : run.phase === "paused" ? "paused" : "running";
      run.message = state.completed ? "攻坚已通关" : `路线同步中 · 已完成 ${nodes.filter((node) => node.cleared).length}/${nodes.length} 个节点`;
      if (run.phase === "complete" && !run.completedAt) run.completedAt = now();
      run.nodes = nodes.map((node) => ({ id: String(node.id), name: String(node.name || node.id).slice(0, 80), owner: node.owner, status: node.status, cleared: !!node.cleared }));
    }).then(() => {
      const run = currentRun(session.userId);
      if (run?.phase === "complete") {
        log(session.userId, "光暗核心攻坚已完成，已退出房间连接");
        session.closed = true;
        closeSockets(session.runId);
      } else startDrive(session);
    }).catch((error) => logger?.error("lukeRaid", `保存团本状态失败：${errorMessage(error)}`));
  }
  async function emitCaptain(captain, session, event, payload) {
    const socket = session.sockets.get(captain.id);
    if (!socket?.connected) throw Error(`${captain.displayName} 的队长连接已断开`);
    socket.emit(event, payload);
  }
  async function driveRoutes(session) {
    if (session.driving || session.closed || !session.raidState) return;
    const run = currentRun(session.userId);
    if (!run || run.id !== session.runId || run.phase !== "running") return;
    session.driving = true;
    try {
      const state = session.raidState;
      const nodes = Array.isArray(state.mapInstance?.nodes) ? state.mapInstance.nodes : [];
      const busyUntil = Object.values(state.squadBusyUntil || {}).some((until) => Number(until) > now());
      const fighting = nodes.some((node) => node.status === "fighting" || node.battleStatus === "fighting");
      if (busyUntil || fighting) return;
      const routePending = { ...(run.pendingActions || {}) };
      // Confirm pending commands from authoritative state. Never resend an uncertain route write.
      for (const [key, pending] of Object.entries(routePending)) {
        const node = nodes.find((item) => String(item.id) === pending.nodeId);
        const confirmations = state.sharedConfirmations?.[pending.nodeId] || {};
        const confirmed = !!node && (node.cleared || ["fighting", "cleared", "completed"].includes(node.status) ||
          (pending.team === "shared" && confirmations[pending.captainTeam]));
        if (confirmed) delete routePending[key];
      }
      if (Object.keys(routePending).length !== Object.keys(run.pendingActions || {}).length) {
        await setRun(session.userId, (saved) => { saved.pendingActions = routePending; });
      }
      const candidates = nodes.filter((node) => node && ["available", "confirming"].includes(node.status) && !node.cleared && node.optional !== true);
      if (!candidates.length) {
        await setRun(session.userId, (saved) => { saved.message = "等待团本开放下一节点；只读同步中"; });
        return;
      }
      // Follow the server-unlocked route in map order. It is authoritative for prerequisites.
      for (const node of candidates) {
        const owner = VALID_TEAMS.has(node.owner) ? node.owner : node.owner === "shared" ? "shared" : "";
        if (!owner) continue;
        const teams = owner === "shared" ? ["light", "dark"] : [owner];
        const confirmations = state.sharedConfirmations?.[String(node.id)] || {};
        for (const team of teams) {
          const captain = captainMember(ownState(root, session.userId), team);
          if (!captain) throw Error(`${team === "light" ? "光" : "暗"}队没有指定队长`);
          if (owner === "shared" && confirmations[team]) continue;
          const key = `${node.id}:${team}`;
          if (routePending[key]) continue;
          // Persist before the socket write. A disconnect can never cause blind duplicate sends.
          const pending = { nodeId: String(node.id), team: owner, captainTeam: team, at: now() };
          await setRun(session.userId, (saved) => { saved.pendingActions = { ...(saved.pendingActions || {}), [key]: pending }; });
          await emitCaptain(captain, session, "luke_start_node", { roomId: session.roomId, nodeId: node.id });
          log(session.userId, `${team === "light" ? "光" : "暗"}队队长已确认节点：${node.name || node.id}`);
          if (owner === "shared") return;
        }
        // Do at most one node per authoritative state snapshot.
        return;
      }
    } finally {
      session.driving = false;
    }
  }
  function attachSocketEvents(session, member, socket) {
    const updateStatus = (status) => updateUser(session.userId, (state) => {
      const current = state.members.find((item) => item.id === member.id);
      if (current) { current.connected = status === "在线"; current.status = status; }
      const runMember = state.run?.members?.find((item) => item.id === member.id);
      if (runMember) runMember.status = status;
    }).catch(() => {});
    socket.on("luke_raid_state", roomState.bind(null, session));
    socket.on("luke_room_battle_started", (payload) => {
      const runId = String(payload?.runId || "");
      const playbackKey = `${runId}:${member.id}`;
      if (!runId || session.playbackSent.has(playbackKey)) return;
      session.playbackSent.add(playbackKey);
      // Each connected player acknowledges the same server run once, as the official clients do.
      setTimeout(() => {
        if (session.closed) return;
        socket.emit("luke_playback_done", { roomId: session.roomId, runId });
      }, 1200);
    });
    socket.on("luke_room_resolved", roomState.bind(null, session));
    socket.on("raid_complete", (payload) => {
      if (payload?.completed || payload?.success || payload?.result?.success) {
        setRun(session.userId, (run) => { run.phase = "complete"; run.message = "攻坚已通关"; run.completedAt = run.completedAt || now(); }).then(() => {
          log(session.userId, "光暗核心攻坚已完成");
          closeSockets(session.runId);
        }).catch(() => {});
      }
    });
    socket.on("raid_error", (error) => pause(session.runId, `游戏服务器错误：${errorMessage(error)}`, statusMessage(error, "游戏服务器")));
    socket.on("disconnect", () => {
      updateStatus("连接断开");
      if (!session.closed) {
        session.interrupted = true;
        if (session.roomId && !["complete", "failed", "stopped"].includes(currentRun(session.userId)?.phase)) {
          pause(session.runId, `${member.displayName} 的攻坚连接断开，自动路线已暂停，请先核对房间状态`);
        }
      }
    });
    socket.on("connect_error", (error) => updateStatus(`连接失败：${errorMessage(error)}`));
    socket.on("authenticated", (payload) => { if (payload?.success) updateStatus("在线"); });
  }
  async function start(user, input = {}) {
    ensureUser(user);
    if (startingUsers.has(user.id)) throw Error("已有攻坚正在启动，请勿重复提交");
    startingUsers.add(user.id);
    try { return await startReserved(user, input); }
    finally { startingUsers.delete(user.id); }
  }
  async function startReserved(user, input = {}) {
    ensureUser(user);
    await ensureIdle(user.id, true);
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
    const attempts = Array.isArray(state.attempts) ? state.attempts : [];
    const thisWeek = attempts.filter((attempt) => attempt.week === weekKey(now()));
    if (thisWeek.length >= 3) throw Error("本周 3 次攻坚次数已用完");
    if (attempts.some((attempt) => attempt.date === today)) throw Error("今天已创建过攻坚房间，请先核对本次结果");
    const runId = id();
    const roomName = String(input.roomName || `天台光暗核心-${today}`).trim().slice(0, 20);
    if (!roomName) throw Error("请填写房间名称");
    const session = { userId: user.id, runId, roomId: "", roomName, sockets: new Map(), closed: false, driving: false, driveTimer: null, raidState: null, playbackSent: new Set() };
    await updateUser(user.id, (current) => {
      current.attempts = [...(current.attempts || []), { date: today, week: weekKey(now()), at: now() }].slice(-30);
      current.run = {
        id: runId, phase: "connecting", message: "正在连接攻坚账号", roomId: "", roomName,
        startedAt: now(), updatedAt: now(), members: members.map((member) => ({ id: member.id, name: member.displayName, team: member.team, captain: member.captain, status: "连接中" })), nodes: [], pendingActions: {}, error: null,
      };
    });
    session.members = members;
    active.set(runId, session);
    try {
      for (const member of members) {
        if (accountLocks.has(member.username.toLowerCase())) throw Error("攻坚账号已被另一个攻坚任务占用");
        accountLocks.set(member.username.toLowerCase(), runId);
      }
      for (const member of members) {
        const socket = await connectMember(user, member);
        session.sockets.set(member.id, socket);
        attachSocketEvents(session, member, socket);
        await updateUser(user.id, (current) => {
          const row = current.members.find((item) => item.id === member.id);
          if (row) { row.connected = true; row.status = "在线"; }
          const runMember = current.run?.members?.find((item) => item.id === member.id);
          if (runMember) runMember.status = "在线";
        });
      }
      if (session.interrupted) throw Error("攻坚账号连接在创建房间前已断开");
      const liveState = ownState(root, user.id);
      const host = captainMember(liveState, "light");
      const hostSocket = session.sockets.get(host.id);
      await setRun(user.id, (run) => { run.phase = "creating"; run.message = "正在创建困难模式攻坚房间"; });
      const password = crypto.randomBytes(9).toString("base64url");
      session.createSubmitted = true;
      const created = await eventWait(hostSocket, "game_room_created", "game_create_room", {
        userId: host.userId, username: host.username, roomName, gameType: "raid", betAmount: 0,
        maxPlayers: total, raidVersion: "luke", raidDifficulty: "hard", lukeAntuenBonusEnabled: true,
        roomPassword: password,
      });
      const room = created?.room;
      if (!room?.id) {
        const error = Error("房间创建响应缺少 room.id，结果无法确认");
        error.uncertain = true;
        throw error;
      }
      session.roomId = room.id;
      await setRun(user.id, (run) => { run.roomId = room.id; run.phase = "joining"; run.message = "正在邀请攻坚账号加入房间"; });
      for (const member of members) {
        if (member.id === host.id) continue;
        const socket = session.sockets.get(member.id);
        await eventWait(socket, "game_room_joined", "game_join_room", {
          userId: member.userId, username: member.username, roomId: room.id,
          experience: Number(member.gameLobbyExp) || 0, roomPassword: password,
        });
      }
      if (session.interrupted) throw Error("有攻坚账号在入房期间断开，请核对房间后再继续");
      await setRun(user.id, (run) => { run.phase = "assigning"; run.message = "正在应用光暗队伍和队长分配"; });
      const roster = members;
      for (const member of roster) hostSocket.emit("luke_assign_team", { roomId: room.id, targetUserId: member.userId, team: member.team });
      for (const team of VALID_TEAMS) {
        const captain = captainMember({ members: roster }, team);
        hostSocket.emit("luke_set_captain", { roomId: room.id, targetUserId: captain.userId, team });
      }
      await wait(800);
      if (session.interrupted) throw Error("有攻坚账号在队伍分配期间断开，尚未启动团本，请先核对房间");
      await setRun(user.id, (run) => { run.phase = "starting"; run.message = "队伍已分配，正在启动攻坚"; });
      await eventWait(hostSocket, "game_started", "game_start", { userId: host.userId, roomId: room.id });
      await setRun(user.id, (run) => { run.phase = "running"; run.message = "困难模式攻坚已启动，等待路线状态"; });
      log(user.id, `困难模式房间已启动 · ${total} 人 · 安图恩次数奖励已勾选`);
      for (const socket of session.sockets.values()) socket.emit("raid_sync", { roomId: room.id });
      return userView(user);
    } catch (error) {
      const message = errorMessage(error);
      const uncertainCreate = !session.roomId && session.createSubmitted && error?.uncertain === true;
      await setRun(user.id, (run) => {
        run.phase = run.roomId || uncertainCreate ? "paused" : "failed";
        run.message = uncertainCreate ? `房间创建结果未确认：${cleanText(message)}。为避免重复建房，今天不会自动重试。` : `启动未完成：${cleanText(message)}`;
        run.error = statusMessage(error, "启动攻坚");
      });
      log(user.id, `启动未完成：${message}。请先查询/确认房间状态，再决定是否重试`, "error");
      if (!session.roomId) {
        if (!uncertainCreate) {
          await updateUser(user.id, (current) => {
            current.attempts = (current.attempts || []).filter((attempt) => attempt.date !== today);
          });
        }
        closeSockets(runId);
      }
      throw Error(cleanText(message));
    } finally {
      if (!session.roomId || session.closed || !active.has(runId)) {
        for (const member of members) if (accountLocks.get(member.username.toLowerCase()) === runId) accountLocks.delete(member.username.toLowerCase());
      }
    }
  }
  async function stop(user) {
    ensureUser(user);
    const run = currentRun(user.id);
    if (!run) return userView(user);
    const session = active.get(run.id);
    if (session) clearTimeout(session.driveTimer);
    await setRun(user.id, (saved) => { saved.phase = "paused"; saved.message = "自动路线已暂停，房间保留；可查询状态后继续"; });
    return userView(user);
  }
  async function refresh(user) {
    ensureUser(user);
    const run = currentRun(user.id);
    if (!run?.roomId) return userView(user);
    const session = active.get(run.id);
    if (!session) throw Error("攻坚连接已经断开。当前不会自动重建房间，请刷新页面并先核对官网房间状态");
    for (const socket of session.sockets.values()) socket.emit("raid_sync", { roomId: run.roomId });
    return userView(user);
  }
  async function resume(user) {
    ensureUser(user);
    const run = currentRun(user.id);
    if (!run?.roomId || !["paused", "running"].includes(run.phase)) throw Error("没有可继续核对的攻坚房间");
    const session = active.get(run.id);
    if (!session || [...session.sockets.values()].some((socket) => !socket.connected)) throw Error("攻坚连接已经断开。请先在官网核对房间，本模块不会重建或重复开始这场攻坚");
    await setRun(user.id, (saved) => { saved.phase = "running"; saved.error = null; saved.message = "已恢复路线监听，正在同步房间状态"; });
    for (const socket of session.sockets.values()) socket.emit("raid_sync", { roomId: run.roomId });
    startDrive(session);
    return userView(user);
  }
  async function acknowledgeEnded(user) {
    ensureUser(user);
    const run = currentRun(user.id);
    if (!run?.roomId || run.phase !== "paused") throw Error("只有暂停且已创建的房间可以在人工核对后归档");
    await setRun(user.id, (saved) => { saved.phase = "stopped"; saved.message = "已由管理员确认官网房间结束并归档；今天的攻坚次数仍计入"; });
    closeSockets(run.id);
    log(user.id, "管理员确认官网房间已结束，攻坚记录已归档");
    return userView(user);
  }
  async function acknowledgeNoRoom(user) {
    ensureUser(user);
    const run = currentRun(user.id);
    if (!run || run.phase !== "paused" || run.roomId) throw Error("当前记录需要有已创建的房间，或处于待核对状态");
    const date = dateParts(run.startedAt).date;
    await updateUser(user.id, (state) => {
      state.attempts = (state.attempts || []).filter((attempt) => attempt.date !== date);
      if (state.run?.id === run.id) { state.run.phase = "failed"; state.run.message = "管理员已确认官网没有创建房间；今日次数记录已解除"; state.run.updatedAt = now(); }
    });
    log(user.id, "管理员确认官网没有创建攻坚房间，解除本次次数占用");
    return userView(user);
  }
  async function operate(user, action, input = {}) {
    if (action === "add") return add(user, input);
    if (action === "remove") return remove(user, String(input.memberId || ""));
    if (action === "team-sizes") return setTeamSizes(user, input);
    if (action === "auto-assign") return autoAssign(user);
    if (action === "assign") return assign(user, input);
    if (action === "start") return start(user, input);
    if (action === "stop") return stop(user);
    if (action === "refresh") return refresh(user);
    if (action === "resume") return resume(user);
    if (action === "acknowledge-ended") return acknowledgeEnded(user);
    if (action === "acknowledge-no-room") return acknowledgeNoRoom(user);
    throw Error("无效的光暗核心攻坚操作");
  }
  async function stopAll() {
    stopped = true;
    for (const session of [...active.values()]) {
      await setRun(session.userId, (run) => { run.phase = "paused"; run.message = "服务重启，攻坚房间结果待核对；没有重新创建房间"; });
      session.closed = true;
      clearTimeout(session.driveTimer);
      for (const socket of session.sockets.values()) socket.disconnect();
      active.delete(session.runId);
    }
    await writeQueue.catch(() => {});
  }
  async function removeUser(userId) {
    const run = currentRun(userId);
    if (run) closeSockets(run.id);
    const next = { ...root, users: { ...(root.users || {}) } };
    delete next.users[String(userId)];
    await save(next);
  }
  const service = { init, view: userView, operate, stopAll, removeUser, openToday };
  return service;
}
