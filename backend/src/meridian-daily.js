const root = "/qpet/meridian";
const shopPath = "/qpet/social/gang/shop";
const read = ctx => ctx.get(root + "/status", "紫府查询");
const pause = message => ({ done: false, message });
const complete = message => ({ done: true, message });
const natural = n => Number.isSafeInteger(n) && n >= 0;
const id = v => (natural(v) && v > 0) || (typeof v === "string" && v.trim() === v && v !== "" && v !== "0");
const yes = v => v === true || v === 1;
const no = v => v === false || v === 0;

// The official codex order and cumulative cultivation thresholds, Lv.1–10.
const powers = ["niou","longxiang","hunyuan","mizong","damo","liangyi","taiji","taixuan",
  "huagong","xisui","douzhuan","ziwei","fumo","xiaowuxiang","kuihua","shenzhao"];
const thresholds = Array.from({ length: 10 }, (_, n) => 30 + 10*n**3 + 60*n**2 + 20*n);
const levelAt = value => Math.max(1, thresholds.filter(floor => value >= floor).length);

// Find the smallest gain that reaches the next level. For equal gains use
// the fewest cards. Only one level's worth is planned before re-ranking slots.
function selectMaterials(cards, need) {
  const options = new Map([[0, []]]);
  for (const card of cards) {
    for (const [sum, chosen] of [...options]) {
      if (sum >= need) continue;
      const gain = sum + card.cultivation;
      const old = options.get(gain);
      if (!old || old.length > chosen.length + 1) options.set(gain, [...chosen, card]);
    }
  }
  let best = Infinity;
  for (const gain of options.keys()) if (gain >= need && gain < best) best = gain;
  return options.get(best) ?? cards;
}

function feedPlan({ cards, pages }) {
  const malformed = { error: "无法核对真诀及装配信息，未融炼" };
  if (!Array.isArray(pages)) return malformed;
  const index = new Map(), equipped = new Set(), backups = new Map();
  for (const card of cards) {
    if (!id(card?.id) || index.has(String(card.id)) || !id(card.powerId) ||
        !natural(card.cultivation) || card.level !== levelAt(card.cultivation)) return malformed;
    index.set(String(card.id), card);
  }
  for (const page of pages) {
    if (!Array.isArray(page?.yang) || !Array.isArray(page.yin)) return malformed;
    for (const slot of [...page.yang, ...page.yin]) {
      if (slot == null) continue;
      if (!id(slot) || !index.has(String(slot))) return malformed;
      equipped.add(index.get(String(slot)));
    }
  }
  for (const card of cards) {
    if (equipped.has(card)) continue;
    if (card.equipped != null && !no(card.equipped)) return malformed;
    const old = backups.get(card.powerId);
    if (!old || card.cultivation > old.cultivation ||
        (card.cultivation === old.cultivation && yes(card.locked))) backups.set(card.powerId, card);
  }
  // Array order breaks ties: equipped yang then yin slots, or codex order
  // when nothing has been equipped. A lock prevents consumption, not growth.
  const pool = equipped.size ? [...equipped] : powers.map(key => backups.get(key)).filter(Boolean);
  const target = pool.filter(card => card.level < thresholds.length).sort((a,b) => a.level - b.level)[0];
  if (!target) return { error: "真诀背包已满，无可升级的目标，请先整理" };
  // Naturally dropped cards are at most Lv.4. Never dismantle higher-level
  // cards, or a new power the current codex does not recognize.
  const spare = cards.filter(card => !equipped.has(card) && backups.get(card.powerId) !== card &&
    no(card.locked) && powers.includes(card.powerId) && card.level <= 4 && card.cultivation > 0);
  if (!spare.length) return { error: "真诀背包已满，没有可安全融炼的重复真诀" };
  const materials = selectMaterials(spare, thresholds[target.level] - target.cultivation);
  return { target, materials };
}

function valid(data) {
  const s = data?.study;
  return yes(data?.unlocked) && (natural(data.version) || id(data.version)) &&
    Array.isArray(data.cards) && natural(data.cardCap) && data.cardCap > 0 && data.cards.length <= data.cardCap &&
    natural(s?.freeRemaining) && natural(s.freeLimit) && natural(s.coupons) &&
    [s.freeRun,s.couponRun].every(v => v == null || yes(v) || no(v)) &&
    !(yes(s.freeRun) && yes(s.couponRun)) && natural(s.npcIndex) &&
    (s.npcIndex > 0) === (yes(s.freeRun) || yes(s.couponRun));
}

function display(ctx, data) {
  const s = data.study, state = ctx.state;
  const parts = ["传法符 " + s.coupons];
  if (natural(s.points)) parts.push("积分 " + s.points);
  if (state.couponBlocked) parts.push("当日加轮已人工核对");
  else if (state.couponStarted) parts.push("已用帮派传法符 1 张");
  else if (natural(state.couponBefore)) parts.push("已购帮派传法符 1 张");
  if (state.fed) parts.push("已融炼 " + state.fed + " 张");
  if (s.npcIndex) parts.push("传法至第 " + (s.npcIndex + 1) + " 位师父");
  ctx.progress({ free: s.freeRemaining, limit: s.freeLimit, count: data.cards.length,
    capacity: data.cardCap, detail: parts.join(" · ") });
}

async function buyCoupon(ctx, before) {
  const shop = await ctx.get(shopPath, "帮派传法符查询");
  const item = shop?.meridianCoupon;
  if (!item) return pause("免费轮已完成，帮派商店暂无传法符");
  const others = [shop.experiencePill, shop.bodyTrainingPill, ...(Array.isArray(shop.pills) ? shop.pills : [])];
  if (!id(shop.gangId) || !id(item.itemId) || item.kind !== "meridian_coupon" ||
      others.some(p => String(p?.itemId) === String(item.itemId)) ||
      (item.name != null && !String(item.name).includes("传法符")) ||
      !natural(item.price) || !natural(shop.balance) ||
      !["day","week"].includes(item.quota?.period) || !natural(item.quota.remaining) ||
      !natural(item.quota.limit) || item.quota.remaining > item.quota.limit)
    return pause("帮派传法符或限购信息不完整，未购买");
  if (!item.quota.remaining) return complete("免费轮已完成，帮派传法符已兑完");
  if (shop.balance < item.price) return pause("免费轮已完成，帮贡不足，未购买传法符");
  await ctx.post(shopPath + "/pill", { gangId: shop.gangId, itemId: item.itemId, price: item.price },
    "购买帮派传法符", { couponBefore: before });
}

function studyAdvanced(prev, next, startCoupon) {
  const a = prev.study, b = next?.study;
  if (!valid(next) || String(next.version) === String(prev.version) ||
      next.cards.length < prev.cards.length || next.cards.length > prev.cards.length + 1 ||
      b.freeRemaining !== a.freeRemaining - Number(!a.npcIndex && !startCoupon) ||
      b.coupons !== a.coupons - Number(startCoupon)) return false;
  const drop = next.lastStudy;
  if (!drop?.empty && drop?.cardId != null && !next.cards.some(card => card?.id === drop.cardId)) return false;
  if (b.npcIndex === 0) return true;
  return b.npcIndex === a.npcIndex + 1 && yes(b.couponRun) === (startCoupon || yes(a.couponRun));
}

function feedConfirmed(prev, next, target, materials) {
  if (!valid(next) || String(next.version) === String(prev.version) ||
      next.cards.length !== prev.cards.length - materials.length ||
      ["freeRemaining","coupons","npcIndex","freeRun","couponRun"].some(k => prev.study[k] !== next.study[k]))
    return false;
  const expected = materials.reduce((sum, c) => sum + c.cultivation, target.cultivation);
  const rows = new Map(next.cards.map(c => [c?.id,c]));
  const consumed = new Set(materials);
  return prev.cards.every(c => {
    if (consumed.has(c)) return !rows.has(c.id);
    const row = rows.get(c.id);
    return row?.powerId === c.powerId && row.cultivation === (c === target ? expected : c.cultivation) &&
      row.level === levelAt(row.cultivation);
  });
}

export async function runMeridian(ctx) {
  let data = await read(ctx);
  if (no(data?.unlocked)) return pause("角色尚未开启紫府");
  if (!valid(data)) return pause("紫府传法状态不完整，请先核对官网");
  // Five masters per run, plus one unfinished run and one optional new
  // coupon run. A full bag can require a feed before each study.
  let remaining = 2 * (data.study.freeRemaining + 2) * 5 + 3;
  while (remaining-- > 0) {
    const s = data.study;
    display(ctx, data);
    if (ctx.refresh) return pause("已刷新紫府进度");
    if (data.cards.length >= data.cardCap) {
      const { target, materials, error } = feedPlan(data);
      if (error) return pause(error);
      const materialCardIds = materials.map(c => c.id);
      const result = await ctx.post(root + "/feed", {
        targetCardId: target.id, materialCardIds, version: data.version,
      }, "紫府均衡融炼");
      if (!feedConfirmed(data, result, target, materials)) return pause("融炼结果与预期不符，请核对真诀背包");
      await ctx.set({ fed: (ctx.state.fed ?? 0) + materials.length });
      data = result;
      continue;
    }
    const startCoupon = !s.npcIndex && !s.freeRemaining;
    if (startCoupon && ctx.state.couponBlocked) return complete("免费轮已完成，今日加轮已人工核对，不再用符");
    if (startCoupon && (!ctx.options.buyCoupon || ctx.state.couponStarted)) {
      return complete(ctx.state.couponStarted ? "今日免费轮与帮派加轮已完成" : "今日免费传法已完成");
    }
    const npcId = data.masters?.[s.npcIndex]?.id;
    if (!id(npcId) && npcId !== 0) return pause("无法确认当前传法师父，请刷新");
    if (startCoupon) {
      if (ctx.state.couponBefore == null) {
        const problem = await buyCoupon(ctx, s.coupons);
        if (problem) return problem;
        data = await read(ctx);
        if (!valid(data) || data.study.coupons !== s.coupons + 1 || data.study.npcIndex ||
            data.study.freeRemaining) return pause("购买后传法符数量或轮次异常，未用符，请到官网核对");
        continue;
      }
      // An existing coupon is never permission to start another paid run.
      if (!natural(ctx.state.couponBefore) || s.coupons !== ctx.state.couponBefore + 1)
        return pause("帮派传法符库存已变化，未再用符，请到官网核对");
    }
    const result = await ctx.post(root + "/study", { npcId, version: data.version },
      startCoupon ? "使用帮派传法符" : s.npcIndex ? "紫府继续传法" : "紫府免费传法",
      startCoupon ? { couponStarted: true } : {});
    if (!studyAdvanced(data, result, startCoupon)) return pause("传法轮次未按预期变化，请核对官网");
    data = result;
  }
  return pause("紫府进度异常，请刷新核对");
}
