import {computed,ref,watch} from 'vue'
import {accounts,request,theme,type Account} from './core'

type EventRow={id:number;time:string;accountName?:string;account?:string;message:string}

export function signState({signin:row}:Account){
 if(!row)return '未知'
 if(row.signed)return '已签到'
 if(row.busy)return '处理中'
 if(!row.ready)return '未就绪'
 if(!row.message||row.message==='今日尚未查询')return '未查询'
 return row.message==='今日可签到'?'待签到':'查看详情'
}

export function useOverviewActivity(){
 const feed=ref<EventRow[]>()
 const logError=ref(false)
 const signed=computed(()=>accounts.value.filter(a=>a.signin?.signed).length)
 const percent=computed(()=>accounts.value.length?Math.round(1000*signed.value/accounts.value.length)/10:0)
 watch(theme,(key,_,cleanup)=>{
  feed.value=undefined
  logError.value=false
  if(key!=='night')return
  let closed=false,pending=false
  async function load(){
   if(pending||document.hidden)return
   pending=true
   try{
    const {rows}=await request<{rows:EventRow[]}>('logs?limit=5')
    if(!closed){feed.value=rows.slice(-5).reverse();logError.value=false}
   }catch{if(!closed){feed.value=undefined;logError.value=true}}
   finally{pending=false}
  }
  void load()
  const timer=window.setInterval(load,15000)
  cleanup(()=>{closed=true;clearInterval(timer)})
 },{immediate:true})
 return {feed,logError,signed,percent}
}
