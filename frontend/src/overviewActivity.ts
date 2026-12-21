import {computed,ref,watch} from 'vue'
import {accounts,request,theme,type Sign} from './core'

type EventRow={id:number;time:string;accountName?:string;account?:string;message:string}

export function useOverviewActivity(){
 const signs=ref<Map<string,Sign>>()
 const feed=ref<EventRow[]>()
 const signError=ref(false),logError=ref(false)
 const signed=computed(()=>accounts.value.filter(a=>signs.value?.get(a.id)?.signed).length)
 const percent=computed(()=>accounts.value.length?Math.round(1000*signed.value/accounts.value.length)/10:0)
 function signState(id:string){
  const row=signs.value?.get(id)
  if(!row)return '未知'
  if(row.signed)return '已签到'
  if(row.busy)return '处理中'
  if(!row.ready)return '未就绪'
  if(!row.message||row.message==='今日尚未查询')return '未查询'
  return row.message==='今日可签到'?'待签到':'查看详情'
 }
 // Only read the panel's cached state. Do not trigger any game actions.
 watch(theme,(key,_,cleanup)=>{
  signs.value=feed.value=undefined
  logError.value=signError.value=false
  if(key==='garden'||key==='classic')return
  let closed=false,pending=false
  async function load(){
   if(pending||document.hidden)return
   pending=true
   const tasks=[request<{rows:Sign[]}>('signin').then(({rows})=>{
    if(!closed){signs.value=new Map(rows.map(row=>[row.id,row]));signError.value=false}
   }).catch(()=>{if(!closed){signs.value=undefined;signError.value=true}})]
   if(key==='night')tasks.push(request<{rows:EventRow[]}>('logs?limit=5').then(({rows})=>{
    if(!closed){feed.value=rows.slice(-5).reverse();logError.value=false}
   }).catch(()=>{if(!closed){feed.value=undefined;logError.value=true}}))
   await Promise.all(tasks)
   pending=false
  }
  void load()
  const timer=window.setInterval(load,15000)
  cleanup(()=>{closed=true;clearInterval(timer)})
 },{immediate:true})
 return {signs,signState,feed,signError,logError,signed,percent}
}
