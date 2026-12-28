import type {BattleReport,DuelRow} from './core'

export function rate(row:DuelRow){
 const n=row.rate
 return row.state==='ready'&&typeof n==='number'&&n>=0&&n<=1?n:null
}

export function duelCategory(row:DuelRow,minPercent:number|null){
 const score=rate(row)
 if(score===null)return row.state==='failed'||row.state==='ready'?'failed':'pending'
 if(row.stale)return 'stale'
 if(minPercent===null)return 'ready'
 // Use the same fractional threshold as filterByWinRate, including exact ties.
 return score>=Math.round(minPercent*10)/1000?'pass':'below'
}

export function matchDuels(rows:DuelRow[],query:string){
 const term=query.trim().toLowerCase()
 if(!term)return rows
 return rows.filter(r=>String(r.enemyId).includes(term)||r.nickname?.toLowerCase().includes(term)||
  r.locations?.some(place=>place.toLowerCase().includes(term)))
}

export function duelTime(row:DuelRow){
 return row.simulatedAt||row.snapshotAt||row.attemptedAt||0
}

export function rankDuels(rows:DuelRow[],order='time'){
 return [...rows].sort((a,b)=>{
  if(order==='time')return duelTime(b)-duelTime(a)
  const x=rate(a),y=rate(b)
  if(x===null||y===null)return Number(x===null)-Number(y===null)
  return order==='asc'?x-y:y-x
 })
}

export function reportGroup(r:BattleReport){
 if(r.final===false)return 'pending'
 return r.tone==='success'?'success':r.tone==='warning'?'warning':'neutral'
}
export const reportLabels={success:'成功',pending:'进行中',warning:'需关注',neutral:'其他'}

export function matchReports(rows:BattleReport[],map:string,query:string){
 const term=query.trim()
 return rows.filter(r=>(!map||r.mapName===map)&&(!term||
  [r.mapName,r.slotName,r.status,r.detail].some(v=>v?.includes(term))))
  .sort((a,b)=>(b.at||0)-(a.at||0))
}
