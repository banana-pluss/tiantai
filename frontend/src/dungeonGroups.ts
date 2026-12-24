// Reserve one distinct premium captain per team before filling any slots.
export function dungeonGroups(ids:string[],size:number,premium:(id:string)=>boolean,allowOthers=false){
 const possible=Math.min(Math.ceil(ids.length/size),Math.floor(ids.length/2))
 const eligible=ids.filter(premium)
 const captains=eligible.slice(0,possible)
 const count=allowOthers?possible:captains.length
 const reserved=new Set(captains)
 const rest=ids.filter(id=>!reserved.has(id))
 const groups:string[][]=[]
 let remaining=ids.length
 for(let i=0;i<count;i++){
  // Leave at least two people for each later team.
  const n=Math.min(size,remaining-2*(count-i-1))
  const leader=captains[i]??rest.shift()!
  groups.push([leader,...rest.splice(0,n-1)])
  remaining-=n
 }
 return {groups,rest,eligible:eligible.length,shortage:possible-captains.length}
}
