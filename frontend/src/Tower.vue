<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref} from 'vue'
import {ElMessage} from 'element-plus'
import {Layers,RefreshCw} from 'lucide-vue-next'
import {accounts,busy,confirmAction,fmt,message,preview,query,request,run,selected} from './core'

type TowerRow={
 id:string;name:string;enabled:boolean;ready:boolean;busy:boolean;floor:number;time:string
 free:number|null;cleared:number|null;max:number|null;last:number;next:number;message:string
 played:number;wins:number;exp:number
 pending:{id:string;floor:number;at:number;before:number}|null
 lastBattle:{at:number;floor:number;won:boolean;exp:number|null}|null
}
const list=ref<TowerRow[]>([]),error=ref(''),loading=ref(true)
const rows=computed(()=>list.value.filter(a=>!selected.value||a.id===selected.value))
const dialog=ref(false),draft=ref({id:'',floor:1,time:'08:00',enabled:false})
const editing=computed(()=>rows.value.find(r=>r.id===draft.value.id))
const working=(r:TowerRow)=>busy.value.has('tower:'+r.id)||r.busy
let disposed=false,timer:number,version=0
async function load(){
 const epoch=++version
 try{
  const data=await request<{rows:TowerRow[]}>('tower')
  if(!disposed&&epoch===version){list.value=data.rows;error.value=''}
 }catch(e){if(epoch===version)error.value=message(e)}
 finally{loading.value=false}
}
async function poll(){
 if(disposed)return
 if(!document.hidden)await load()
 if(!disposed)timer=window.setTimeout(poll,5000)
}
onMounted(()=>void poll())
onBeforeUnmount(()=>{disposed=true;version++;clearTimeout(timer)})
function edit(r:TowerRow){
 draft.value={id:r.id,floor:r.floor,time:r.time,enabled:r.enabled}
 dialog.value=true
}
function act(r:TowerRow,action:'configure'|'run'|'refresh'|'resolve'){
 const settings={...draft.value}
 const confirmation=action==='run'?'使用「'+r.name+'」的 1 次免费机会，挑战第 '+r.floor+' 层？':
  action==='resolve'?'请确认已在官网核对第 '+r.pending?.floor+' 层的挑战结果。确认后会关闭自动挑战，保留历史记录，不补打。':''
 return run('tower:'+r.id,async()=>{
  if(confirmation)await confirmAction(confirmation,'斗神塔 · 经典挑战')
  if(disposed)return
  const data=action==='configure'?{...settings,action}:action==='resolve'?{action,confirm:true,pendingId:r.pending?.id}:{action,floor:r.floor}
  try{
   const {row}=await request<{row:TowerRow}>('tower'+query(r.id),data)
   if(disposed)return
   if(action==='configure')dialog.value=false
   ElMessage.info(row.name+' · '+(action==='configure'?'设置已保存':row.message))
  }finally{if(!disposed)await load()}
 })
}
</script>

<template>
<section class="panel tower">
 <div class="head">
  <h2><Layers/>斗神塔 · 经典挑战 <sup>{{rows.filter(r=>r.enabled&&!r.pending).length}} / {{rows.length}} 已开启</sup></h2>
  <el-button @click="load" aria-label="刷新列表"><RefreshCw/><span>刷新列表</span></el-button>
 </div>
 <p class="hint">每天按北京时间重复挑战指定楼层，直到免费次数用完。不会使用还魂丹、斗神符或经验药。点「查次数」更新官网进度。</p>
 <div v-if="error" class="warning">{{error}}</div>
 <div class="scroll" v-if="rows.length">
  <table>
   <thead><tr><th>游戏账号</th><th>目标楼层</th><th>每日计划</th><th>今日进度</th><th>最近战报</th><th>操作</th></tr></thead>
   <tbody><tr v-for="r in rows" :key="r.id">
    <td class="account"><b>{{r.name}}</b><small>{{r.id}} {{accounts.find(a=>a.id===r.id)?.ownerName}}</small></td>
    <td class="target"><b>第 {{r.floor}} 层</b><small>{{r.cleared==null?'进度未查询':'最高已过 '+r.cleared+' 层'}}</small></td>
    <td class="plan">
     <span class="status" :class="{ready:r.ready&&r.enabled&&!r.pending,error:!!r.pending}">
      {{r.pending?'待核对':working(r)?'处理中':!r.ready?'请启用并登录':r.enabled?'每天 '+r.time:'未开启'}}
     </span>
     <small v-if="r.next">下次 {{fmt(r.next)}}</small>
    </td>
    <td class="progress">免费剩余 <b>{{r.free??'—'}}</b> 次<small>天台 {{r.played}} 场 · {{r.wins}} 胜 · {{r.exp}} 经验</small></td>
    <td class="report">
     <div v-if="r.pending">第 {{r.pending.floor}} 层 · 挑战前剩 {{r.pending.before}} 次<small>{{fmt(r.pending.at)}}</small></div>
     <div v-else-if="r.lastBattle">第 {{r.lastBattle.floor}} 层 · {{r.lastBattle.won?'胜利':'战败'}}<template v-if="r.lastBattle.exp!=null"> · +{{r.lastBattle.exp}} 经验</template><small>{{fmt(r.lastBattle.at)}}</small></div>
     <small v-if="!r.lastBattle||r.lastBattle.at!==r.last||r.pending">{{r.message}}</small>
    </td>
    <td><div class="controls">
     <button class="link" :disabled="preview||working(r)||!r.ready" @click="act(r,'refresh')">查次数</button>
     <el-button size="small" :disabled="preview||working(r)" @click="edit(r)">设置</el-button>
     <el-button v-if="r.pending" type="warning" plain size="small" :disabled="preview||working(r)||!r.ready" @click="act(r,'resolve')">已在官网核对</el-button>
     <el-button v-else size="small" type="primary" plain :disabled="preview||working(r)||!r.ready||r.free===0" @click="act(r,'run')">挑战一次</el-button>
    </div></td>
   </tr></tbody>
  </table>
 </div>
 <div v-else class="empty">{{loading?'正在加载…':'暂无游戏账号'}}</div>
 <el-dialog v-model="dialog" :title="'经典挑战 · '+(editing?.name||'')" width="min(420px,92vw)" :close-on-click-modal="false">
  <form v-if="editing" class="stack" @submit.prevent="act(editing,'configure')">
   <label class="setting">目标楼层 <el-input-number v-model="draft.floor" :min="1" :max="50" :precision="0" aria-label="目标楼层"/></label>
   <label class="setting">每天自动挑战 <el-switch v-model="draft.enabled" :disabled="!draft.enabled&&(!editing.ready||!!editing.pending)" aria-label="每天自动挑战"/></label>
   <label class="setting">开始时间（北京）<input type="time" class="field" v-model="draft.time" required aria-label="开始时间"/></label>
   <p class="hint">{{editing.max?'官网当前最高可选第 '+editing.max+' 层。':'可指定 1 至 50 层。'}}保存后按新设置执行。开启时若已过开始时间，今天也会自动挑战。</p>
   <div class="actions"><el-button @click="dialog=false">取消</el-button>
    <el-button native-type="submit" type="primary" :disabled="preview||working(editing)||!draft.floor||!draft.time||(!!editing.pending&&draft.enabled)">保存设置</el-button>
   </div>
  </form>
 </el-dialog>
</section>
</template>

<style scoped>
.report{min-width:180px;max-width:280px;white-space:normal;overflow-wrap:anywhere}
.controls,.setting{display:flex;align-items:center;gap:10px}
.controls{white-space:nowrap}
.controls .el-button{margin-left:0}
.setting{justify-content:space-between;flex-wrap:wrap}
.setting .field{width:150px}
@media(max-width:760px){
 .tower .head{gap:8px}
 .head h2{flex-wrap:wrap}
 .head .el-button{padding:6px 9px}
 .head .el-button span{display:none}
 .head .el-button svg{margin:0}
 table,tbody{display:block}
 thead{display:none}
 tr{display:grid;grid-template-columns:1fr 1fr;gap:12px 10px;padding:16px 0;border-top:1px solid var(--line)}
 tr:last-child{padding-bottom:0}
 td{min-width:0;white-space:normal;overflow-wrap:anywhere;border:none;padding:0}
 .account b{font-size:16px}
 .plan{grid-column:2;grid-row:1}
 .target{grid-column:1;grid-row:2}
 .plan,.progress{text-align:right}
 .target b::before{content:"目标 "}
 .report,td:last-child{grid-column:1/-1;min-width:0;max-width:none}
 .report small{max-width:none}
 .controls{justify-content:flex-end;flex-wrap:wrap}
 .controls .el-button{height:32px;padding:6px 13px}
 .controls .link{margin-right:auto}
}
</style>
