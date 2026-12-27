import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from 'vue'
import {message,request,selected} from './core'

// Refresh after the last response, even when a request takes longer than the interval.
export function useAccountRows<T extends {id:string}>(endpoint:string,interval=10000){
 const list=shallowRef<T[]>([]),error=ref(''),loading=ref(true)
 const rows=computed(()=>list.value.filter(row=>!selected.value||row.id===selected.value))
 let disposed=false,version=0,timer:number
 async function load(){
  if(disposed)return
  clearTimeout(timer)
  const current=++version
  try{
   const result=await request<{rows:T[]}>(endpoint)
   if(current===version){list.value=result.rows;error.value=''}
  }catch(e){if(current===version)error.value=message(e)}
  finally{
   if(current===version){
    loading.value=false
    timer=window.setTimeout(poll,interval)
   }
  }
 }
 function poll(){
  if(disposed)return
  if(document.hidden)timer=window.setTimeout(poll,interval)
  else void load()
 }
 onMounted(poll)
 onBeforeUnmount(()=>{disposed=true;version++;clearTimeout(timer)})
 return {rows,error,loading,load}
}
