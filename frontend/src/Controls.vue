<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {Leaf,Settings2,Wallet,Pause,Play,Save} from 'lucide-vue-next'
import {page,fmt,preview,query,request,run,busy,refresh,online,type Detail,type Numbers,type Farm,type Territory} from './core'
import {farmSettings,territorySettings} from './controlSettings'
import CopySettings from './CopySettings.vue'
import TerritoryOverview from './TerritoryOverview.vue'
import TerritoryPatrol from './TerritoryPatrol.vue'
import TerritoryRecords from './TerritoryRecords.vue'
const props=defineProps<{data:Detail}>()
const copy=<T,>(x:T):T=>JSON.parse(JSON.stringify(x))
const f=ref(copy(props.data.farmControl)),t=ref(copy(props.data.territoryControl))
const fDirty=ref(false),tDirty=ref(false)
const duel=computed(()=>props.data.duel)
const duelKey='duel:'+props.data.account
const duelBusy=computed(()=>busy.value.has(duelKey))
watch(()=>JSON.stringify(props.data.farmControl),()=>{if(!fDirty.value)f.value=copy(props.data.farmControl)})
watch(()=>JSON.stringify(props.data.territoryControl),()=>{if(!tDirty.value)t.value=copy(props.data.territoryControl)})
function toggleDuel(enabled:boolean){
 if(preview.value)return
 run(duelKey,async()=>{
  await request('duel/control'+q,{enabled})
  await refresh()
 },enabled?'已开启本账号的胜率预热与排序':'已关闭本账号的胜率预热与排序')
}
const crops=computed(()=>{
 const items=[...f.value.crops]
 for(const c of [f.value.crop,f.value.eveningCrop])if(c?.id&&!items.some(i=>i.id===c.id))items.unshift(c)
 return items
})
const power=computed(()=>props.data.farmControl.enabled)
const fields=[['doubleBeforeHarvest','收菜前启用双倍'],['accelerateAfterPlant','种菜后加速生长'],['christmasPlanEnabled','圣诞限定定制种植']] as const
const slugs=computed(()=>t.value.maps.filter(m=>m.selected).map(m=>m.slug))
const job=computed(()=>props.data.jobs.find(j=>j.name===page.value))
const evening=computed({get:()=>[Math.floor(f.value.eveningStartMinutes/60),f.value.eveningStartMinutes%60].map(n=>String(n).padStart(2,'0')).join(':'),set:v=>{if(v){const [h,m]=v.split(':').map(Number);f.value.eveningStartMinutes=h!*60+m!;fDirty.value=true}}})
const counts={harvests:'今日收获',plants:'今日补种',doubles:'双倍收获',accelerates:'加速',festivals:'今日铃礼'}
const income={harvestIncome:'收获收入',seedExpenses:'种子成本',doubleExpenses:'双倍支出',accelerateExpenses:'加速支出'}
const net=(p:Numbers|null)=>(p?.harvestIncome||0)-(p?.seedExpenses||0)-(p?.doubleExpenses||0)-(p?.accelerateExpenses||0)
const signed=(n:number)=>n.toLocaleString('zh-CN',{signDisplay:'exceptZero'})
const heldMaps=computed(()=>{
 const h=job.value?.detail?.holdings
 return new Set(h&&!h.stale&&!online.value&&props.data.mode==='ready'?h.plots.map(p=>p.mapName):[])
})
const records=ref<InstanceType<typeof TerritoryRecords>>()
const q=query(props.data.account)
function farm(toggle=false){
 const patch=toggle?{enabled:!power.value}:farmSettings(f.value)
 run('farm',async()=>{
  const r=await request<{control:Farm}>('farm/control'+q,patch)
  if(!toggle){f.value=copy(r.control);fDirty.value=false}
  await refresh()
 },toggle?(power.value?'已暂停农场':'已开启农场'):'农场设置已保存')
}
function territory(){
 run('territory',async()=>{
  const r=await request<{control:Territory}>('territory/control'+q,territorySettings(t.value))
  t.value=copy(r.control);tDirty.value=false
  await refresh()
 },'抢地盘设置已保存')
}
</script>
<template>
<template v-if="page==='farm'">
<section class="panel">
 <div class="head"><h2><Leaf/>农场概况</h2>
 <el-button id="farmToggleBtn" :loading="busy.has('farm')" :disabled="preview" :type="power?'default':'primary'" @click="farm(true)"><component :is="power?Pause:Play"/>{{power?'暂停农场':'开启农场'}}</el-button></div>
 <div class="stats"><div v-for="(name,key) in counts" :key="key"><small>{{name}}</small><strong>{{data.farm.stats[key]||0}}</strong></div></div>
 <p class="hint">{{!power?'农场已暂停':job?.lastError||job?.detail?.summary||job?.status||'等待任务启动'}} <span v-if="job?.nextAt"> · 下次执行 {{fmt(job.nextAt)}}</span></p>
</section>
<section class="panel"><h2><Wallet/>收益明细</h2><div class="stats">
 <div><small>今日净收益</small><strong :class="net(data.farm.profit)<0?'danger':'good'">{{signed(net(data.farm.profit))}}</strong></div>
 <div v-for="(name,key) in income" :key="key"><small>{{name}}</small><strong>{{signed((data.farm.profit?.[key]||0)*(key==='harvestIncome'?1:-1))}}</strong></div>
 <div><small>昨日净收益</small><strong>{{signed(net(data.farm.yesterdayProfit))}}</strong></div>
</div></section>
<section class="panel"><div class="head"><h2><Settings2/>种植设置</h2>
 <CopySettings :data="data" :dirty="tDirty||fDirty"/></div>
 <div class="grid">
 <label v-for="key in (['crop','eveningCrop'] as const)" :key="key">{{key==='crop'?'补种作物':'晚间补种作物'}}<el-select v-model="f[key].id" filterable @change="fDirty=true"><el-option v-for="c in crops" :key="c.id" :value="c.id" :label="(c.name||c.id)+' · '+c.id"/></el-select></label>
 <label>晚间补种开始<input class="field" v-model="evening" type="time"/></label>
 <label>双倍后收菜等待上限（秒）<el-input-number v-model="f.doubleHarvestWaitMaxSeconds" :min="1" :max="60" :precision="0" @change="fDirty=true"/></label>
 <label>成熟后随机等待上限（秒）<el-input-number v-model="f.harvestWaitMaxSeconds" :min="1" :max="300" :precision="0" @change="fDirty=true"/></label></div>
 <div class="grid"><div class="switch" v-for="[key,name] in fields" :key="key">{{name}}<el-switch v-model="f[key]" @change="fDirty=true"/></div></div>
 <div class="actions"><small>{{fDirty?'有未保存的修改':'保存设置不会改变农场启停状态'}}</small><el-button type="primary" id="farmSave" :disabled="preview" :loading="busy.has('farm')" @click="farm()"><Save/>保存农场设置</el-button></div>
</section>
</template>
<template v-else>
<TerritoryOverview :data="data" :job="job" @reports="records?.showReports()">
 <CopySettings :data="data" :dirty="tDirty||fDirty"/>
</TerritoryOverview>
<TerritoryPatrol :draft="t" :held-maps="heldMaps" :count="slugs.length" :dirty="tDirty" :preheat="!!duel?.enabled"
 @change="tDirty=true" @save="territory"/>
<TerritoryRecords ref="records" :duel="duel" :control="data.territoryControl" :reports="data.territory.results" :loaded-day="data.territory.reportDay"
 :loading="duelBusy" @toggle="toggleDuel"/>
</template>
</template>
