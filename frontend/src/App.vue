<script setup lang="ts">
import {ref,computed,onMounted,onBeforeUnmount,watch} from 'vue'
import {LayoutDashboard,Sprout,Flag,CalendarCheck,Globe2,ScrollText,Users,ChevronDown,Menu,KeyRound,LogOut,RefreshCw,Plus,Trash2,UserRound,LockKeyhole,Server,ArrowRight,Bell,LogIn,House,PanelLeft,Sun} from 'lucide-vue-next'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import {ElMessage} from 'element-plus'
import {me,overview,preview,selected,accounts,detail,stats,current,page,online,init,request,reset,refresh,go,run,busy,ask,confirmAction,message,query,fmt,mode,batchPage,type Page} from './core'
import Scenery from './Scenery.vue'
import {theme} from './core'
import {Castle,Layers,MountainSnow,Swords,Flame,Warehouse as WarehouseIcon,ArrowLeftRight,Flower2} from 'lucide-vue-next'
import ThemePicker from './ThemePicker.vue'
import Mascot from './Mascot.vue'
import Overview from './Overview.vue'
import Controls from './Controls.vue'
import Notifications from './Notifications.vue'
import Logs from './Logs.vue'
import Access from './Access.vue'
import Signin from './Signin.vue'
import GangBoss from './GangBoss.vue'
import Tower from './Tower.vue'
import Cultivation from './Cultivation.vue'
import Warehouse from './Warehouse.vue'
import GangTrade from './GangTrade.vue'
import Dungeon from './Dungeon.vue'
import Furnace from './Furnace.vue'
import LukeRaid from './LukeRaid.vue'

const menu=[
 {id:'overview',title:'账号总览',icon:LayoutDashboard,group:'工作台'},
 {id:'farm',title:'农场',icon:Sprout,group:'游戏功能'},
 {id:'territory',title:'抢地盘',icon:Flag},
 {id:'signin',title:'活动签到',icon:CalendarCheck},
 {id:'boss',title:'帮派 Boss',icon:Swords},
 {id:'tower',title:'自动爬塔',icon:Layers},
 {id:'cultivation',title:'紫府悟道',icon:Flower2},
 {id:'warehouse',title:'共享仓库',icon:WarehouseIcon},
 {id:'gangTrade',title:'帮派交易',icon:ArrowLeftRight},
 {id:'dungeon',title:'组队秘境',icon:Castle},
 {id:'furnace',title:'失落熔炉',icon:Flame},
 {id:'lukeRaid',title:'光暗核心攻坚',icon:Sun},
 {id:'notify',title:'钉钉通知',icon:Bell,group:'管理中心'},
 {id:'network',title:'网络出口',icon:Globe2},
 {id:'logs',title:'任务与日志',icon:ScrollText},
 {id:'users',title:'用户管理',icon:Users}
] as const
const nav=computed(()=>menu.filter(i=>i.id!=='users'||me.value?.role==='admin'))
const title=computed(()=>menu.find(i=>i.id===page.value)?.title)
const single=computed(()=>['farm','territory','notify','network'].includes(page.value))
const batch=computed(()=>batchPage(page.value))
const sidebar=ref(false),collapse=ref(false),user=ref(''),password=ref(''),loginError=ref(''),loading=ref(true),loginBusy=ref(false)
const modal=ref(false),target=ref(''),form=ref({username:'',password:'',name:''})
const accountLabel=computed(()=>accounts.value.find(a=>a.id===target.value)?.name)
const nickname=computed(()=>me.value?.displayName||me.value?.username||'')
let timer:number,disposed=false
watch(theme,key=>{
 const root=document.documentElement
 if(key==='classic')delete root.dataset.theme
 else root.dataset.theme=key
 root.classList.toggle('dark',key==='night')
 collapse.value=false
},{immediate:true})
async function poll(){
 if(disposed)return
 if(me.value&&!document.hidden)await refresh()
 if(!disposed)timer=window.setTimeout(poll,3000)
}
onMounted(async()=>{
 try{await init()}catch(e){if(!message(e).includes('unauthorized'))loginError.value=message(e)}
 finally{loading.value=false}
 if(!disposed)timer=window.setTimeout(poll,3000)
})
onBeforeUnmount(()=>{disposed=true;clearTimeout(timer)})
watch(me,v=>{if(!v){modal.value=false;sidebar.value=false;form.value={name:'',username:'',password:''}}})
async function login(){
 if(loginBusy.value)return
 if(!user.value.trim()||!password.value){loginError.value='请输入用户名和密码';return}
 loginBusy.value=true;loginError.value=''
 try{await request('login',{username:user.value.trim(),password:password.value});password.value='';await init()}
 catch(e){loginError.value=message(e)}
 finally{loginBusy.value=false}
}
function changePass(){
 run('password',async()=>{
 const old=await ask('修改登录密码','请输入当前面板密码',true)
 const next=await ask('修改登录密码','请输入新密码（8 至 128 位）',true,'',/^.{8,128}$/)
 await request('me/password',{currentPassword:old,newPassword:next})
 },'密码已更新')
}
function openGame(id=''){
 target.value=id;form.value={name:'',username:accounts.value.find(a=>a.id===id)?.username||'',password:''};modal.value=true
}
function saveGame(){
 const f=form.value,id=target.value
 if(!f.username.trim()||(!id&&!f.password))return ElMessage.warning('请填写游戏账号及密码')
 run('game',async()=>{
 const r=await request<{account:{id:string}}>(id?'account/login'+query(id):'accounts/add',{...f,username:f.username.trim()})
 modal.value=false;f.password=''
 go(id?page.value:'farm',id||r.account.id)
 },'游戏登录成功')
}
function removeGame(id:string){
 const a=accounts.value.find(a=>a.id===id);if(!a)return
 run('remove',async()=>{
 await confirmAction('确定移除「'+a.name+'」'+(a.ownerName?'（所属 '+a.ownerName+'）':'')+'？该账号任务会停止，账号数据将移入回收站。','移除游戏账号')
 await request('accounts/remove'+query(id),{})
 go('overview')
 },'账号已移除')
}
function navigate(id:Page){sidebar.value=false;go(id)}
function switchAccount(id:string){go(page.value==='overview'&&id?'farm':!id&&single.value?'overview':page.value,id)}
function logout(){run('logout',async()=>{await request('logout',{});reset()})}
</script>
<template>
<el-config-provider :locale="zhCn">
<div v-if="loading" class="loading">天台 · 正在连接面板</div>
<main v-else-if="!me" class="login-page">
 <div class="login-box">
  <div class="welcome"><div class="brand"><i><House/></i> 天台</div><h1>所有账号，<br>尽在天台。</h1><p>管理农场、抢地盘与每日签到。</p><Scenery/></div>
  <form class="login-form" @submit.prevent="login">
   <div class="brand mobile-brand"><i><House/></i> 天台</div>
   <h2>欢迎回来</h2><p>登录天台，管理你的游戏账号</p>
   <label>用户名<el-input id="authUser" v-model="user" autocomplete="username" :prefix-icon="UserRound" placeholder="请输入用户名" size="large"/></label>
   <label>密码<el-input id="authPass" v-model="password" show-password type="password" autocomplete="current-password" :prefix-icon="LockKeyhole" placeholder="请输入密码" size="large"/></label>
   <div role="alert" class="login-error">{{loginError}}</div>
   <el-button id="authSubmit" native-type="submit" size="large" type="primary" :loading="loginBusy">登录面板 <ArrowRight/></el-button>
  </form>
 </div>
</main>
<div v-else class="shell" :class="{collapsed:collapse}">
 <div v-if="sidebar" class="veil" @click="sidebar=false"/>
 <aside :class="{open:sidebar}">
  <div class="brand"><i><Mascot v-if="theme==='pixel'" pixel/><component v-else :is="theme==='garden'?Sprout:theme==='night'?Layers:theme==='workbench'?MountainSnow:House"/></i><span>天台</span></div>
  <nav>
   <template v-for="item in nav" :key="item.id">
    <small v-if="'group' in item">{{item.group}}</small>
    <button :id="item.id==='users'?'adminBtn':undefined" :title="item.title" :data-tab="item.id" :class="{active:page===item.id}" @click="navigate(item.id)"><component :is="item.icon"/><span>{{item.title}}</span></button>
   </template>
  </nav>
  <div class="server"><span><Server/> 服务状态 <i class="dot" :class="{off:online}"/></span>
   <strong>{{online?'连接异常':preview?'只读预览':'运行正常'}}</strong>
   <p v-if="stats">{{stats.memoryMB}} MB · {{stats.logCount}} 条日志</p>
  </div>
 </aside>
 <div class="workspace">
  <header>
   <button class="icon-btn mobile" @click="sidebar=true" aria-label="菜单"><Menu/></button>
   <button class="icon-btn desktop" @click="collapse=!collapse" aria-label="折叠菜单"><PanelLeft/></button>
   <strong>{{title}}</strong>
   <div class="push"></div>
   <span class="sync desktop"><i class="dot" :class="{off:online}"/>{{online?'连接异常':'实时同步'}}</span>
   <button class="icon-btn" aria-label="刷新" @click="run('refresh',refresh)"><RefreshCw :class="{spin:busy.has('refresh')}"/></button>
   <ThemePicker/>
   <span class="divider"></span>
   <el-popover trigger="click" width="196" placement="bottom-end">
    <template #reference><button class="person"><span class="avatar">{{nickname.slice(0,1)}}</span><div>{{nickname}}<small>{{me.managesAll?'超级管理员':me.role==='admin'?'管理员':'普通用户'}}</small></div><ChevronDown/></button></template>
    <div class="pop"><small>@{{me.username}}</small><button :disabled="preview" @click="changePass"><KeyRound/>修改密码</button><button @click="logout"><LogOut/>退出登录</button></div>
   </el-popover>
  </header>
  <main class="content">
   <div v-if="preview||online" class="warning">{{online||'只读预览 · 游戏任务暂停，无法保存更改'}}</div>
    <div v-if="!stats&&!batch" class="panel muted">正在加载账号信息…</div>
   <template v-else>
    <div v-if="page!=='overview'&&page!=='users'&&!batch" class="scope panel">
     <label class="scope-label">游戏账号</label>
     <el-select id="accountSel" :model-value="selected||'__all__'" filterable @change="(id:string)=>switchAccount(id==='__all__'?'':id)">
      <el-option v-if="!single" value="__all__" :label="'全部账号（'+accounts.length+'）'"/>
      <el-option v-for="a in accounts" :key="a.id" :value="a.id" :label="a.name+' · '+a.id+(a.ownerName?' · '+a.ownerName:'')"/>
     </el-select>
     <span v-if="current" class="status" :class="current.mode">{{mode(current.mode)}}</span>
     <div class="push"></div>
     <template v-if="current"><el-button :disabled="preview" @click="openGame(selected)"><LogIn/>续登</el-button><el-button :disabled="preview" type="danger" plain @click="removeGame(selected)"><Trash2/>移除</el-button></template>
     <el-button v-if="!current" type="primary" :disabled="preview" @click="openGame()"><Plus/>添加账号</el-button>
    </div>
    <div v-if="single&&!selected" class="panel muted">请先添加一个游戏账号。</div>
    <div v-else-if="selected&&!detail&&page!=='users'&&!batch" class="panel muted">正在读取账号数据…</div>
    <template v-else>
     <div v-if="detail&&single&&detail.mode!=='ready'" class="warning">{{detail.mode==='waiting-bootstrap'?'该账号尚未登录，点击「续登」启动任务。':detail.modeText||mode(detail.mode)}}</div>
     <Overview v-if="page==='overview'" @open="openGame" @remove="removeGame"/>
     <Access v-else-if="page==='users'||page==='network'" :key="page+selected"/>
     <Signin v-else-if="page==='signin'"/>
     <GangBoss v-else-if="page==='boss'" :key="selected"/>
     <Tower v-else-if="page==='tower'" :key="selected"/>
     <Cultivation v-else-if="page==='cultivation'" :key="me.id"/>
     <Warehouse v-else-if="page==='warehouse'" :key="me.id"/>
     <GangTrade v-else-if="page==='gangTrade'" :key="me.id"/>
     <Dungeon v-else-if="page==='dungeon'"/>
     <Furnace v-else-if="page==='furnace'"/>
     <LukeRaid v-else-if="page==='lukeRaid'"/>
     <Logs v-else-if="page==='logs'" :key="selected"/>
     <Notifications v-else-if="page==='notify'&&detail" :key="selected" :data="detail"/>
     <Controls v-else-if="detail" :key="selected" :data="detail"/>
    </template>
    <footer v-if="stats">天台{{overview?.version?' 本地版 v'+overview.version:''}} · PID {{stats.pid}} · 已运行 {{stats.uptimeSec}} 秒 <span>服务器时间 {{fmt(stats.serverTime)}}</span></footer>
   </template>
  </main>
 </div>
</div>
<el-dialog v-model="modal" :title="target?'续登 · '+accountLabel:'添加游戏账号'" width="440px" :close-on-click-modal="false" @closed="form.password=''">
 <form class="stack" @submit.prevent="saveGame">
  <label v-if="!target">备注名<el-input v-model="form.name" placeholder="选填，例如种菜 1"/></label>
  <label>游戏账号<el-input v-model="form.username" :readonly="!!target&&!!accounts.find(a=>a.id===target)?.username" autocomplete="off" placeholder="请输入游戏账号"/></label>
  <small v-if="target">续登只更新原账号的登录状态。使用其他角色请另行添加账号。</small>
  <label>游戏密码<el-input v-model="form.password" type="password" show-password autocomplete="new-password" :placeholder="target?'留空使用已保存的密码':'请输入游戏密码'"/></label>
  <small>登录信息保存在你的服务器上，用于游戏账号续登。</small>
  <div class="actions"><el-button @click="modal=false">取消</el-button><el-button native-type="submit" type="primary" :loading="busy.has('game')">{{target?'登录':'登录并添加'}}</el-button></div>
 </form>
</el-dialog>
</el-config-provider>
</template>
