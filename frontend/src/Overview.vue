<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {Search,Plus,ChevronRight,MoreHorizontal,UsersRound,CirclePlay,Leaf,Swords,Cat,LogIn,Trash2,CalendarDays,ArrowUpRight} from 'lucide-vue-next'
import {accounts,go,me,mode,preview,stats,fmt,theme,type Account} from './core'
import {useOverviewActivity} from './overviewActivity'
import Mascot from './Mascot.vue'
import Scenery from './Scenery.vue'
defineEmits<{open:[id?:string];remove:[id:string]}>()
const search=ref(''),state=ref(''),page=ref(1),size=ref(10)
const {signs,signState,feed,signError,logError,signed,percent}=useOverviewActivity()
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
 (!sign.value||signState(a.id)===sign.value)&&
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
const colors=['violet','mint','gold','blue','pink']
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
<div class="overview-body">
<section class="panel list game-list">
 <div class="head"><h2>游戏账号 <sup>{{accounts.length}}</sup></h2><div class="push"/><el-button type="primary" id="addAccountBtn" :disabled="preview" @click="$emit('open')"><Plus/>添加账号</el-button></div>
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
 <p class="hint" v-if="signError">暂时无法读取签到状态，稍后自动重试。</p>
 <div class="scroll"><table class="account-table">
  <thead><tr><th>游戏账号</th><th v-if="me?.managesAll&&!pixel">所属用户</th><th>运行状态</th><th>农场</th><th v-if="desk||pixel">今日签到</th><th>今日收获 / 补种</th><th>报名 / 攻打</th><th>操作</th></tr></thead>
  <tbody><tr v-for="(a,i) in rows" :key="a.id">
   <td><div class="identity"><i :class="colors[i%colors.length]"><Cat v-if="theme==='classic'"/><Mascot v-else :index="i" :pixel="pixel"/></i><div><b>{{a.name}}</b><small>{{a.id}}{{a.username?' · '+a.username:''}}{{pixel&&me?.managesAll?' · '+(a.ownerName||'未分配'):''}}</small></div></div></td>
   <td v-if="me?.managesAll&&!pixel">{{a.ownerName||'未分配'}}</td>
   <td><el-popover placement="top" width="250"><template #reference><span class="status" :class="a.mode">{{mode(a.mode)}}</span></template><div class="stack">{{a.modeText?.replace(/^：/,'')||mode(a.mode)}}<small>登录到期 {{fmt(a.tokenExpiresAt)}}</small><small>{{a.territorySummary}}</small></div></el-popover></td>
   <td class="farm-cell" data-label="农场"><span class="farm-state" :class="{paused:!a.farmEnabled}"><Leaf/>{{a.farmEnabled?'已开启':'已暂停'}}</span></td>
   <td v-if="desk||pixel" class="sign-cell"><button class="link" @click="go('signin',a.id)"><CalendarDays/>{{signs?signState(a.id):'查看签到'}}</button></td>
   <td class="harvest-cell" data-label="收获 / 补种">{{a.farmStats.harvests||0}} <em>/</em> {{a.farmStats.plants||0}}</td>
   <td class="battle-cell" data-label="报名 / 攻打">{{a.territoryStats.registers||0}} <em>/</em> {{a.territoryStats.attacks||0}}</td>
   <td><div class="inline"><button class="link" :data-manage="a.id" @click="go('farm',a.id)">管理 <ChevronRight/></button>
    <el-popover trigger="click" width="160" placement="bottom-end"><template #reference><button class="icon-btn" title="更多操作"><MoreHorizontal/></button></template>
     <div class="pop"><button @click="go('signin',a.id)"><ArrowUpRight/>活动签到</button><button :disabled="preview" @click="$emit('open',a.id)"><LogIn/>账号续登</button><button class="danger" :disabled="preview" @click="$emit('remove',a.id)"><Trash2/>移除账号</button></div>
    </el-popover></div></td>
  </tr></tbody>
 </table></div>
 <div v-if="!rows.length" class="empty"><Cat/>{{accounts.length?'没有符合条件的账号':'还没有添加游戏账号'}}</div>
 <div class="pager"><span>共 {{results.length}} 个账号</span><el-pagination v-model:current-page="page" v-model:page-size="size" :total="results.length" :pager-count="5" :page-sizes="[10,20,50,100]" layout="sizes,prev,pager,next" background/></div>
</section>
<div v-if="theme==='night'" class="monitor">
 <section class="panel">
  <div class="head"><h2>今日签到</h2><button class="link" @click="go('signin','')">去签到 <ArrowUpRight/></button></div>
  <div v-if="signs&&accounts.length" class="completion">
   <div class="ring" :style="{'--percent':percent+'%'}"><strong>{{percent}}%</strong><small>完成率</small></div>
   <div>已签到　{{signed}}<br/>其余　　{{accounts.length-signed}}</div>
  </div>
  <small v-else-if="!signError">{{signs?'暂无账号':'正在读取…'}}</small>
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
