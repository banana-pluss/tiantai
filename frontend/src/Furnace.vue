<script setup lang="ts">
import FreeRoom,{type Party} from './FreeRoom.vue'
import RaidAccounts from './RaidAccounts.vue'
import {computed,onBeforeUnmount,onMounted,ref} from 'vue'
import {ElMessage,ElMessageBox} from 'element-plus'
import {Flame,RefreshCw,Plus,Trash2,Play,ArrowLeftRight,ShieldCheck,Gavel} from 'lucide-vue-next'
import {preview,request,message,preference} from './core'
import {furnaceTotals,type FurnaceRun as Run} from './furnaceTotals'

type Member={id:string;name:string;username:string;linked?:boolean;entry?:{reason:string;level?:number;remaining?:number;limit?:number;at:number}}
type Team={name:string;members:string[]}
type OldRoom={runId?:string;roomId:string;memberId?:string;team?:string;name?:string;host:string;maxPlayers?:number
 currentPlayers?:number;status:string;players:string[];rosterSource?:string;spectators?:number;reasons:string[];canAbandon?:boolean
 exitOrder?:{id:string;name:string}[];fighterHost?:boolean;rosterHostId?:string}
type RoomCheck={at:number;rooms:OldRoom[];blocked:number;blockedRooms?:OldRoom[];missing?:OldRoom[];unmatched?:OldRoom[]
 message?:string;error?:string;reviewRoom?:{runId:string;message:string}}
const roomNames:Record<string,string>={R1:'左门',R6:'右门',R8:'阿戈隆'}
type View={party?:Party;choices?:{id:string;name:string;username:string}[];members:Member[];fighter:string;teams:Team[];revision:string;active:boolean;jobId?:string;review:boolean;history:Run[];refreshing:boolean;mysql:boolean;roomCheck?:RoomCheck;checking?:boolean}
const data=ref<View>({members:[],teams:[],fighter:'',revision:'',active:false,review:false,history:[],refreshing:false,mysql:false})
const tabs=['账号管理','队伍管理','自动攻坚','竞拍记录','收益统计']
const tab=preference('furnace-tab',0,tabs.map((_,i)=>i)),busy=ref(false),err=ref(''),dialog=ref(false)
const form=ref({username:'',password:'',name:''})
const teams=ref<Team[]>([]),fighter=ref(''),revision=ref(''),dirty=ref(false)
const latest=computed(()=>data.value.history[0])
const locked=computed(()=>preview.value||busy.value||data.value.active||data.value.review||!!data.value.checking)
const canCheck=computed(()=>!preview.value&&!busy.value&&!data.value.active&&!data.value.refreshing&&!data.value.checking&&!dirty.value)
const hasHistory=computed(()=>data.value.history.some(r=>(r.roomId||r.roomName)&&!r.roomClosed))
const runs=computed(()=>new Map(data.value.history.map(r=>[r.id,r])))
const missing=computed(()=>(data.value.roomCheck?.missing??[]).map(r=>({r,run:r.runId?runs.value.get(r.runId):undefined})))
const roomList=computed(()=>{
 const check=data.value.roomCheck
 return [...check?.rooms??[],...check?.blockedRooms??[],...check?.unmatched??[]].map(r=>{
  const run=r.runId?runs.value.get(r.runId):undefined
  const original=run?.names.map((n,i)=>{
   const m=data.value.members.find(x=>x.id===run.ids?.[i])
   const role=run.bidderIndex===0?['队长','队员','打手'][i]:''
   const login=m?.username&&m.username!==n?'（'+m.username+'）':''
   return (role?role+' ':'')+n+login
  })
  const joined=run?.names.filter((_,i)=>run.joinedIds?.includes(run.ids?.[i]??''))
  return {r,run,original:original?.join('、'),joined:joined?.join('、')}
 })
})
const secret=ref<{name:string;password:string}>()
async function showPassword(run:Run){
 if(preview.value||!run.hasRoomPassword)return
 try{
  const result=await request<{roomPassword:string}>('furnace',{action:'room-password',runId:run.id,roomId:run.roomId})
  if(!disposed&&result.roomPassword)secret.value={name:run.roomName||String(run.roomId),password:result.roomPassword}
 }catch(e){ElMessage.error(message(e))}
}
async function copyPassword(){
 if(!secret.value)return
 try{await navigator.clipboard.writeText(secret.value.password);ElMessage.success('已复制房间密码')}
 catch{ElMessage.warning('浏览器不允许复制，请选中密码手动复制')}
}
const checking=ref(false)
const eligible=computed(()=>data.value.members.filter(m=>m.entry&&!m.entry.reason).length)
const members=computed(()=>data.value.members.filter(m=>m.id!==fighter.value))
const name=(id:string)=>data.value.members.find(m=>m.id===id)?.name||'未选择'
const format=(at:number)=>new Date(at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})
const filter=ref(''),day=ref('')
const records=computed(()=>data.value.history.filter(r=>(!day.value||new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(r.at)===day.value)&&
 (!filter.value||[r.team,...r.names,String(r.roomId||'')].some(s=>s.includes(filter.value)))))
const auctions=computed(()=>records.value.flatMap(run=>run.lots.map(lot=>({run,lot}))))
const totals=computed(()=>furnaceTotals(records.value))
function reset(){
 fighter.value=data.value.fighter
 teams.value=data.value.teams.map(t=>({name:t.name,members:[...t.members]}))
 revision.value=data.value.revision
 dirty.value=false
}
let serial=0,timer:number,disposed=false
async function call(action='',input:Record<string,unknown>={}){
 if(busy.value||disposed||action&&preview.value)return
 if(action)busy.value=true
 const epoch=++serial
 try{
  const v=await request<View>('furnace',action?{action,revision:revision.value,...input}:undefined)
  if(epoch!==serial||disposed)return
  data.value=v
  if(!dirty.value||action==='save')reset()
  if(action==='add'){form.value={username:'',password:'',name:''};dialog.value=false}
  if(action==='start')tab.value=2
  if(action==='save')ElMessage.success('已保存固定打手和分组顺序')
  if(action==='link')ElMessage.success('已加入熔炉名单，正在查询资格')
  err.value=''
  return true
 }catch(e){if(epoch===serial){err.value=message(e);if(action)ElMessage.error(err.value)}}
 finally{if(action)busy.value=false}
}
async function poll(){
 if(!document.hidden)await call()
 if(!disposed)timer=window.setTimeout(poll,data.value.active||data.value.refreshing?1600:6000)
}
async function checkRooms(){
 if(!canCheck.value)return
 checking.value=true
 try{await call('check-rooms')}finally{checking.value=false}
}
onMounted(async()=>{
 await call()
 if(hasHistory.value&&!data.value.roomCheck)await checkRooms()
 if(!data.value.active&&!data.value.checking&&!preview.value)await call('refresh')
 if(!disposed)timer=window.setTimeout(poll,1200)
})
onBeforeUnmount(()=>{disposed=true;serial++;clearTimeout(timer)})
function auto(){
 const rows=members.value.filter(m=>m.entry&&!m.entry.reason)
 if(rows.length<2){ElMessage.warning('除打手外，至少需要两名有次数的角色');return}
 teams.value=[]
 for(let i=0;i+1<rows.length;i+=2)teams.value.push({name:'第 '+(i/2+1)+' 队',members:[rows[i].id,rows[i+1].id]})
 dirty.value=true
}
function saveTeams(){
 const ids=new Set(data.value.members.map(m=>m.id))
 if((!fighter.value&&teams.value.length>0)||(fighter.value&&!ids.delete(fighter.value))){
  ElMessage.warning('请选择名单中的固定打手')
  return
 }
 for(const [i,team] of teams.value.entries()){
  if(team.members.length!==2||!team.members.every(id=>ids.delete(id))){
   ElMessage.warning('第 '+(i+1)+' 队需要不同的队长和队员，不能重复选人或兼任固定打手')
   return
  }
 }
 void call('save',{fighter:fighter.value||'',teams:teams.value})
}
function move(i:number,to:number){
 const [row]=teams.value.splice(i,1)
 teams.value.splice(to,0,row)
 dirty.value=true
}
async function confirm(action:string,body:string,input:Record<string,unknown>={}){
 try{await ElMessageBox.confirm(body,'失落熔炉',{type:'warning',confirmButtonText:'确认',cancelButtonText:'取消'})}catch{return}
 await call(action,input)
}
function start(index?:number){
 const scope=index===undefined?'按顺序执行全部队伍':('执行「'+teams.value[index].name+'」')
 void confirm('start',scope+'。队员和固定打手「'+name(data.value.fighter)+'」跟随队长，开局后打手主动退房，可能判负或扣次，无法撤销。官网确认退房且次数未扣后继续，红队和战斗回执可能仍列出打手。队长每件无人出价的拍品只出价 1 经验。',{bid:true,leaveFighter:true,fighter:data.value.fighter,index,revision:revision.value})
}
function checkRoster(r:OldRoom){
 void confirm('check-room-roster','让房主「'+r.host+'」重连等待房「'+r.name+'」（'+r.roomId+'）核对房内名单？仅核对，不开局、不退房。',
   {runId:r.runId,roomId:r.roomId,memberId:r.rosterHostId,confirm:true})
}
function leaveOldRoom(r:OldRoom){
 if(!r.exitOrder?.length)return
 const target=r.fighterHost?'仅为退出旧房「'+r.name+'」（'+r.roomId+'）连接原打手「'+r.host+'」。仅在仍只剩该打手时退房。':
  '从「'+r.name+'」（'+r.roomId+'）依次退出 '+r.exitOrder.map(m=>m.name).join(' → ')+'，房主最后退出。'
 const input={runId:r.runId,roomId:r.roomId,memberId:r.memberId,confirm:true,exitIds:r.exitOrder.map(m=>m.id),confirmFighterHost:r.fighterHost}
 if(r.canAbandon){
  void confirm('abandon-old-room','游戏已经开始。'+target+'上述每个账号都可能丢失进度、判负或扣次，无法撤销。确认继续吗？',{...input,acceptLoss:true})
 }else void confirm('leave-old-room',target+'每次退出前都会复查名单，已退房的成员不会自动重新加入。确认继续吗？',input)
}
</script>
<template>
<section class="panel furnace">
 <header>
  <div><h2><Flame/>失落熔炉</h2><p>困难挑战 · 9 人密码房 · 3 人红队 · {{data.mysql?'MySQL':'本地文件'}}</p></div>
  <el-button :disabled="locked" :loading="data.refreshing" @click="call('refresh')"><RefreshCw/>刷新次数</el-button>
 </header>
 <FreeRoom kind="furnace" :party="data.party" :members="data.members" :fighter="data.fighter" :disabled="locked||dirty" :busy="busy" :apply="call"/>
 <div class="metrics">
  <div><small>可挑战 / 已录入</small><strong>{{eligible}} / {{data.members.length}}</strong></div>
  <div><small>固定打手{{dirty?'（待保存）':''}}</small><strong>{{name(fighter)}}</strong></div>
  <div><small>{{dirty?'队伍（待保存）':'已保存队伍'}}</small><strong>{{teams.length}} 组</strong></div>
  <div><small>任务状态</small><strong>{{data.review?'待核对':data.active?'运行中':'空闲'}}</strong></div>
 </div>
 <el-alert v-if="err" type="error" :title="err" :closable="false"/>
 <el-alert v-if="!data.active&&latest?.state==='stopped'" type="warning" :closable="false" :title="latest.team+' · '+latest.stage"/>
 <div v-if="!preview&&(hasHistory||data.roomCheck?.message)" class="line">
  <header>
   <b>历史房间</b>
   <el-button :disabled="!canCheck" :loading="checking||data.checking" @click="checkRooms">核对历史房间</el-button>
  </header>
  <p>按官网大厅核对，无需房间密码。全员可托管时，队员先退，房主最后退。非托管玩家请先在官网退出。原队伍只供对照。</p>
  <template v-if="data.roomCheck">
   <p v-if="data.roomCheck.error">{{data.roomCheck.error}}</p>
   <p v-else>上次核对 {{format(data.roomCheck.at)}} · 可退出的等待房 {{data.roomCheck.rooms.length}} 间
    <span v-if="data.roomCheck.blocked"> · {{data.roomCheck.blocked}} 间不能按等待房解散</span>
    <span v-if="data.roomCheck.unmatched?.length"> · {{data.roomCheck.unmatched.length}} 间未匹配历史房号</span>
   </p>
   <p v-if="data.roomCheck.message">{{data.roomCheck.message}}</p>
   <div class="room-list">
    <article v-for="{r,run,original,joined} in roomList" :key="r.runId||r.roomId">
     <header><b>{{r.name||'房名未确认'}}</b>
      <el-tag :type="r.reasons.length?'warning':'success'">{{r.status}} · {{r.currentPlayers??'?'}}/{{r.maxPlayers??'?'}} 人</el-tag>
     </header>
     <p>房号 <code>{{r.roomId}}</code> <span v-if="r.spectators"> · {{r.spectators}} 人观战</span></p>
     <div>房主 · {{r.host}}</div>
     <div>房内角色 · {{r.players.join('、')||'未确认'}} <span v-if="r.rosterSource">（{{r.rosterSource}}）</span></div>
     <p v-if="run">{{run.team}} · {{format(run.at)}} · 原队伍 {{original}}</p>
     <p v-if="joined">曾确认入房 · {{joined}}{{run?.fighterExitConfirmed?' · 打手已确认退出':''}}</p>
     <p v-if="r.fighterHost">旧房仅剩原打手担任房主，可单独确认退出。</p>
     <p v-if="r.reasons.length" class="blocked">{{r.canAbandon?'退场提示':r.rosterHostId?'请先复核名单':'无法解散'}} · {{r.reasons.join('；')}}</p>
     <p v-if="r.exitOrder?.length">退房顺序 · {{r.exitOrder.map(m=>m.name).join(' → ')}}（房主）</p>
     <div class="bar">
      <el-button v-if="run?.hasRoomPassword" plain @click="showPassword(run)">查看房间密码</el-button>
      <small v-else>{{run?.bidderIndex===1?'自由组队密码由建房人设置，天台未保存':'未保存房间密码，无法找回'}}</small>
      <el-button v-if="r.rosterHostId" type="primary" plain :disabled="!canCheck" @click="checkRoster(r)">房主复核名单</el-button>
      <el-button v-if="r.exitOrder?.length" type="danger" plain :disabled="!canCheck" @click="leaveOldRoom(r)">{{r.fighterHost?'原打手退出旧房':r.canAbandon?'全员退出游戏':'全员退出此房间'}}{{r.canAbandon?'（可能扣次）':''}}</el-button>
     </div>
    </article>
   </div>
   <details v-if="missing.length">
    <summary>大厅未列出 {{missing.length}} 间，无法确认是否已解散</summary>
    <p v-for="{r,run} in missing" :key="r.runId">{{r.team}} · {{r.name||'原房间'}} · {{r.roomId}} · 原队伍 {{run?.names.join('、')}}
     <el-button v-if="run?.hasRoomPassword" text @click="showPassword(run)">查看房间密码</el-button>
    </p>
   </details>
  </template>
 </div>
 <div v-if="data.active||data.review" class="live">
  <div><b>{{latest?.team}} · {{latest?.stage||'准备中'}}</b><p>房间 {{latest?.roomId||'待确认'}} · {{latest?.lots.length||0}} 件拍品</p>
   <p v-if="data.review&&latest&&data.roomCheck?.reviewRoom?.runId===latest.id">上次核对 · {{data.roomCheck.reviewRoom.message}}</p>
   <p v-if="data.review">请在游戏官网确认相关角色已退出原房间，并核对次数和出价。归档不会退房。</p></div>
  <el-button v-if="data.active&&data.party?.phase!=='waiting'" type="danger" :disabled="busy||preview" @click="confirm('stop','停止整个队列并断开连接，已提交的出价仍然有效。',{jobId:data.jobId})">停止并核对</el-button>
  <el-button v-else-if="data.review" :disabled="busy||preview" @click="confirm('review','请确认官网原房间已结束并核对出价。仅归档此记录，不重开房或重新出价。',{runId:latest?.id})">已核对，归档</el-button>
 </div>
 <nav><button v-for="(title,i) in tabs" :key="title" :class="{chosen:tab===i}" @click="tab=i">{{title}}</button></nav>
 <div v-if="tab===0" class="stack">
  <header><p>熔炉账号 · 可选择天台已登录账号或单独录入。</p>
   <RaidAccounts :disabled="locked||dirty" :choices="data.choices" :apply="ids=>call('link',{ids})"/>
   <el-button type="primary" :disabled="locked||dirty" @click="dialog=true"><Plus/>录入账号</el-button></header>
  <div class="scroll"><table><thead><tr><th>角色</th><th>等级</th><th>今日剩余</th><th>挑战资格</th><th>查询时间</th><th>操作</th></tr></thead>
  <tbody><tr v-for="m in data.members" :key="m.id">
   <td><b>{{m.name}}</b><small>{{m.username}} · {{m.linked?'天台账号':'单独录入'}}</small></td><td>{{m.entry?.level??'—'}}</td>
   <td>{{m.entry?.remaining??'—'}} / {{m.entry?.limit??'—'}}</td>
   <td><el-tag :type="m.entry&&!m.entry.reason?'success':'warning'">{{m.entry?m.entry.reason||'可挑战':'待查询'}}</el-tag></td>
   <td>{{m.entry?format(m.entry.at):'—'}}</td>
   <td><el-button text type="danger" :disabled="locked||dirty" @click="confirm('remove','移除熔炉账号「'+m.name+'」？历史记录将保留。',{id:m.id})">移除</el-button></td>
  </tr></tbody></table></div>
  <p v-if="!data.members.length">请录入固定打手、队长和普通队员，再前往队伍管理。</p>
 </div>
 <div v-if="tab===1" class="stack">
  <div class="bar"><b>固定打手</b>
   <el-select v-model="fighter" placeholder="选择固定打手" clearable :disabled="locked" @change="dirty=true">
    <el-option v-for="m in data.members" :key="m.id" :label="m.name+' · '+m.username" :value="m.id"/>
   </el-select>
   <el-button :disabled="locked||!fighter||data.refreshing" @click="auto">按录入顺序分组</el-button>
   <el-button :disabled="locked||!fighter" @click="teams.push({name:'第 '+(teams.length+1)+' 队',members:['','']});dirty=true">添加一队</el-button>
  </div>
  <p>每队第一人是队长，负责建房和竞拍，第二人跟随且不出价。自动分组只选有资格的角色，单出的角色留作备用。</p>
  <div v-for="(t,i) in teams" :key="i" class="bar line">
   <el-input v-model="t.name" maxlength="25" :disabled="locked" placeholder="队名" @input="dirty=true"/>
   <el-select v-for="k in [0,1]" :key="k" v-model="t.members[k]" :placeholder="k?'普通队员':'队长（竞拍）'" :disabled="locked" @change="dirty=true">
    <el-option v-for="m in members" :key="m.id" :value="m.id" :label="(k?'队员 · ':'队长（竞拍） · ')+m.name+' · '+m.username"/>
   </el-select>
   <el-button title="交换队长和队员" :disabled="locked" @click="t.members.reverse();dirty=true"><ArrowLeftRight/></el-button>
   <el-button :disabled="locked||i===0" @click="move(i,i-1)">上移</el-button>
   <el-button :disabled="locked" type="danger" plain title="删除分组" @click="teams.splice(i,1);dirty=true"><Trash2/></el-button>
  </div>
  <div class="bar"><el-button type="primary" :disabled="locked||!dirty" @click="saveTeams">保存队伍</el-button>
   <el-button :disabled="!dirty" @click="reset">恢复已保存分组</el-button>
   <span v-if="dirty">正在编辑，保存后可启动</span></div>
 </div>
 <div v-if="tab===2" class="stack">
  <header><h3><ShieldCheck/>左门 → 右门 → 阿戈隆 → 翻牌与竞拍</h3>
   <el-button type="primary" :disabled="locked||dirty||data.refreshing||!data.teams.length" @click="start()"><Play/>按顺序启动</el-button>
  </header>
  <p>队长建房，三人加入红队。等待房先请求跟随，入图后确认队员和打手都已跟随，再让打手退房，可能判负或扣次。退房已确认且次数未扣即可继续，红队和战斗回执可能保留原三人。双门各打完后复查次数。仅队长出价。打手次数减少、未确认或获得通关奖励时停止整批。</p>
  <p v-if="!data.teams.length||dirty">请先在队伍管理保存分组。</p>
  <div class="line" v-for="(t,i) in data.teams" :key="i">
   <header><div><b>{{t.name}}</b><p>队长（竞拍） {{name(t.members[0])}} · 队员 {{name(t.members[1])}} · 打手 {{name(data.fighter)}}</p></div>
   <el-button :disabled="locked||dirty||data.refreshing" @click="start(i)">单队启动</el-button></header>
  </div>
  <h3>运行记录</h3>
  <div v-for="r in data.history" :key="r.id" class="line"><b>{{r.team}} · {{r.stage}}</b>
   <el-button v-if="!preview&&r.hasRoomPassword" text type="primary" @click="showPassword(r)">查看房间密码</el-button>
   <p v-if="r.roomName">{{r.roomName}}<template v-if="r.requestedCapacity"> · 申请 {{r.requestedCapacity}} 人房 · 官网上限 {{r.roomCapacity==null?'未确认':r.roomCapacity+' 人'}}</template></p>
   <p>{{format(r.at)}} · 房间 {{r.roomId||'—'}} · <template v-if="r.bidderIndex===0">队长 {{r.names[0]}} · 队员 {{r.names[1]}} · 打手 {{r.names[2]}}{{r.fighterRewarded?'（结算包含打手奖励）':r.fighterExitConfirmed?'（已确认退房）':r.fighterDetached?'（仅确认本地断开）':''}}</template><template v-else>{{r.names.join(' / ')}}</template> {{r.state==='archived'?' · 已归档':''}}</p>
   <p v-if="r.fighterRedStatus">打手退房 · {{r.fighterExitSource||'未收到确认'}}　红队 · {{r.fighterRedStatus}}</p>
   <p v-else-if="r.fighterLeaveRequested">{{r.fighterExitConfirmed?'打手已主动退房':'打手退房未确认'}}</p>
   <p v-if="r.fighterLobbyStatus">退房核对时 · {{r.fighterLobbyStatus}}</p>
   <p v-if="r.fighterRemainingBefore!=null">打手剩余次数 · 开始前 {{r.fighterRemainingBefore}}<template v-if="r.fighterRemainingOnExit!==undefined"> → 退房后 {{r.fighterRemainingOnExit??'未确认'}}</template><template v-if="r.fighterRemainingAfterLeft!==undefined"> → 左门后 {{r.fighterRemainingAfterLeft??'未确认'}}</template><template v-if="r.fighterRemainingAfterRight!==undefined"> → 右门后 {{r.fighterRemainingAfterRight??'未确认'}}</template><template v-if="r.fighterRemainingAfter!==undefined"> → 复查 {{r.fighterRemainingAfter??'未确认'}}</template></p>
   <p v-if="r.cleanup">{{format(r.cleanup.at)}} · {{r.cleanup.message}}</p>
   <p v-for="(roster,key) in r.battleRosters" :key="key">{{roomNames[key]||key}}参战 · {{roster.join(' / ')||'未确认'}}</p>
  </div>
 </div>
 <div v-if="tab>=3" class="stack">
  <div class="bar">
   <label class="date-filter">开局日期（北京）<input v-model="day" type="date" class="field"/></label>
   <el-button v-if="day" text @click="day=''">清除日期</el-button>
   <el-input v-model="filter" placeholder="队名、角色或房间号" clearable/></div>
  <template v-if="tab===3">
   <h3><Gavel/>竞拍明细 · {{auctions.length}} 件</h3>
   <div class="scroll"><table><thead><tr><th>时间 / 房间</th><th>队名 / 拍品编号</th><th>拍品</th><th>指定角色</th><th>出价</th><th>结果</th><th>得主 / 成交价</th></tr></thead>
    <tbody><tr v-for="{run,lot} in auctions" :key="run.id+':'+lot.lotId">
     <td>{{format(lot.at)}}<small>{{run.roomId}}</small></td>
     <td>{{run.team}}<small>{{lot.lotId}}</small></td>
     <td>{{lot.item}} × {{lot.quantity??'—'}}</td><td>{{lot.bidder}}</td>
     <td>{{lot.requestedAt?'1 经验':lot.reserved?'待核对':'未出价'}}</td>
     <td>{{lot.status}}</td><td>{{lot.winner||'—'}} / {{lot.price??'—'}}</td>
    </tr></tbody>
   </table></div>
   <p v-if="!auctions.length">暂无匹配的拍品。</p>
  </template>
  <template v-else>
   <p>统计官网返回的翻牌奖励与竞拍收支。没有明确金额的分红显示为横线。</p>
   <el-alert v-if="totals.unassigned" type="warning" :closable="false"
    :title="'有 '+totals.unassigned+' 经验分红无法区分收款角色，未计入个人统计。请核对历史记录。'"/>
   <div v-for="(x,i) in totals.rows" :key="i" class="line">
    <b>{{x.name}}</b> {{data.members.find(m=>m.id===x.id)?.username}} · 竞拍支出 {{x.paid}} 经验 · 分红 {{x.returned?x.income:'—'}}
    <p>{{Array.from(x.items,([k,v])=>k+' × '+v).join('、')||'暂无已确认数量的物品'}}</p>
   </div>
   <h3>逐场奖励</h3>
   <div class="line" v-for="r in records" :key="r.id">
    <b>{{r.team}} · {{format(r.at)}} · {{r.stage}}</b>
    <p v-for="(p,i) in r.rewards" :key="i">{{p.name}} ·
     {{!p.confirmed?'未返回个人结算':p.rewarded===false?'未获奖励':[...p.items,...p.medals].map(x=>x.name+' × '+(x.count??'—')).join('、')||'—'}}
    </p>
    <p v-for="lot in r.lots.filter(x=>x.won)" :key="lot.lotId">{{lot.bidder}} 竞得 {{lot.item}} × {{lot.quantity??'—'}}</p>
   </div>
  </template>
 </div>
 <el-dialog :model-value="!!secret" title="自动房密码" width="min(420px,92vw)" destroy-on-close @close="secret=undefined">
  <template v-if="secret"><p>{{secret.name}}</p>
   <div class="bar"><code class="room-key">{{secret.password}}</code><el-button @click="copyPassword">复制密码</el-button></div>
   <p>仅用于此房间。游戏中的房间可能不允许重新加入。</p>
  </template>
 </el-dialog>
 <el-dialog v-model="dialog" title="录入熔炉账号" width="min(440px,92vw)" @closed="form.password=''">
  <form class="stack" @submit.prevent="call('add',form)">
   <el-input v-model="form.name" placeholder="备注（可选）" maxlength="40"/>
   <el-input v-model="form.username" placeholder="游戏账号" autocomplete="off"/>
   <el-input type="password" v-model="form.password" show-password placeholder="游戏密码" autocomplete="new-password"/>
   <p>登录凭据保存在本服务器的熔炉账号池，供查询资格和自动续登使用。</p>
   <el-button native-type="submit" type="primary" :loading="busy" :disabled="locked||!form.username||!form.password">登录并录入</el-button>
  </form>
 </el-dialog>
</section>
</template>
<style scoped>
.furnace,.stack{display:grid;gap:18px;min-width:0;grid-template-columns:minmax(0,1fr)}
header,.bar,.live,h2,h3,nav{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0}
header,.live{justify-content:space-between}
h2 svg,h3 svg{color:#e38037;width:22px}
small,p{display:block;color:var(--muted,#75819a);line-height:1.65;margin:3px 0}
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.metrics>div,.live,.line{padding:14px 16px;border:1px solid var(--line,#e6e8f1);border-radius:14px;overflow-wrap:anywhere}
.metrics>div,.live{background:var(--surface-2,#f7f8fc)}
strong{font-size:20px}
.live{border-left:4px solid #ed9244}
.room-list{max-height:540px;overflow:auto;margin-top:8px}
article,details{border-top:1px solid var(--line,#e6e8f1);padding:12px 0;line-height:1.65}
article .bar{margin-top:8px}
article .blocked{color:var(--el-color-danger);font-weight:500}
summary{cursor:pointer}
code{user-select:all}
.room-key{font-size:19px;letter-spacing:1px}
nav{border-bottom:1px solid var(--line,#e6e8f1);padding-bottom:0}
nav button{width:auto;margin:0;border-radius:0;font:inherit;cursor:pointer;background:none;border:none;color:inherit;padding:10px 12px;border-bottom:3px solid transparent}
nav .chosen{color:var(--primary,#6957db);border-color:currentColor;font-weight:650}
.bar .el-input,.bar .el-select{width:min(100%,208px)}
.date-filter{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.date-filter .field{width:150px}
.bar .el-button{margin:0}
.scroll{overflow:auto;max-height:600px}
table{border-collapse:collapse;width:100%;text-align:left;font-size:14px;white-space:nowrap}
th,td{padding:13px;border-bottom:1px solid var(--line,#e6e8f1)}
th{background:var(--surface-2,#f7f8fc);color:var(--muted,#75819a)}
@media(max-width:750px){.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.bar .el-select,.bar .el-input{width:100%}nav{gap:4px}nav button{padding:8px 5px}}
</style>
