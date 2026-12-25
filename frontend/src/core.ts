import {ref, computed, shallowRef} from 'vue'
import {ElMessage, ElMessageBox} from 'element-plus'
export interface Network {proxy:string;bindIp:string;summary?:string;label?:string;latencyOk?:boolean;latencyMs?:number}
export interface User {id:string;username:string;displayName:string;role:'admin'|'user';managesAll:boolean;enabled:boolean;maxAccounts:number|null;accountCount:number;network:Network;preview?:boolean;theme?:Theme}
export type Numbers=Record<string,number>
export const themes={classic:'经典紫',garden:'田园晨光',night:'暗夜监控',workbench:'蓝白工作台',pixel:'像素农场'} as const
export type Theme=keyof typeof themes
export const theme=computed<Theme>(()=>{
 const key=me.value?.theme
 return key&&Object.hasOwn(themes,key)?key:'classic'
})
export interface Account {
 localExit?:{port:number;label:string}|null
 exitSummary?:string
 id:string;name:string;username:string;ownerName?:string;ownerId?:string;tokenExpiresAt?:string;mode:string;modeText:string
 farmEnabled:boolean;farmStats:Numbers;territoryStats:Numbers;territorySummary:string
 territoryMode?:'paused'|'auto'|'watch'|null;notifyEnabled?:boolean
 signin?:Pick<Sign,'enabled'|'busy'|'ready'|'signed'|'progress'|'message'>
 boss?:{enabled:boolean;busy:boolean;ready:boolean;resting:boolean;needsReview:boolean;checking:boolean;
   contribution:number|null;limit:number|null;books:number|null;inventoryBooks:number|null}
}
export interface Job {name:string;status:string;nextAt:number;lastError?:string;detail?:{summary?:string;error?:string}}
export interface Base {service:string;pid:number;uptimeSec:number;serverTime:number;memoryMB:number;logCount:number}
interface TeamSummary {members:number;teams:number;running:boolean;review:boolean}
export interface Overview extends Base {accounts:Account[];furnace?:TeamSummary;lukeRaid?:TeamSummary}
export interface Crop {id:string;name:string}
export interface Farm {enabled:boolean;crop:Crop;eveningCrop:Crop;crops:Crop[];eveningStartMinutes:number;doubleBeforeHarvest:boolean;accelerateAfterPlant:boolean;christmasPlanEnabled:boolean;harvestWaitMaxSeconds:number;doubleHarvestWaitMaxSeconds:number}
export interface Territory {maps:{name:string;slug:string;selected:boolean}[];autoRegister:boolean;skipAttackWhenHasTerritory:boolean;contributionFilterEnabled:boolean;contributionMin:number;winRateFilterEnabled:boolean;winRateMinPercent:number;winRateAllowUnknown:boolean;restEnabled:boolean;openHourStart:number;openHourEnd:number;readGapMs:number;writeGapMs:number;detailTtlMs:number;maxWritesPerMinute:number;supplyEnabled:boolean;supplyMaxAttempts:number}
export interface WinrateRow {id:number;name:string;cls:string;clsName:string;rank:number|null;level:number|string;rate:number|null;stale:boolean;hasProfile:boolean;willAttack:boolean|null;trials:number;observed:{wins:number;losses:number;samples:number;rate:number|null}|null}
export interface Winrate {job:string|null;stopping:boolean;progress:{label:string;done:number;total:number;message:string;reused:number;startedAt:number};settings:{speed:string;workers:number;quickTrials:number;autoRefreshEnabled:boolean;autoRefreshDays:number;autoRefreshCalc:boolean;lastFullRefreshAt:number};speed:{gap:number;concurrency:number;label:string};workerCount:number;filter:{enabled:boolean;minPercent:number;allowUnknown:boolean};engineReady:boolean;engineError:string;engineVersion:string;engineRetryAt:number;outcomes:{samples:number;wins:number;losses:number;rate:number|null};alerts:{id:string;name:string;simulated:number;observed:number;samples:number;at:number;text:string}[];me:{id:number;name:string;hasProfile:boolean;updated:number};roster:{me:number;meName:string;updated:number;count:number};counts:{roster:number;profiles:number;computed:number;stale:number;missing:number;total:number};rows:WinrateRow[]}
export interface WinratePeer {id:string;name:string;meName:string;hasProfile:boolean;stale:number;computed:number;missing:number;total:number;job:string|null;progress:{label:string;done:number;total:number};autoRefreshEnabled:boolean}
export interface WinratePeers {running:boolean;staleTotal:number;accounts:WinratePeer[]}
export interface Profile {id:string;name:string;webhook:string;keyword:string;label:string;hasSecret?:boolean}
export interface Notify {enabled:boolean;profileId:string;profiles:Profile[];keyword:string;label:string}
export interface Detail extends Base {account:string;name:string;ownerId?:string;ownerName?:string;ownerNetwork?:Network;mode:string;modeText:string;jobs:Job[];farmControl:Farm;territoryControl:Territory;notificationControl:Notify;winrate:Winrate|null;winratePeers?:WinratePeers|null;farm:{stats:Numbers;profit:Numbers|null;yesterdayProfit:Numbers|null};territory:{stats:Numbers;results:{mapName:string;slotName:string;rank?:number;status:string;at:number;final:boolean;tone:string;detail:string}[]}}
export interface Sign {id:string;name:string;enabled:boolean;busy:boolean;ready:boolean;title:string;progress:string;signed:boolean;last:number;message:string;next:number}
export type Page='overview'|'farm'|'territory'|'signin'|'boss'|'lukeRaid'|'dungeon'|'furnace'|'network'|'logs'|'users'|'notify'
export const me=ref<User>(),overview=shallowRef<Overview>(),detail=shallowRef<Detail>(),page=ref<Page>('overview'),selected=ref(''),online=ref(''),egress=ref<Network[]>([])
export const accounts=computed(()=>overview.value?.accounts||[])
export const current=computed(()=>accounts.value.find(a=>a.id===selected.value))
export const stats=computed(()=>detail.value||overview.value)
export const preview=computed(()=>!!me.value?.preview)
export const mode=(s:string)=>({ready:'运行中',disabled:'已停用','waiting-bootstrap':'待登录',error:'异常'}[s]||s||'未知')
export const fmt=(t:string|number|undefined)=>t&&Number.isFinite(+new Date(t))?new Date(t).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'—'
export const query=(id=selected.value)=>id?'?account='+encodeURIComponent(id):''
export const message=(e:unknown)=>e instanceof Error?e.message:'请求失败'
export const busy=ref(new Set<string>())
export async function run(key:string,work:()=>Promise<unknown>,ok=''){
 if(busy.value.has(key))return
 busy.value.add(key)
 try{await work();if(ok)ElMessage.success(ok)}
 catch(e){if(e instanceof Error && me.value)ElMessage.error(e.message)}
 finally{busy.value.delete(key)}
}
export const confirmAction=(msg:string,title='确认操作')=>ElMessageBox.confirm(msg,title,{confirmButtonText:'确认',cancelButtonText:'取消',type:'warning',closeOnClickModal:false})
export const ask=async(title:string,label:string,secret=false,initial='',pattern?:RegExp)=>{
 const r=await ElMessageBox.prompt(label,title,{inputType:secret?'password':'text',inputValue:initial,inputPattern:pattern,inputErrorMessage:'输入格式不正确',confirmButtonText:'确定',cancelButtonText:'取消',closeOnClickModal:false})
 return r.value
}
let session=0
export function reset(){
 session++;me.value=undefined;overview.value=undefined;detail.value=undefined;selected.value='';page.value='overview';egress.value=[];online.value=''
 ElMessageBox.close()
}
export async function request<T=unknown>(url:string,body?:unknown):Promise<T>{
 const epoch=session
 const res=await fetch('/api/'+url,{credentials:'same-origin',...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})})
 const data=await res.json().catch(()=>null)
 if(session!==epoch)throw Error('会话已变化')
 if(res.status===401&&url!=='login')reset()
 if(!res.ok||!data||data.ok===false)throw Error(data?.error||'请求失败 HTTP '+res.status)
 return data as T
}
let rev=0
export async function refresh(){
 const n=++rev,id=selected.value
 try{
  const [all,d]=await Promise.all([request<Overview>('status'),id?request<Detail>('status'+query(id)).catch(e=>{if(message(e).includes('账号不存在'))return undefined;throw e}):undefined])
  if(n!==rev||!me.value||id!==selected.value)return
  overview.value=all; detail.value=d; online.value=''
  if(id&&!all.accounts.some(a=>a.id===id))go('overview','')
 }catch(e){if(n===rev&&me.value)online.value=message(e)}
}
export function go(next:Page,id=selected.value){
 if(next==='overview'||next==='dungeon'||next==='furnace'||next==='lukeRaid')id=''
 if(!id&&['farm','territory','network','notify'].includes(next))id=accounts.value[0]?.id||''
 if(id!==selected.value)detail.value=undefined
 page.value=next;selected.value=id
 if(me.value)sessionStorage.setItem('qpet-view-'+me.value.id,JSON.stringify([next,id]))
 void refresh()
 window.scrollTo(0,0)
}
export async function init(){
 const user=await request<User>('me')
 me.value=user
 await refresh()
 if(!me.value)return
 try{
 const [p,id]=JSON.parse(sessionStorage.getItem('qpet-view-'+user.id)||'[]')
 if(['farm','territory','network','signin','boss','dungeon','furnace','lukeRaid','logs','notify','overview',...(user.role==='admin'?['users']:[])].includes(p)&&(!id||accounts.value.some(a=>a.id===id)))go(p,id)
 }catch{}
 try{egress.value=(await request<{options:Network[]}>('egress-options')).options||[]}catch{}
}
export async function latency(){
 const r=await request<{options:Network[]}>('egress-options/latency',{})
 if(r.options)egress.value=r.options
}
export async function changeNetwork(id:string,net:Network){
 const r=await request<{user?:User;network:Network}>(id?'admin/users/network':'me/network',{id,proxy:net.proxy,bindIp:net.bindIp})
 if(me.value&&(!id||me.value.id===id))me.value.network=r.user?.network||r.network
 await refresh()
}
export async function testNetwork(id:string){
 const {result}=await request<{result:{ip:string;status:number;egress:string}}>(id?'admin/users/network/test':'me/network/test',{id})
 return (result.ip||'IP 未解析')+' · HTTP '+result.status+' · '+(result.egress||'当前出口')
}
