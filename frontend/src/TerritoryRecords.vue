<script setup lang="ts">
import {computed,nextTick,reactive,ref,watch} from 'vue'
import {ChartNoAxesColumn,ScrollText,ChevronDown,Search,Inbox,Info} from 'lucide-vue-next'
import {preview,fmt,reportDay,refresh,type BattleReport,type Duel,type DuelRow,type Territory,preference} from './core'

import {duelCategory,duelTime,matchDuels,matchReports,rankDuels,rate,reportGroup,reportLabels} from './territoryRecords'
import DuelSelf from './DuelSelf.vue'

const props=defineProps<{duel?:Duel|null;control:Territory;loadedDay?:string;reports:BattleReport[];loading:boolean}>()
defineEmits<{toggle:[enabled:boolean]}>()
const root=ref<HTMLElement>()
const tab=preference('records-tab','duels',['duels','reports'])
const isDuel=computed(()=>tab.value==='duels')
async function showReports(){
 tab.value='reports'
 await nextTick()
 root.value?.scrollIntoView({block:'start'})
}
defineExpose({showReports})
const reports=computed(()=>reportDay.value===(props.loadedDay||'')?props.reports:[])
const dateKey=(offset:number)=>new Date(Date.now()+28800000-offset*86400000).toISOString().slice(0,10)
watch(reportDay,()=>{battles.page=1;map.value='';expanded.value='';void refresh()})
const duelRows=computed(()=>props.duel?.rows??[])
const filtered=computed(()=>props.duel?.enabled&&props.control.duelFilterEnabled)
const duelGroup=(row:DuelRow)=>duelCategory(row,filtered.value?props.control.duelMinRate:null)
const expanded=ref('')
const map=ref('')
const maps=computed(()=>[...new Set(reports.value.map(r=>r.mapName).filter(Boolean))])
const order=preference('duel-order','time',['time','desc','asc'])
const makeQuery=(name:string)=>reactive({search:'',filter:'all',page:1,size:preference(name,8,[8,15,30])})
const duels=makeQuery('duel-size'), battles=makeQuery('battle-size')
const query=computed(()=>isDuel.value?duels:battles)
watch(()=>[duels.search,duels.filter,duels.size,order.value],()=>duels.page=1)
watch(()=>[battles.search,battles.filter,battles.size,map.value],()=>{battles.page=1;expanded.value=''})
watch(filtered,()=>{duels.filter='all';duels.page=1})
watch(maps,names=>{if(!names.includes(map.value))map.value=''})

function duelStatus(r:DuelRow){
 if(r.state==='failed')return r.retryable?'待重新模拟':'取数失败'
 if(r.state==='fetching')return '刷新中'
 return {stale:'旧配置',pass:'已达标',below:'未达标',ready:'已就绪',pending:'待计算',failed:'数据异常'}[duelGroup(r)]
}
const keyOf=(r:BattleReport)=>r.key||[r.mapName,r.slotName].join('|')
const duelMatches=computed(()=>matchDuels(duelRows.value,duels.search))
const reportMatches=computed(()=>matchReports(reports.value,map.value,battles.search))
const hasStale=computed(()=>duelRows.value.some(r=>r.stale))
const options=computed(()=>{
 const labels= isDuel.value
  ? [['all','全部'],...(filtered.value?[['pass','已达标'],['below','未达标']]:[['ready','已就绪']]),...(hasStale.value?[['stale','旧配置']]:[]),['pending','计算中'],['failed','异常']]
  : [['all','全部'],...Object.entries(reportLabels)]
 const groups=isDuel.value?duelMatches.value.map(duelGroup):reportMatches.value.map(reportGroup)
 return labels.map(([key,name])=>({key,name,count:key==='all'?groups.length:groups.filter(g=>g===key).length}))
})
watch(hasStale,has=>{if(!has&&duels.filter==='stale')duels.filter='all'})
const ranked=computed(()=>rankDuels(duels.filter==='all'?duelMatches.value:
 duelMatches.value.filter(r=>duelGroup(r)===duels.filter),order.value))
const history=computed(()=>reportMatches.value.filter(r=>battles.filter==='all'||reportGroup(r)===battles.filter))
function slicePage<T>(rows:T[],q:ReturnType<typeof makeQuery>){
 return rows.slice((q.page-1)*q.size,q.page*q.size)
}
const visibleDuels=computed(()=>slicePage(ranked.value,duels))
const visibleReports=computed(()=>slicePage(history.value,battles))
const total=computed(()=>isDuel.value?ranked.value.length:history.value.length)
watch(()=>[ranked.value.length,duels.size],()=>duels.page=Math.min(duels.page,Math.ceil(ranked.value.length/duels.size)||1))
watch(()=>[history.value.length,battles.size],()=>battles.page=Math.min(battles.page,Math.ceil(history.value.length/battles.size)||1))
function changePage(page:number){
 query.value.page=page
 expanded.value=''
 if((root.value?.getBoundingClientRect().top??0)<0)root.value?.scrollIntoView({block:'start'})
}
function clearQuery(){
 query.value.filter='all'
 query.value.search=''
 if(!isDuel.value)map.value=''
}
const timeFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})
const timestamp=(at?:number)=>at&&Number.isFinite(+new Date(at))?timeFormat.format(at):'—'
const canOpen=(r:BattleReport)=>!!r.detail||!!r.steps?.some(s=>s.detail)||(r.steps?.length??0)>1
</script>
<template>
<section class="panel records" ref="root">
 <div class="top">
  <div class="tabs" role="group" aria-label="查看地盘数据">
   <button :aria-pressed="isDuel" @click="tab='duels'"><ChartNoAxesColumn/>乐斗胜率 <sup>{{duelRows.length}}</sup></button>
   <button :aria-pressed="!isDuel" @click="tab='reports'"><ScrollText/>最近战报 <sup>{{reports.length}}</sup></button>
  </div>
  <el-switch v-if="isDuel" :model-value="!!duel?.enabled" :loading="loading" :disabled="preview||!duel"
   active-text="胜率预热与排序" aria-label="本账号启用胜率预热与排序" @change="$emit('toggle',!!$event)"/>
  <small v-else>{{reportDay?'按事件显示 · 北京时间':'按地块显示最新进展 · 最多 30 条'}}</small>
 </div>
 <div v-if="!isDuel" class="dates">
  <button class="chip" :class="{picked:!reportDay}" @click="reportDay=''">最近进展</button>
  <button v-for="(name,i) in ['今天','昨天']" :key="i" class="chip" :class="{picked:reportDay===dateKey(i)}" @click="reportDay=dateKey(i)">{{name}}</button>
  <input class="field" type="date" aria-label="战报日期" :min="dateKey(29)" :max="dateKey(0)" v-model="reportDay"/>
  <small>历史保留近 30 天，最多 1500 条</small>
 </div>
 <div class="note" v-if="isDuel">
  <span v-if="filtered">最低胜率 <b>{{control.duelMinRate}}%</b>，仅筛选当前配置下已就绪的对手。达标后还需等报名窗口开放，提交结果请看最近战报</span>
  <span v-if="control.smartOrder&&duel?.enabled">智能排序 · 胜率 × 每小时贡献</span>
  <span v-else-if="!filtered">{{duel?.enabled?'优先选择胜率高的对手，未就绪的排在最后':'本账号未开启预热，胜率筛选未生效'}}</span>
  <el-popover trigger="click" :width="275" placement="bottom">
   <template #reference><button class="link"><Info/>估算说明</button></template>
   提前 {{duel?.leadMinutes??5}} 分钟获取配置，本地模拟 {{duel?.trials||1000}} 场。同一账号当天跨地图复用结果，胜率仅供参考。地块为今天最后一次看到该对手的位置，占领者可能变化。取数失败当天不再请求，已取到配置的模拟失败可在本地重算。
  </el-popover>
  <span v-if="duel?.summary">{{duel.summary}}</span>
 </div>
 <DuelSelf v-if="isDuel&&duel?.enabled&&duel.self" :duel="duel" :loading="loading"/>
 <div class="toolbar" v-if="isDuel?duelRows.length:reports.length">
  <div class="segments" role="group" aria-label="按状态筛选">
   <button v-for="o in options" :key="o.key" :aria-pressed="query.filter===o.key" @click="query.filter=o.key">{{o.name}} <b>{{o.count}}</b></button>
  </div>
  <div class="tools">
   <el-input v-model="query.search" :aria-label="isDuel?'搜索对手 ID、昵称或地块':'搜索地块或结果'" clearable :prefix-icon="Search" :placeholder="isDuel?'ID / 昵称 / 地块':'搜索地块或结果'"/>
   <select v-if="isDuel" v-model="order" aria-label="排序方式">
    <option value="time">时间从新到旧</option><option value="desc">胜率从高到低</option><option value="asc">胜率从低到高</option>
   </select>
   <select v-else v-model="map" aria-label="按区域筛选">
    <option value="">全部区域</option><option v-for="name in maps" :key="name">{{name}}</option>
   </select>
  </div>
 </div>
 <div v-if="!total" class="empty">
  <Inbox/>
  <template v-if="isDuel?duelRows.length:reports.length">没有符合条件的记录<button class="link" @click="clearQuery">清除筛选</button></template>
  <template v-else-if="!isDuel&&reportDay!==(loadedDay||'')">正在读取历史战报…</template>
  <template v-else>{{isDuel?(duel?.enabled?'今日暂无已预热对手':'暂无胜率数据'):'暂无战报'}}</template>
 </div>
 <table v-else-if="isDuel" aria-label="乐斗胜率估算">
  <thead><tr><th>对手 / 最近巡检地块</th><th>胜率</th><th>状态</th><th>胜 / 平 / 负</th><th>场次</th><th>更新时间</th></tr></thead>
  <tbody>
   <tr v-for="r in visibleDuels" :key="r.enemyId" :class="duelGroup(r)">
    <td class="enemy">
     <b>{{r.nickname||'昵称未知'}}</b><span class="muted">ID {{r.enemyId}}</span>
     <small v-if="r.locations?.length" :title="r.locations.join('、')">{{r.locations.join('、')}}</small>
     <small v-else>暂无巡检记录</small>
    </td>
    <td class="score">
     <div v-if="rate(r)!==null" class="meter">
      <b>{{(r.rate!*100).toFixed(1)}}%</b>
      <div class="track"><div :style="{width:r.rate!*100+'%'}"/><i v-if="filtered&&!r.stale" :style="{left:control.duelMinRate+'%'}" :title="'最低胜率 '+control.duelMinRate+'%'"/></div>
     </div><span v-else>—</span>
    </td>
    <td class="state"><span class="tag">{{duelStatus(r)}}</span></td>
    <td class="record"><template v-if="r.state==='ready'"><strong>{{r.wins}}</strong> / {{r.draws}} / {{r.losses}}</template><template v-else>—</template></td>
    <td class="trials">{{r.state==='ready'?r.trials:'—'}}</td>
    <td class="time" :title="r.snapshotAt?'对手取样时间 '+fmt(r.snapshotAt):''">{{timestamp(duelTime(r))}}</td>
   </tr>
  </tbody>
 </table>
 <div v-else class="battles">
  <div v-for="r in visibleReports" :key="keyOf(r)" class="battle" :class="'result-'+reportGroup(r)">
   <button class="summary" :aria-expanded="canOpen(r)?expanded===keyOf(r):undefined" :disabled="!canOpen(r)"
    @click="expanded=expanded===keyOf(r)?'':keyOf(r)">
    <span class="location"><b>{{r.slotName||'未知地块'}}</b><small>{{r.mapName}}</small></span>
    <span class="outcome"><span class="tag">{{reportLabels[reportGroup(r)]}}</span><span>{{r.status}}</span></span>
    <span class="rank">{{r.rank?'第 '+r.rank+' 名':''}}</span>
    <span class="time" :title="fmt(r.at)">{{timestamp(r.at)}}</span>
    <ChevronDown v-if="canOpen(r)"/>
   </button>
   <ol v-if="expanded===keyOf(r)&&canOpen(r)">
    <li v-for="(step,i) in (r.steps?.length?[...r.steps].sort((a,b)=>b.at-a.at):[r])" :key="i">
     <span class="time">{{timestamp(step.at)}}</span>
     <span>{{step.status}}{{step.rank?' · 第 '+step.rank+' 名':''}}</span>
     <p v-if="step.detail">{{step.detail}}</p>
    </li>
   </ol>
  </div>
 </div>
 <div v-if="total" class="pages">
  <small>共 {{total}} 条</small>
  <select v-model="query.size" aria-label="每页条数"><option v-for="n in [8,15,30]" :key="n" :value="n">{{n}} 条 / 页</option></select>
  <el-pagination v-if="total>query.size" :current-page="query.page" :page-size="query.size" :total="total" :pager-count="5" background layout="prev,pager,next" @current-change="changePage"/>
 </div>
</section>
</template>
<style scoped>
.dates{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:14px 0}
.dates .field{width:auto;max-width:100%;min-width:0}
.records{scroll-margin-top:86px;container-type:inline-size;font-variant-numeric:tabular-nums;--positive:color-mix(in srgb,#11ac7d 73%,var(--ink));--negative:color-mix(in srgb,#e45b42 77%,var(--ink));--tint:var(--wash,#f6f7fc);--base:var(--surface,#fff)}
.top,.tabs,.tabs button,.note,.toolbar,.tools,.segments,.pages,.outcome,.tag,.meter{display:flex;align-items:center}
.top,.toolbar,.pages{flex-wrap:wrap;gap:12px;justify-content:space-between}
.top{border-bottom:1px solid var(--line);padding-bottom:14px}
.tabs{gap:22px}
.tabs button{gap:7px;position:relative;font-size:17px;font-weight:650;color:var(--soft);line-height:32px}
.tabs svg{width:20px;height:20px}
.tabs button[aria-pressed=true],.tabs button:hover{color:var(--brand)}
.tabs button[aria-pressed=true]::after{content:'';position:absolute;bottom:-15px;left:0;right:0;height:3px;background:var(--brand);border-radius:5px}
.tabs [aria-pressed=false] sup{background:var(--tint);color:var(--soft)}
.note{margin:15px 0 0;color:var(--soft);font-size:13px;gap:6px 12px;flex-wrap:wrap;line-height:1.6}
.note b{color:var(--ink)}
.note .link{font-size:12px}
.toolbar{margin:17px 0}
.segments{flex-wrap:wrap;gap:3px}
.segments button{padding:7px 10px;font-size:13px;border-radius:8px;color:var(--soft)}
.segments b{font-weight:500;font-size:12px;margin-left:3px}
.segments button:hover{background:var(--tint)}
.segments [aria-pressed=true]{color:var(--brand);background:var(--light);font-weight:600}
.tools{gap:8px}
.tools .el-input{width:170px}
select{border:1px solid var(--el-border-color);background:var(--base);border-radius:var(--el-border-radius-base);color:var(--ink);height:32px;padding:0 8px;font-size:13px;max-width:155px}
.result-success,.pass{--tone:var(--positive)}
.below,.result-warning,.failed{--tone:var(--negative)}
.ready,.pending,.result-pending{--tone:var(--brand)}
.stale{--tone:var(--soft)}
.result-neutral{--tone:var(--soft)}
.tag{display:inline-flex;gap:6px;font-size:12px;padding:4px 9px;color:var(--tone);background:color-mix(in srgb,var(--tone) 9%,var(--base));white-space:nowrap;border-radius:6px;line-height:1.4;font-weight:550}
.tag::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}
table{table-layout:fixed}
th,td{text-align:left;padding:11px 12px;color:var(--soft);border-color:var(--line)}
th{background:var(--tint)}
th:first-child{border-radius:9px 0 0 9px;width:23%}
th:nth-child(2){width:19%}
th:nth-child(3){width:16%}
th:nth-child(4){width:16%}
th:nth-child(5){width:9%}
th:last-child{text-align:right;border-radius:0 9px 9px 0}
td.time{text-align:right}
tr:hover td,.summary:not(:disabled):hover{background:var(--tint)}
.enemy,.record strong,.location b{color:var(--ink);font-weight:600}
.enemy .muted{display:inline-block;margin-left:6px}
.enemy .muted,.enemy small{font-size:12px;color:var(--soft);font-weight:400}
.enemy small{display:block;margin-top:3px}
.enemy,.record{white-space:normal;overflow-wrap:anywhere}
.meter{gap:12px}
.meter b{min-width:56px;color:var(--tone)}
.track{position:relative;background:var(--line);height:7px;border-radius:6px;flex:1;max-width:145px}
.track div{background:var(--tone);border-radius:inherit;height:100%}
.track i{position:absolute;top:-3px;width:2px;height:13px;background:var(--ink);opacity:.45;border-radius:2px}
.time{color:var(--soft);font-size:12px}
.pages{margin-top:16px;justify-content:flex-end}
.pages small{margin-right:auto}
.pages select{height:30px}
.battle{border-bottom:1px solid var(--line)}
.summary{display:grid;width:100%;grid-template-columns: minmax(115px,1fr) 2.1fr 74px 128px 18px;align-items:center;gap:14px;padding:11px 9px;text-align:left;font-size:13px;overflow-wrap:anywhere}
.summary:disabled{opacity:1;cursor:default}
.summary svg{color:var(--soft)}
.summary[aria-expanded=true] svg{transform:rotate(180deg)}
.location b{font-size:14px}
.location small{font-size:12px;margin-top:3px}
.outcome{gap:12px}
.rank,.summary .time{color:var(--soft);text-align:right}
ol{list-style:none;background:var(--tint);border-radius:10px;margin:0 0 12px;padding:14px 18px 14px 24px}
li{position:relative;border-left:1px solid var(--line);padding:0 0 14px 15px;line-height:1.6;overflow-wrap:anywhere;font-size:13px}
li:last-child{border-color:transparent;padding-bottom:0}
li:before{content:'';position:absolute;left:-4px;top:6px;width:7px;height:7px;background:var(--muted);border-radius:50%}
li:first-child:before{background:var(--tone)}
li .time{margin-right:12px}
li p{color:var(--soft);white-space:pre-wrap}
@container(max-width:820px){
 .tools{flex:1;min-width:min(100%,285px)}.tools .el-input{flex:1;min-width:0}
 .summary{gap:8px;grid-template-columns:1fr 2fr 60px 115px 18px}
 td,th{padding-inline:6px}
 .meter{gap:6px}
}
@container(max-width:710px){
 table,tbody{display:block}
 thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
 tr{display:grid;grid-template-columns:1fr auto;align-items:center;gap:7px;padding:12px 0;border-top:1px solid var(--line)}
 td{padding:0;border:none;font-size:12px}
 .enemy{font-size:14px;grid-area:1/1}.state{grid-area:1/2;text-align:right}
 .score{grid-area:2/1/3/3}tr:is(.pending,.failed) .score{display:none}
 .track{max-width:none}
 .record{grid-area:3/1}.record:before{content:'胜 / 平 / 负';margin-right:7px}
 .trials{grid-area:3/2;text-align:right}.trials:after{content:' 场'}
 tr:is(.pending,.failed) :is(.trials,.record){display:none}
 td.time{grid-area:4/1/5/3;text-align:left}.time:before{content:'更新 '}.battle .time:before{content:none}
 .summary{grid-template-columns:minmax(0,1fr) auto 18px;gap:7px;padding:13px 0}
 .location{grid-area:1/1}.location small{display:inline;margin-left:8px}
 .summary .time{grid-area:3/1;text-align:left}.rank{grid-area:3/2}
 .outcome{grid-area:2/1/3/4;gap:8px}.summary svg{grid-area:1/3}
}
@container(max-width:520px){
 .top{display:block;border:0;padding:0}
 .tabs{border-bottom:1px solid var(--line);padding-bottom:9px;margin-bottom:12px;gap:16px}
 .tabs button{font-size:15px;gap:5px}.tabs button[aria-pressed=true]::after{bottom:-10px}
 .tabs svg{display:none}.tabs sup{font-size:11px;padding:0 5px}
 .note{margin-top:5px;font-size:12px}
 .segments{width:100%;flex-wrap:nowrap;gap:2px}
 .segments button{padding:6px 0;flex:1;font-size:12px}
 .segments b{margin:2px 0 0;display:block;font-weight:600;font-size:14px}
 .toolbar{margin:12px 0}
 .pages{gap:8px;justify-content:center}
 .pages .el-pagination{flex-basis:100%;justify-content:center;--el-pagination-button-width:26px}
 li .time{display:block}
}
</style>
