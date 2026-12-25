<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {Leaf,Swords,ScrollText,MapPinned,Settings2,Wallet,Pause,Play,Save,Activity} from 'lucide-vue-next'
import {page,fmt,preview,query,request,run,busy,refresh,go,confirmAction,type Detail,type Numbers,type Farm,type Territory,type Winrate,type WinrateRow,type WinratePeers} from './core'
const props=defineProps<{data:Detail}>()
const copy=<T,>(x:T):T=>JSON.parse(JSON.stringify(x))
const f=ref(copy(props.data.farmControl)),t=ref(copy(props.data.territoryControl))
const fDirty=ref(false),tDirty=ref(false)
watch(()=>JSON.stringify(props.data.farmControl),()=>{if(!fDirty.value)f.value=copy(props.data.farmControl)})
watch(()=>JSON.stringify(props.data.territoryControl),()=>{if(!tDirty.value)t.value=copy(props.data.territoryControl)})
const crops=computed(()=>{
 const items=[...f.value.crops]
 for(const c of [f.value.crop,f.value.eveningCrop])if(c?.id&&!items.some(i=>i.id===c.id))items.unshift(c)
 return items
})
const power=computed(()=>props.data.farmControl.enabled)
const fields=[['doubleBeforeHarvest','收菜前启用双倍'],['accelerateAfterPlant','种菜后加速生长'],['christmasPlanEnabled','圣诞限定定制种植']] as const
const switches=[['autoRegister','报名与攻打'],['skipAttackWhenHasTerritory','已有地盘时暂停报名'],['contributionFilterEnabled','贡献值筛选'],['winRateFilterEnabled','按胜率过滤攻打目标'],['winRateAllowUnknown','无胜率记录时也打'],['restEnabled','休战期暂停请求'],['supplyEnabled','补充体力']] as const
const nums=[['contributionMin','最低贡献值',0,10000],['winRateMinPercent','胜率要求（%）',0,100],['supplyMaxAttempts','补体力次数上限',1,60],['readGapMs','读取间隔（毫秒）',300,10000],['detailTtlMs','详情缓存（毫秒）',5000,60000],['maxWritesPerMinute','每分钟写入次数上限',1,60]] as const
const slugs=computed(()=>t.value.maps.filter(m=>m.selected).map(m=>m.slug))
const job=computed(()=>props.data.jobs.find(j=>j.name===page.value))
const evening=computed({get:()=>[Math.floor(f.value.eveningStartMinutes/60),f.value.eveningStartMinutes%60].map(n=>String(n).padStart(2,'0')).join(':'),set:v=>{if(v){const [h,m]=v.split(':').map(Number);f.value.eveningStartMinutes=h!*60+m!;fDirty.value=true}}})
const counts={harvests:'今日收获',plants:'今日补种',doubles:'双倍收获',accelerates:'加速',festivals:'今日铃礼'}
const income={harvestIncome:'收获收入',seedExpenses:'种子成本',doubleExpenses:'双倍支出',accelerateExpenses:'加速支出'}
const net=(p:Numbers|null)=>(p?.harvestIncome||0)-(p?.seedExpenses||0)-(p?.doubleExpenses||0)-(p?.accelerateExpenses||0)
const signed=(n:number)=>n.toLocaleString('zh-CN',{signDisplay:'exceptZero'})
const territoryCounts={registers:'报名',attacks:'攻打',settles:'结算',refills:'补体力'}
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

// ── 胜率库（服务端：职业榜/配置快照/离线千场/全量重抓/定时抓取）──
const EMPTY_WR:Winrate={job:null,stopping:false,progress:{label:'',done:0,total:0,message:'',reused:0,startedAt:0},settings:{speed:'standard',workers:0,quickTrials:0,autoRefreshEnabled:false,autoRefreshDays:3,autoRefreshCalc:true,lastFullRefreshAt:0},speed:{gap:800,concurrency:2,label:'标准 0.8s/次 · 2 并发'},workerCount:1,filter:{enabled:false,minPercent:55,allowUnknown:false},engineReady:false,engineError:'',engineVersion:'',engineRetryAt:0,outcomes:{samples:0,wins:0,losses:0,rate:null},alerts:[],me:{id:0,name:'',hasProfile:false,updated:0},roster:{me:0,meName:'',updated:0,count:0},counts:{roster:0,profiles:0,computed:0,stale:0,missing:0,total:0},rows:[]}
const wr=computed<Winrate>(()=>props.data.winrate||EMPTY_WR)
const wrPeers=computed<WinratePeers|null>(()=>props.data.winratePeers||null)
const wrCanRecalcAll=computed(()=>!!wrPeers.value&&!wrPeers.value.running&&((wrPeers.value.staleTotal||0)+(wr.value.counts.stale||0)>0))
const wrSearch=ref(''),wrCls=ref('all'),wrState=ref('all'),wrSort=ref('rate_desc')
const wrClasses=computed(()=>{
 const map=new Map<string,string>()
 for(const r of wr.value.rows)if(r.cls)map.set(r.cls,r.clsName||r.cls)
 return [...map.entries()]
})
const wrRows=computed<WinrateRow[]>(()=>{
 const kw=wrSearch.value.trim().toLowerCase(),cls=wrCls.value,state=wrState.value
 const list=wr.value.rows.filter(r=>{
  if(kw&&!r.name.toLowerCase().includes(kw)&&!String(r.id).includes(kw))return false
  if(cls!=='all'&&r.cls!==cls)return false
  if(state==='computed'&&!(r.rate!==null&&!r.stale))return false
  if(state==='stale'&&!r.stale)return false
  if(state==='nostate'&&!(r.hasProfile&&r.rate===null))return false
  if(state==='missing'&&r.hasProfile)return false
  return true
 })
 const val=(r:WinrateRow)=>r.rate===null?-1:r.rate
 return list.slice().sort((a,b)=>{
  if(wrSort.value==='rate_asc')return (a.rate===null?101:a.rate)-(b.rate===null?101:b.rate)
  if(wrSort.value==='rank')return (a.rank??9999)-(b.rank??9999)
  return val(b)-val(a)
 })
})
function wrStateText(r:WinrateRow){
 if(!r.hasProfile)return '未配置'
 if(r.rate===null)return '未计算'
 if(r.stale)return '已过期'
 if(wr.value.filter.enabled)return r.willAttack?'会打':'不打'
 return '已计算'
}
function wrAction(job:string){
 run('winrate',async()=>{
  await request<{winrate:Winrate}>('winrate/action'+q,{action:'start',job})
  await refresh()
 })
}
async function wrFullRefresh(){
 const n=wr.value.counts.roster
 const calc=wr.value.settings.autoRefreshCalc?'完成后自动重算胜率':'不会自动重算（需再点「计算胜率」）'
 await confirmAction(`将重新抓取全部对手配置快照${n?`（约 ${n} 人）`:'（名单为空会先刷新职业榜）'}并写入全局共享缓存，同时刷新我方快照。\n每人 1 次 prepareBattle 请求，不结算、不耗体力；当前节奏 ${wr.value.speed.label}。\n${calc}。`,'立即全量重抓')
 wrAction('refresh')
}
function wrStop(){
 run('winrate',async()=>{
  await request<{winrate:Winrate}>('winrate/action'+q,{action:'stop'})
  await refresh()
 },'已请求暂停胜率库任务')
}
const wrReport=ref('')
const wrReportOpen=ref(false)
const wrReportCopied=ref(false)
async function wrDiagnose(){
 const r=await request<{text:string}>('winrate/diagnose')
 wrReport.value=r.text
 wrReportCopied.value=false
 wrReportOpen.value=true
}
async function wrCopyReport(){
 try{ await navigator.clipboard.writeText(wrReport.value); wrReportCopied.value=true }catch{ wrReportCopied.value=false }
}
const wrRetryText=computed(()=>{
 const at=wr.value.engineRetryAt
 if(!at)return ''
 return new Date(at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})
})
function wrRecalcAll(){
 run('winrate',async()=>{
  await request('winrate/recalc-all'+q,{action:'stale'})
  await refresh()
 },'已开始重算所有账号的过期胜率')
}
function wrSave(patch:Record<string,unknown>){
 run('winrate',async()=>{
  await request<{winrate:Winrate}>('winrate/settings'+q,patch)
  await refresh()
 },'胜率库设置已保存')
}
function wrSetSpeed(v:string|number|boolean){wrSave({speed:String(v)})}
function wrSetWorkers(v:string|number|boolean){wrSave({workers:Number(v)||0})}
function wrSetAuto(v:string|number|boolean){wrSave({autoRefreshEnabled:v===true})}
function wrSetDays(v:string|number|boolean){wrSave({autoRefreshDays:Number(v)||3})}
function wrSetCalc(v:string|number|boolean){wrSave({autoRefreshCalc:v===true})}
function wrSetQuick(v:string|number|boolean){wrSave({quickTrials:Number(v)||0})}
const wrJobs:Record<string,string>={ranks:'刷新职业榜',profiles:'补齐配置',calc:'计算胜率',refresh:'全量重抓'}
const wrPercent=computed(()=>{
 const p=wr.value.progress
 return p.total>0?Math.min(100,Math.round((p.done/p.total)*100)):0
})
const wrEta=computed(()=>{
 const p=wr.value.progress
 if(!wr.value.job||!p.total||!p.done||!p.startedAt)return ''
 const elapsed=(Date.now()-p.startedAt)/1000
 if(elapsed<1||p.done>=p.total)return ''
 const sec=Math.round((elapsed/p.done)*(p.total-p.done))
 return sec<60?`${sec} 秒`:`${Math.floor(sec/60)} 分 ${sec%60} 秒`
})
</script>
<template>
<section class="panel">
 <div class="head"><h2><component :is="page==='farm'?Leaf:Swords"/>{{page==='farm'?'农场概况':'地盘概况'}}</h2>
 <el-button v-if="page==='farm'" id="farmToggleBtn" :loading="busy.has('farm')" :disabled="preview" :type="power?'default':'primary'" @click="farm(true)"><component :is="power?Pause:Play"/>{{power?'暂停农场':'开启农场'}}</el-button>
 <button v-else class="link" @click="go('logs')"><ScrollText/>查看日志</button></div>
 <div class="stats" v-if="page==='farm'"><div v-for="(name,key) in counts" :key="key"><small>{{name}}</small><strong>{{data.farm.stats[key]||0}}</strong></div></div>
 <div class="stats" v-else><div v-for="(name,key) in territoryCounts" :key="key"><small>{{name}}</small><strong>{{data.territory.stats[key]||0}}</strong></div></div>
 <p class="hint">{{page==='farm'&&!power?'农场已暂停':job?.lastError||job?.detail?.summary||job?.status||'等待任务启动'}} <span v-if="job?.nextAt"> · 下次执行 {{fmt(job.nextAt)}}</span></p>
</section>
<template v-if="page==='farm'">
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
<section class="panel"><div class="head"><h2><MapPinned/>巡检区域</h2><small>已选 {{slugs.length}} / {{t.maps.length}}</small></div>
 <div class="map-list"><el-checkbox v-for="m in t.maps" :key="m.slug" border v-model="m.selected" @change="tDirty=true">{{m.name}}</el-checkbox></div>
 <p class="hint">{{!slugs.length?'未选区域时暂停巡检、报名与攻打。':t.autoRegister?'开启后，系统会在选中区域报名并发起攻打。':'仅巡检，不报名、不攻打。'}}</p>
 <div class="grid"><div v-for="[key,name] in switches" :key="key" class="switch">{{name}}<el-switch v-model="t[key]" @change="tDirty=true"/></div></div>
 <div class="grid">
 <label v-for="key in (['openHourStart','openHourEnd'] as const)" :key="key">{{key==='openHourStart'?'休战开始':'休战结束'}}<el-select v-model="t[key]" @change="tDirty=true"><el-option v-for="h in 24" :key="h" :value="h-1" :label="String(h-1).padStart(2,'0')+':00'"/></el-select></label>
 <label v-for="[key,name,min,max] in nums" :key="key">{{name}}<el-input-number v-model="t[key]" :min="min" :max="max" :precision="0" @change="tDirty=true"/></label>
 </div>
 <p class="hint">胜率过滤：只打胜率严格大于「胜率要求」的占有地盘；空地不适用。胜率数据来自下方「胜率库」，记录过期（配置变动未重算）或不在榜上按「无胜率记录时也打」处理。</p>
 <div class="actions"><small v-if="tDirty">有未保存的修改</small><el-button type="primary" id="terrSave" :disabled="preview" :loading="busy.has('territory')" @click="territory"><Save/>保存抢地盘设置</el-button></div>
</section>

<el-dialog v-model="wrReportOpen" title="胜率库诊断报告" width="720px" class="wr-report">
 <pre class="wr-report-text">{{wrReport}}</pre>
 <template #footer>
  <el-button size="small" @click="wrCopyReport">{{wrReportCopied?'已复制':'复制文本'}}</el-button>
  <el-button size="small" type="primary" @click="wrReportOpen=false">关闭</el-button>
 </template>
</el-dialog>

<section class="panel wr-panel">
 <div class="head"><h2><Activity/>胜率库 <small>内置乐斗模拟 · 服务端自产自算</small></h2>
  <div class="actions wr-actions">
   <el-button id="wrRanks" size="small" :disabled="preview||!!wr.job" :loading="busy.has('winrate')&&wr.job==='ranks'" @click="wrAction('ranks')">刷新职业榜</el-button>
   <el-button id="wrProfiles" size="small" :disabled="preview||!!wr.job" @click="wrAction('profiles')">补齐配置</el-button>
   <el-button id="wrCalc" size="small" :disabled="preview||!!wr.job" @click="wrAction('calc')">计算胜率</el-button>
   <el-button id="wrFull" size="small" type="primary" plain :disabled="preview||!!wr.job" @click="wrFullRefresh">立即全量重抓</el-button>
   <el-button id="wrStop" size="small" type="danger" plain :disabled="preview||!wr.job" @click="wrStop">暂停</el-button>
   <el-button id="wrDiagnose" size="small" plain :disabled="preview" @click="wrDiagnose">诊断</el-button>
  </div>
 </div>
 <div class="stats wr-stats">
  <div><small>职业榜</small><strong>{{wr.counts.roster}}</strong></div>
  <div><small>对手配置</small><strong>{{wr.counts.profiles}}</strong></div>
  <div><small>已算胜率</small><strong class="good">{{wr.counts.computed}}</strong></div>
  <div><small>已过期</small><strong :class="wr.counts.stale?'danger':''">{{wr.counts.stale}}</strong></div>
  <div><small>未配置</small><strong>{{wr.counts.missing}}</strong></div>
 </div>
 <div class="wr-peers">
  <div class="wr-peer-list">
   <span v-if="!wrPeers||!wrPeers.accounts.length" class="wr-peer is-ok">暂无其他游戏账号</span>
   <span v-for="p in (wrPeers?.accounts||[])" :key="p.id" class="wr-peer" :class="p.job?'is-busy':!p.hasProfile?'is-muted':p.stale?'is-stale':'is-ok'">
    {{p.name}}<template v-if="p.job"> · {{p.job==='calc'?'重算中':'任务中'}} <template v-if="p.progress.total">{{p.progress.done}}/{{p.progress.total}}</template></template><template v-else-if="!p.hasProfile"> · 未抓我方快照</template><template v-else-if="p.stale"> · 过期 {{p.stale}}</template><template v-else> · 最新</template>
   </span>
  </div>
  <small>其他账号过期 {{wrPeers?.staleTotal??0}} 条</small>
  <el-button id="wrRecalcAll" size="small" :disabled="preview||!wrCanRecalcAll" @click="wrRecalcAll">{{wrPeers?.running?'正在依次重算…':'重算所有账号过期胜率'}}</el-button>
 </div>
 <div v-if="wr.job" class="wr-progress">
  <div class="wr-progress-head"><b>{{wrJobs[wr.job]||wr.job}}</b><span>{{wr.progress.label}} <em v-if="wr.progress.total"> {{wr.progress.done}}/{{wr.progress.total}}</em></span><small v-if="wrEta">预计剩余 {{wrEta}}</small></div>
  <div class="wr-bar"><i :style="{width:wrPercent+'%'}"/></div>
  <p v-if="wr.progress.message" class="hint">{{wr.progress.message}}</p>
 </div>
 <p v-else-if="wr.progress.message" class="hint">上次结果：{{wr.progress.message}}</p>
 <p v-if="wr.engineError" class="hint danger">官网战斗引擎：{{wr.engineError}}<template v-if="wrRetryText"> · 将于 {{wrRetryText}} 自动重新适配</template></p>
 <p v-if="wr.engineReady && wr.engineVersion" class="hint">官网战斗模块：{{wr.engineVersion}}（官网发版后会自动适配）</p>
 <p v-if="wr.outcomes&&wr.outcomes.samples" class="hint">实测战绩 {{wr.outcomes.samples}} 战 · 胜率 {{wr.outcomes.rate?.toFixed(1)}}%（用于校准离线模拟）</p>
 <p v-for="a in (wr.alerts||[])" :key="a.at+'-'+a.id" class="hint danger">{{a.text}}</p>
 <div class="grid wr-grid">
  <label>请求节奏<el-select :model-value="wr.settings.speed" :disabled="preview||!!wr.job" @change="wrSetSpeed"><el-option value="safe" label="稳健 · 1.6s/次 · 1 并发"/><el-option value="standard" label="标准 · 0.8s/次 · 2 并发"/><el-option value="fast" label="快速 · 0.45s/次 · 3 并发"/></el-select></label>
  <label>计算并发<el-select :model-value="wr.settings.workers" :disabled="preview||!!wr.job" @change="wrSetWorkers"><el-option :value="0" :label="'自动（当前 '+wr.workerCount+' 路）'"/><el-option v-for="n in 4" :key="n" :value="n" :label="n+' 路'"/></el-select></label>
  <label>定时全量重抓<el-switch :model-value="wr.settings.autoRefreshEnabled" :disabled="preview||!!wr.job" @change="wrSetAuto"/></label>
  <label>重抓间隔<el-select :model-value="wr.settings.autoRefreshDays" :disabled="preview||!!wr.job||!wr.settings.autoRefreshEnabled" @change="wrSetDays"><el-option v-for="d in 14" :key="d" :value="d" :label="'每 '+d+' 天'"/></el-select></label>
  <label>重抓后自动重算胜率<el-switch :model-value="wr.settings.autoRefreshCalc" :disabled="preview||!!wr.job" @change="wrSetCalc"/></label>
  <label>两阶段粗筛<el-select :model-value="wr.settings.quickTrials" :disabled="preview||!!wr.job" @change="wrSetQuick"><el-option :value="0" label="关闭 · 每组 1000 场"/><el-option :value="200" label="200 场粗筛 · 擦边补满"/><el-option :value="300" label="300 场粗筛 · 擦边补满"/></el-select></label>
 </div>
 <p class="hint">上次全量重抓：{{wr.settings.lastFullRefreshAt?fmt(wr.settings.lastFullRefreshAt):'从未执行'}} · {{wr.settings.autoRefreshEnabled?'定时抓取已开启：后台每分钟检查，距上次超过 '+wr.settings.autoRefreshDays+' 天自动跑一轮（不弹确认，可点「暂停」）':'定时抓取已关闭'}}。职业榜与对手快照为全局共享缓存（同一服务器的多个游戏账号复用一份）；我方快照、胜率与设置按游戏账号分别存储在服务器数据库；只发职业榜与 prepareBattle 快照请求，不结算、不耗体力</p>
 <p v-if="!wr.me.hasProfile" class="hint">当前账号还没有我方对战快照：点「补齐配置」或「立即全量重抓」抓取一次即可（对手配置已共享，通常只需 1 次请求）。</p>
 <div class="inline wr-toolbar">
  <el-input v-model="wrSearch" placeholder="搜索玩家昵称 / ID" clearable style="max-width:200px"/>
  <el-select v-model="wrCls" style="max-width:150px"><el-option value="all" label="全部职业"/><el-option v-for="[value,label] in wrClasses" :key="value" :value="value" :label="label"/></el-select>
  <el-select v-model="wrState" style="max-width:150px"><el-option value="all" label="全部状态"/><el-option value="computed" label="已算胜率"/><el-option value="stale" label="已过期"/><el-option value="nostate" label="未计算"/><el-option value="missing" label="未配置"/></el-select>
  <el-select v-model="wrSort" style="max-width:170px"><el-option value="rate_desc" label="胜率从高到低"/><el-option value="rate_asc" label="胜率从低到高"/><el-option value="rank" label="职业榜排名"/></el-select>
  <small>显示 {{wrRows.length}} / {{wr.rows.length}} 条<template v-if="wr.filter.enabled"> · 当前攻打条件：胜率 &gt; {{wr.filter.minPercent}}%{{wr.filter.allowUnknown?'（无记录也打）':'（无记录跳过）'}}</template></small>
 </div>
 <div class="wr-table-wrap">
  <table class="wr-table">
   <thead><tr><th>胜率</th><th>实测</th><th>玩家</th><th>职业</th><th>等级</th><th>排名</th><th>状态</th></tr></thead>
   <tbody>
    <tr v-for="r in wrRows" :key="r.id">
     <td class="wr-rate" :class="r.rate===null?'':r.stale?'is-stale':wr.filter.enabled&&r.willAttack===false?'is-fail':'is-pass'">{{r.rate===null?'—':r.rate.toFixed(1)+'%'}}</td>
     <td class="wr-observed" :class="r.observed&&r.observed.samples>=20&&r.rate!==null&&Math.abs(r.rate-(r.observed?.rate??0))>=8?'is-stale-text':'is-muted'">{{r.observed&&r.observed.samples?(r.observed.rate?.toFixed(1)+'% / '+r.observed.samples+'战'):'—'}}</td>
     <td class="wr-name">{{r.name}}</td>
     <td>{{r.clsName||'—'}}</td>
     <td>{{r.level||'—'}}</td>
     <td>{{r.rank??'—'}}</td>
     <td :class="!r.hasProfile?'is-muted':r.rate===null?'is-muted':r.stale?'is-stale-text':wr.filter.enabled?(r.willAttack?'is-pass-text':'is-fail-text'):''">{{wrStateText(r)}}{{r.trials&&r.trials<1000?' · '+r.trials+'场':''}}</td>
    </tr>
   </tbody>
  </table>
  <div v-if="!wrRows.length" class="empty">暂无胜率数据：点上方「刷新职业榜 → 补齐配置 → 计算胜率」开始生产</div>
 </div>
</section>

<section class="panel"><h2><ScrollText/>最近战报 <sup>{{data.territory.results.length}}</sup></h2>
 <div v-for="(r,i) in data.territory.results" :key="i" class="report"><b>{{r.mapName}} · {{r.slotName}}</b> <span :class="r.tone==='success'?'good':''">{{r.status}} {{r.final===false?'进行中':''}}</span><small>{{r.rank?'第 '+r.rank+' 名 · ':''}}{{fmt(r.at)}}</small><p v-if="r.detail">{{r.detail}}</p></div>
 <div v-if="!data.territory.results.length" class="empty">暂无战报</div>
</section>
</template>
</template>
