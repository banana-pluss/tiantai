// Only keep display fields. Game responses can also contain complete fighter snapshots.
function amount(n) {
  if (typeof n !== "number" && (typeof n !== "string" || !/^\d+$/.test(n))) return null;
  return Number.isSafeInteger(+n) && +n >= 0 ? +n : null;
}
function flip(card) {
  if (!card || typeof card !== "object") return null;
  if (card.flipped === false) return "未翻牌";
  const items = Array.isArray(card.rewards) ? card.rewards : [];
  const labels = items.slice(0,30).map(item => {
    const name = item?.label || item?.equipment?.name || item?.itemName || item?.itemId;
    if (!name) return "";
    const qty = amount(item.quantity);
    return String(name).slice(0,80) + (qty === null ? "" : " × " + qty);
  }).filter(Boolean);
  return labels.length ? (card.isGold ? "金牌 · " : "") + labels.join("、") : null;
}
export function rewardTracker(members) {
  const rows = members.map(m => ({id:m.id,name:m.displayName,team:m.team}));
  function collect(payload) {
    const result = Array.isArray(payload?.playerResults) ? payload.playerResults : [];
    const cards = payload?.lukeFlipRewards;
    for (const [i,m] of members.entries()) {
      const row = rows[i], id = String(m.userId);
      const player = result.find(p => String(p?.userId) === id);
      const phase = player?.phaseOneFlipReward ?? player?.elevatorFlipReward ??
        cards?.phaseOne?.[id] ?? cards?.elevator?.[id] ??
        (["phase_one","phaseOne","elevator"].includes(payload?.lukeFlipStage) ? cards?.[id] : null) ??
        (payload?.transition?.to === "phase_2" ? payload.transition.lukeFlipRewards?.[id] : null);
      const final = player?.completionFlipReward ?? cards?.completion?.[id] ??
        (payload?.lukeFlipStage === "completion" ? cards?.[id] : null);
      if (phase) row.phaseOne = flip(phase) || row.phaseOne;
      if (final) row.completion = flip(final) || row.completion;
      if (!player) continue;
      row.energy = amount(player.lukeEnergy) ?? row.energy;
      row.beans = amount(player.beansEarned) ?? row.beans;
      const bonus = player.antuenBonusReward;
      if (bonus) {
        row.bonus = {shards:amount(bonus.soulShards),beans:amount(bonus.beans)};
      } else if (player.antuenBonusSkippedReason === "antuen_quota_exhausted") {
        row.skipped = true;
      }
    }
  }
  return {collect,rows};
}
