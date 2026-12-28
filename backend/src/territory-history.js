import {chinaDateKey} from "./utils.js";

const dayMs = 86400000;
const label = p => [p.mapName,p.slotName].filter(Boolean).join(" · ");

// Integrate only matching plots between adjacent, successful personal reads.
// Long pauses, refreshes of the same cached response and missing rates earn nothing.
export function observeLand(previous, holdings, maxGap = 60000) {
  if (!holdings || (!previous?.plots.length && !holdings.plots.length)) return null;
  const {checkedAt:at,plots} = holdings;
  if (at <= (previous?.at || 0)) return null;
  const day = chinaDateKey(at);
  const sameDay = previous?.day === day;
  const next = {day,at,plots,heldMs:sameDay ? previous.heldMs : 0,
    earned:sameDay ? previous.earned : 0, partial:sameDay && previous.partial,
    lastLoss:previous?.lastLoss || null};
  const current = new Map(plots.map((p,i)=>[holdings.keys?.[i] || label(p),p]));
  if (holdings.keys) next.keys=holdings.keys;
  const lost = [], kept = [];
  for (const [i,old] of (previous?.plots || []).entries()) {
    const id=previous.keys?.[i] || label(old);
    if (current.has(id) || plots.some(p=>label(p)===label(old))) kept.push(old);
    else lost.push(label(old));
  }
  if (kept.length && at - previous.at <= maxGap) {
    const interval = at - Math.max(previous.at,Date.parse(day+"T00:00:00+08:00"));
    next.heldMs += interval;
    for (const plot of kept) {
      if (plot.perHour == null) next.partial = true;
      else next.earned += plot.perHour * interval / 3600000;
    }
  }
  if (lost.length) next.lastLoss = {at,places:lost};
  return {next,lost};
}

export function landStats(state, today = chinaDateKey()) {
  const info = state.land;
  return {
    heldMs:info?.day === today ? info.heldMs : 0,
    earned:info?.day === today ? Math.round(info.earned*100)/100 : 0,
    partial:info?.day === today && !!info.partial,
    lastLoss:info?.lastLoss || null,
  };
}

export function appendReport(state,entry) {
  const {steps, ...event} = entry;
  const cutoff = Date.parse(chinaDateKey(entry.at)+"T00:00:00+08:00") - 29 * dayMs;
  // Preserve the best available snapshot when upgrading an existing installation.
  const history = state.history ?? (state.results || []).map(({steps,...r})=>r);
  state.history = [{...event,key:entry.key+"|"+entry.at+"|"+entry.status}, ...history]
    .filter(r=>r.at>=cutoff).slice(0,1500);
}

export function reportsForDay(state,day,now=Date.now()) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || day<chinaDateKey(now-29*dayMs) || day>chinaDateKey(now)) return [];
  const start=Date.parse(day+"T00:00:00+08:00");
  if (!Number.isFinite(start) || chinaDateKey(start)!==day) return [];
  return (state?.history ?? state?.results ?? []).filter(r=>r.at>=start && r.at<start+dayMs).sort((a,b)=>b.at-a.at);
}
