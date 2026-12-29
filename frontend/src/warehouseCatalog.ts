export type WarehouseItem = { id:string; name:string; group:string }
export type ExcludedItem = { name:string; quantity:number; reason:string }
type Bag = {
 id:string
 ready:boolean
 warehouseId?:string|null
 updatedAt?:number
 counts:Record<string,number>|null
 excluded?:ExcludedItem[]
}

export const unbound=(row:Bag)=>!!row.updatedAt&&!row.warehouseId

// Apply the account filter before summing. A selected but unread bag must
// not fall back to showing other accounts' stock.
export function warehouseCatalog<T extends Bag>(catalog:WarehouseItem[], bags:T[], selected:ReadonlySet<string>) {
 const ready=bags.filter(row=>row.ready)
 const picked=ready.filter(row=>selected.has(row.id)&&!unbound(row))
 const scope=picked.length?picked:ready
 const quantities=new Map<string,number>()
 const blocked=new Map<string,ExcludedItem>()
 let loaded=0
 for(const bag of scope){
  if(!bag.counts)continue
  loaded++
  for(const [id,count] of Object.entries(bag.counts)){
   if(count>0)quantities.set(id,(quantities.get(id)??0)+count)
  }
  for(const item of bag.excluded??[]){
   const key=JSON.stringify([item.name,item.reason])
   const found=blocked.get(key)
   if(found)found.quantity+=item.quantity
   else blocked.set(key,{...item})
  }
 }
 const items=catalog
  .filter(item=>item.id==='bead'||item.id==='bead-fragment'||quantities.has(item.id))
  .map(item=>({...item,quantity:quantities.get(item.id)??0}))
 return {items,excluded:[...blocked.values()],loaded,scope,picked}
}
