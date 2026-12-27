import {isDeepStrictEqual} from "node:util";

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
  const lots = new Map(), winners = new Map();
  let current = "", finished = false, expected = 0, queue = Promise.resolve();
  const bidder = autoBid ? members[bidderIndex] : null;
  let lastSaved;
  async function persist(){
    const snapshot=structuredClone([...lots.values()]);
    if(isDeepStrictEqual(snapshot,lastSaved))return;
    await save(snapshot);
    lastSaved=snapshot;
  }
  function get(lot) {
    const key = id(lot?.lotId);
    if (!key) return;
    if (!lots.has(key)) lots.set(key,{
      lotId:key,item:label(lot.itemName || lot.name || lot.itemId || "拍品"),
      quantity:number(lot.quantity),bidder:bidder?.name||"仅记录",at:now(),status:"等待开拍"
    });
    return lots.get(key);
  }
  function dividendsFor(s){
    return members.map((m,memberIndex) => {
      const value = Array.isArray(s.dividends)
        ? s.dividends.find(d => id(d?.userId) === id(m.userId))?.amount
        : s.dividends?.[m.userId];
      return {name:m.name,memberIndex,amount:number(value)};
    }).filter(d => d.amount !== null);
  }
  function close(item) {
    const row = get(item?.lot);
    if (!row) return;
    const s = item.settlement;
    if (current === row.lotId) current = "";
    if (row.settled) {
      // The full snapshot can include dividends omitted from the initial sale.
      // Only supplement missing recipients on the exact same sale.
      if(s?.sold===true && winners.get(row.lotId)===id(s.winnerId) && row.price===s.amount){
        for(const d of dividendsFor(s)){
          if(!row.dividends.some(old=>old.memberIndex===d.memberIndex))row.dividends.push(d);
        }
      }
      return;
    }
    row.closed = true;
    row.closedAt = now();
    if (!s || (typeof s.sold!=="boolean" && s.reason!=="no_bid") ||
        (s.sold && (!id(s.winnerId) || number(s.amount)===null))) {
      row.status = "结算待核对";
      return;
    }
    row.settled = true;
    row.winner = label(s.winnerName || members.find(m => id(m.userId) === id(s.winnerId))?.name);
    row.price = number(s.amount);
    row.won = !!bidder && s.sold === true && id(s.winnerId) === id(bidder.userId);
    row.status = s.sold ? (row.won ? "竞拍成功" : "他人成交") :
      s.reason === "no_bid" ? "流拍" : "未成交";
    if(s.sold)winners.set(row.lotId,id(s.winnerId));
    row.dividends=dividendsFor(s);
  }
  function record(event,p={},allowBid=true) {
    // A finish broadcast can overtake the last settlement on another socket.
    // After it arrives, accept missing results only, never reopen a bid.
    if (finished && event!=="closed" && event!=="finished" && !list(p.closedLots).length) return queue;
    if (!finished || event==="finished") {
      expected=Math.max(expected,list(p.lots).length);
      for (const lot of list(p.lots)) get(lot);
    }
    for (const item of list(p.closedLots)) close(item);
    if (event === "closed") close(p);
    if (event === "error") {
      const row = lots.get(id(p.lotId) || current);
      if (row?.reserved && !row.closed) row.status = "出价异常，等待结算";
    }
    if (event === "finished" || p.status === "finished") {
      if(p.currentLot)get(p.currentLot);
      finished=true;
    }
    // An incremental bid update can identify only the lot, without resending its metadata.
    const changedId = p.lotId ?? current;
    const lot = p.currentLot ?? (event==="update" && p.currentBid!=null && changedId ? {lotId:changedId} : undefined);
    const row = !finished ? get(lot) : undefined;
    if (finished) for (const item of lots.values()) {
      if (!item.settled) item.status = "结算待核对";
    }
    let request;
    if (row && !row.closed && !finished && (event === "started" || event === "update")) {
      current = row.lotId;
      if (p.currentBid != null) {
        row.hasBid = true;
        row.status = bidder && id(p.currentBid.userId) === id(bidder.userId) ? "暂时领先" : "已有出价，不追价";
      } else if (!bidder) {
        row.status = "仅记录，不自动出价";
      } else if (allowBid && (!p.status || p.status === "active") &&
          Object.hasOwn(p,"currentBid") && !row.reserved && !row.hasBid && !row.skipped) {
        row.reserved = true;
        row.status = "已登记出价，等待确认";
        request = {lotId:p.currentLot.lotId,amount:1,endsAt:Number(p.currentLotEndsAt)};
      } else if (!row.reserved && !row.hasBid) {
        row.status = "等待完整拍品状态";
      }
    }
    queue = queue.then(async () => {
      await persist();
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
      await persist();
    });
    return queue;
  }
  return {
    record, get finished(){return finished;},
    get incomplete(){return lots.size<Math.max(expected,1) || [...lots.values()].some(row=>!row.settled);},
    drain:() => queue
  };
}
