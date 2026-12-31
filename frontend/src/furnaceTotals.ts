type Item={name:string;count:number|null}
type Lot={lotId:string;item:string;quantity:number|null;at:number;bidder:string;requestedAt?:number;reserved?:boolean
 winner?:string;price?:number;won?:boolean;status:string;dividends?:{name:string;amount:number;memberIndex?:number}[]}
export type FurnaceRun={bidderIndex?:number;fighterDetached?:boolean;fighterExitConfirmed?:boolean;fighterRewarded?:boolean
 requestedCapacity?:number;roomCapacity?:number|null;hasRoomPassword?:boolean;joinedIds?:string[]
 fighterExitSource?:string;fighterRedStatus?:string;fighterLobbyStatus?:string;roomName?:string
 roomClosed?:boolean;cleanup?:{at:number;message:string};fighterLeaveRequested?:boolean;fighterRemainingOnExit?:number|null
 fighterRemainingBefore?:number;fighterRemainingAfter?:number|null;fighterRemainingAfterLeft?:number|null;fighterRemainingAfterRight?:number|null;battleRosters?:Record<string,string[]>
 ids?:string[];id:string;roomId?:string;at:number;team:string;names:string[];stage:string;state:string;lots:Lot[]
 rewards:{name:string;confirmed:boolean;rewarded?:boolean;items:Item[];medals:Item[]}[]}

type Total={id?:string;name:string;items:Map<string,number>;paid:number;income:number;returned:boolean}
export function furnaceTotals(records:FurnaceRun[]){
 const stats=new Map<string,Total>()
 let unassigned=0
 for(const r of records){
  function player(i:number){
   const id=r.ids?.[i]
   // A guest's display name is not a stable identity across rooms.
   const key=id||('room:'+r.id+':'+i)
   if(!stats.has(key))stats.set(key,{id,name:r.names[i],items:new Map(),paid:0,income:0,returned:false})
   return stats.get(key)!
  }
  r.rewards.forEach((p,i)=>{
   const x=player(i)
   for(const item of [...p.items,...p.medals])if(item.count!=null)x.items.set(item.name,(x.items.get(item.name)||0)+item.count)
  })
  for(const lot of r.lots){
   if(lot.won&&lot.price!=null)player(r.bidderIndex??1).paid+=lot.price
   for(const d of lot.dividends||[]){
    // Older settlements stored names only. Never credit the first namesake by default.
    const i=d.memberIndex??r.names.indexOf(d.name)
    if(!Number.isInteger(i)||i<0||i>=r.names.length||(d.memberIndex==null&&r.names.lastIndexOf(d.name)!==i)){
     unassigned+=d.amount
     continue
    }
    const x=player(i)
    x.income+=d.amount
    x.returned=true
   }
  }
 }
 return {rows:Array.from(stats.values()),unassigned}
}
