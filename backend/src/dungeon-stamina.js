import {randomUUID} from "node:crypto";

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
async function inventory(m) {
  const items=unwrap(await m.api.get("/qpet/stamina-supply"))?.items;
  if(!items||typeof items!=="object")throw Error(m.name+" 药水库存未确认");
  return bottles.map(({itemId,restore})=>{
    const b=items[itemId];
    if(!b||b.restore!=null&&amount(b.restore)!==restore)return 0;
    const n=amount(b.quantity)??0;
    return b.dailyRemaining==null?n:Math.min(n,amount(b.dailyRemaining)??0);
  });
}

// Two medium bottles equal one large. For either parity of medium count,
// the rest consists of 100 and 20, so no array proportional to ticket count.
function plan(m,limit) {
  const {stamina,cap,stock:[small,medium,large]}=m;
  let best={gain:0};
  for(let odd=0;odd<=Math.min(medium,1)&&50*odd<=limit;odd++){
    const hundreds=Math.min(large+Math.floor((medium-odd)/2),Math.floor((limit-50*odd)/100));
    const units=Math.min(small,Math.floor((limit-50*odd-100*hundreds)/20));
    const gain=50*odd+100*hundreds+20*units;
    if(gain<=best.gain)continue;
    const counts=[units,odd+2*Math.max(0,hundreds-large),Math.min(large,hundreds)];
    const bottle=bottles.find((b,i)=>counts[i]>0&&stamina+b.restore<=cap);
    if(bottle)best={bottle,gain};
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

// Restrict everyone's budget to the same playable prefix, even when
// teammates have different inventory, daily limits or costs per stage.
export function nextDose(members){
  let rounds=members[0].route.reduce((n,s)=>n+s.rounds,0);
  for(let pass=0;pass<128;pass++){
    let next=rounds,dose;
    for(const m of members){
      const {gain,bottle}=plan(m,demand(m,rounds)-m.stamina);
      let value=m.stamina+gain,possible=0;
      for(const s of m.route){
        const n=s.cost?Math.min(s.rounds,Math.floor(value/s.cost)):s.rounds;
        possible+=n;
        if(n<s.rounds)break;
        value-=n*s.cost;
      }
      if(possible===0)throw Error(m.name+" 体力不足，药水不足、达限或会超出剩余需求");
      next=Math.min(next,possible);
      if(m.stamina<m.cost&&bottle&&!dose)dose={m,bottle};
    }
    if(next===rounds&&dose)return dose;
    rounds=next;
  }
  throw Error("无法确认不浪费药水的补充方案");
}

export async function prepareEnergy({members,enabled,guard,save,refresh,players}) {
  const short=()=>members.find(m=>m.stamina<m.cost);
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
      for(const m of members){
        if(m.cost>m.cap)throw Error(m.name+" 单轮所需体力超过上限");
        m.stock=m.stamina<m.needed?await inventory(m):[0,0,0];
      }
      if(!short())break;
      const {m,bottle}=nextDose(members);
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
        Object.assign(m,await energy(m.api));
        if(m.stamina!==before+bottle.restore)throw Error("体力变化不符");
      }catch(e){throw Error(reason+" 结果待核对，未重试 · "+e.message);}
      m.used=(m.used||0)+1;
      await save({stage:reason+" 已确认",pendingPotion:null,players:players()});
    }
  }finally{members.forEach(m=>refilling.delete(m.api));}
}
