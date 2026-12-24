export const LUKE_CAPACITY = 8;

export function lukeBonus(value = true) {
  if (typeof value !== "boolean") throw Error("请选择是否使用安图恩次数");
  return value;
}

const teams = ["light","dark"];

export function lukeDifficulty(value="hard") {
  if (value !== "easy" && value !== "hard") throw Error("光暗核心难度只能选择简单或困难");
  return value;
}

export function roster(members) {
  return members.filter(m => teams.includes(m.team))
    .map(m => ({id:m.id,team:m.team,captain:m.captain === true}));
}

export function validateTeam(rows) {
  if (rows.length > LUKE_CAPACITY || new Set(rows.map(m => m.id)).size !== rows.length)
    throw Error("房间最多 8 人，角色不可重复");
  for (const team of teams) {
    const group = rows.filter(m => m.team === team);
    const name = team === "light" ? "光队" : "暗队";
    if (!group.length || group.length >= LUKE_CAPACITY) throw Error(name + "需 1–7 人");
    if (group.filter(m => m.captain).length !== 1) throw Error(name + "需要一名队长");
  }
}

export function changeTeam(state,action,input,newId) {
  const saved = state.presets ||= [];
  const index = saved.findIndex(p => p.id === input.presetId);
  const preset = saved[index];
  if ((action !== "save-team" || input.presetId) && !preset) throw Error("队伍已变化，请刷新");
  if (preset && input.revision !== undefined && input.revision !== preset.revision)
    throw Error("这套队伍已在其他窗口更新，请刷新后重新选择");
  if (action === "delete-team") {
    saved.splice(index,1);
    return;
  }
  if (action === "load-team") {
    validateTeam(preset.rows);
    if (preset.rows.some(row => !state.members.some(m => m.id === row.id))) throw Error("该队伍有账号已移除");
    state.difficulty = lukeDifficulty(preset.difficulty);
    state.useAntuen = lukeBonus(preset.useAntuen);
    state.roomName = preset.roomName ?? "";
    for (const m of state.members) {
      const row = preset.rows.find(r => r.id === m.id);
      m.team = row?.team || "";
      m.captain = !!row?.captain;
    }
    state.teamSizes = Object.fromEntries(teams.map(t => [t,preset.rows.filter(r => r.team === t).length]));
    return;
  }
  const name = String(input.name || "").trim();
  if (!name || name.length > 30) throw Error("队伍名称需 1–30 个字符");
  if (saved.some(p => p !== preset && p.name === name)) throw Error("已有同名队伍，请换个名称");
  const rows = roster(state.members);
  validateTeam(rows);
  if (input.roster && JSON.stringify(rows) !== JSON.stringify(input.roster))
    throw Error("当前分队已变化，请刷新后重新保存");
  const difficulty = lukeDifficulty(input.difficulty === undefined ? preset?.difficulty : input.difficulty);
  const useAntuen = lukeBonus(input.useAntuen === undefined ? preset?.useAntuen ?? state.useAntuen : input.useAntuen);
  const roomName = String(input.roomName ?? preset?.roomName ?? "").trim();
  if (roomName.length > 20 || /[\x00-\x1f\x7f]/.test(roomName)) throw Error("房间名最多 20 个字符，不能包含控制字符");
  const config = { difficulty, useAntuen, roomName };
  Object.assign(state, config);
  const record = { name, rows, revision:newId(), ...config };
  if (preset) Object.assign(preset, record);
  else saved.push({id:newId(), ...record});
}
