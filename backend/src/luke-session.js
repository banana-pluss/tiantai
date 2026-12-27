import crypto from "node:crypto";
import { rewardTracker } from "./luke-rewards.js";
import { lukeDifficulty, lukeBonus, LUKE_CAPACITY } from "./luke-roster.js";
import { errorMessage } from "./utils.js";
import { teams, teamName, sameId, rosterMatches, raidSnapshot, completion, routePlan } from "./luke-route.js";

const check = (ok, message) => { if (!ok) throw Error(message); };

// One controller per room. Only the host stream drives routes, avoiding out-of-order
// snapshots from other players. Each participant owns their own replay acknowledgement.
export function raidSession({ members, run, connect, update, report, finish, now, party, recheck }) {
  const difficulty = lukeDifficulty(run.difficulty);
  const useAntuen = lukeBonus(run.useAntuen);
  const mode = difficulty === "easy" ? "简单" : "困难";
  const host = members.find(m => m.team === "light" && m.captain);
  let rewards = rewardTracker(members);
  let resultTimer, finalMap, confirmedResult, ending = false;
  const sockets = new Map();
  const timers = new Set();
  const playback = new Set();
  const roomId = () => ({ roomId: room?.id });
  let room, failure, closed = false, paused = false, started = false, startSent = false;
  let exitRequested = false, leaving = false, disbanded = false;
  const departed = new Set();
  let waiting, poll, scheduled, driving = false, dirty = false;
  let latest, received = 0, serverNow = 0, lastServerTime = 0;
  let pending = run.pendingActions || {};
  let lastProgress = "", progressAt = now(), sharedWait = null;
  const captainSocket = team => sockets.get(members.find(m => m.team === team && m.captain).id);
  const owner = () => sockets.get(host.id);
  const connected = () => !closed && sockets.size === members.filter(m=>!m.guest).length && [...sockets.values()].every(s => s.connected);
  const active = () => started && !ending && connected() && !paused && !failure;
  const matches = p => !p?.roomId || sameId(p.roomId,room?.id);
  const canLeave = () => started && !closed && !ending && !leaving && !!room?.id &&
    members.some(m => !m.guest && !departed.has(m.id) && sockets.get(m.id)?.connected);
  function guard() {
    party?.guard();
    if (failure) throw failure;
    check(!closed && !paused, "攻坚流程已中止");
  }
  function close() {
    closed = true;
    clearTimeout(resultTimer);
    confirmedResult = null;
    waiting?.reject(Error("攻坚连接已结束"));
    clearInterval(poll);
    clearTimeout(scheduled);
    for (const timer of timers) clearTimeout(timer);
    if(party&&room&&!startSent)for(const m of [...members].reverse()){
      const socket=sockets.get(m.id);
      if(socket?.connected)socket.emit("game_leave_room",{...roomId(),userId:m.userId});
    }
    for (const socket of sockets.values()) socket.disconnect();
    sockets.clear();
  }
  function recordFailure(error) {
    paused = true;
    failure = Error(errorMessage(error));
    waiting?.reject(failure);
    return failure;
  }
  async function pause(error) {
    if (closed) return;
    paused = true;
    clearTimeout(scheduled);
    scheduled = null;
    clearInterval(poll);
    await update({ phase: "paused", message: error ? errorMessage(error) : "路线已暂停，继续时将先同步官网状态" }, true);
  }
  function fault(error) {
    if (closed || ending || exitRequested) return;
    if (failure) {
      waiting?.reject(Error(errorMessage(error)));
      return;
    }
    const reason = recordFailure(error);
    if (started) pause(reason).catch(() => close());
  }
  // A disconnect is not proof of leaving. Keep sockets open for the server reply.
  async function leaveMember(m) {
    const socket = sockets.get(m.id);
    if (departed.has(m.id) || disbanded || !socket?.connected || closed || ending) return;
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        for (const [event,handler] of events) socket.off(event,handler);
        resolve();
      };
      const left = p => {
        if (!matches(p) || (p?.userId != null && !sameId(p.userId,m.userId))) return;
        if (p?.success !== false) departed.add(m.id);
        done();
      };
      const closedRoom = p => {
        if (!matches(p)) return;
        disbanded = true;
        done();
      };
      const rejected = p => { if (matches(p)) done(); };
      const events = [
        ["game_left_room",left], ["game_room_closed",closedRoom], ["game_room_disbanded",closedRoom],
        ["game_error",rejected], ["raid_error",rejected], ["disconnect",done]
      ];
      const timer = setTimeout(done,4000);
      for (const [event,handler] of events) socket.on(event,handler);
      try { socket.emit("game_leave_room",{...roomId(),userId:m.userId}); }
      catch { done(); }
    });
  }
  async function leave() {
    check(canLeave(), "当前无法退出，请核对官网房间");
    leaving = true;
    exitRequested = true;
    paused = true;
    clearInterval(poll);
    clearTimeout(scheduled);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    try {
      await update({phase:"leaving",message:"已停止自动推进，正在退出房间"},true);
      const managed = members.filter(m=>!m.guest);
      await Promise.all(managed.filter(m=>m!==host).map(leaveMember));
      await leaveMember(host);
      // A definitive settlement arriving during exit takes precedence.
      if (ending || closed) return false;
      const missing = disbanded ? [] : managed.filter(m=>!departed.has(m.id));
      if (missing.length) {
        const names = missing.map(m=>m.displayName).join("、");
        await update({phase:"paused",message:"退房未确认，请在官网核对：" + names},true);
        return false;
      }
      await update({phase:"stopped",message:"托管账号已退出房间，保留本场参战记录",
        completedAt:now(),pendingActions:{},error:null},true);
      return true;
    } finally { leaving = false; }
  }
  function signal() {
    if (waiting?.ready()) waiting.resolve();
  }
  function until(ready, message, send, timeout=12000) {
    check(!closed && !waiting, "房间正在处理上一条指令");
    return new Promise((resolve, reject) => {
      const done = (fn, arg) => {
        clearTimeout(timer);
        waiting = null;
        fn(arg);
      };
      const timer = setTimeout(() => done(reject, Error(message)), timeout);
      waiting = { ready, resolve: () => done(resolve), reject: err => done(reject, err) };
      try { send(); signal(); } catch (e) { if (waiting) done(reject,e); }
    });
  }
  async function command(socket, event, response, data, accept) {
    let result;
    const receive = p => { if (accept(p)) { result = p; signal(); } };
    socket.on(response, receive);
    try {
      await until(() => !!result, event + " 未收到确认，请核对房间", () => {
        guard();
        check(socket.connected, "队员已掉线");
        socket.emit(event, data);
      });
      guard();
      return result;
    } finally { socket.off(response, receive); }
  }

  function settle(outcome, payload) {
    if (closed) return;
    const reason = payload?.failReason || payload?.message || "官网返回攻坚失败";
    const message = outcome === "complete" ? "光暗核心攻坚已通关" : "攻坚失败 · " + errorMessage(reason);
    close();
    rewards.collect(payload);
    finish(outcome,message,rewards.rows).catch(() => {});
  }
  function waitForResults() {
    if (closed || !finalMap || timers.size || resultTimer) return;
    resultTimer = setTimeout(() => settle(finalMap.outcome,finalMap.state),10000);
  }
  function onReplay(member, socket, battle) {
    if (!startSent || closed || exitRequested || !battle?.runId || !matches(battle)) return;
    if (battle.squadIds?.length && !battle.squadIds.includes(member.team)) return;
    if (!battle.completed && !battle.failed) return;
    const key = member.id + ":" + battle.runId;
    if (playback.has(key)) return;
    const duration = Number(battle.playbackMs || 4000);
    const end = Number(battle.playbackStartedAt || battle.serverNow || now()) + duration;
    const remaining = end - Number(battle.serverNow || now());
    if (!(duration > 0) || !Number.isFinite(remaining) || remaining > 2147483000) return;
    playback.add(key);
    const timer = setTimeout(() => {
      timers.delete(timer);
      waitForResults();
      if (!closed && socket.connected) socket.emit("luke_playback_done", { ...roomId(), runId: battle.runId });
    }, Math.max(0,remaining));
    timers.add(timer);
  }
  function onState(payload) {
    if (closed || !startSent || !matches(payload)) return;
    const state = raidSnapshot(payload);
    if (!state || !matches(state)) return;
    const timestamp = Number(payload.serverNow || state.serverNow || 0);
    if (timestamp && timestamp < lastServerTime) return;
    if (timestamp) lastServerTime = timestamp;
    const outcome = completion(state);
    if (outcome) {
      // Keep the sockets alive through the last replay. The definitive raid_complete
      // event may arrive only after the clients have acknowledged playback.
      // A terminal map can precede the reward event. Wait for the server's
      // playerResults, but never invent drops or issue another combat command.
      ending = true;
      finalMap = {outcome,state};
      waitForResults();
      received = now();
      latest = null;
      return;
    }
    if (!rosterMatches(members, state.squads)) return fault("官网战斗分队或队长与设置不符，已停止推进");
    latest = state;
    received = now();
    serverNow = timestamp || received;
    signal();
    schedule();
  }
  function attach(member, socket) {
    const isHost = member.id === host.id;
    const reject = e => {
      if (!matches(e) || closed) return;
      fault(member.displayName + " · " + errorMessage(e));
    };
    socket.on("game_error", reject);
    socket.on("raid_error", reject);
    socket.on("disconnect", () => fault(member.displayName + " 已掉线，官网远征不支持断线重连，请核对本局"));
    socket.on("luke_room_battle_started", p => onReplay(member,socket,p));
    for (const event of ["raid_prepare","raid_sync_state","luke_raid_state","luke_room_resolved"]) {
      socket.on(event, payload => {
        if (!startSent || closed || exitRequested || !matches(payload)) return;
        rewards.collect(payload);
        const replays = raidSnapshot(payload)?.activeBattleReplays || payload?.activeBattleReplays;
        if (Array.isArray(replays)) for (const b of replays) onReplay(member,socket,{serverNow:payload.serverNow,...b});
        if (isHost) onState(payload);
      });
    }
    socket.on("raid_complete", p => {
      if (closed || !startSent || !matches(p)) return;
      rewards.collect(p);
      const outcome = completion(p) || (Array.isArray(p?.playerResults) ? "complete" : null);
      if (!outcome) {
        if (isHost && !ending) fault("官网已结束攻坚，未确认胜负，请核对结算");
        return;
      }
      if (isHost || !ending || finalMap) {
        finalMap = null;
        ending = true;
        clearTimeout(resultTimer);
        // Wait for teammate rewards, but let shutdown drain a confirmed result
        // immediately. A terminal map without raid_complete remains unconfirmed.
        confirmedResult = () => settle(outcome,p);
        resultTimer = setTimeout(confirmedResult,1000);
      }
    });
    if (!isHost) return;
    party?.observe(socket,()=>room);
    if(party)for(const event of ["game_host_changed","game_room_disbanded","game_you_were_kicked"])
      socket.on(event,p=>{if(room&&matches(p)&&!startSent)fault("房间关闭或房主发生变化，请核对官网");});
    socket.on("game_room_updated", p => {
      if (!sameId(p?.room?.id,room?.id) || closed) return;
      room = { ...room, ...p.room };
      signal();
    });
    socket.on("game_player_ready_changed", p => {
      if (!matches(p) || !room || closed) return;
      const player = room.players?.find(m => sameId(m.id,p.playerId));
      if (player) player.isReady = p.isReady;
      signal();
    });
    socket.on("game_player_left", p => {
      if (matches(p) && members.some(m => sameId(m.userId,p.playerId))) fault("队员已离开房间，请核对官网");
    });
    socket.on("game_room_closed", p => {
      if (!ending && room && matches(p)) fault("官网房间已关闭，请核对结算");
    });
  }

  function schedule() {
    if (!active() || !latest) return;
    if (driving) { dirty = true; return; }
    if (scheduled) return;
    scheduled = setTimeout(async () => {
      scheduled = null;
      if (!active() || !latest) return;
      driving = true;
      try { await drive(); }
      catch (error) { fault(error); }
      finally {
        driving = false;
        if (dirty) { dirty = false; schedule(); }
      }
    }, 150);
  }
  function mapNodes(snapshot) {
    return snapshot.mapInstance.nodes.map(n => ({
      id: String(n.id), name: String(n.name || n.id).slice(0,80), owner: n.owner,
      status: n.battleStatus || n.status, cleared: !!n.cleared
    }));
  }
  async function drive() {
    const snapshot = latest;
    const plan = routePlan(snapshot, pending, serverNow + now() - received, now());
    const nodes = mapNodes(snapshot);
    const firstAck = nodes.find(n => n.owner === "shared" && !n.cleared &&
      Object.keys(snapshot.sharedConfirmations?.[n.id] || {}).length === 1);
    if (sharedWait && plan.commands.some(c => sameId(c.node.id, sharedWait.id)) && firstAck?.id !== sharedWait.id) {
      throw Error("双队确认已失效，请核对官网后再继续");
    }
    if (!firstAck) sharedWait = null;
    else if (firstAck.id !== sharedWait?.id) sharedWait = { id:firstAck.id, at:now() };
    else check(now() - sharedWait.at < 30000, "双队确认已超时，请核对王座协议和队伍状态");
    const progress = JSON.stringify([nodes,snapshot.sharedConfirmations,snapshot.phase2Puzzle?.protocol?.id]);
    const changed = progress !== lastProgress;
    if (changed) { lastProgress = progress; progressAt = now(); }
    if (!plan.commands.length && !changed && now() - progressAt > 90000 &&
        !Object.values(snapshot.squadBusyUntil || {}).some(t => t > serverNow)) {
      throw Error("路线超过 90 秒没有进展，请核对官网战况");
    }
    const message = plan.commands.length ? plan.commands.map(({team,node}) =>
      teamName(team) + "申请进入 " + (node.name || node.id)).join(" · ") :
      plan.message || "同步路线 · 已完成 " + nodes.filter(n => n.cleared).length + "/" + nodes.length;
    const next = plan.pending;
    for (const { team,node } of plan.commands) {
      next[node.id + ":" + team] = {nodeId:String(node.id),team:node.owner,captainTeam:team,at:now()};
    }
    if (!changed && !plan.commands.length && JSON.stringify(next) === JSON.stringify(pending)) return;
    await update({ nodes, pendingActions:next, message }, !!plan.commands.length);
    pending = next;
    if (closed || exitRequested) return;
    if (!active() || snapshot !== latest) {
      // A newer map arrived during persistence. Discard only commands not yet sent.
      for (const {team,node} of plan.commands) delete pending[node.id + ":" + team];
      await update({ pendingActions:pending });
      return;
    }
    for (const {team,node} of plan.commands) {
      guard();
      captainSocket(team).emit("luke_start_node", { ...roomId(), nodeId:node.id });
    }
  }
  function watch() {
    clearInterval(poll);
    progressAt = now();
    poll = setInterval(() => {
      if (!active()) return;
      if (now() - (received || progressAt) > 20000) return fault("未收到官网地图状态，已暂停，请查询房间");
      if (now() - received >= 4000) owner().emit("raid_sync",roomId());
    }, 2000);
  }
  async function sync(resume = false) {
    check(started && connected(), "远征连接已结束或尚未开战，无法同步");
    if (resume) check(paused, "请先暂停当前路线");
    const before = latest;
    await until(() => latest && latest !== before, "官网地图同步超时", () => owner().emit("raid_sync",roomId()));
    check(connected(), "房间已断开");
    if (!resume && paused) {
      await update({nodes:mapNodes(latest)});
      return;
    }
    if (resume) {
      routePlan(latest, pending, serverNow + now() - received, now());
      failure = null;
      sharedWait = null;
      await update({ phase:"running", nodes:mapNodes(latest), message:"已重新核对分队，继续自动路线", error:null },true);
      if (failure || closed) throw failure || Error("房间已断开");
      paused = false;
      if (active()) { watch(); schedule(); }
    }
  }
  function checkDifficulty() {
    const reported = [room.lukeDifficulty,room.raidDifficulty].filter(v => v != null);
    check(reported.length && reported.every(v => v === difficulty),
      "官网未确认所选的"+mode+"难度，未启动");
  }
  function checkLobby() {
    checkDifficulty();
    check(room.gameType === "raid" && room.raidVersion === "luke", "官网未确认光暗核心房间，未启动");
    check(room.lukeAntuenBonusEnabled === useAntuen, "官网未确认所选的安图恩奖励设置，未启动");
    check(room.players?.length <= LUKE_CAPACITY, "光暗房间最多 8 人");
    check(room.players?.length === members.length && members.every(m =>
      room.players.some(p => sameId(p.id,m.userId))), "房间成员与选定名单不符");
  }
  async function prepare() {
    const socket = owner();
    checkLobby();
    report("assigning","正在核对光暗分队和队长");
    guard();
    const assigned = () => rosterMatches(members,room.lukeTeams,true,false);
    const configured = () => rosterMatches(members,room.lukeTeams,true);
    await until(assigned, "官网未确认光暗分队", () => {
      for (const member of members) {
        if (room.lukeTeams?.[member.team]?.some(m => sameId(m.userId,member.userId))) continue;
        socket.emit("luke_assign_team", { ...roomId(), targetUserId:member.userId, team:member.team });
      }
    });
    guard();
    await until(configured, "官网未确认两队队长", () => {
      for (const team of teams) {
        const captain = members.find(m => m.team === team && m.captain);
        if (room.lukeTeams[team].some(m => m.isCaptain && sameId(m.userId,captain.userId))) continue;
        socket.emit("luke_set_captain", { ...roomId(), targetUserId:captain.userId, team });
      }
    });
    report("readying","等待全部队员准备完成");
    guard();
    const ready = m => m.id === host.id || room.players.some(p => sameId(p.id,m.userId) && p.isReady);
    await until(() => members.every(ready), "官网未确认全员准备", () => {
      for (const m of members) if (!m.guest && !ready(m)) sockets.get(m.id).emit("game_player_ready",
        { ...roomId(), userId:m.userId, isReady:true });
    },party?120000:12000);
    guard();
    await update({phase:"starting",message:"全员就绪，正在启动攻坚",startSent:true});
    guard();
    checkLobby();
    check(configured() && members.every(ready) && connected(), "分队或准备状态已变化，未启动");
    party?.running();
    startSent = true;
    const event = await command(socket,"game_start","game_started",{ ...roomId(),userId:host.userId },
      p => matches(p) && (!p.gameType || p.gameType === "raid"));
    if (!latest) onState(event.gameData);
    guard();
    await update({phase:"running",message:mode+"攻坚已启动，正在同步地图",confirmedStart:true},true);
    guard();
    started = true;
    watch();
    owner().emit("raid_sync",roomId());
    schedule();
  }

  let createSent = false;
  async function start() {
    const queue = members.slice();
    async function authenticate() {
      while (queue.length) {
        guard();
        const member = queue.shift();
        const socket = await connect(member);
        if (closed || failure || party?.cancelled) { socket.disconnect(); guard(); }
        sockets.set(member.id,socket);
        attach(member,socket);
      }
    }
    // Authenticate independently, but keep host creation and join acknowledgements ordered.
    try {
      await Promise.all(Array.from({length:Math.min(3,queue.length)},authenticate));
    } catch (error) {
      queue.length = 0;
      throw recordFailure(error);
    }
    report("creating","正在创建"+mode+"房间");
    guard();
    check(connected(), "队员连接已断开");
    const password = party?.password ?? crypto.randomBytes(9).toString("base64url");
    createSent = true;
    const created = await command(owner(),"game_create_room","game_room_created",{
      userId:host.userId, username:host.username, roomName:run.roomName, gameType:"raid", betAmount:0,
      maxPlayers:party?.capacity??members.length, raidVersion:"luke", raidDifficulty:difficulty, lukeAntuenBonusEnabled:useAntuen,
      roomPassword:password
    },p => !!p?.room?.id);
    room = created.room;
    await update({roomId:room.id,phase:"joining",message:"正在加入"+mode+"房间"});
    if (room.lukeDifficulty != null || room.raidDifficulty != null) checkDifficulty();
    if (room.lukeAntuenBonusEnabled != null)
      check(room.lukeAntuenBonusEnabled === useAntuen, "官网房间安图恩奖励设置不符，未启动");
    for (const m of members) {
      if (m.id === host.id) continue;
      const joined = await command(sockets.get(m.id),"game_join_room","game_room_joined",{
        ...roomId(),userId:m.userId,username:m.username,experience:Number(m.gameLobbyExp)||0,roomPassword:password
      },p => sameId(p?.room?.id,room.id));
      room = { ...room,...joined.room };
    }
    if(party){
      await update({phase:"waiting",message:"等待官网玩家加入，确认分队后手动开始"});
      members.push(...await party.hold(members,guard));
      await recheck();
      guard();
      rewards=rewardTracker(members);
      await update({members:members.map(m=>({id:m.id,name:m.displayName,team:m.team,captain:m.captain}))});
    }
    await prepare();
  }
  return {
    start, sync, pause, close, leave, party,
    flushResult() { confirmedResult?.(); },
    get settling() { return !!confirmedResult; },
    get canLeave() { return canLeave(); },
    get canSync() { return started && !ending && !exitRequested && connected(); },
    get created() { return createSent; },
    get startSent() { return startSent; },
    get closed() { return closed; }
  };
}
