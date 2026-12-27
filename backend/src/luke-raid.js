import { freeRoom, controlRoom } from "./free-room.js";
import { connectLobby } from "./game-lobby.js";
import crypto from "node:crypto";
import {unlink} from "node:fs/promises";
import { io } from "./luke-socket-client.js";
import { passwordLogin } from "./account-login.js";
import { errorMessage, readJson, writeJsonAtomic } from "./utils.js";

import { raidSession } from "./luke-session.js";

import { readEntry, parseEntry } from "./luke-entry.js";
import { changeTeam, lukeDifficulty, lukeBonus, LUKE_CAPACITY, roster, validateTeam } from "./luke-roster.js";

const defaultSizes = () => ({ light: 4, dark: 4 });
const VALID_TEAMS = new Set(["light", "dark"]);

const dateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
});
function dateParts(now = Date.now()) {
  const parts = dateFormat.formatToParts(new Date(now));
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
  return old && typeof old === "object" ? old : { members: [], teamSizes: defaultSizes(), run: null, history: [], attempts: [] };
}
// Fixed teams retain the original storage layout. Only run state and locks are shared.
function poolOf(state, free) {
  return free ? state.free ?? {members:[],teamSizes:defaultSizes()} : state;
}
function allMembers(state) {
  return [...state.members, ...(state.free?.members || [])];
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
  const reads = new Map();
  const queues = new Map();
  const roleKey = (user, member) => JSON.stringify([user.id,String(member.userId)]);
  const readPool = (user,member) => JSON.stringify(["luke",user.id,member.id]);
  const pending = (user, pool) => pool.members.some(m=>reads.has(roleKey(user,m)));
  const progress = new Map();
  const codec = storage?.lukeRecovery;
  const recoveryFile = dataFile && (!doc || codec) && dataFile + ".pending" + (codec ? "-" + codec.dataset : "");
  const recovering = new Map();
  let unsavedResult = false, retryTimer, retryDelay=5000, backedUp=false;
  async function backup() {
    if (!recoveryFile) return;
    const records=[...recovering.values()];
    try {
      await writeJsonAtomic(recoveryFile,codec ? codec.encode(records) : records,0o600);
      backedUp=true;
    } catch {
      backedUp=false;
      logger?.warn?.("lukeRaid","未能写入本地结算副本，继续尝试保存主记录");
    }
  }
  async function clearBackup() {
    recovering.clear();
    if (!backedUp) return;
    backedUp=false;
    try { await unlink(recoveryFile); }
    catch(e) { if(e.code!=="ENOENT")logger?.warn?.("lukeRaid","清理本地结算副本失败，重启时将复核原记录"); }
  }
  const save = async next => {
    if (doc) await doc.writeDocument(next);
    else await writeJsonAtomic(dataFile,next,0o600);
    root = next;
    unsavedResult = false;
    clearTimeout(retryTimer);
    retryTimer=undefined;
    retryDelay=5000;
    await clearBackup();
  };
  // Retry the latest document inside the same queue as manual edits. Never
  // reapply a stale snapshot or send another game command.
  function retrySave() {
    if (stopped || retryTimer) return;
    retryTimer=setTimeout(()=>{
      retryTimer=undefined;
      updateQueue=updateQueue.then(async()=>{
        if (!unsavedResult || stopped) return;
        if (!backedUp) await backup();
        await save(root);
      }).catch(()=>{
        retryDelay=Math.min(60000,retryDelay*2);
        retrySave();
      });
    },retryDelay);
    retryTimer.unref();
  }
  function review(run) {
    const {phase,message}=run;
    Object.assign(run,{
      phase:"paused",pendingSettlement:{phase,message},
      message:"本场已结算，结果已暂存。请核对官网后点击「官网已结束，归档记录」确认。"
    });
  }
  // Only the result and the random run identifier are needed. Rebuild
  // participant names from the already persisted, ordered roster on restart.
  async function restore() {
    if (!recoveryFile) return;
    try {
      const raw=await readJson(recoveryFile);
      if (raw==null) return;
      const records=codec ? codec.decode(raw) : raw;
      if (!Array.isArray(records)) throw Error("invalid recovery data");
      backedUp=true;
      for (const state of Object.values(root.users)) {
        const run=state.run;
        if (!run?.startSent || run.pendingSettlement || ["complete","failed","stopped"].includes(run.phase)) continue;
        const record=records.find(r=>r?.id===run.id);
        if (!record || !["complete","failed"].includes(record.phase) ||
            !Array.isArray(record.rows) || record.rows.length!==run.members?.length) continue;
        const {id,phase,at}=record;
        const rows=record.rows.map((row,i)=>{
          const m=run.members[i];
          return {...row,id:m.id,name:m.name,team:m.team};
        });
        const {roomName,difficulty,useAntuen,mode,teamName}=run;
        const result={id,phase,at,roomName,difficulty,useAntuen,mode,teamName,rows};
        state.results=[result,...(state.results||[]).filter(r=>r.id!==id)].slice(0,10);
        Object.assign(run,{phase,message:phase==="complete"?"光暗核心攻坚已通关":"攻坚失败",
          completedAt:at,updatedAt:now(),error:null,pendingActions:{}});
        review(run);
        recovering.set(id,record);
      }
      if (!recovering.size) await clearBackup();
    } catch {
      logger?.error?.("lukeRaid","本地结算副本无法读取，请在官网核对未结束的攻坚");
    }
  }
  // Retry only the same document, inside the write queue. The server has
  // already settled the raid, so a retry must never reconnect or replay it.
  async function saveResult(next, current) {
    const {id,phase,at,rows}=current.results[0];
    recovering.set(id,{id,phase,at,rows:rows.map(({id,name,team,...reward})=>reward)});
    await backup();
    try { await save(next); return; }
    catch (e) { logger?.warn?.("lukeRaid","结算保存失败，重试写入："+errorMessage(e)); }
    try { await save(next); return; }
    catch (e) { logger?.error?.("lukeRaid","结算保存失败，转为待核对："+errorMessage(e)); }
    review(current.run);
    try { await save(next); }
    catch (e) {
      // Keep the review lock and the original result visible even if storage
      // is completely offline. The next successful document write includes it.
      root=next;
      unsavedResult=true;
      retrySave();
      logger?.error?.("lukeRaid","待核对结果写入失败："+errorMessage(e));
    }
  }
  const updateUser = (userId, mutate, settlement=false) => {
    const task = updateQueue.catch(() => {}).then(async () => {
      if (users?.findById && !users.findById(userId)) throw Error("面板用户已移除");
      const next = { ...root, users: { ...(root.users || {}) } };
      const current = JSON.parse(JSON.stringify(ownState(next, userId)));
      next.users[String(userId)] = current;
      mutate(current);
      if(settlement)await saveResult(next,current);
      else await save(next);
      return current;
    });
    updateQueue = task.then(() => undefined, () => undefined);
    return task;
  };
  const updatePool = (userId, free, mutate) => updateUser(userId, state => {
    if (free) state.free ??= { members:[], teamSizes:defaultSizes() };
    mutate(poolOf(state, free));
  });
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
      members: new Set(allMembers(state).map(m=>String(m.userId ?? m.id))).size, teams: (state.presets?.length || 0) + (state.free?.presets?.length || 0),
      running: !!phase && !["complete", "failed", "stopped"].includes(phase),
      review: phase === "paused"
    };
  }
  function poolView(user, pool) {
    return {
      choices:linked?.choices(user.id,pool.members)??[],
      members:pool.members.map(m => ({
        ...publicMember(m), linked:!!m.accountId, quota:quota(m), entry:entries.get(m.id) || null
      })),
      difficulty:pool.difficulty ?? "hard", useAntuen:pool.useAntuen ?? true,
      roomName:pool.roomName ?? "", presets:pool.presets || [],
    };
  }
  function userView(user, knownRunId) {
    const state = ownState(root, user.id);
    const run = state.run && {...state.run,...progress.get(state.run.id)};
    if (unsavedResult && run?.pendingSettlement && recovering.has(run.id)) {
      run.message=backedUp ?
        "存储写入失败，已有本地结算副本，正在自动重试保存。请核对官网后归档。" :
        "存储写入失败，结果仅保留在内存，正在自动重试保存。请勿重启，核对官网后归档。";
    }
    const live = {
      party:active.get(run?.id)?.party?.view(),
      running: !!run && !["complete", "failed", "stopped"].includes(run.phase),
      canLeave: !!active.get(run?.id)?.canLeave,
      canResume: !!active.get(run?.id)?.canSync,
      canRelease: run?.startSent === false,
      run: run ? {
        id: run.id, mode:run.mode ?? "fixed", useAntuen:run.useAntuen ?? true, phase: run.phase, message: run.message || "", roomId: run.roomId || "",
        difficulty:run.difficulty ?? "hard", roomName: run.roomName || "", startedAt: run.startedAt || 0, updatedAt: run.updatedAt || 0,
        error: run.error || null, members: run.members || [], nodes: run.nodes || [],
      } : null,
    };
    // During a run the roster is locked. Return the full view again on exit or run change.
    if (live.running && !run.pendingSettlement && knownRunId === run.id) return {roomOnly:true,...live,party:live.party ?? null};
    const free = poolOf(state,true);
    const refreshingModes = {fixed:pending(user,state),free:pending(user,free)};
    return {
      ...poolView(user,state), free:poolView(user,free), ...live,
      refreshing:refreshingModes.fixed || refreshingModes.free, refreshingModes,
      results:state.results || [], teamSizes:state.teamSizes ?? defaultSizes(),
      history: (state.history || []).slice(0, 20),
    };
  }
  async function init() {
    if (doc) root = await doc.readDocument({ users: {} });
    else root = await readJson(dataFile, { users: {} });
    if (!root || typeof root !== "object" || Array.isArray(root)) root = { users: {} };
    if (!root.users || typeof root.users !== "object" || Array.isArray(root.users)) root.users = {};
    await restore();
    let recovered = recovering.size>0;
    // Older entries had no game IDs. Only the matching run snapshot identifies participants.
    for (const state of Object.values(root.users)) {
      for (const entry of state.attempts || []) {
        if (entry.ids || !state.run || dateParts(state.run.startedAt).date !== entry.date) continue;
        entry.ids = allMembers(state).filter(m => state.run.members?.some(row => row.id === m.id)).map(m => String(m.userId));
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
    if (recovered) {
      try { await save(next); }
      catch(error) {
        if (!recovering.size) throw error;
        root=next;
        unsavedResult=true;
        retrySave();
      }
    }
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
  // Cap all qualification reads for one panel user, including rapid tab switches.
  function enqueue(user, job, urgent) {
    const queue = queues.get(user.id) ?? {active:0, waiting:[]};
    queues.set(user.id,queue);
    return new Promise((resolve,reject)=>{
      const run = () => {
        queue.active++;
        job().then(resolve,reject).finally(()=>{
          queue.active--;
          if (queue.waiting.length) queue.waiting.shift()();
          else if (!queue.active) queues.delete(user.id);
        });
      };
      if (queue.active < 4) run();
      else if (urgent) queue.waiting.unshift(run);
      else queue.waiting.push(run);
    });
  }
  async function readMember(user, member) {
    if (stopped) return;
    member = getMember(user.id,member.id);
    if (!member) return;
    let result;
    try {
      ensureUser(user);
      result = member.accountId ? parseEntry(await linked.read(user.id,member,"/qpet/raid/bean-status",readPool(user,member))) : await fetchEntry({
        apiBase, member, now, readPool:readPool(user,member), network:networkForOwner(user.id) || {},
        inUse:() => accountLocks.has(String(member.userId)),
        persist:patch => updateUser(user.id, state => {
          const current = allMembers(state).find(m => m.id === member.id);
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
    if (!getMember(user.id,member.id)) return;
    const entry = {...result,at:now()};
    for (const m of allMembers(ownState(root,user.id))) {
      if (m.id===member.id || (cacheable(entry) && String(m.userId)===String(member.userId)))
        entries.set(m.id,entry);
    }
  }
  function cacheable(entry) {
    return !entry.reason || (entry.daily && entry.weekly);
  }
  function queryMembers(user, members, purpose="verify") {
    const urgent = purpose === "verify";
    const time = now();
    return Promise.all(members.map(member=>{
      const key = roleKey(user,member);
      const previous = reads.get(key);
      if (previous && !urgent) return previous;
      const entry = entries.get(member.id);
      if (purpose==="auto" && entry && cacheable(entry) &&
          time>=entry.at && time-entry.at<30000 && dateParts(time).date===dateParts(entry.at).date) return;
      // Never substitute a display cache or a different login for a pre-battle check.
      const read = () => enqueue(user,()=>readMember(user,member),urgent);
      const task = (previous ? previous.then(read) : read()).finally(()=>{
        if (reads.get(key)===task) reads.delete(key);
      });
      reads.set(key,task);
      return task;
    }));
  }
  function refreshEntries(user,mode,automatic=false) {
    const state = ownState(root,user.id);
    if (automatic && state.run && !["complete","failed","stopped"].includes(state.run.phase)) return Promise.resolve();
    const members = mode ? poolOf(state,mode==="free").members : allMembers(state);
    return queryMembers(user,members,automatic ? "auto" : "manual");
  }
  async function waitEntries(user,mode) {
    const pool = poolOf(ownState(root,user.id),mode==="free");
    const jobs = pool.members.map(m=>reads.get(roleKey(user,m))).filter(Boolean);
    if (jobs.length) {
      let timer;
      try {
        await Promise.race([Promise.all(jobs),new Promise(resolve=>{timer=setTimeout(resolve,1500);})]);
      } finally { clearTimeout(timer); }
    }
    ensureUser(user);
    return userView(user);
  }
  function refreshParticipants(user,run) {
    const pool = poolOf(ownState(root,user.id),run.mode==="free");
    const selected = pool.members.filter(m=>run.members.some(row=>row.id===m.id));
    for (const m of allMembers(ownState(root,user.id))) {
      if (selected.some(s=>String(s.userId)===String(m.userId))) entries.delete(m.id);
    }
    queryMembers(user,selected).catch(e=>logger?.warn("lukeRaid",errorMessage(e)));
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
    return allMembers(ownState(root, userId)).find((member) => member.id === memberId) || null;
  }
  async function add(user, input, free) {
    ensureUser(user);
    await ensureIdle(user.id);
    const username = String(input.username || "").trim();
    const password = String(input.password || "");
    const displayName = String(input.displayName || "").trim().slice(0,40);
    if (!username || username.length > 80 || !password || password.length > 256) throw Error("请填写有效的游戏账号和密码");
    const state = poolOf(ownState(root, user.id),free);
    if (state.members.some((member) => member.username.toLowerCase() === username.toLowerCase())) throw Error("该游戏账号已在攻坚账号池中");
    const ownerNetwork = networkForOwner(user.id);
    const credentials = await passwordLogin(apiBase, username, password, ownerNetwork);
    ensureUser(user);
    await ensureIdle(user.id);
    const latest = poolOf(ownState(root, user.id),free);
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
    await insertMembers(user,[member],free);
    await queryMembers(user,[member]);
    log(user.id, `攻坚账号已添加：${member.displayName}`);
    return userView(user);
  }
  async function insertMembers(user,members,free){
    await updatePool(user.id,free,next=>{
      for (const member of members) {
        if (next.members.some(m => String(m.userId) === String(member.userId))) throw Error("该游戏角色已在攻坚池");
        const assigned = roster(next.members);
        const sides = [...VALID_TEAMS];
        if (free && assigned.filter(m=>m.team==="light").length > assigned.length / 2) sides.reverse();
        for (const team of sides) {
          if (assigned.length >= LUKE_CAPACITY) break;
          const rows = next.members.filter(m => m.team === team);
          if (rows.length >= LUKE_CAPACITY - 1 || (!free && rows.length >= (next.teamSizes ?? defaultSizes())[team])) continue;
          member.team = team;
          member.captain = !rows.some(m => m.captain);
          break;
        }
        next.members.push(member);
      }
    });
  }
  async function remove(user, memberId, free) {
    ensureUser(user);
    await ensureIdle(user.id);
    const member = poolOf(ownState(root,user.id),free).members.find(m=>m.id===memberId);
    if (!member) throw Error("攻坚账号不存在");
    await updatePool(user.id, free, state => {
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
    if (![light, dark].every((value) => Number.isInteger(value) && value >= 1 && value < LUKE_CAPACITY) || total > LUKE_CAPACITY) throw Error("光暗两队各至少 1 人，房间最多 8 人");
    await updateUser(user.id, (state) => { state.teamSizes = { light, dark }; });
    return userView(user);
  }
  async function autoAssign(user) {
    ensureUser(user);
    await ensureIdle(user.id);
    await updateUser(user.id, (state) => {
      const { light, dark } = state.teamSizes ?? defaultSizes();
      if (light + dark > LUKE_CAPACITY) throw Error("旧分组超过 8 人，请先调整人数");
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
  async function assign(user, input, free) {
    ensureUser(user);
    await ensureIdle(user.id);
    const team = String(input.team || "");
    const memberId = String(input.memberId || "");
    if (team && !VALID_TEAMS.has(team)) throw Error("队伍只能选择光队或暗队");
    await updatePool(user.id, free, (state) => {
      const target = state.members.find((item) => item.id === memberId);
      if (!target) throw Error("当前名单中没有该账号");
      if (team && !target.team && roster(state.members).length >= LUKE_CAPACITY) throw Error("房间最多 8 人");
      if (team && team !== target.team && state.members.filter(m=>m.team===team).length >= LUKE_CAPACITY-1)
        throw Error("请为另一队至少保留 1 个位置");
      const previousTeam = target.team;
      target.team = team;
      if (!team || previousTeam !== team) target.captain = false;
      if (input.captain === true && team) {
        for (const item of state.members) if (item.team === team) item.captain = false;
        target.captain = true;
      } else if (input.captain === false) target.captain = false;
      if (free && previousTeam !== team) {
        for (const side of VALID_TEAMS) {
          const rows = state.members.filter(m=>m.team===side);
          if (rows.length && !rows.some(m=>m.captain)) rows[0].captain = true;
        }
      }
    });
    return userView(user);
  }
  function connectMember(user, member) {
    if(member.accountId)return linked.connect(user.id,member,socketFactory,readPool(user,member));
    return connectLobby(apiBase,member,networkForOwner(user.id) || {},socketFactory,true);
  }
  function release(runId) {
    progress.delete(runId);
    reservations.get(runId)?.();
    reservations.delete(runId);
    active.get(runId)?.close();
    active.delete(runId);
    for (const [key, owner] of accountLocks) if (owner === runId) accountLocks.delete(key);
  }
  async function start(user,input,free = false) {
    await ensureIdle(user.id);
    if (stopped) throw Error("攻坚服务正在关闭");
    const pool = () => poolOf(ownState(root,user.id),free);
    const difficulty = lukeDifficulty(input.difficulty === undefined ? pool().difficulty : input.difficulty);
    const useAntuen = lukeBonus(input.useAntuen === undefined ? pool().useAntuen : input.useAntuen);
    const pick = () => {
      const rows = pool().members.filter(m => VALID_TEAMS.has(m.team));
      validateTeam(rows);
      if (input.roster && JSON.stringify(roster(rows)) !== JSON.stringify(input.roster))
        throw Error("分队已变化，请刷新后重新确认");
      return rows;
    };
    const selected = pick();
    // freeRoom expects the host first. Preserve all explicitly assigned sides and captains.
    const ordered = rows => [
      ...[...VALID_TEAMS].map(team=>rows.find(m=>m.team===team && m.captain)),
      ...rows.filter(m=>!m.captain)
    ];
    const configuredName = input.roomName ?? pool().roomName ?? "";
    const party = free ? freeRoom({...input, roomName:configuredName, difficulty, useAntuen, ids:ordered(selected).map(m=>m.id)}, "luke") : null;
    if (free && input.ids && JSON.stringify(input.ids)!==JSON.stringify(party.ids))
      throw Error("自由组队名单已变化，请重新选择托管账号");
    await queryMembers(user,selected);
    ensureUser(user);
    if (stopped) throw Error("攻坚服务正在关闭");
    const current = pick();
    const members = (free ? ordered(current) : current).map(m=>({...m}));
    const rows = JSON.stringify(roster(current));
    const preset = pool().presets?.find(p => (p.difficulty ?? "hard") === difficulty &&
      (p.useAntuen ?? true) === useAntuen && (p.roomName ?? "") === configuredName && JSON.stringify(p.rows) === rows);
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
    const roomName = String(configuredName || "天台光暗核心-" + today).trim().slice(0,20);
    if (!roomName) throw Error("请填写房间名称");
    const runId = id();
    const run = {
      id:runId, difficulty, useAntuen, mode:free ? "free" : "fixed", teamName:preset?.name || (free ? "自由组队" : "临时分队"), phase:"connecting", message:"正在连接攻坚账号", roomId:"", roomName,
      startedAt:now(), updatedAt:now(), pendingActions:{}, nodes:[], startSent:false,
      members:members.map(m => ({id:m.id,name:m.displayName,team:m.team,captain:m.captain}))
    };
    // Only transient progress labels stay in memory. Room ID, roster, start intent,
    // pending commands and results must still be durable before advancing.
    const report = (phase,message) => {
      if (!active.has(runId)) throw Error("当前房间已结束");
      progress.set(runId,{phase,message,updatedAt:now()});
    };
    const update = (patch, record = false, undo = false) => {
      if (patch.phase) progress.delete(runId);
      return updateUser(user.id, current => {
        if (current.run?.id !== runId || (!active.has(runId)&&!patch.rewards)) throw Error("当前房间已结束");
        const message = cleanText(patch.message || current.run.message);
        Object.assign(current.run,structuredClone(patch),{updatedAt:now(),message});
        if (patch.phase === "paused" && !("error" in patch)) current.run.error = null;
        if (record) current.history = [{at:now(),message,level:"info"},...(current.history || [])].slice(0,80);
        if (patch.rewards) {
          const result = {id:runId,roomName,difficulty,useAntuen,mode:run.mode,teamName:run.teamName,at:now(),phase:patch.phase,rows:patch.rewards};
          current.results = [result,...(current.results || []).filter(r => r.id !== runId)].slice(0,10);
          delete current.run.rewards;
        }
        if (undo) current.attempts = current.attempts.filter(a => a.runId !== runId);
      },!!patch.rewards);
    };
    const session = raidSession({
      members, run, now, update, report, party,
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
        if (!stopped) refreshParticipants(user,run);
      }
    });
    if(linked)reservations.set(runId,linked.reserve(members));
    for (const key of ids) accountLocks.set(key,runId);
    active.set(runId,session);
    try {
      await updateUser(user.id,current => {
        current.attempts = (current.attempts || []).filter(a => a.week === weekKey(now()));
        current.attempts.push({date:today, week:weekKey(now()), at:now(), ids, runId});
        Object.assign(poolOf(current,free),{difficulty,useAntuen,roomName:configuredName ? roomName : ""});
        current.run = run;
      });
      if (party) {
        session.start().catch(handleFailure).catch(e=>logger?.warn("lukeRaid",errorMessage(e)));
      } else await session.start();
    } catch (error) { return handleFailure(error); }
    async function handleFailure(error) {
      if (session.closed || !active.has(runId)) return userView(user);
      const created = session.created && (!party || session.startSent);
      const stage = progress.get(runId)?.phase ?? currentRun(user.id)?.phase;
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
    if (action === "leave-room") {
      if (input.runId !== run.id || !["running","paused"].includes(run.phase) || !session?.canLeave)
        throw Error("当前无法退出，请刷新并核对本次房间");
      if (await session.leave()) {
        release(run.id);
        refreshParticipants(user,run);
      }
    } else if (action === "stop" && run.phase === "running" && session) {
      await session.pause();
    } else if (action === "refresh" && session?.canSync) {
      await session.sync();
    } else if (action === "resume" && run.phase === "paused" && session?.canSync) {
      await session.sync(true);
    } else if (run.phase === "paused" && ["acknowledge-ended","acknowledge-no-room"].includes(action)) {
      if (session?.settling) throw Error("已收到官网结算，请等待保存完成");
      const undo = action === "acknowledge-no-room";
      if (undo && (run.pendingSettlement || (run.startSent !== false && (run.roomId || run.startSent)))) throw Error("已提交开战或结果未知，不能解除次数");
      if (!input.runId) throw Error("请刷新页面后再确认本次房间");
      release(run.id);
      await updateUser(user.id, current => {
        if (current.run?.id !== run.id || current.run.phase !== "paused") throw Error("房间状态已更新");
        if (current.run.pendingSettlement) {
          Object.assign(current.run,current.run.pendingSettlement,{updatedAt:now()});
          delete current.run.pendingSettlement;
          return;
        }
        if (undo) current.attempts = (current.attempts || []).filter(a => a.runId !== run.id);
        Object.assign(current.run,{phase:"stopped",updatedAt:now(),error:null,
          message:undo ? "已核对未开战，解除本场预占" : "已核对房间结束，保留本场参战记录"});
      });
    } else throw Error("当前房间无法执行该操作，请刷新后核对状态");
    return userView(user);
  }
  async function operate(user,action,input={}) {
    ensureUser(user);
    if (input.mode !== undefined && !["fixed","free"].includes(input.mode)) throw Error("组队模式无效");
    if (action === "refresh-entries" && !stopped && !changing.has(user.id)) {
      refreshEntries(user,input.mode,input.automatic===true).catch(e => logger?.error("lukeRaid",errorMessage(e)));
      return userView(user);
    }
    if (stopped || changing.has(user.id)) throw Error("正在处理上一项操作，请稍后再试");
    const free = input.mode === "free";
    if (free && ["start","team-sizes","auto-assign"].includes(action)) throw Error("请在固定队伍页操作");
    if (action === "open-room" && input.mode === "fixed") throw Error("请在自由组队页开房");
    changing.add(user.id);
    try {
      if (["save-team","load-team","delete-team"].includes(action)) {
        await ensureIdle(user.id);
        await updatePool(user.id,free,state => changeTeam(state,action,input,id));
        return userView(user);
      }
      if (action === "add") return await add(user,input,free);
      if(action==="link"&&linked){
        await ensureIdle(user.id);
        const rows=await linked.link(user.id,poolOf(ownState(root,user.id),free).members,input.ids);
        ensureUser(user);
        const added=rows.map(({name,...m})=>({...m,id:id(),displayName:name,team:"",captain:false}));
        await insertMembers(user,added,free);
        queryMembers(user,added,"manual").catch(e=>logger?.warn("lukeRaid",errorMessage(e)));
        return userView(user);
      }
      if (action === "remove") return await remove(user,String(input.memberId || ""),free);
      if (action === "team-sizes") return await setTeamSizes(user,input);
      if (action === "auto-assign") return await autoAssign(user);
      if (action === "assign") return await assign(user,input,free);
      if (action === "open-room") return await start(user,input,true);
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
    clearTimeout(retryTimer);
    for (const [runId,session] of active) {
      session.flushResult();
      release(runId);
    }
    updateQueue = updateQueue.then(async()=>{
      if(unsavedResult)await save(root);
    }).catch(e=>logger?.error?.("lukeRaid","停服前未能保存结算，请核对官网："+errorMessage(e)));
    await updateQueue;
    // init() marks unfinished rooms as paused before accepting new commands.
  }
  async function removeUser(userId) {
    release(currentRun(userId)?.id);
    for (const member of allMembers(ownState(root,userId))) entries.delete(member.id);
    const task = updateQueue.then(() => {
      const next = {...root,users:{...root.users}};
      delete next.users[String(userId)];
      return save(next);
    });
    updateQueue = task.catch(() => {});
    await task;
  }
  const service = { init, view:userView, waitEntries, summary, operate, stopAll, removeUser };
  return service;
}
