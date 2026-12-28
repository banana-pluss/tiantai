<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {RefreshCw,ShieldCheck} from 'lucide-vue-next'
import {busy,fmt,preview,query,refresh,request,run,selected,type Duel} from './core'

const props=defineProps<{duel:Duel;loading:boolean}>()
const account=selected.value
const key='duel:'+account
const custom=ref(false),minutes=ref(30)
const self=computed(()=>props.duel.self!)
const blocked=computed(()=>preview.value||props.loading||busy.value.has(key)||self.value.refreshing)
const dirty=computed(()=>custom.value!==props.duel.customRefresh||minutes.value!==props.duel.refreshMinutes)
watch([()=>props.duel.customRefresh,()=>props.duel.refreshMinutes],([enabled,value])=>{
 custom.value=!!enabled
 minutes.value=value??30
},{immediate:true})
function toggle(value:boolean){
 custom.value=value
 minutes.value=value?(props.duel.refreshMinutes??30):30
}
function submit(now:boolean){
 if(blocked.value)return
 const body=now?{action:'refresh-self'}:{customRefresh:custom.value,refreshMinutes:minutes.value}
 run(key,async()=>{
  await request('duel/control'+query(account),body)
  await refresh()
 },now?'自身配置已刷新，已安排重算今日胜率':'刷新间隔已保存')
}
</script>
<template>
 <section class="self" aria-label="自身战斗配置">
  <div class="line">
   <b><ShieldCheck/>自身战斗配置</b>
   <small>{{self.updatedAt?'最近更新 · '+fmt(self.updatedAt):'等待今日首次预热获取配置'}}</small>
   <el-button :disabled="blocked||!self.updatedAt" :loading="self.refreshing" @click="submit(true)"><RefreshCw v-if="!self.refreshing"/>立即刷新自身配置</el-button>
  </div>
  <div class="line settings">
   <el-checkbox :model-value="custom" :disabled="blocked" @change="toggle(!!$event)">自定义间隔</el-checkbox>
   <input class="minutes" type="number" v-model.number="minutes" aria-label="刷新间隔（分钟）" :disabled="blocked||!custom" min="1" max="1440" step="1"/>
   <span>分钟</span>
   <el-button v-if="dirty" type="primary" :disabled="blocked||!Number.isInteger(minutes)||minutes<1||minutes>1440" @click="submit(false)">保存间隔</el-button>
  </div>
  <small>默认每 30 分钟刷新一次。每次成功刷新后，即使属性未变，也会用今日已缓存的对手配置在本地重算胜率。</small>
  <small v-if="self.error" role="alert" class="danger">{{self.error}}</small>
  <div v-if="self.total" class="line progress" role="status">
   <span>{{self.done===self.total?'今日胜率重算完成':'正在重算今日胜率'}} · {{self.done}} / {{self.total}}</span>
   <progress aria-label="重新模拟进度" :value="self.done" :max="self.total"/>
  </div>
 </section>
</template>
<style scoped>
.self{background:var(--tint);padding:14px 16px;margin:14px 0;border-radius:12px;display:grid;gap:9px}
.line,.line b{display:flex;align-items:center;flex-wrap:wrap;gap:8px 14px}
.line b{gap:7px}
.line b svg{color:var(--brand)}
.line:first-child .el-button{margin-left:auto}
.settings,.progress{font-size:13px;color:var(--soft)}
.settings .minutes{width:94px;padding:6px 9px;border:1px solid var(--line);border-radius:7px;background:var(--card);color:inherit;font:inherit}
.settings .minutes:disabled{opacity:.7;cursor:not-allowed;background:var(--line)}
.settings .el-checkbox{margin:0}
.progress{color:var(--brand);font-weight:600}
progress{flex:1;min-width:90px;height:10px;accent-color:var(--brand)}
@container(max-width:660px){
 .line:first-child .el-button{width:100%}
 .self{padding:12px}
 .line{gap:6px 9px}
}
</style>
