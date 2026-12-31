const root = "/qpet/mercenaries";
export const rewardTypes = Object.freeze({
  linghu: "令狐冲", qiuchu: "丘处机", xiaolong: "小龙女", dingchun: "丁春秋",
  weixiaobao: "韦小宝", shaodi: "扫地僧", hebiweng: "鹤笔翁", weiyixiao: "韦一笑", zhaomin: "赵敏",
});

const number = n => Number.isSafeInteger(n) && n >= 0;
const key = x => typeof x === "string" && x.trim() && x === x.trim() && x.length <= 200;
const validId = id => number(id) && id > 0 || key(id) && id !== "0";
const pause = message => ({done: false, message});

// The displayed "可悟道" also counts paid attempts. Only take the explicit
// remaining free quota, never a default derived from the panel's display.
function snapshot(data) {
  const tree = data?.tree, list = data?.mercenaries, slots = data?.cultivationSlots;
  if (![true, 1].includes(data?.unlocked) || !number(tree?.freeRemaining) ||
      !(number(data.version) || key(data.version)) || !Array.isArray(list) ||
      !number(data.capacity) || !data.capacity || list.length > data.capacity ||
      !Array.isArray(slots) || !slots.every(id => id == null || validId(id))) return null;
  const rows = new Map();
  for (const row of list) {
    if (!validId(row?.id) || rows.has(String(row.id))) return null;
    rows.set(String(row.id), row);
  }
  if (data.pendingDrop != null && (!validId(data.pendingDrop.id) || rows.has(String(data.pendingDrop.id)))) return null;
  const free = tree.freeRemaining;
  const limit = tree.freeDailyLimit;
  if (limit != null && (!number(limit) || free > limit)) return null;
  let remaining = free;
  if (tree.remainingChops != null) {
    if (!number(tree.remainingChops)) return null;
    remaining = Math.min(free, tree.remainingChops);
  }
  if (tree.dailyLimit != null && tree.chopCount != null) {
    if (!number(tree.dailyLimit) || !number(tree.chopCount)) return null;
    remaining = Math.max(0, Math.min(remaining, tree.dailyLimit - tree.chopCount));
  }
  const reserved = new Set(slots.filter(id => id != null).map(String));
  // The website uses gold both for exceptional quality and for 10 insight.
  // Select only the three known non-gold qualities, independent of insight.
  const materials = list.filter(m => ["normal", "good", "excellent"].includes(m.quality) &&
    (m.locked === false || m.locked === 0) && !m.equipped && !m.training && !reserved.has(String(m.id)));
  return {
    data, rows, materials, free, limit, remaining,
    gold: list.filter(m => m.quality === "exceptional").length,
    full: list.length >= data.capacity, pending: data.pendingDrop,
    welfare: data.welfare?.claimed === false || data.welfare?.claimed === 0,
    pity: number(tree.pityAvailable) ? tree.pityAvailable : 0,
  };
}

function choose(s, rewardType) {
  if (s.pending && !s.full) return {action: "claim-drop", label: "领取待领佣兵", body: {}};

  // Collect non-gold drops into one dismantle request unless more space is needed now.
  if (s.materials.length && (s.full || !s.remaining)) {
    const valuable = s.materials.some(m => m.quality === "excellent" || m.insight >= 7 ||
      m.level > 1 || m.rejuvenationHistory?.length);
    return {action: "dismantle", label: "分解非金色佣兵", body: {
      mercenaryId: null, materialIds: s.materials.map(m => m.id), confirmConsume: true, confirmValuable: valuable,
    }};
  }
  if (s.full) return;
  if (s.remaining) {
    const times = s.remaining >= 50 ? 50 : s.remaining >= 10 ? 10 : 1;
    return {action: "chop", label: "免费悟道 " + times + " 次", body: {times, stopOnDrop: false}};
  }
  if ((s.welfare || s.pity) && Object.hasOwn(rewardTypes, rewardType) &&
      Array.isArray(s.data.catalog) && s.data.catalog.some(entry => entry?.id === rewardType)) {
    return {action: s.welfare ? "claim-welfare" : "claim-pity", label: s.welfare ? "领取悟道福利" : "领取悟道保底",
      body: {typeId: rewardType}};
  }
}

// Every write returns a new status. Refuse to act on a stale snapshot or on a
// receipt that cannot confirm what happened to the free quota and the roster.
function confirmed(prev, next, {action, body}) {
  if (!next || String(next.data.version) === String(prev.data.version)) return false;
  if (action === "chop") {
    const used = prev.free - next.free, result = next.data.lastChop;
    if (used < 1 || used > body.times || (result?.completed != null && result.completed !== used) ||
        (result?.freeCompleted != null && result.freeCompleted !== used) ||
        (result?.contributionSpent != null && result.contributionSpent !== 0) ||
        (number(prev.data.contribution) && number(next.data.contribution) && prev.data.contribution > next.data.contribution))
      return false;
    // Cross-check the drop log against the roster before a later cleanup
    // could turn a contradictory quality or id into a permanent loss.
    if (result?.drops != null) {
      if (!Array.isArray(result.drops) || result.drops.length > used) return false;
      for (const drop of result.drops) {
        if (!validId(drop?.id) || prev.rows.has(String(drop.id))) return false;
        const row = next.rows.get(String(drop.id)) ||
          (String(next.pending?.id) === String(drop.id) && next.pending);
        if (!row || (drop.quality != null && drop.quality !== row.quality)) return false;
      }
    }
  } else if (prev.free !== next.free) return false;

  const removed = new Set((body.materialIds || []).map(String));
  for (const [id, row] of prev.rows) {
    if (removed.has(id) ? next.rows.has(id) : next.rows.get(id)?.quality !== row.quality) return false;
  }
  if (action === "dismantle")
    return next.rows.size + removed.size === prev.rows.size && prev.pending?.id === next.pending?.id;
  if (action === "claim-drop") {
    const received = next.rows.get(String(prev.pending.id));
    return !next.pending && received && (prev.pending.quality == null || prev.pending.quality === received.quality);
  }
  if (action === "chop") return true;

  const awarded = next.data.mercenaries.some(m => !prev.rows.has(String(m.id)) &&
    m.quality === "exceptional" && m.typeId === body.typeId);
  return awarded && (action === "claim-welfare"
    ? [true, 1].includes(next.data.welfare?.claimed) : next.data.tree.pityAvailable === prev.pity - 1);
}

export async function runInsight(ctx) {
  const data = await ctx.get(root, "查询悟道");
  if (data?.unlocked === false || data?.unlocked === 0) return pause("该账号尚未解锁悟道");
  let s = snapshot(data);
  if (!s) return pause("悟道状态、免费次数或佣兵资料不完整，请到官网核对");
  const type = ctx.options.rewardType;
  let dismantled = ctx.state.dismantled || 0, claimed = ctx.state.claimed || 0;
  const versions = new Set();
  // Each attempt can generate at most one pending drop and one cleanup.
  const maxSteps = 3 * s.remaining + s.pity + 5;
  while (true) {
    const choices = s.pity + Number(s.welfare);
    const info = ["金色 " + s.gold, "今日分解 " + dismantled, "已领 " + claimed];
    if (s.pending) info.push("待领 1");
    if (choices) info.push("自选待领 " + choices);
    const tree = s.data.tree;
    if (number(tree.pityProgress) && number(tree.pityLimit)) info.push("保底 " + tree.pityProgress + "/" + tree.pityLimit);
    ctx.progress({free: s.free, limit: s.limit, count: s.rows.size, capacity: s.data.capacity, detail: info.join(" · ")});
    if (ctx.refresh) return pause("已更新悟道资料");
    const task = choose(s, type);
    if (!task) {
      if (s.full && (s.pending || s.remaining || choices && type))
        return pause("佣兵收藏已满，没有可分解的非金色佣兵，请先腾出位置");
      const note = choices ? type ? "，自选目标不在官网名单中" : "，自选奖励待设置" : "";
      return {done: true, message: (s.free ? "已达今日悟道上限" : "今日免费悟道已完成") + note};
    }
    const version = s.data.version;
    if (versions.size >= maxSteps || versions.has(String(version))) return pause("悟道进度异常，请核对官网记录");
    versions.add(String(version));
    const reply = await ctx.post(root + "/" + task.action, {...task.body, expectedVersion: version}, task.label);
    const next = snapshot(reply);
    if (!confirmed(s, next, task)) return pause(task.label + "结果异常，已停止，请核对官网记录");
    if (task.action === "dismantle") {
      dismantled += task.body.materialIds.length;
      await ctx.set({dismantled});
    } else if (next.rows.size > s.rows.size) {
      // Ordinary drops can go straight into the collection. Count a held
      // drop only once it actually moves into the collection.
      claimed += next.rows.size - s.rows.size;
      await ctx.set({claimed});
    }
    s = next;
  }
}
