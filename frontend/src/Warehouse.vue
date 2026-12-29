<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,shallowRef,watch} from 'vue'
import {Archive,ExternalLink,PackageOpen,RefreshCw,Search,UsersRound} from 'lucide-vue-next'
import {ElMessage} from 'element-plus'
import {accounts,fmt,me,message,preview,request} from './core'
import {unbound,warehouseCatalog,type WarehouseItem as Item,type ExcludedItem} from './warehouseCatalog'

type Row={
 id:string;name:string;ready:boolean;revision:string;warehouseId:string|null;counts:Record<string,number>|null;updatedAt:number
 busy:boolean;status:'idle'|'refreshing'|'running'|'waiting'|'done'|'error';message:string;waitUntil:number
 success:number;failed:number;skipped:number;retryable:boolean;retryItems:string[];excluded?:ExcludedItem[]
}
type Snapshot={items:Item[];rows:Row[];serverTime:number}
type Action='deposit'|'retry'
type Confirmation={action:Action;targets:Row[];items:Item[]}
const data=shallowRef<Snapshot>(),loading=ref(true),error=ref(''),posting=ref(false)
const rows=computed(()=>data.value?.rows||[])
const owners=computed(()=>new Map(accounts.value.map(a=>[a.id,a.ownerName])))
const working=computed(()=>rows.value.filter(r=>r.busy).length)
const disabled=computed(()=>preview.value||posting.value||!!error.value)
const loaded=(r:Row)=>!!r.updatedAt&&!!r.warehouseId&&!!r.counts
const eligible=computed(()=>rows.value.filter(r=>r.ready&&!unbound(r)))
const pickedItems=picks('items'),pickedAccounts=picks('accounts')
const catalog=computed(()=>warehouseCatalog(data.value?.items||[],rows.value,pickedAccounts.value))
const selectedRows=computed(()=>catalog.value.picked)
const items=computed(()=>catalog.value.items)
const refreshRows=computed(()=>catalog.value.scope)
const scopeLabel=computed(()=>selectedRows.value.length===1 ? selectedRows.value[0].name+' · '+selectedRows.value[0].id :
 selectedRows.value.length?'已选 '+selectedRows.value.length+' 个账号合计':'全部可用账号合计')
const search=ref(''),term=computed(()=>search.value.trim().toLowerCase())
const filtered=computed(()=>items.value.filter(i=>(i.name+' '+i.group).toLowerCase().includes(term.value)))
const excluded=computed(()=>catalog.value.excluded.filter(i=>(i.name+' '+i.reason).toLowerCase().includes(term.value)))
const groups=computed(()=>{
 const groups=new Map<string,typeof filtered.value>()
 for(const item of filtered.value){
  if(!groups.has(item.group))groups.set(item.group,[])
  groups.get(item.group)!.push(item)
 }
 return groups
})

// Keep IDs for items missing from the current bags. Only visible inventory types
// returned by the server are eligible for a new deposit.
function picks(kind:'items'|'accounts'){
 const key='tiantai-warehouse-'+me.value?.id+'-'+kind
 const ids=ref(new Set<string>())
 try{
  const saved=JSON.parse(localStorage.getItem(key)||'[]')
  if(Array.isArray(saved))ids.value=new Set(saved.filter(id=>typeof id==='string'))
 }catch{}
 watch(ids,value=>{
  try{localStorage.setItem(key,JSON.stringify([...value]))}catch{}
 },{deep:true})
 return ids
}
const selectedItems=computed(()=>items.value.filter(i=>pickedItems.value.has(i.id)))
const canDeposit=computed(()=>!disabled.value&&selectedItems.value.length&&selectedRows.value.length&&
 !selectedRows.value.some(r=>r.busy||!loaded(r)))
const toggle=(set:Set<string>,id:string)=>set.has(id)?set.delete(id):set.add(id)
function selectAccounts(invert=false){
 for(const r of eligible.value){
  if(invert)toggle(pickedAccounts.value,r.id)
  else pickedAccounts.value.add(r.id)
 }
}
function previewCount(r:Row){
 return selectedItems.value.reduce((n,i)=>n+(r.counts?.[i.id]||0),0)
}
const total=computed(()=>selectedRows.value.reduce((n,r)=>n+previewCount(r),0))
const unknown=computed(()=>selectedRows.value.filter(r=>!loaded(r)).length)
const labels={idle:'待执行',refreshing:'读取背包',running:'存入中',waiting:'等待中',done:'已完成',error:'未完成'}

const now=ref(0)
let offset=0,disposed=false,timer:number,clock:number,version=0,first=true,selectionTimer:number
function updateClock(){now.value=performance.now()+offset}
function countdown(until:number){
 const seconds=Math.ceil((until-now.value)/1000)
 return seconds>0?'剩 '+seconds+' 秒':'即将继续'
}
async function load(){
 if(disposed||document.hidden)return
 clearTimeout(timer)
 const current=++version
 try{
  const result=await request<Snapshot>('warehouse')
  if(current!==version)return
  data.value=result
  offset=Math.max(offset,result.serverTime-performance.now())
  updateClock()
  error.value=''
  if(first){
   first=false
   refreshInventory()
  }
 }catch(e){if(current===version)error.value=message(e)}
 finally{
  if(current===version){
   loading.value=false
   timer=window.setTimeout(load,working.value?1500:10000)
  }
 }
}
onMounted(()=>{
 document.addEventListener('visibilitychange',load)
 clock=window.setInterval(updateClock,1000)
 void load()
})
onBeforeUnmount(()=>{
 disposed=true
 version++
 document.removeEventListener('visibilitychange',load)
 clearTimeout(timer)
 clearTimeout(selectionTimer)
 clearInterval(clock)
})

const confirmation=shallowRef<Confirmation>(),dialog=ref(false)
function refreshInventory(){
 if(disposed||preview.value||error.value||dialog.value)return
 if(posting.value){
  selectionTimer=window.setTimeout(refreshInventory,250)
  return
 }
 const stale=refreshRows.value.filter(r=>!r.busy&&(!r.updatedAt||r.status!=='error'&&now.value-r.updatedAt>=30000))
 if(stale.length)void submit('refresh',stale)
}
// Switching the scope uses the existing snapshots immediately. Debounce
// consecutive changes so selecting several accounts needs only one refresh.
watch(pickedAccounts,()=>{
 clearTimeout(selectionTimer)
 selectionTimer=window.setTimeout(refreshInventory,250)
},{deep:true})
function confirmDeposit(row?:Row){
 confirmation.value=row?{action:'retry',targets:[row],items:[]}:
  {action:'deposit',targets:selectedRows.value,items:selectedItems.value}
 dialog.value=true
}
async function submit(action:Action|'refresh',targets:Row[],choices:Item[]=[]){
 if(disposed||disabled.value||!targets.length)return
 const ids=targets.map(r=>r.id)
 if(targets.some(r=>{
  const current=rows.value.find(a=>a.id===r.id)
  return !current?.ready||current.busy||(action!=='refresh'&&(!loaded(current)||current.revision!==r.revision))||
   (action==='retry'&&!current.retryable)
 })){
  dialog.value=false
  ElMessage.warning('账号或仓库状态已变化，请重新选择')
  return
 }
 posting.value=true
 try{
  await request('warehouse',{action,accounts:ids,...(action==='deposit'?{items:choices.map(i=>i.id)}:{}),
   ...(action==='refresh'?{}:{confirm:true,revisions:Object.fromEntries(targets.map(r=>[r.id,r.revision]))})})
  if(!disposed&&action!=='refresh')ElMessage.success('已提交 '+ids.length+' 个账号的存入任务')
 }catch(e){if(!disposed)ElMessage.error(message(e))}
 finally{
  dialog.value=false
  await load()
  posting.value=false
 }
}
</script>

<template>
<div class="warning" v-if="error" role="alert">{{error}} <button class="link" @click="load">重新加载</button></div>
<div v-if="loading" class="panel muted">正在读取共享仓库…</div>
<template v-else-if="data">
 <section class="panel warehouse">
  <div class="head">
   <h2><PackageOpen/>选择物品 <sup>已选 {{selectedItems.length}} / {{items.length}} 种</sup></h2>
   <div class="tools">
    <el-input v-model="search" :prefix-icon="Search" placeholder="搜索物品或分类" aria-label="搜索物品或分类" clearable/>
    <button class="link" :disabled="!filtered.length" @click="filtered.forEach(i=>pickedItems.add(i.id))">{{term?'全选结果':'全选'}}</button>
    <button class="link" :disabled="!pickedItems.size" @click="pickedItems.clear()">清空</button>
   </div>
  </div>
  <p class="hint" aria-live="polite"><strong class="bag-scope">{{scopeLabel}}</strong>
   <span v-if="catalog.loaded<refreshRows.length">已读取 {{catalog.loaded}} / {{refreshRows.length}} 个背包，数量仅统计已读取的账号。</span>
   <span v-else-if="refreshRows.some(r=>r.busy)">正在更新背包，当前显示上次读取的数量。</span>
   <span v-else-if="refreshRows.some(r=>r.status==='error')">部分账号有操作未完成，数量以上次读取为准。可在下方刷新背包。</span>
   <span v-else>在下方勾选账号，物品和数量随选择更新。魂珠与魂珠碎片分别勾选，各含全部等级。</span>
   <a class="link" href="https://www.duanwuqiufenmao.top/qpet/inventory" target="_blank" rel="noopener noreferrer">官网背包<ExternalLink/></a>
  </p>
  <div class="catalog" v-if="groups.size">
   <section v-for="[name,group] in groups" :key="name" class="group">
    <strong>{{name}}</strong>
    <div class="choices">
     <el-checkbox v-for="item in group" :key="item.id" :model-value="pickedItems.has(item.id)" border
      :data-item="item.id" @change="toggle(pickedItems,item.id)">{{item.name}}<b class="quantity">{{catalog.loaded?'× '+item.quantity:'—'}}</b></el-checkbox>
    </div>
   </section>
  </div>
  <div class="muted" v-else-if="!excluded.length">没有匹配的物品。<button class="link" @click="search=''">查看全部</button></div>
  <details v-if="excluded.length" class="excluded" :open="!!term">
   <summary>未列入存入清单（{{excluded.length}} 项）</summary>
   <ul>
    <li v-for="(i,index) in excluded" :key="index"><span>{{i.name}} × {{i.quantity}}</span><span>{{i.reason}}</span></li>
   </ul>
  </details>
 </section>

 <section class="panel warehouse">
  <div class="head">
   <h2><UsersRound/>选择账号 <sup>已选 {{selectedRows.length}} / {{eligible.length}} 个</sup></h2>
   <div class="tools">
    <button class="link" :disabled="!eligible.length" @click="selectAccounts()">全选</button>
    <button class="link" :disabled="!eligible.length" @click="selectAccounts(true)">反选</button>
    <button class="link" :disabled="!pickedAccounts.size" @click="pickedAccounts.clear()">清空</button>
    <el-button :disabled="disabled||!refreshRows.length||refreshRows.some(r=>r.busy)" @click="submit('refresh',refreshRows)">
     <RefreshCw :class="{spin:refreshRows.some(r=>r.status==='refreshing')}"/>刷新背包
    </el-button>
   </div>
  </div>
  <p class="hint">刷新已选账号的背包，未勾选时刷新全部。物品会存入各账号在官网绑定的共享仓库。</p>
  <table v-if="rows.length">
   <thead><tr><th>游戏账号</th><th>共享仓库</th><th>背包中的已选物品</th><th>最新进度</th></tr></thead>
   <tbody>
    <tr v-for="r in rows" :key="r.id" :data-account="r.id">
     <td>
      <el-checkbox :disabled="!r.ready||unbound(r)" :model-value="r.ready&&!unbound(r)&&pickedAccounts.has(r.id)"
       @change="toggle(pickedAccounts,r.id)">
       <b>{{r.name}}</b><small>{{r.id}} {{owners.get(r.id)}}</small>
      </el-checkbox>
     </td>
     <td class="destination">
      <span>{{!r.ready?'请启用并登录':r.warehouseId|| (unbound(r)?'未绑定':'待查询')}}</span>
      <button v-if="unbound(r)&&r.ready" class="link" :disabled="disabled||r.busy" @click="submit('refresh',[r])">重新查询</button>
     </td>
     <td class="bag">
      <template v-if="r.counts&&selectedItems.length">
       <details :open="selectedItems.length<=3">
        <summary>{{r.ready&&loaded(r)?'可存':'持有'}} {{previewCount(r)}} 件</summary>
        <div class="quantities"><span v-for="i in selectedItems" :key="i.id">{{i.name}} <b>{{r.counts[i.id]||0}}</b></span></div>
       </details>
      </template>
      <span class="muted" v-else>{{!r.counts?'暂未查询':'请先勾选物品'}}</span>
      <small v-if="r.updatedAt">{{fmt(r.updatedAt)}} 更新</small>
     </td>
     <td class="result">
      <span class="status" :class="{disabled:r.status==='idle',ready:r.status==='done',error:r.status==='error'}">{{labels[r.status]}}</span>
      <b v-if="r.busy&&r.waitUntil" class="countdown">{{countdown(r.waitUntil)}}</b>
      <button v-if="r.retryable&&!r.busy" class="link" :disabled="disabled||!r.ready||!loaded(r)" @click="confirmDeposit(r)">重试失败项</button>
      <div v-if="r.success||r.failed||r.skipped||r.status==='running'" class="counts">
       <span class="good">成功 {{r.success}}</span><span :class="{danger:r.failed}">失败 {{r.failed}}</span><span>跳过 {{r.skipped}}</span>
      </div>
      <small v-if="r.message">{{r.message}}</small>
     </td>
    </tr>
   </tbody>
  </table>
  <div v-else class="empty">请先在账号总览添加游戏账号</div>
 </section>
 <section class="panel checkout" v-if="rows.length">
  <div>
   <strong>{{selectedRows.length}} 个账号 · {{selectedItems.length}} 种物品</strong>
   <small v-if="working" role="status">{{working}} 个账号处理中</small>
   <small v-else-if="unknown">{{unknown}} 个账号待查询，请先刷新背包</small>
   <small v-else-if="selectedRows.length&&selectedItems.length">预计存入 {{total}} 件</small>
   <small v-else>请选择物品和账号</small>
  </div>
  <el-button type="primary" :disabled="!canDeposit" @click="confirmDeposit()"><Archive/>一键存入共享仓库</el-button>
 </section>

 <el-dialog v-model="dialog" :title="confirmation?.action==='retry'?'重试失败项':'确认存入共享仓库'"
  width="min(485px,92vw)" :close-on-click-modal="false" :show-close="!posting" :close-on-press-escape="!posting"
  @closed="confirmation=undefined">
  <template v-if="confirmation">
   <div class="review">
    <b>{{confirmation.targets.length}} 个账号</b>
    <ul><li v-for="r in confirmation.targets" :key="r.id">{{r.name}}（{{r.id}}） → {{r.warehouseId||'官网绑定的仓库'}}</li></ul>
    <b v-if="confirmation.action==='retry'">仅重试上次失败的物品</b>
    <b v-else>{{confirmation.items.length}} 种物品</b>
    <p>{{(confirmation.action==='retry'?confirmation.targets[0].retryItems:confirmation.items.map(i=>i.name)).join('、')}}</p>
   </div>
   <p class="hint">{{confirmation.action==='retry'?'重新查询背包后，仅提交上次失败的部分。':'以执行时的背包为准，存入所选种类的全部可存数量。魂珠和魂珠碎片分别选择，各含全部等级。'}}</p>
   <div class="actions">
    <el-button :disabled="posting" @click="dialog=false">取消</el-button>
    <el-button type="primary" :loading="posting" :disabled="disabled" @click="submit(confirmation.action,confirmation.targets,confirmation.items)">确认存入</el-button>
   </div>
  </template>
 </el-dialog>
</template>
</template>

<style scoped>
.warehouse{container-type:inline-size}
.tools,.counts,.quantities,.checkout{display:flex;align-items:center;flex-wrap:wrap;gap:8px 14px}
.tools{min-width:0}
.tools .el-input{width:210px}
.bag-scope{color:var(--brand);margin-right:10px;overflow-wrap:anywhere}
.quantity{margin-left:6px;white-space:nowrap;font-variant-numeric:tabular-nums}
.excluded{margin-top:14px;border-top:1px solid var(--line);padding-top:12px}
.excluded summary{color:var(--soft);font-size:13px}
.excluded ul{margin:8px 0 0;padding:0;max-height:180px;overflow:auto}
.excluded li{display:flex;justify-content:space-between;gap:12px;padding:6px 3px;overflow-wrap:anywhere}
.excluded li span:last-child{color:var(--soft);text-align:right}
.catalog{max-height:min(39dvh,360px);overflow:auto;padding-right:3px}
.group{display:grid;grid-template-columns:90px 1fr;gap:10px}
.group+.group{margin-top:10px}
.group strong{font-size:13px;line-height:36px;color:var(--soft);overflow-wrap:anywhere}
.choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(142px,1fr));gap:8px}
.warehouse .el-checkbox{height:auto;min-height:36px;margin:0;white-space:normal}
.warehouse :deep(.el-checkbox__label){min-width:0;overflow-wrap:anywhere;line-height:1.5}
.choices .el-checkbox{padding:6px 10px}
.choices .el-checkbox:hover{border-color:var(--brand)}
table{table-layout:fixed}
th,td{white-space:normal;overflow-wrap:anywhere;padding:13px 10px}
th:first-child{width:23%}
th:nth-child(2){width:17%}
th:last-child{width:31%}
td small{max-width:none}
td .el-checkbox{width:100%;margin-right:0}
td .el-checkbox.is-checked b,summary,.countdown{color:var(--brand)}
.destination .link{display:block;margin-top:5px}
summary{cursor:pointer;font-weight:600}
.quantities,.counts{margin-top:6px;gap:4px 12px}
.quantities{max-height:130px;overflow:auto}
.quantities b{font-size:inherit}
.countdown,.result .link{margin-left:8px}
.checkout{position:sticky;bottom:10px;z-index:5;justify-content:space-between;padding:14px 23px;box-shadow:0 5px 22px #2733691a}
.checkout strong{font-size:15px}
.checkout small{margin-top:3px}
.review{overflow:auto;overflow-wrap:anywhere;line-height:1.75;max-height:42dvh}
.review ul{padding-left:18px;margin:3px 0 10px}
@container(max-width:730px){
 .tools{width:100%}
 .tools .el-input{flex:1;min-width:130px}
 .tools .el-button{margin-left:auto}
 .group{display:block}
 .group strong{line-height:1.5;display:block;margin-bottom:6px}
 .choices{grid-template-columns:repeat(auto-fill,minmax(122px,1fr))}
 table,tbody{display:block}
 thead{display:none}
 tr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;padding:14px 0;border-top:1px solid var(--line)}
 tr:last-child{padding-bottom:0}
 td{padding:0;border:none}
 .destination{text-align:right;align-self:center}
 .destination span::before{content:'仓库 · ';color:var(--soft)}
 .destination .link{margin-left:auto}
 .bag,.result{grid-column:1/-1}
}
@media(max-width:480px){
 .checkout{bottom:0}
 .checkout .el-button{width:100%}
 .checkout>div{width:100%;display:flex;align-items:center;justify-content:space-between;gap:4px;flex-wrap:wrap}
 .checkout strong{font-size:13px}
 .checkout small{margin:0;font-size:12px}
}
</style>
