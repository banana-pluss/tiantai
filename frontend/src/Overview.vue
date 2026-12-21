<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {Search,Plus,ChevronRight,MoreHorizontal,UsersRound,CirclePlay,Leaf,Swords,Cat,LogIn,Trash2,CalendarDays,ArrowUpRight} from 'lucide-vue-next'
import {accounts,go,me,mode,preview,stats,fmt,type Account} from './core'
import Scenery from './Scenery.vue'
defineEmits<{open:[id?:string];remove:[id:string]}>()
const search=ref(''),state=ref(''),page=ref(1),size=ref(10)
const results=computed(()=>accounts.value.filter(a=>(!state.value||a.mode===state.value)&&[a.name,a.id,a.username,a.ownerName].join(' ').toLowerCase().includes(search.value.trim().toLowerCase())))
watch([search,state,size],()=>page.value=1)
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
</script>
<template>
<div class="hero">
 <Scenery/>
 <section><span><CalendarDays/>{{today}}</span>
 <h1>{{hello}}，{{me?.displayName||me?.username}}</h1>
 <p v-if="accounts.length">今天已收获 <b>{{sum(a=>a.farmStats.harvests)}}</b> 次，补种 <b>{{sum(a=>a.farmStats.plants)}}</b> 次。</p>
 <p v-else>添加第一个游戏账号，查看运行状态。</p></section>
</div>
<div class="tiles">
 <section v-for="t in tiles" :key="t.name" class="panel metric"><i :class="t.tone"><component :is="t.icon"/></i><div><small>{{t.name}}</small><strong>{{t.value.toLocaleString()}} <em>{{t.unit}}</em></strong></div></section>
</div>
<section class="panel list">
 <div class="head"><h2>游戏账号 <sup>{{accounts.length}}</sup></h2><div class="push"/><el-button type="primary" id="addAccountBtn" :disabled="preview" @click="$emit('open')"><Plus/>添加账号</el-button></div>
 <div class="filters">
  <el-input v-model="search" :prefix-icon="Search" clearable placeholder="搜索备注、账号或所属用户" aria-label="搜索账号"/>
  <el-select v-model="state" placeholder="全部状态" clearable><el-option label="全部状态" value=""/><el-option v-for="s in ['ready','waiting-bootstrap','disabled','error']" :value="s" :label="mode(s)" :key="s"/></el-select>
 </div>
 <div class="scroll"><table class="account-table">
  <thead><tr><th>游戏账号</th><th v-if="me?.managesAll">所属用户</th><th>运行状态</th><th>农场</th><th>今日收获 / 补种</th><th>报名 / 攻打</th><th>操作</th></tr></thead>
  <tbody><tr v-for="(a,i) in rows" :key="a.id">
   <td><div class="identity"><i :class="colors[i%colors.length]"><Cat/></i><div><b>{{a.name}}</b><small>{{a.id}}{{a.username?' · '+a.username:''}}</small></div></div></td>
   <td v-if="me?.managesAll">{{a.ownerName||'未分配'}}</td>
   <td><el-popover placement="top" width="250"><template #reference><span class="status" :class="a.mode">{{mode(a.mode)}}</span></template><div class="stack">{{a.modeText?.replace(/^：/,'')||mode(a.mode)}}<small>登录到期 {{fmt(a.tokenExpiresAt)}}</small><small>{{a.territorySummary}}</small></div></el-popover></td>
   <td><span class="farm-state" :class="{paused:!a.farmEnabled}"><Leaf/>{{a.farmEnabled?'已开启':'已暂停'}}</span></td>
   <td>{{a.farmStats.harvests||0}} <em>/</em> {{a.farmStats.plants||0}}</td>
   <td>{{a.territoryStats.registers||0}} <em>/</em> {{a.territoryStats.attacks||0}}</td>
   <td><div class="inline"><button class="link" :data-manage="a.id" @click="go('farm',a.id)">管理 <ChevronRight/></button>
    <el-popover trigger="click" width="160" placement="bottom-end"><template #reference><button class="icon-btn" title="更多操作"><MoreHorizontal/></button></template>
     <div class="pop"><button @click="go('signin',a.id)"><ArrowUpRight/>活动签到</button><button :disabled="preview" @click="$emit('open',a.id)"><LogIn/>账号续登</button><button class="danger" :disabled="preview" @click="$emit('remove',a.id)"><Trash2/>移除账号</button></div>
    </el-popover></div></td>
  </tr></tbody>
 </table></div>
 <div v-if="!rows.length" class="empty"><Cat/>{{accounts.length?'没有符合条件的账号':'还没有添加游戏账号'}}</div>
 <div class="pager"><span>共 {{results.length}} 个账号</span><el-pagination v-model:current-page="page" v-model:page-size="size" :total="results.length" :pager-count="5" :page-sizes="[10,20,50,100]" layout="sizes,prev,pager,next" background/></div>
</section>
</template>
