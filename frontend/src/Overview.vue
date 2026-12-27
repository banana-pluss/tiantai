<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {Search,Plus,ChevronRight,UsersRound,CirclePlay,Leaf,Swords,Cat,Flame,Sun,CalendarDays,ArrowUpRight} from 'lucide-vue-next'
import {accounts,go,me,mode,preview,stats,fmt,theme,overview,type Account} from './core'
import {signState,useOverviewActivity} from './overviewActivity'
import OverviewHealth from './OverviewHealth.vue'
import AccountCard from './AccountCard.vue'
import Scenery from './Scenery.vue'
defineEmits<{open:[id?:string];remove:[id:string]}>()
const search=ref(''),state=ref(''),page=ref(1),size=ref(12)
const {feed,logError,signed,percent}=useOverviewActivity()
const desk=computed(()=>theme.value==='workbench'),pixel=computed(()=>theme.value==='pixel')
const owner=ref(''),farm=ref(''),sign=ref('')
const owners=computed(()=>Array.from(new Set(accounts.value.map(a=>a.ownerName||'未分配'))))
const modes=['ready','waiting-bootstrap','disabled','error']
function resetFilters(){owner.value=farm.value=sign.value=''}
watch(desk,resetFilters)
const results=computed(()=>accounts.value.filter(a=>
 (!state.value||a.mode===state.value)&&
 (!owner.value||(a.ownerName||'未分配')===owner.value)&&
 (!farm.value||!!a.farmEnabled===(farm.value==='on'))&&
 (!sign.value||signState(a)===sign.value)&&
 [a.name,a.id,a.username,a.ownerName].join(' ').toLowerCase().includes(search.value.trim().toLowerCase())))
watch([search,state,owner,farm,sign,size],()=>page.value=1)
watch(()=>results.value.length,n=>page.value=Math.min(page.value,Math.max(1,Math.ceil(n/size.value))))
const rows=computed(()=>results.value.slice((page.value-1)*size.value,page.value*size.value))
const sum=(fn:(a:Account)=>number)=>accounts.value.reduce((s,a)=>s+Number(fn(a)||0),0)
const running=computed(()=>accounts.value.filter(a=>a.mode==='ready').length)
const tiles=computed(()=>[
 {name:'账号总数',value:accounts.value.length,icon:UsersRound,unit:'个',tone:'violet'},
 {name:'运行中',value:running.value,icon:CirclePlay,unit:'个',tone:'mint'},
 {name:'今日收获',value:sum(a=>a.farmStats.harvests),icon:Leaf,unit:'次',tone:'gold'},
 {name:'今日攻打',value:sum(a=>a.territoryStats.attacks),icon:Swords,unit:'次',tone:'blue'}
])
const today=computed(()=>new Date(stats.value!.serverTime).toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai',month:'long',day:'numeric',weekday:'long'}))
const hello=computed(()=>{const hour=(new Date(stats.value!.serverTime).getUTCHours()+8)%24;return hour<6?'夜深了':hour<12?'上午好':hour<14?'中午好':hour<18?'下午好':'晚上好'})
const raids=[
 {id:'furnace',name:'失落熔炉',icon:Flame,tone:'gold'},
 {id:'lukeRaid',name:'光暗核心攻坚',icon:Sun,tone:'violet'}
] as const
const samples=ref<number[][]>([])
watch([theme,tiles],([key,current])=>{
 samples.value=key==='night'?[...samples.value.slice(-23),current.map(t=>t.value)]:[]
},{immediate:true})
function points(index:number){
 const values=samples.value.map(row=>row[index])
 const min=Math.min(...values),span=Math.max(...values)-min
 return values.map((v,i)=>[100*i/(values.length-1),span?32-(v-min)*28/span:18].join(',')).join(' ')
}
</script>
<template>
<div class="overview-top">
<div v-if="!desk&&theme!=='night'" class="hero">
 <Scenery v-if="theme==='classic'"/>
 <section><span><CalendarDays/>{{today}}</span>
 <h1 v-if="pixel">天台小农场</h1>
 <h1 v-else>{{hello}}，{{me?.displayName||me?.username}}</h1>
 <p v-if="accounts.length">今天已收获 <b>{{sum(a=>a.farmStats.harvests)}}</b> 次，补种 <b>{{sum(a=>a.farmStats.plants)}}</b> 次。</p>
 <p v-else>添加第一个游戏账号，查看运行状态。</p></section>
</div>
<div class="tiles">
 <section v-for="(t,index) in tiles" :key="t.name" class="panel metric"><i :class="t.tone"><component :is="t.icon"/></i><div><small>{{t.name}}</small><strong>{{t.value.toLocaleString()}} <em>{{t.unit}}</em></strong></div>
  <svg v-if="samples.length>1" class="trend" viewBox="0 0 100 36" :class="t.tone"><title>最近 {{samples.length}} 次刷新</title><polyline :points="points(index)" fill="none" stroke="currentColor"/></svg>
 </section>
</div>
</div>
<OverviewHealth/>
<div class="raid-links">
 <button v-for="r in raids" :key="r.id" class="panel raid-link" :data-raid="r.id" @click="go(r.id,'')">
  <i :class="r.tone"><component :is="r.icon"/></i>
  <div><b>{{r.name}}</b>
   <small v-if="overview?.[r.id]">{{overview[r.id]?.members}} 个账号 · {{overview[r.id]?.teams}} 支队伍</small>
   <small v-else>查看队伍</small>
  </div>
  <span v-if="overview?.[r.id]?.review" class="status error">待核对</span>
  <span v-else-if="overview?.[r.id]?.running" class="status ready">进行中</span>
  <ChevronRight/>
 </button>
</div>
<div class="overview-body">
<section class="game-list">
 <div class="head"><h2>游戏账号 <sup>{{accounts.length}}</sup></h2><el-button type="primary" id="addAccountBtn" :disabled="preview" @click="$emit('open')"><Plus/>添加账号</el-button></div>
 <div v-if="desk" class="state-tabs">
  <button v-for="s in ['',...modes]" :key="s" :aria-pressed="state===s" @click="state=s">{{s?mode(s):'全部'}} <sup>{{s?accounts.filter(a=>a.mode===s).length:accounts.length}}</sup></button>
 </div>
 <div class="filters">
  <el-input v-model="search" :prefix-icon="Search" clearable placeholder="搜索备注、账号或所属用户" aria-label="搜索账号"/>
  <el-select v-if="!desk" v-model="state" placeholder="全部状态" clearable><el-option label="全部状态" value=""/><el-option v-for="s in modes" :value="s" :label="mode(s)" :key="s"/></el-select>
  <template v-else>
   <el-select v-if="me?.managesAll" v-model="owner" placeholder="所属用户" clearable><el-option v-for="o in owners" :key="o" :value="o"/></el-select>
   <el-select v-model="farm" placeholder="农场状态" clearable><el-option label="已开启" value="on"/><el-option label="已暂停" value="off"/></el-select>
   <el-select v-model="sign" placeholder="签到状态" clearable><el-option v-for="s in ['已签到','待签到','未查询','未就绪','处理中','查看详情','未知']" :key="s" :value="s"/></el-select>
   <button class="link" @click="resetFilters();search=state=''">重置</button>
  </template>
 </div>
 <div class="account-grid">
  <AccountCard v-for="(a,i) in rows" :key="a.id" :account="a" :index="(page-1)*size+i"
    @renew="$emit('open',a.id)" @remove="$emit('remove',a.id)"/>
 </div>
 <div v-if="!rows.length" class="empty"><Cat/>{{accounts.length?'没有符合条件的账号':'还没有添加游戏账号'}}</div>
 <div class="pager"><span>共 {{results.length}} 个账号</span><el-pagination v-model:current-page="page" v-model:page-size="size" :total="results.length" :pager-count="5" :page-sizes="[12,24,48,96]" layout="sizes,prev,pager,next" background/></div>
</section>
<div v-if="theme==='night'" class="monitor">
 <section class="panel">
  <div class="head"><h2>今日签到</h2><button class="link" @click="go('signin','')">去签到 <ArrowUpRight/></button></div>
  <div v-if="accounts.length&&accounts.every(a=>a.signin)" class="completion">
   <div class="ring" :style="{'--percent':percent+'%'}"><strong>{{percent}}%</strong><small>完成率</small></div>
   <div>已签到　{{signed}}<br/>其余　　{{accounts.length-signed}}</div>
  </div>
  <small v-else>{{accounts.length?'暂无签到数据':'暂无账号'}}</small>
  <small>{{stats?.memoryMB}} MB · {{stats?.logCount}} 条日志</small>
 </section>
 <section class="panel">
  <div class="head"><h2>任务动态</h2><button class="link" @click="go('logs','')">全部日志 <ArrowUpRight/></button></div>
  <div v-for="r in feed" :key="r.id" class="event"><span :title="r.message"><b>{{r.accountName||r.account||'系统'}}</b>　{{r.message}}</span><small>{{fmt(r.time)}}</small></div>
  <small v-if="!feed?.length">{{logError?'日志读取失败':feed?'暂无动态':'正在读取…'}}</small>
 </section>
</div>
</div>
</template>

<style scoped>
.raid-links,.account-grid{display:grid;gap:16px}
.raid-links{grid-template-columns:repeat(2,minmax(0,1fr))}
.raid-link{display:flex;align-items:center;text-align:left;gap:13px;padding:14px 21px}
.raid-link:hover{border-color:var(--brand)}
.raid-link i{display:grid;place-items:center;border-radius:12px;width:38px;height:38px;flex:none}
.raid-link div{display:flex;gap:16px;align-items:center;flex:1;flex-wrap:wrap}
.raid-link>svg{color:var(--muted)}
.game-list{min-width:0}
.game-list .pager,.game-list .state-tabs{padding-inline:0}
.account-grid{grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr))}
@media(min-width:961px){
 .game-list:not(:has(.state-tabs)){display:grid;grid-template-columns:1fr auto;gap:16px;align-content:start}
 .game-list:not(:has(.state-tabs)) .head{display:contents}
 .game-list:not(:has(.state-tabs)) h2{grid-area:1/1;align-self:center;justify-self:start}
 .game-list:not(:has(.state-tabs)) .filters{grid-area:1/1;justify-self:end;margin:0}
 .game-list>:is(.account-grid,.empty,.pager){grid-column:1/-1}
 .game-list .pager{padding-top:0}
}
@media(max-width:1100px){
 .raid-link div{align-items:start;flex-direction:column;gap:1px}
}
@media(max-width:720px){
 .raid-links,.account-grid{gap:11px}
 .raid-link.panel{padding:12px;gap:8px;flex-wrap:wrap}
 .raid-link i{width:28px;height:28px;border-radius:9px}
 .raid-link b{font-size:13px}
 .raid-link small{font-size:11px;white-space:nowrap}
 .raid-link>svg{display:none}
 .game-list .filters{margin:11px 0}
 .game-list .pager{margin-top:14px}
}
</style>
