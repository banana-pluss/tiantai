const label = x => String(x ?? "").slice(0,100);
const number = x => Number.isSafeInteger(x) && x >= 0 ? x : null;
const id = x => typeof x === "string" || typeof x === "number" ? String(x) : "";
const list = x => Array.isArray(x) ? x : [];

export function rewardsFor(members, data) {
  const items = rows => list(rows).map(item => ({
    name:label(item?.itemName || item?.name || item?.itemId || "未命名物品"),
    count:number(item?.quantity)
  }));
  return members.map(member => {
    const row = list(data).find(r => id(r?.userId) === id(member.userId));
    return {name:member.name, confirmed:!!row, rewarded:row?.rewarded,
      items:items(row?.items), medals:items(row?.goldMedals)};
  });
}

// One instance per game room. Listen on the designated bidder only. A full
// auction snapshot can repeat current and closed lots after every sync.
export function auctionBook({members, now, save, send, autoBid=true, bidderIndex=0}) {
  const lots = new Map();
  let current = "", finished = false, queue = Promise.resolve();
  const bidder = autoBid ? members[bidderIndex] : null;
  function get(lot) {
    const key = id(lot?.lotId);
    if (!key) return;
    if (!lots.has(key)) lots.set(key,{
      lotId:key,item:label(lot.itemName || lot.name || lot.itemId || "拍品"),
      quantity:number(lot.quantity),bidder:bidder?.name||"仅记录",at:now(),status:"等待开拍"
    });
    return lots.get(key);
  }
  function close(item) {
    const row = get(item?.lot);
    if (!row) return;
    const s = item.settlement;
    if (current === row.lotId) current = "";
    if (row.settled) return;
    row.closed = true;
    row.closedAt = now();
    if (!s) { row.status = "结算待核对"; return; }
    row.settled = true;
    row.winner = label(s.winnerName || members.find(m => id(m.userId) === id(s.winnerId))?.name);
    row.price = number(s.amount);
    row.won = !!bidder && s.sold === true && id(s.winnerId) === id(bidder.userId);
    row.status = s.sold ? (row.won ? "竞拍成功" : "他人成交") :
      s.reason === "no_bid" ? "流拍" : "未成交";
    row.dividends = members.map(m => {
      const value = Array.isArray(s.dividends)
        ? s.dividends.find(d => id(d.userId) === id(m.userId))?.amount
        : s.dividends?.[m.userId];
      return {name:m.name,amount:number(value)};
    }).filter(d => d.amount !== null);
  }
  function record(event,p={}) {
    if (finished) return queue;
    for (const lot of list(p.lots)) get(lot);
    for (const item of list(p.closedLots)) close(item);
    if (event === "closed") close(p);
    if (event === "error") {
      const row = lots.get(id(p.lotId) || current);
      if (row?.reserved && !row.closed) row.status = "出价异常，等待结算";
    }
    if (event === "finished" || p.status === "finished") finished = true;
    const row = get(p.currentLot);
    let request;
    if (row && !row.closed && !finished && (event === "started" || event === "update")) {
      current = row.lotId;
      if (p.currentBid != null) {
        row.hasBid = true;
        row.status = bidder && id(p.currentBid.userId) === id(bidder.userId) ? "暂时领先" : "已有出价，不追价";
      } else if (!bidder) {
        row.status = "仅记录，不自动出价";
      } else if ((!p.status || p.status === "active") &&
          Object.hasOwn(p,"currentBid") && !row.reserved && !row.hasBid && !row.skipped) {
        row.reserved = true;
        row.status = "已登记出价，等待确认";
        request = {lotId:p.currentLot.lotId,amount:1,endsAt:Number(p.currentLotEndsAt)};
      } else if (!row.reserved && !row.hasBid) {
        row.status = "等待完整拍品状态";
      }
    }
    const snapshot = structuredClone([...lots.values()]);
    queue = queue.then(async () => {
      await save(snapshot);
      // Re-check after persistence. Never resend when the first bid was ambiguous.
      if (!request || finished || current !== row.lotId || row.hasBid || row.closed) return;
      if (request.endsAt > 0 && request.endsAt <= now()) {
        row.skipped = true;
        row.status = "已过期，跳过";
      } else {
        send({lotId:request.lotId,amount:1});
        row.requestedAt = now();
        if (!row.closed && !row.hasBid) row.status = "已出价 1 经验";
      }
      await save(structuredClone([...lots.values()]));
    });
    return queue;
  }
  return {record, get finished(){return finished;}, drain:() => queue};
}
