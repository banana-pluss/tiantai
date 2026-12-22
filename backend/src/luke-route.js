// A lobby roster uses lukeTeams. A running raid identifies the same players by squad.
export const teams = ["light", "dark"];
export const teamName = team => team === "light" ? "光队" : "暗队";
export const sameId = (a, b) => a != null && b != null && String(a) === String(b);

export function rosterMatches(members, groups, lobby = false, checkCaptain = true) {
  return teams.every(team => {
    const group = groups?.[team];
    const ids = lobby ? group?.map?.(m => m.userId) : group?.memberIds;
    const expected = members.filter(m => m.team === team);
    if (!Array.isArray(ids) || ids.length !== expected.length ||
        !expected.every(m => ids.some(id => sameId(id, m.userId)))) return false;
    if (!checkCaptain) return true;
    const captains = lobby ? group.filter(m => m.isCaptain).map(m => m.userId) : [group.captainId];
    return captains.length === 1 && sameId(captains[0], expected.find(m => m.captain)?.userId);
  });
}

export function raidSnapshot(payload) {
  const state = payload?.lukeRaidState ?? payload?.state ?? payload?.raidState ?? payload;
  return Array.isArray(state?.mapInstance?.nodes) ? state : null;
}

export function completion(payload) {
  if (payload?.failed || payload?.success === false || payload?.result?.success === false ||
      payload?.stage === "failed" || payload?.phase === "failed") return "failed";
  if (payload?.completed || payload?.success || payload?.result?.success ||
      ["complete", "completed"].includes(payload?.stage ?? payload?.phase)) return "complete";
  return null;
}

const fighting = node => node.status === "fighting" || node.battleStatus === "fighting";
const confirmed = (state, node, team) =>
  Object.hasOwn(state.sharedConfirmations?.[node.id] || {}, team);

// Keep one outstanding command per squad. A missing response never authorizes a retry.
export function routePlan(state, actions, serverTime, now) {
  const nodes = state.mapInstance.nodes;
  const pending = { ...actions };
  const busy = new Set(teams.filter(team => Number(state.squadBusyUntil?.[team]) > serverTime));
  const occupied = new Set();
  const mark = owner => {
    for (const t of teams) if (owner === t || owner === "shared") busy.add(t);
  };
  for (const battle of Object.values(state.activeBattles || {})) {
    if (!["playback", "fighting"].includes(battle?.status)) continue;
    occupied.add(String(battle.nodeId));
    for (const team of battle.squadIds || []) busy.add(team);
  }
  for (const replay of state.activeBattleReplays || []) {
    occupied.add(String(replay.nodeId));
    for (const team of replay.squadIds || []) busy.add(team);
  }
  for (const node of nodes) {
    if (fighting(node) || occupied.has(String(node.id))) mark(node.owner);
  }
  for (const [key, action] of Object.entries(pending)) {
    const node = nodes.find(n => sameId(n.id, action.nodeId));
    if (node && (node.cleared || fighting(node) || occupied.has(String(node.id)) ||
        ["cleared", "completed"].includes(node.status) || confirmed(state, node, action.captainTeam))) {
      delete pending[key];
    } else {
      if (now - action.at >= 30000) throw Error(teamName(action.captainTeam) + "节点回执超时，请核对官网战况");
      mark(action.team);
    }
  }
  const available = nodes.filter(n => !n.optional && !n.cleared && !fighting(n) &&
    !occupied.has(String(n.id)) && n.status === "available");
  const shared = available.find(n => n.owner === "shared" && teams.some(t => confirmed(state,n,t))) ||
    available.find(n => n.owner === "shared");
  const commands = [];
  let message = "";
  if (shared) {
    if (busy.size) return { pending, commands, message: "等待两队结束当前战斗或确认指令" };
    const protocol = shared.id === "p2_outer" ? state.phase2Puzzle?.protocol?.id : "twin";
    if (!["solar", "lunar", "twin"].includes(protocol)) {
      return { pending, commands, message: "等待官网同步王座协议" };
    }
    const [first, second] = protocol === "lunar" ? ["dark", "light"] : teams;
    if (protocol !== "twin" && confirmed(state,shared,second) && !confirmed(state,shared,first)) {
      throw Error("王座确认顺序与协议不符，请核对官网");
    }
    // The second captain acts only after a fresh server acknowledgement for the first.
    const team = [first, second].find(t => !confirmed(state,shared,t));
    if (team) commands.push({ team, node: shared });
    else message = "两队已确认，等待战斗开始";
  } else {
    for (const team of teams) {
      if (busy.has(team)) continue;
      const node = available.find(n => n.owner === team);
      if (node) commands.push({ team, node });
    }
  }
  return { pending, commands, message };
}
