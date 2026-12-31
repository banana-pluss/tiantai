const root = "/qpet/mercenaries";
export const rewardTypes = Object.freeze({
  linghu: "令狐冲", qiuchu: "丘处机", xiaolong: "小龙女", dingchun: "丁春秋",
  weixiaobao: "韦小宝", shaodi: "扫地僧", hebiweng: "鹤笔翁", weiyixiao: "韦一笑", zhaomin: "赵敏",
});

const number = n => Number.isSafeInteger(n) && n >= 0;
const key = x => typeof x === "string" && x.trim() && x === x.trim() && x.length <= 200;
const validId = id => number(id) && id > 0 || key(id) && id !== "0";
const pause = message => ({done: false, message});

// Match the game's 可悟道 counter. Never assume a default cost or daily cap.
function quota(data) {
  const {tree, contribution} = data;
  const {freeRemaining:free, freeDailyLimit:limit, contributionCost:cost,
    dailyLimit, chopCount, remainingChops} = tree;
  if ([limit, contribution, cost, dailyLimit, chopCount, remainingChops].some(n => n != null && !number(n)))
    return null;
  if (limit != null && free > limit) return null;
  const byCount = dailyLimit != null && chopCount != null ? Math.max(0, dailyLimit - chopCount) : null;
  const slots = remainingChops == null ? byCount : Math.min(remainingChops, byCount ?? remainingChops);
  const funds = number(contribution) && cost > 0 ? Math.floor(contribution / cost) : null;
  // Missing paid-quota inputs cannot authorize spending, even after a free batch.
  const paid = slots == null ? 0 : Math.min(Math.max(0, slots - free), funds ?? 0);
  return {free, limit, cost, contribution, slots, chopCount, dailyLimit,
    remaining:Math.min(free, slots ?? free) + paid,
    incomplete:slots !== 0 && contribution !== 0 && (funds == null || slots == null)};
}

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
  const allowance = quota(data);
  if (!allowance) return null;
  const reserved = new Set(slots.filter(id => id != null).map(String));
  // The website uses gold both for exceptional quality and for 10 insight.
  // Select only the three known non-gold qualities, independent of insight.
  const materials = list.filter(m => ["normal", "good", "excellent"].includes(m.quality) &&
    (m.locked === false || m.locked === 0) && !m.equipped && !m.training && !reserved.has(String(m.id)));
  return {
    data, rows, materials, ...allowance,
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
    const spend = times > s.free ? (times - s.free) * s.cost : 0;
    const label = "悟道 " + times + " 次" + (spend ? "，预计消耗 " + spend + " 菩提贡献" : "（免费）");
    return {action: "chop", label, body: {times, stopOnDrop: false}};
  }
  if ((s.welfare || s.pity) && Object.hasOwn(rewardTypes, rewardType) &&
      Array.isArray(s.data.catalog) && s.data.catalog.some(entry => entry?.id === rewardType)) {
    return {action: s.welfare ? "claim-welfare" : "claim-pity", label: s.welfare ? "领取悟道福利" : "领取悟道保底",
      body: {typeId: rewardType}};
  }
}

// A batch can span the last free attempt, or end early when the roster fills.
// Validate the actual count and balance, not the price of the entire request.
function confirmedRolls(prev, next, requested) {
  const result = next.data.lastChop;
  const countDelta = number(prev.chopCount) && number(next.chopCount) ? next.chopCount - prev.chopCount : null;
  const slotsDelta = number(prev.slots) && number(next.slots) ? prev.slots - next.slots : null;
  const freeUsed = prev.free - next.free;
  const used = result?.completed ?? countDelta ?? slotsDelta ?? freeUsed;
  if (!number(used) || !used || used > requested || used > prev.remaining ||
      (countDelta != null && countDelta !== used) || (slotsDelta != null && slotsDelta !== used) ||
      freeUsed !== Math.min(prev.free, used) ||
      (result?.freeCompleted != null && result.freeCompleted !== freeUsed)) return 0;
  const paid = used - freeUsed, spent = paid ? paid * prev.cost : 0;
  if ((result?.contributionSpent != null && result.contributionSpent !== spent) ||
      (paid && (!number(next.contribution) || next.contribution !== prev.contribution - spent)) ||
      (!paid && number(prev.contribution) && number(next.contribution) && next.contribution < prev.contribution))
    return 0;
  return used;
}

function confirmed(prev, next, {action, body}) {
  if (!next || String(next.data.version) === String(prev.data.version)) return false;
  if (action === "chop") {
    const used = confirmedRolls(prev, next, body.times), result = next.data.lastChop;
    if (!used) return false;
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
  const maxSteps = 3 * (s.slots ?? s.remaining) + s.pity + 5;
  while (true) {
    const choices = s.pity + Number(s.welfare);
    const info = ["金色 " + s.gold, "今日分解 " + dismantled, "已领 " + claimed];
    if (s.pending) info.push("待领 1");
    if (choices) info.push("自选待领 " + choices);
    const tree = s.data.tree;
    if (number(tree.pityProgress) && number(tree.pityLimit)) info.push("保底 " + tree.pityProgress + "/" + tree.pityLimit);
    ctx.progress({free:s.free, limit:s.limit, available:s.remaining, dailyLimit:s.dailyLimit,
      completed:s.chopCount, balance:s.contribution, cost:s.cost, spent:ctx.state.spent || 0,
      count:s.rows.size, capacity:s.data.capacity, detail:info.join(" · ")});
    if (ctx.refresh) return pause("已更新悟道资料");
    const task = choose(s, type);
    if (!task) {
      if (s.full && (s.pending || s.remaining || choices && type))
        return pause("佣兵收藏已满，没有可分解的非金色佣兵，请先腾出位置");
      const note = choices ? type ? "，自选目标不在官网名单中" : "，自选奖励待设置" : "";
      if (s.incomplete) return pause("无法核实菩提贡献、单次消耗或日限，未继续扣费" + note);
      const message = s.slots === 0 ? "已达今日悟道上限" : "今日可用次数已用完，菩提贡献不足一次";
      return {done: true, message: message + note};
    }
    const version = s.data.version;
    if (versions.size >= maxSteps || versions.has(String(version))) return pause("悟道进度异常，请核对官网记录");
    versions.add(String(version));
    const reply = await ctx.post(root + "/" + task.action, {...task.body, expectedVersion: version}, task.label);
    const next = snapshot(reply);
    if (!confirmed(s, next, task)) return pause(task.label + "结果异常，已停止，请核对官网记录");
    if (task.action === "chop" && next.contribution < s.contribution)
      await ctx.set({spent:(ctx.state.spent || 0) + s.contribution - next.contribution});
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
