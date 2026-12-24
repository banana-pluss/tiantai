import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";

// Territory registration can need a potion on the same game session.
export const refilling = new WeakSet();
const bottles=[
  {itemId:"stamina_small",name:"小瓶体力药水",restore:20},
  {itemId:"stamina_medium",name:"中瓶体力药水",restore:50},
  {itemId:"stamina_large",name:"大瓶体力药水",restore:100}
];
function amount(v) {
  if(typeof v==="string"&&/^\d+$/.test(v))v=Number(v);
  return Number.isSafeInteger(v)&&v>=0?v:null;
}
function unwrap(r){return r?.data?.data??r?.data??r;}
export async function energy(api) {
  const ch=unwrap(await api.get("/qpet/character"));
  const stamina=amount(ch?.stamina),cap=Math.min(300,amount(ch?.max_stamina??ch?.maxStamina??300)??0);
  if(stamina===null||!cap)throw Error("官网未确认当前体力或上限");
  return {stamina,cap};
}
// Members are recreated after settlement. A lower reading in the same round
// must not trigger a second refill for a dose already confirmed by the API.
export function verifyRefills(members){
  for(const m of members){
    if(m.stamina<m.cost&&m.stamina<m.confirmedStamina)
      throw Error(m.name+" 本轮已确认补到 "+m.confirmedStamina+"，复查仅 "+m.stamina+"，未重复用药");
  }
}
async function inventory(m) {
  const items=unwrap(await m.api.get("/qpet/stamina-supply"))?.items;
  if(!items||typeof items!=="object")throw Error(m.name+" 药水库存未确认");
  m.supply=bottles.map(({itemId,name,restore})=>{
    const b=items[itemId];
    if(!b)return {quantity:0,daily:null};
    const quantity=amount(b.quantity),daily=amount(b.dailyRemaining);
    if(quantity===null||(b.dailyRemaining!=null&&daily===null)||(b.restore!=null&&amount(b.restore)!==restore))
      throw Error(m.name+" "+name+" 库存或恢复量未确认");
    return {quantity,daily};
  });
  return m.supply.map(({quantity,daily})=>Math.min(quantity,daily??quantity));
}

// Two medium bottles equal one large. For either parity of medium count,
// the rest consists of 100 and 20, so no array proportional to ticket count.
function maximum([small,medium,large],limit) {
  let best=0;
  for(let odd=0;odd<=Math.min(medium,1)&&50*odd<=limit;odd++){
    const hundreds=Math.min(large+Math.floor((medium-odd)/2),Math.floor((limit-50*odd)/100));
    const units=Math.min(small,Math.floor((limit-50*odd-100*hundreds)/20));
    best=Math.max(best,50*odd+100*hundreds+20*units);
  }
  return best;
}

// Each denomination is a multiple of 10. The least sufficient combination
// overshoots by less than one largest bottle, independent of the route length.
function plan(m,need) {
  let best={gain:Infinity};
  for(const [i,bottle] of bottles.entries()){
    if(!m.stock[i]||m.stamina+bottle.restore>m.cap)continue;
    const stock=m.stock.slice();
    stock[i]--;
    const after=m.stamina+bottle.restore;
    if(after+maximum(stock,m.cap-after)<m.cost)continue;
    for(let gain=Math.ceil(need/10)*10;gain<need+100&&gain<=best.gain;gain+=10){
      const rest=gain-bottle.restore;
      if(rest<0||maximum(stock,rest)!==rest)continue;
      // At equal total recovery prefer the smallest single bottle that
      // already covers this round, otherwise progress with the largest.
      if(gain<best.gain||m.stamina+best.bottle.restore<m.cost)best={bottle,gain};
      break;
    }
  }
  return best;
}

export function demand(m,rounds){
  let total=0;
  for(const step of m.route){
    const take=Math.min(rounds,step.rounds);
    total+=step.cost*take;
    rounds-=take;
  }
  return total;
}

function shortage(m) {
  const available=bottles.filter((_,i)=>m.stock[i]>0);
  const fits=available.filter(b=>b.restore+m.stamina<=m.cap);
  const supply=m.supply?.map(({quantity,daily},i)=>
    bottles[i].name.slice(0,2)+quantity+(daily==null?"":"（今日余 "+daily+"）")).join("、");
  let reason;
  if(!available.length)reason=m.supply?.some(b=>b.quantity>0)?"有库存的药水今日额度已用完":"没有可用的小、中、大瓶药水";
  else if(!fits.length)reason="使用任一可用药水都会超过体力上限 "+m.cap;
  else reason="背包和今日额度内的药水无法在体力上限内补足本轮";
  return Error(m.name+" 体力 "+m.stamina+"/"+m.cap+"，本轮需 "+m.cost+"，全程剩余需 "+m.needed+
    "。"+reason+(supply?"。背包 "+supply:""));
}

// First maximize the playable team prefix, then minimize unused stamina.
export function nextDose(members){
  const coverage=members.map(m=>{
    const gain=m.stock.reduce((sum,n,i)=>sum+n*bottles[i].restore,0);
    let value=m.stamina+gain,possible=0;
    for(const s of m.route){
      const n=s.cost?Math.min(s.rounds,Math.floor(value/s.cost)):s.rounds;
      possible+=n;
      if(n<s.rounds)break;
      value-=n*s.cost;
    }
    if(!possible)throw shortage(m);
    return possible;
  });
  const common=Math.min(...coverage);
  let dose;
  for(const m of members){
    if(m.stamina>=m.cost)continue;
    const {bottle}=plan(m,demand(m,common)-m.stamina);
    if(!bottle)throw shortage(m);
    dose??={m,bottle};
  }
  return dose;
}

export async function prepareEnergy({members,enabled,guard,save,refresh,players,target,delay=sleep}) {
  // Entry can be refused for a single player. Keep the entire team's
  // feasibility check, but only spend bottles for that player.
  const ordered=target?[target,...members.filter(m=>m!==target)]:members;
  const short=()=>members.find(m=>(!target||m===target)&&m.stamina<m.cost);
  if(!short())return;
  if(!enabled)throw Error(short().name+" 体力不足，未开启自动用药");
  if(members.some(m=>refilling.has(m.api)))throw Error("有队员正在补充体力，请稍后再试");
  members.forEach(m=>refilling.add(m.api));
  try{
    // Preflight the entire party before spending anything. Replan after every use.
    for(let n=0;short();n++){
      guard();
      if(n>=60)throw Error("本轮补药次数异常，已停止");
      await refresh();
      verifyRefills(members);
      for(const m of members){
        if(m.cost>m.cap)throw Error(m.name+" 单轮所需体力超过上限");
        m.stock=m.stamina<m.needed?await inventory(m):[0,0,0];
      }
      if(!short())break;
      const {m,bottle}=nextDose(ordered);
      const reason=m.name+" · "+bottle.name;
      const fresh=await energy(m.api);
      if(fresh.stamina!==m.stamina||fresh.cap!==m.cap)continue;
      const before=m.stamina;
      await save({stage:"正在使用 "+reason,pendingPotion:reason,players:players()});
      guard();
      try{
        const result=await m.api.post("/qpet/inventory/use",{
          itemType:"consumable",itemId:bottle.itemId,quantity:1,
          clientRequestId:"qpet-use-item:"+Date.now()+":"+randomUUID().slice(0,8)
        },{retries:0,label:"秘境补充体力"});
        if(result?.success===false)throw Error("官网拒绝用药");
        // A successful write may become visible a little later. Only
        // repeat the read, never the inventory request.
        for(const wait of [0,500,1200]){
          if(wait){guard();await delay(wait);guard();}
          Object.assign(m,await energy(m.api));
          if(m.stamina!==before||result?.success!==true)break;
        }
        if(m.stamina!==before+bottle.restore)throw Error("体力变化不符");
      }catch(e){throw Error(reason+" 结果待核对，未重试 · "+e.message);}
      m.confirmedStamina=m.stamina;
      m.used=(m.used||0)+1;
      await save({stage:reason+" 已确认",pendingPotion:null,players:players()});
    }
  }finally{members.forEach(m=>refilling.delete(m.api));}
}
