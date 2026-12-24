import { freeRoom, controlRoom } from "./free-room.js";
import { connectLobby } from "./game-lobby.js";
import crypto from "node:crypto";
import { io } from "./luke-socket-client.js";
import { passwordLogin } from "./account-login.js";
import { errorMessage, readJson, writeJsonAtomic } from "./utils.js";

import { raidSession } from "./luke-session.js";

import { readEntry, parseEntry } from "./luke-entry.js";
import { changeTeam, lukeDifficulty, roster, validateTeam } from "./luke-roster.js";

const MAX_MEMBERS = 12;
const VALID_TEAMS = new Set(["light", "dark"]);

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

export function lukeRaidService({ users, storage = null, dataFile, apiBase, networkForOwner, linked, logger, now = Date.now, socketFactory = io, fetchEntry = readEntry }) {
  const doc = storage?.globalDoc("lukeRaid") || null;
  let root = { users: {} };
  let updateQueue = Promise.resolve();
  let stopped = false;
  const active = new Map();
  const reservations = new Map();
  const accountLocks = new Map();
  const changing = new Set();
  const entries = new Map();
  const querying = new Map();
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
  function summary(user) {
    const state = ownState(root, user.id);
    const phase = state.run?.phase;
    return {
      members: state.members?.length || 0, teams: state.presets?.length || 0,
      running: !!phase && !["complete", "failed", "stopped"].includes(phase),
      review: phase === "paused"
    };
  }
  function userView(user) {
    const state = ownState(root, user?.id);
    const run = state.run || null;
    return {
      party:active.get(run?.id)?.party?.view(),
      choices:linked?.choices(user.id,state.members||[])??[],
      members: (state.members || []).map(m => ({
        ...publicMember(m), linked:!!m.accountId, quota:quota(m), entry:entries.get(m.id) || null
      })),
      refreshing:querying.has(user.id),
      difficulty:state.difficulty ?? "hard",
      presets:state.presets || [],
      results:state.results || [],
      teamSizes: { light: Number(state.teamSizes?.light) || 0, dark: Number(state.teamSizes?.dark) || 0 },
      running: !!run && !["complete", "failed", "stopped"].includes(run.phase),
      canResume: !!active.get(run?.id)?.canSync,
      canRelease: run?.startSent === false,
      run: run ? {
        id: run.id, phase: run.phase, message: run.message || "", roomId: run.roomId || "",
        difficulty:run.difficulty ?? "hard", roomName: run.roomName || "", startedAt: run.startedAt || 0, updatedAt: run.updatedAt || 0,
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
    const key = String(member.userId);
    if (accountLocks.has(key)) return "攻坚中";
    if (Object.values(root.users).some(s => s.run?.phase === "paused" &&
        s.attempts?.some(a => a.runId === s.run.id && a.ids?.includes(key)))) return "上场待核对";
    const entry = entries.get(member.id);
    return entry ? entry.reason : "待查询";
  }
  async function queryMembers(user, members) {
    const queue = members.slice();
    async function worker() {
      while (queue.length && !stopped) {
        const member = queue.shift();
        let result;
        try {
          ensureUser(user);
          result = member.accountId ? parseEntry(await linked.read(user.id,member,"/qpet/raid/bean-status")) : await fetchEntry({
            apiBase, member, now, network:networkForOwner(user.id) || {},
            inUse:() => accountLocks.has(String(member.userId)),
            persist:patch => updateUser(user.id, state => {
              const current = state.members.find(m => m.id === member.id);
              if (!current || current.token !== member.token) throw Error("账号已变化，请刷新");
              Object.assign(current,patch);
            })
          });
        } catch (e) {
          const reason = errorMessage(e);
          result = {reason:member.accountId ? "天台账号资格未确认，请检查角色、权限、登录和出口" :
            /HTTP \d{3}/.test(reason) ? "查询失败 · " + reason.match(/HTTP \d{3}/)[0]
            : /超时|timeout/i.test(reason) ? "官网查询超时" : "查询失败，请检查登录或网络"};
        }
        if (getMember(user.id,member.id)) entries.set(member.id,{...result,at:now()});
      }
    }
    await Promise.all([worker(),worker()]);
  }
  function refreshEntries(user) {
    if (querying.has(user.id)) return querying.get(user.id);
    const task = queryMembers(user,ownState(root,user.id).members)
      .finally(() => querying.delete(user.id));
    querying.set(user.id,task);
    return task;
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
    await insertMembers(user,[member]);
    await queryMembers(user,[member]);
    log(user.id, `攻坚账号已添加：${member.displayName}`);
    return userView(user);
  }
  async function insertMembers(user,members){
    await updateUser(user.id,next=>{
      for (const member of members) {
        if (next.members.some(m => String(m.userId) === String(member.userId))) throw Error("该游戏角色已在攻坚池");
        for (const team of VALID_TEAMS) {
          const rows = next.members.filter(m => m.team === team);
          if (rows.length >= next.teamSizes[team]) continue;
          member.team = team;
          member.captain = !rows.some(m => m.captain);
          break;
        }
        next.members.push(member);
      }
    });
  }
  async function remove(user, memberId) {
    ensureUser(user);
    await ensureIdle(user.id);
    const member = getMember(user.id, memberId);
    if (!member) throw Error("攻坚账号不存在");
    await updateUser(user.id, state => {
      const used = state.presets?.find(p => p.rows.some(r => r.id === memberId));
      if (used) throw Error("请先修改或删除使用该账号的队伍「" + used.name + "」");
      state.members = state.members.filter(item => item.id !== memberId);
    });
    entries.delete(memberId);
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
      if (eligible.length < Number(light) + Number(dark)) throw Error("可挑战人数不足，已保留当前队伍");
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
  function connectMember(user, member) {
    if(member.accountId)return linked.connect(user.id,member,socketFactory);
    return connectLobby(apiBase,member,networkForOwner(user.id) || {},socketFactory,true);
  }
  function release(runId) {
    reservations.get(runId)?.();
    reservations.delete(runId);
    active.get(runId)?.close();
    active.delete(runId);
    for (const [key, owner] of accountLocks) if (owner === runId) accountLocks.delete(key);
  }
  async function start(user,input,party) {
    await ensureIdle(user.id);
    if (stopped) throw Error("攻坚服务正在关闭");
    const difficulty = lukeDifficulty(input.difficulty === undefined ? ownState(root,user.id).difficulty : input.difficulty);
    const pick = pool => party ? party.ids.map((key,i) => {
      const row = pool.find(m => m.id === key);
      if (!row) throw Error("请从光暗名单选择托管账号");
      return {...row,team:i%2 ? "dark":"light",captain:i<2};
    }) : pool.filter(m => VALID_TEAMS.has(m.team));
    const selected = pick(ownState(root,user.id).members);
    validateTeam(selected);
    if (!party && input.roster && JSON.stringify(roster(selected)) !== JSON.stringify(input.roster))
      throw Error("分队已变化，请刷新后重新确认");
    if (querying.has(user.id)) await querying.get(user.id);
    await queryMembers(user,selected);
    ensureUser(user);
    if (stopped) throw Error("攻坚服务正在关闭");
    const state = ownState(root,user.id);
    const members = pick(state.members).map(m=>({...m}));
    validateTeam(members);
    const rows = JSON.stringify(roster(members));
    const preset = state.presets?.find(p => (p.difficulty ?? "hard") === difficulty && JSON.stringify(p.rows) === rows);
    const today = dateParts(now()).date;
    const ids = members.map(m => String(m.userId));
    if (new Set(ids).size !== members.length) throw Error("两队中有重复的游戏角色");
    for (const member of members) {
      const entry = entries.get(member.id);
      if (!entry || now()-entry.at > 90000 || dateParts(entry.at).date !== today)
        throw Error("本次查询已过期，请重新确认次数");
      const reason = quota(member);
      if (reason) throw Error(member.displayName + " · " + reason);
      if (accountLocks.has(String(member.userId))) throw Error("参战角色已在另一场攻坚中");
    }
    const roomName = String(input.roomName || "天台光暗核心-" + today).trim().slice(0,20);
    if (!roomName) throw Error("请填写房间名称");
    const runId = id();
    const run = {
      id:runId, difficulty, teamName:party ? "自由组队" : preset?.name || "临时分队", phase:"connecting", message:"正在连接攻坚账号", roomId:"", roomName,
      startedAt:now(), updatedAt:now(), pendingActions:{}, nodes:[], startSent:false,
      members:members.map(m => ({id:m.id,name:m.displayName,team:m.team,captain:m.captain}))
    };
    const update = (patch, record = false, undo = false) => updateUser(user.id, current => {
      if (current.run?.id !== runId || !active.has(runId)) throw Error("当前房间已结束");
      const message = cleanText(patch.message || current.run.message);
      Object.assign(current.run,structuredClone(patch),{updatedAt:now(),message});
      if (patch.phase === "paused" && !("error" in patch)) current.run.error = null;
      if (record) current.history = [{at:now(),message,level:"info"},...(current.history || [])].slice(0,80);
      if (patch.rewards) {
        const result = {id:runId,roomName,difficulty,teamName:run.teamName,at:now(),phase:patch.phase,rows:patch.rewards};
        current.results = [result,...(current.results || []).filter(r => r.id !== runId)].slice(0,10);
        delete current.run.rewards;
      }
      if (undo) current.attempts = current.attempts.filter(a => a.runId !== runId);
    });
    const session = raidSession({
      members, run, now, update, party,
      recheck:async () => {
        const owned=members.filter(m=>!m.guest);
        await queryMembers(user,owned);
        ensureUser(user);
        if(dateParts(now()).date!==today)throw Error("日期已变化，请重新组队");
        for(const m of owned){
          const entry=entries.get(m.id);
          if(!entry||entry.reason||now()-entry.at>90000)throw Error(m.displayName+" · "+(entry?.reason||"请重新查询次数"));
        }
      },
      connect: member => connectMember(user,member),
      finish: async (phase,message,rewards) => {
        try { await update({phase,message,rewards,completedAt:now(),error:null,pendingActions:{}},true); }
        catch (e) { logger?.error("lukeRaid",errorMessage(e)); }
        finally { release(runId); }
        if (!stopped) {
          if (querying.has(user.id)) await querying.get(user.id);
          await refreshEntries(user);
        }
      }
    });
    if(linked)reservations.set(runId,linked.reserve(members));
    for (const key of ids) accountLocks.set(key,runId);
    active.set(runId,session);
    try {
      await updateUser(user.id,current => {
        current.attempts = (current.attempts || []).filter(a => a.week === weekKey(now()));
        current.attempts.push({date:today, week:weekKey(now()), at:now(), ids, runId});
        if(!party)current.difficulty = difficulty;
        current.run = run;
      });
      if (party) {
        session.start().catch(handleFailure).catch(e=>logger?.warn("lukeRaid",errorMessage(e)));
      } else await session.start();
    } catch (error) { return handleFailure(error); }
    async function handleFailure(error) {
      if (session.closed || !active.has(runId)) return userView(user);
      const created = session.created && (!party || session.startSent);
      const stage = currentRun(user.id)?.phase;
      const label = {connecting:"连接账号",creating:"创建房间",joining:"队员入房",assigning:"分队",readying:"队员准备",starting:"开战"};
      const detail = runError(errorMessage(error),label[stage] || "启动攻坚");
      session.close();
      try {
        if (currentRun(user.id)?.id === runId) await update({
          phase:created ? "paused" : party?.cancelled ? "stopped" : "failed", error:party?.cancelled ? null : detail,
          message:created ? "启动中断，请核对官网房间和本次参战记录" : party ? detail.message+"，本次预占已解除" : "尚未建房，本次预占已解除",
          startSent:session.startSent
        },true,!created);
      } finally { release(runId); }
      if(party?.cancelled)return;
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
    if (action === "refresh-entries" && !stopped && !changing.has(user.id)) {
      refreshEntries(user).catch(e => logger?.error("lukeRaid",errorMessage(e)));
      return userView(user);
    }
    if (stopped || changing.has(user.id)) throw Error("正在处理上一项操作，请稍后再试");
    changing.add(user.id);
    try {
      if (["save-team","load-team","delete-team"].includes(action)) {
        await ensureIdle(user.id);
        await updateUser(user.id,state => changeTeam(state,action,input,id));
        return userView(user);
      }
      if (action === "add") return await add(user,input);
      if(action==="link"&&linked){
        await ensureIdle(user.id);
        if(querying.has(user.id))await querying.get(user.id);
        const rows=await linked.link(user.id,ownState(root,user.id).members,input.ids);
        ensureUser(user);
        await insertMembers(user,rows.map(({name,...m})=>({...m,id:id(),displayName:name,team:"",captain:false})));
        refreshEntries(user).catch(e=>logger?.warn("lukeRaid",errorMessage(e)));
        return userView(user);
      }
      if (action === "remove") return await remove(user,String(input.memberId || ""));
      if (action === "team-sizes") return await setTeamSizes(user,input);
      if (action === "auto-assign") return await autoAssign(user);
      if (action === "assign") return await assign(user,input);
      if (action === "open-room") return await start(user,input,freeRoom(input,"luke"));
      if (action === "begin-room" || action === "cancel-room") {
        controlRoom(active.get(currentRun(user.id)?.id)?.party,action,input);
        return userView(user);
      }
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
    for (const member of ownState(root,userId).members) entries.delete(member.id);
    const task = updateQueue.then(() => {
      const next = {...root,users:{...root.users}};
      delete next.users[String(userId)];
      return save(next);
    });
    updateQueue = task.catch(() => {});
    await task;
  }
  const service = { init, view:userView, summary, operate, stopAll, removeUser };
  return service;
}
