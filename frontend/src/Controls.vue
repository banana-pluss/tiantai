<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {Leaf,Flag,ScrollText,MapPinned,Settings2,Wallet,Pause,Play,Save} from 'lucide-vue-next'
import {page,fmt,preview,query,request,run,busy,refresh,online,type Detail,type Numbers,type Farm,type Territory,type DuelRow} from './core'
import TerritoryOverview from './TerritoryOverview.vue'
const props=defineProps<{data:Detail}>()
const copy=<T,>(x:T):T=>JSON.parse(JSON.stringify(x))
const f=ref(copy(props.data.farmControl)),t=ref(copy(props.data.territoryControl))
const fDirty=ref(false),tDirty=ref(false)
const duel=computed(()=>props.data.duel)
const duelKey='duel:'+props.data.account
const duelBusy=computed(()=>busy.value.has(duelKey))
const activeFilter=computed(()=>duel.value?.enabled&&props.data.territoryControl.duelFilterEnabled)
watch(()=>JSON.stringify(props.data.farmControl),()=>{if(!fDirty.value)f.value=copy(props.data.farmControl)})
watch(()=>JSON.stringify(props.data.territoryControl),()=>{if(!tDirty.value)t.value=copy(props.data.territoryControl)})
function toggleDuel(enabled:boolean){
 if(preview.value)return
 run(duelKey,async()=>{
  await request('duel/control'+q,{enabled})
  await refresh()
 },enabled?'已开启本账号的胜率预热与排序':'已关闭本账号的胜率预热与排序')
}
function duelState(row:DuelRow){
 if(row.state==='failed')return row.retryable?'待重新模拟':'今日取数失败'
 return ({ready:'已就绪',pending:'待计算',fetching:'刷新中'})[row.state]
}
function duelRate(row:DuelRow){return Number.isFinite(row.rate)?(row.rate!*100).toFixed(1)+'%':'—'}
const crops=computed(()=>{
 const items=[...f.value.crops]
 for(const c of [f.value.crop,f.value.eveningCrop])if(c?.id&&!items.some(i=>i.id===c.id))items.unshift(c)
 return items
})
const power=computed(()=>props.data.farmControl.enabled)
const fields=[['doubleBeforeHarvest','收菜前启用双倍'],['accelerateAfterPlant','种菜后加速生长'],['christmasPlanEnabled','圣诞限定定制种植']] as const
const switches=[['autoRegister','报名与攻打'],['skipAttackWhenHasTerritory','已有地盘时暂停报名'],['contributionFilterEnabled','贡献值筛选'],['duelFilterEnabled','胜率筛选'],['restEnabled','休战期暂停请求'],['supplyEnabled','补充体力']] as const
const nums=[['contributionMin','最低贡献值',0,10000],['duelMinRate','最低胜率（%）',0,100],['supplyMaxAttempts','补体力次数上限',1,60],['readGapMs','读取间隔（毫秒）',300,10000],['detailTtlMs','详情缓存（毫秒）',5000,60000],['maxWritesPerMinute','每分钟写入次数上限',1,60]] as const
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
const reports=ref<HTMLElement>()
const q=query(props.data.account)
function farm(toggle=false){
 const {crops:_,enabled,crop,eveningCrop,...other}=f.value
 const patch=toggle?{enabled:!power.value}:{...other,crop:{id:crop.id},eveningCrop:{id:eveningCrop.id}}
 run('farm',async()=>{
  const r=await request<{control:Farm}>('farm/control'+q,patch)
  if(!toggle){f.value=copy(r.control);fDirty.value=false}
  await refresh()
 },toggle?(power.value?'已暂停农场':'已开启农场'):'农场设置已保存')
}
function territory(){
 run('territory',async()=>{
  const {maps,writeGapMs,...other}=t.value
  const r=await request<{control:Territory}>('territory/control'+q,{...other,slugs:slugs.value})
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
<section class="panel"><h2><Settings2/>种植设置</h2>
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
<TerritoryOverview :data="data" :job="job" @reports="reports?.scrollIntoView({block:'start'})"/>
<section class="panel"><div class="head"><h2><MapPinned/>巡检区域</h2><small>已选 {{slugs.length}} / {{t.maps.length}}</small></div>
 <div class="map-list"><el-checkbox v-for="m in t.maps" :key="m.slug" border v-model="m.selected" @change="tDirty=true">{{m.name}}<span v-if="heldMaps.has(m.name)" class="held-map"><Flag/>已占领</span></el-checkbox></div>
 <p class="hint">{{!slugs.length?'未选区域时暂停巡检、报名与攻打。':t.autoRegister?'开启后，系统会在选中区域报名并发起攻打。':'仅巡检，不报名、不攻打。'}}
  <template v-if="t.duelFilterEnabled&&!duel?.enabled">当前未按胜率筛选。请在下方开启本账号的「胜率预热与排序」。</template>
  <template v-else-if="t.duelFilterEnabled">{{tDirty?'保存后，':''}}只报名或攻打今日胜率达到 {{t.duelMinRate}}% 的目标，跳过暂无胜率的格子。</template>
  <template v-else>{{tDirty?'保存后，':''}}不按胜率淘汰候选。</template>
 </p>
 <div class="grid"><div v-for="[key,name] in switches" :key="key" class="switch">{{name}}<el-switch v-model="t[key]" @change="tDirty=true"/></div></div>
 <div class="grid">
 <label v-for="key in (['openHourStart','openHourEnd'] as const)" :key="key">{{key==='openHourStart'?'休战开始':'休战结束'}}<el-select v-model="t[key]" @change="tDirty=true"><el-option v-for="h in 24" :key="h" :value="h-1" :label="String(h-1).padStart(2,'0')+':00'"/></el-select></label>
 <label v-for="[key,name,min,max] in nums" :key="key">{{name}}<el-input-number v-model="t[key]" :min="min" :max="max" :precision="key==='duelMinRate'?1:0" :step="key==='duelMinRate'?0.1:1" @change="tDirty=true"/></label>
 </div><div class="actions"><small v-if="tDirty">有未保存的修改</small><el-button type="primary" id="terrSave" :disabled="preview" :loading="busy.has('territory')" @click="territory"><Save/>保存抢地盘设置</el-button></div>
</section>
<section class="panel"><h2><ScrollText/>乐斗胜率 <sup>{{duel?.rows?.length||0}}</sup></h2>
 <div class="grid">
  <div class="switch">本账号启用胜率预热与排序<el-switch :model-value="!!duel?.enabled" :loading="duelBusy" :disabled="preview||!duel" @change="toggleDuel"/></div>
 </div>
 <p class="hint">提前 {{duel?.leadMinutes??5}} 分钟获取对手配置，本地模拟 1000 场。同一账号当天跨地图复用结果，胜率仅供参考。<span v-if="duel?.summary">{{duel.summary}}。</span></p>
 <p class="hint" v-if="duel?.enabled">{{activeFilter?'当前只保留胜率达到 '+data.territoryControl.duelMinRate+'% 的目标，未就绪或失败的目标会被跳过。':'当前按胜率从高到低排序，未就绪或失败的目标排在最后。'}}</p>
 <div class="table-wrap"><table aria-label="乐斗胜率估算"><thead><tr><th>对手 userId</th><th>状态</th><th>胜率</th><th>胜 / 平 / 负</th><th>场次</th><th>取样时间</th></tr></thead><tbody>
  <tr v-for="r in (duel?.rows||[])" :key="r.enemyId"><td>{{r.enemyId}}</td><td>{{duelState(r)}}</td><td><b v-if="r.state==='ready'">{{duelRate(r)}}</b><span v-else>—</span></td><td v-if="r.state==='ready'">{{r.wins}} / {{r.draws}} / {{r.losses}}</td><td v-else>—</td><td>{{r.trials||1000}}</td><td>{{r.snapshotAt?fmt(r.snapshotAt):'—'}}</td></tr>
  <tr v-if="!(duel?.rows||[]).length"><td colspan="6" class="hint">{{duel?.enabled?'今日暂无已预热对手':'胜率功能已关闭或只读预览'}}</td></tr>
 </tbody></table></div>
 <p class="hint" v-if="duel?.rows.some(r=>r.state==='failed')">取数失败的对手当天不再请求。已取得配置但模拟失败的对手可在本地重算。</p>
</section>
<section ref="reports" class="panel" style="scroll-margin-top:90px"><h2><ScrollText/>最近战报 <sup>{{data.territory.results.length}}</sup></h2>
 <div v-for="(r,i) in data.territory.results" :key="i" class="report"><b>{{r.mapName}} · {{r.slotName}}</b> <span :class="r.tone==='success'?'good':''">{{r.status}} {{r.final===false?'进行中':''}}</span><small>{{r.rank?'第 '+r.rank+' 名 · ':''}}{{fmt(r.at)}}</small><p v-if="r.detail">{{r.detail}}</p></div>
 <div v-if="!data.territory.results.length" class="empty">暂无战报</div>
</section>
</template>
</template>
<style scoped>
.table-wrap{overflow-x:auto}
.held-map{display:inline-flex;align-items:center;gap:3px;margin-left:8px;color:color-mix(in srgb,#12a277 75%,var(--ink));font-size:12px;font-weight:600}
.held-map svg{width:12px;height:12px;fill:currentColor;vertical-align:middle}
</style>
