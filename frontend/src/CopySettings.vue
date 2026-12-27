<script setup lang="ts">
import {computed,ref,onBeforeUnmount} from 'vue'
import {Copy,Search} from 'lucide-vue-next'
import {accounts,busy,message,online,page,preview,query,refresh,request,mode,type Detail} from './core'
import {farmSettings,territorySettings} from './controlSettings'

const props=defineProps<{data:Detail;dirty:boolean}>()
const show=ref(false),search=ref(''),ids=ref<string[]>([])
const farm=ref(false),territory=ref(false),duel=ref(false)
const phase=ref<'select'|'review'|'running'|'done'>('select')
const saving=computed(()=>phase.value==='running')
const unavailable=computed(()=>preview.value||!!online.value||props.dirty||
 ['territory','farm','duel:'+props.data.account].some(key=>busy.value.has(key)))
const targets=computed(()=>accounts.value.filter(a=>a.id&&a.id!==props.data.account))
const visible=computed(()=>targets.value.filter(a=>[a.name,a.id,a.ownerName].join(' ').toLowerCase().includes(search.value.trim().toLowerCase())))
const selected=computed(()=>targets.value.filter(a=>ids.value.includes(a.id)))
const all=computed(()=>!!visible.value.length&&visible.value.every(a=>ids.value.includes(a.id)))
function toggleAll(){
 const rows=new Set(visible.value.map(a=>a.id))
 ids.value=all.value?ids.value.filter(id=>!rows.has(id)):[...new Set([...ids.value,...rows])]
}
function open(){
 search.value='';ids.value=[];phase.value='select'
 farm.value=page.value==='farm';territory.value=!farm.value;duel.value=false
 show.value=true
}
type Task={id:string;name:string;group:string;path:string;body:object;status:'等待'|'成功'|'失败';error?:string}
const tasks=ref<Task[]>([])
const failed=computed(()=>tasks.value.filter(t=>t.status==='失败'))
const completed=computed(()=>tasks.value.filter(t=>t.status!=='等待').length)
function review(){
 const {farmControl:f,territoryControl:t,duel:d}=props.data
 const patches:Pick<Task,'group'|'path'|'body'>[]=[]
 if(farm.value)patches.push({group:'种植设置',path:'farm',body:farmSettings(f)})
 if(duel.value&&d)patches.push({group:'胜率预热'+(d.enabled?'开启':'关闭'),path:'duel',body:{enabled:d.enabled}})
 if(territory.value)patches.push({group:'抢地盘 · '+(!t.maps.some(m=>m.selected)?'暂停巡检':t.autoRegister?'自动报名与攻打':'仅巡检'),path:'territory',body:territorySettings(t)})
 tasks.value=selected.value.flatMap(a=>patches.map(p=>({...p,id:a.id,name:[a.name,a.ownerName].filter(Boolean).join(' · '),status:'等待' as const})))
 if(tasks.value.length)phase.value='review'
}
let disposed=false
onBeforeUnmount(()=>{disposed=true})
async function apply(){
 if(saving.value||unavailable.value)return
 phase.value='running'
 for(const t of tasks.value)if(t.status==='失败'){t.status='等待';t.error=''}
 for(const t of tasks.value){
  if(disposed)return
  if(t.status==='成功')continue
  try{
   if(preview.value||!targets.value.some(a=>a.id===t.id))throw Error('账号不可用')
   await request(t.path+'/control'+query(t.id),t.body)
   t.status='成功'
  }catch(e){t.status='失败';t.error=message(e)}
 }
 phase.value='done'
 await refresh()
}
</script>
<template>
<button v-if="accounts.length>1" class="link copy-launch" :disabled="unavailable" :title="dirty?'请先保存当前修改':'复制已保存的设置'" @click="open"><Copy/>批量复制</button>
<el-dialog v-model="show" append-to-body title="批量复制设置" width="min(510px,94vw)" top="8vh" :show-close="!saving" :close-on-click-modal="false" :close-on-press-escape="!saving">
 <div class="copy-body">
  <div class="source">来源 · <b>{{data.name||accounts.find(a=>a.id===data.account)?.name}}（{{data.account}}）</b></div>
  <template v-if="phase==='select'">
   <div class="groups">
    <el-checkbox v-model="farm">种植设置</el-checkbox>
    <el-checkbox v-model="territory">抢地盘设置</el-checkbox>
    <el-checkbox v-if="data.duel" v-model="duel">胜率预热开关</el-checkbox>
   </div>
   <small>只复制已保存的选项。保留目标账号的农场启停状态、登录信息和网络设置。</small>
   <small v-if="territory">抢地盘含巡检区域、报名与攻打、筛选、休战、补给和请求频率。{{duel?'':'目标账号的胜率预热开关保持原状。'}}</small>
   <el-input v-model="search" :prefix-icon="Search" placeholder="搜索目标账号或所属用户" clearable/>
   <div class="count"><el-checkbox :model-value="all" :disabled="!visible.length" @change="toggleAll">全选当前列表</el-checkbox>已选 {{selected.length}} 个账号</div>
   <div class="copy-list">
    <label v-for="a in visible" :key="a.id" class="target">
     <input type="checkbox" v-model="ids" :value="a.id"/><span>{{a.name}}<small>{{a.id}} {{a.ownerName}}</small></span><small>{{mode(a.mode)}}</small>
    </label>
    <small v-if="!visible.length">没有符合条件的账号</small>
   </div>
  </template>
  <template v-else>
   <p v-if="phase==='review'">确认后将立即覆盖以下设置，请核对目标账号及自动任务状态。</p>
   <p v-else aria-live="polite">已处理 {{completed}} / {{tasks.length}} 项 · 成功 {{completed-failed.length}} 项 · 失败 {{failed.length}} 项</p>
   <small v-if="phase==='review'&&territory&&(data.territoryControl.duelFilterEnabled||data.territoryControl.smartOrder)" class="danger">未开启胜率预热的账号会跳过胜率筛选和智能排序，仍按其他条件报名与攻打。</small>
   <div class="copy-list">
    <div class="result" v-for="t in tasks" :key="t.id+t.path">
     <span>{{t.name}}（{{t.id}}）<small>{{t.group}}</small></span>
     <span v-if="phase!=='review'" :class="{danger:t.error,good:t.status==='成功'}">{{t.status}}</span>
     <small class="danger" v-if="t.error">{{t.error}}</small>
    </div>
   </div>
  </template>
 </div>
 <template #footer>
  <el-button :disabled="saving" @click="phase==='review'?phase='select':show=false">{{phase==='review'?'上一步':phase==='done'?'完成':'取消'}}</el-button>
  <el-button v-if="phase==='select'" type="primary" :disabled="unavailable||!selected.length||!(territory||farm||duel)" @click="review">核对设置</el-button>
  <el-button v-else-if="phase!=='done'||failed.length" type="primary" :loading="saving" :disabled="unavailable" @click="apply">{{phase==='done'?'仅重试失败项':'确认复制'}}</el-button>
 </template>
</el-dialog>
</template>
<style scoped>
.copy-launch{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.copy-launch:disabled{opacity:.55;cursor:not-allowed}
.copy-body{display:flex;flex-direction:column;gap:10px;max-height:62vh;overflow:auto;line-height:1.5;overflow-wrap:anywhere}
.source{color:var(--ink)}
.groups,.count,.target,.result{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.groups .el-checkbox,.count .el-checkbox{margin:0}
.count{justify-content:space-between;font-size:13px}
.copy-list{flex:none;overflow:auto;max-height:32vh;min-height:60px;padding:0 10px;border-radius:10px;border:1px solid var(--line)}
.target,.result{padding:9px 0;font-size:14px;color:var(--ink);border-bottom:1px solid var(--line)}
.copy-list label.target{cursor:pointer;flex-direction:row;flex-wrap:nowrap}
.target input{accent-color:var(--brand);width:16px;height:16px}
.target span,.result span:first-child{flex:1;min-width:0}
small{display:block;font-size:12px}
.result>small{width:100%}
</style>
