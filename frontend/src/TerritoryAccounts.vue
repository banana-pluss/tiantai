<script setup lang="ts">
import {computed,ref} from 'vue'
import {Search,ChevronRight} from 'lucide-vue-next'
import {accounts,go,mode,online,fmt} from './core'

defineProps<{current:string}>()
const search=ref('')
const filters=['全部','已占领','未占领','待确认'] as const
const filter=ref<typeof filters[number]>('全部')
const rows=computed(()=>accounts.value.map(a=>{
 const h=a.territoryHoldings
 const valid=!online.value&&a.mode==='ready'&&h&&!h.stale
 const plots=h?.plots||[]
 const state=!valid?'待确认':plots.length?'已占领':'未占领'
 const reason=online.value?'连接中断':a.mode!=='ready'?a.modeText||mode(a.mode):h?.stale?'巡检已过期':'等待巡检'
 const places=plots.map(p=>[p.mapName,p.slotName].filter(Boolean).join(' · '))
 return {a,state,places,reason,plots:valid?plots:[],text:[a.name,a.id,a.ownerName,...places].join(' ').toLowerCase()}
}))
const live=computed(()=>rows.value.flatMap(r=>r.plots))
const total=computed(()=>live.value.reduce((n,p)=>n+(p.perHour??0),0))
const visible=computed(()=>rows.value.filter(r=>(filter.value==='全部'||r.state===filter.value)&&r.text.includes(search.value.trim().toLowerCase())))
</script>
<template>
<div class="account-view">
 <div class="tools">
  <div class="filters">
   <button v-for="name in filters" :key="name" :aria-pressed="filter===name" @click="filter=name">{{name}} {{name==='全部'?rows.length:rows.filter(r=>r.state===name).length}}</button>
  </div>
  <el-input :prefix-icon="Search" clearable v-model="search" placeholder="搜索账号或地块" aria-label="搜索账号或地块"/>
 </div>
 <p>已确认 <b>{{live.length}}</b> 处地块<span v-if="live.length"> · 已知贡献 <b>{{live.some(p=>p.perHour!=null)?total.toLocaleString('zh-CN'):'—'}}</b> / 小时<template v-if="live.some(p=>p.perHour==null)">（部分未知）</template></span></p>
 <div class="account-list">
  <div class="line heading"><span>账号</span><span>占领状态</span><span>区域 · 地块</span><span>贡献 / 小时</span><span>剩余攻打</span></div>
  <button v-for="{a,state,places,reason,plots} in visible" :key="a.id" class="line account-row" :aria-current="a.id===current"
    @click="a.id!==current&&go('territory',a.id)">
   <span><strong>{{a.name}}</strong><small>{{a.id}} {{a.ownerName}}</small></span>
   <span class="state" :class="{owned:plots.length}" :title="fmt(a.territoryHoldings?.checkedAt)">{{state}}</span>
   <span class="places">{{state==='待确认'?reason:places.join('、')||'—'}}</span>
   <span class="income"><i>贡献 / 小时 </i>{{plots.map(p=>p.perHour??'—').join('、')||'—'}}</span>
   <span class="left"><i>剩余攻打 </i>{{online||a.mode!=='ready'?'—':a.attacksRemaining??'—'}}</span>
   <ChevronRight/>
  </button>
  <p v-if="!visible.length">没有符合条件的账号</p>
 </div>
</div>
</template>
<style scoped>
.account-view{container-type:inline-size;margin-top:15px;font-size:13px;color:var(--soft)}
.tools,.filters{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.tools{justify-content:space-between;gap:12px}
.tools .el-input{max-width:240px}
.filters button{padding:6px 9px;border-radius:7px;font-size:13px;color:inherit}
.filters [aria-pressed=true],.account-row:hover,.account-row[aria-current=true]{color:var(--brand);background:color-mix(in srgb,var(--brand) 8%,var(--base))}
p{margin:12px 0}
.account-list{max-height:355px;overflow:auto;border:1px solid var(--line);border-radius:10px}
.line{display:grid;width:100%;grid-template-columns:minmax(125px,1fr) 75px 2fr 1fr 75px 18px;align-items:center;gap:10px;padding:10px 14px;font-size:13px;text-align:left;overflow-wrap:anywhere}
.heading{position:sticky;top:0;background:var(--wash,#f6f7fc);color:var(--soft)}
.account-row{color:var(--ink);border-top:1px solid var(--line);line-height:1.5}
.owned{color:var(--green);font-weight:600}
small{display:block;font-size:12px}
i{display:none;color:var(--soft);font-style:normal}
.account-list p{text-align:center}
@container(max-width:690px){
 .heading{display:none}.line{grid-template-columns:1fr auto 16px;padding:12px;gap:6px}
 .places{grid-row:2;grid-column:1/3}.line svg{grid-area:1/3/4/4}.income,.left{font-size:12px}i{display:inline}
 .tools .el-input{max-width:none}.filters{gap:2px}.filters button{padding:5px;font-size:12px}
}
</style>
