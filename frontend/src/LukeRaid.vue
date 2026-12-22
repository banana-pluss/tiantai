<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref} from 'vue'
import {Sun,Users,RefreshCw,Plus,Trash2,Play,Pause,ShieldCheck,Route,Clock3} from 'lucide-vue-next'
import {ElMessage,ElMessageBox} from 'element-plus'
import {preview,request,message} from './core'

type Member={quota:string;id:string;username:string;displayName:string;userId:string|number;team:''|'light'|'dark';captain:boolean;level:number;connected:boolean;status:string}
type Node={id:string;name:string;owner:string;status:string;cleared:boolean}
type Run={id:string;phase:string;message:string;roomId:string;roomName:string;startedAt:number;updatedAt:number;error?:{stage:string;message:string;at:number}|null;members:{id:string;name:string;team:string;captain:boolean;status:string}[];nodes:Node[]}
type View={members:Member[];teamSizes:{light:number;dark:number};running:boolean;canResume:boolean;canRelease:boolean;run:Run|null;history:{at:number;message:string;level:string}[]}
const data=ref<View>({members:[],teamSizes:{light:4,dark:4},running:false,canResume:false,canRelease:false,run:null,history:[]})
const loading=ref(true),error=ref(''),adding=ref(false),working=ref(false),dialog=ref(false)
const form=ref({username:'',password:'',displayName:''})
const sizes=ref({light:4,dark:4}),roomName=ref('')
let timer:number,epoch=0
const teams=[{id:'light' as const,name:'光队',tone:'light'},{id:'dark' as const,name:'暗队',tone:'dark'}]
const membersFor=(team:'light'|'dark')=>data.value.members.filter(m=>m.team===team)
const counts=computed(()=>({light:data.value.members.filter(m=>m.team==='light').length,dark:data.value.members.filter(m=>m.team==='dark').length}))
const dirty=computed(()=>sizes.value.light!==data.value.teamSizes.light||sizes.value.dark!==data.value.teamSizes.dark)
const eligible=computed(()=>data.value.members.filter(m=>!m.quota).length)
const blocked=computed(()=>data.value.members.some(m=>m.team&&m.quota))
const phaseText=computed(()=>{
 const p=data.value.run?.phase
 return !p?'尚未开始':({connecting:'连接账号',creating:'创建房间',joining:'邀请队员',assigning:'分配队伍',readying:'等待队员准备',starting:'启动攻坚',running:'自动推进中',paused:'已暂停，等待核对',complete:'攻坚已完成',failed:'攻坚未完成',stopped:'已停止'} as Record<string,string>)[p]||p
})
function dateText(at:number){return at?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(at):''}
async function load(){
 const requestId=++epoch
 try{
  const next=await request<View>('luke-raid')
  if(requestId!==epoch)return
  if(!dirty.value||next.running)sizes.value={...next.teamSizes}
  data.value=next
  error.value=''
 }
 catch(e){if(requestId===epoch)error.value=message(e)}finally{if(requestId===epoch)loading.value=false}
}
async function act(action:string,input:Record<string,unknown>={}){
 if(working.value||preview.value)return
 epoch++
 working.value=true;error.value=''
 try{
  const keepDraft=dirty.value&&action!=='team-sizes'
  const next=await request<View>('luke-raid',{action,runId:data.value.run?.id,...input})
  epoch++
  data.value=next
  if(!keepDraft)sizes.value={...next.teamSizes}
  const tips:Record<string,string>={start:'攻坚流程已启动',stop:'路线已暂停',resume:'已同步并继续',refresh:'房间状态已同步','auto-assign':'已按可用账号重新分组'}
  ElMessage.success(tips[action]||'设置已保存')
 }
 catch(e){error.value=message(e);ElMessage.error(error.value)}finally{working.value=false;await load()}
}
function openAdd(){form.value={username:'',password:'',displayName:''};dialog.value=true}
async function add(){
 if(!form.value.username.trim()||!form.value.password){ElMessage.warning('请填写游戏账号和密码');return}
 if(adding.value||preview.value||working.value)return
 epoch++
 adding.value=true
 try{data.value=await request<View>('luke-raid',{action:'add',...form.value});form.value.password='';dialog.value=false;ElMessage.success('攻坚账号登录并添加成功')}
 catch(e){ElMessage.error(message(e))}finally{adding.value=false;await load()}
}
async function assign(m:Member,team:string,captain?:boolean){await act('assign',{memberId:m.id,team,...(captain===undefined?{}:{captain})})}
async function saveSizes(){await act('team-sizes',sizes.value)}
async function remove(m:Member){
 try{await ElMessageBox.confirm(`从独立攻坚账号池移除「${m.displayName}」？不会删除天台其他账号。`,'移除攻坚账号',{type:'warning',confirmButtonText:'移除',cancelButtonText:'取消'});await act('remove',{memberId:m.id})}catch{}
}
async function start(){
 try{await ElMessageBox.confirm('将使用攻坚账号池创建困难模式光暗核心房间，自动按配置加入账号、分配光暗队伍和队长，并勾选通关时使用安图恩次数。队伍路线会根据服务器返回的可执行节点推进。','启动光暗核心攻坚',{type:'warning',confirmButtonText:'创建并启动',cancelButtonText:'取消'});await act('start',{roomName:roomName.value})}catch{}
}
async function pause(){
 const runId=data.value.run?.id
 if(!runId)return
 try{await ElMessageBox.confirm('暂停后房间会保留，模块不再推进路线；可查询状态后继续。','暂停自动路线',{type:'warning',confirmButtonText:'暂停路线',cancelButtonText:'取消'});await act('stop',{runId})}catch{}
}
async function acknowledgeEnded(){
 const runId=data.value.run?.id
 if(!runId)return
 try{await ElMessageBox.confirm('请先确认官网中的房间已经结束。归档将关闭天台的自动连接，本场参战账号的记录仍会保留。','确认房间已结束',{type:'warning',confirmButtonText:'官网已结束，归档',cancelButtonText:'返回核对'});await act('acknowledge-ended',{runId})}catch{}
}
async function acknowledgeNoRoom(){
 const runId=data.value.run?.id
 if(!runId)return
 try{await ElMessageBox.confirm('请先登录官网核对：本次未开战，房间已关闭或未创建。确认后仅解除本场参战账号的本地预占，不会恢复官网次数。','确认本场未开战',{type:'warning',confirmButtonText:'已核对未开战，解除预占',cancelButtonText:'返回核对'});await act('acknowledge-no-room',{runId})}catch{}
}
onMounted(()=>{void load();timer=window.setInterval(()=>{if(!document.hidden&&!adding.value&&(!working.value||data.value.running))void load()},5000)})
onBeforeUnmount(()=>{epoch++;clearInterval(timer)})
</script>
<template>
<section class="panel luke-raid">
 <div class="lr-head"><div><h2><Sun/>光暗核心攻坚战 <sup>{{data.members.length}} 个攻坚账号</sup></h2><p>独立攻坚账号池 · 困难模式 · 按服务器开放路线推进</p></div><div class="lr-actions"><el-button :loading="loading" @click="load"><RefreshCw/>刷新状态</el-button><el-button type="primary" :disabled="preview||working||data.running||dirty" @click="openAdd"><Plus/>添加攻坚账号</el-button></div></div>
 <div class="lr-rules">
  <span><Users/>建议 8 人双队协作；队伍人数可配置</span><span><Clock3/>周二、周四、周日开放 · 每日 1 次 · 每周 3 次</span><span><ShieldCheck/>困难模式 · 通关时使用安图恩次数</span>
 </div>
 <p class="lr-hint">添加账号时依次补入光队和暗队，首位队员担任队长，满员后留作备用。可手动换队、改队长，或重新分组跳过本周次数已满和今日已参战的账号。次数仅统计本面板记录，实际奖励以官网为准。</p>
 <div class="lr-team-settings">
  <label>光队人数<el-input-number v-model="sizes.light" :min="1" :max="8" :disabled="preview||working||data.running"/></label>
  <label>暗队人数<el-input-number v-model="sizes.dark" :min="1" :max="8" :disabled="preview||working||data.running"/></label>
  <span>本场 {{sizes.light+sizes.dark}} / 12 人 · 可分组 {{eligible}} 人</span>
  <el-button :disabled="preview||working||data.running||!dirty||sizes.light+sizes.dark>12" @click="saveSizes">保存人数</el-button>
  <el-button type="primary" plain :disabled="preview||working||data.running||dirty||eligible<sizes.light+sizes.dark" @click="act('auto-assign')">自动分组并指定队长</el-button>
 </div>
 <p class="lr-hint" v-if="dirty">{{sizes.light+sizes.dark>12?'本场最多 12 人，请调整人数。':'人数尚未保存，请先保存后再添加或重新分组。'}}</p>
 <p class="lr-hint" v-else-if="blocked&&!data.running">当前分队含已参战或待核对账号，请换人或重新分组。</p>
 <div class="lr-grid">
  <article v-for="team in teams" :key="team.id" class="lr-team" :class="team.tone">
   <header><h3><span>{{team.name}}</span><small>{{counts[team.id]}} / {{sizes[team.id]}} 人</small></h3><small>队长 {{data.members.find(m=>m.team===team.id&&m.captain)?.displayName||'未指定'}}</small></header>
   <div v-if="!membersFor(team.id).length" class="lr-empty">还没有分配账号</div>
   <div v-for="m in membersFor(team.id)" :key="m.id" class="lr-member">
    <div class="lr-member-name"><b>{{m.displayName}}</b><small>{{m.username}} · Lv.{{m.level||'?'}}</small><small v-if="m.quota&&!data.running" class="lr-error">{{m.quota}}</small></div>
    <el-tag v-if="m.captain" type="warning" effect="plain">队长</el-tag>
    <el-select :model-value="m.team" :disabled="preview||working||data.running" placeholder="未分组" @change="(value:string)=>assign(m,value)">
     <el-option label="未分组" value=""/><el-option label="光队" value="light"/><el-option label="暗队" value="dark"/>
    </el-select>
    <el-button text :disabled="preview||working||data.running" @click="assign(m,m.team||team.id,!m.captain)">{{m.captain?'取消队长':'设为队长'}}</el-button>
    <el-button text type="danger" :disabled="preview||working||data.running" @click="remove(m)"><Trash2/></el-button>
   </div>
  </article>
 </div>
 <div v-if="data.members.some(m=>!m.team)" class="lr-unassigned"><b>未分组备用账号</b><div v-for="m in data.members.filter(m=>!m.team)" :key="m.id" class="lr-member"><span>{{m.displayName}} · {{m.username}} {{m.quota}}</span><el-select :disabled="preview||working||data.running" placeholder="分配队伍" @change="(value:string)=>assign(m,value)"><el-option label="光队" value="light"/><el-option label="暗队" value="dark"/></el-select><el-button text type="danger" :disabled="preview||working||data.running" @click="remove(m)"><Trash2/></el-button></div></div>
 <div class="lr-run">
  <div class="lr-run-title"><div><h3><Route/>攻坚流程 <el-tag :type="data.run?.phase==='complete'?'success':data.run?.phase==='paused'||data.run?.phase==='failed'?'warning':'info'">{{phaseText}}</el-tag></h3><p>{{data.run?.message||'确认账号和队伍安排后，手动启动一次攻坚。'}}</p></div><small v-if="data.run?.startedAt">{{dateText(data.run.startedAt)}}</small></div>
  <div v-if="data.run?.error" class="lr-error">{{data.run.error.stage}}：{{data.run.error.message}}</div>
  <div v-if="data.run?.nodes?.length" class="lr-nodes"><span v-for="node in data.run.nodes" :key="node.id" :class="{done:node.cleared}">{{node.cleared?'✓':'•'}} {{node.name}}</span></div>
  <div class="lr-start"><label>房间名称<el-input v-model="roomName" maxlength="20" placeholder="留空使用默认名称" :disabled="preview||working||data.running"/></label>
   <div class="lr-actions">
    <el-button v-if="data.run?.phase==='paused'&&data.canResume" type="primary" :loading="working" :disabled="preview" @click="act('resume')"><Play/>继续自动路线</el-button>
    <el-button v-if="data.run?.phase==='running'" type="warning" plain :disabled="preview||working" @click="pause"><Pause/>暂停自动路线</el-button>
    <el-button v-if="data.canResume" :disabled="preview||working" @click="act('refresh')"><RefreshCw/>查询房间状态</el-button>
    <el-button v-if="data.run?.phase==='paused'" type="warning" plain :disabled="preview||working" @click="acknowledgeEnded">官网已结束，归档记录</el-button>
    <el-button v-if="data.run?.phase==='paused'&&(!data.run.roomId||data.canRelease)" type="warning" plain :disabled="preview||working" @click="acknowledgeNoRoom">已核对未开战，解除预占</el-button>
    <el-button v-if="!data.run||['complete','failed','stopped'].includes(data.run.phase)" type="primary" :loading="working" :disabled="preview||dirty||blocked||counts.light!==sizes.light||counts.dark!==sizes.dark||!teams.every(t=>data.members.filter(m=>m.team===t.id&&m.captain).length===1)" @click="start"><Play/>创建困难房间并攻坚</el-button>
    <el-tag v-if="data.run?.phase==='paused'&&!data.canResume" type="warning">远征连接已结束，请先核对官网记录</el-tag>
   </div>
  </div>
  <details v-if="data.history.length"><summary>最近操作记录</summary>
   <p v-for="(row,i) in data.history" :key="i" class="lr-hint">{{dateText(row.at)}} · {{row.message}}</p>
  </details>
  <p class="lr-safety">自动路线只推进服务器标记为可执行的节点；不自动使用补给、复活或额外物品。房间创建或战斗结果超时会保留核对状态，不重复创建或重复发起。</p>
 </div>
 <div v-if="error||loading" class="lr-message">{{error||'正在读取攻坚账号池…'}}</div>
 <el-dialog v-model="dialog" title="添加独立攻坚账号" width="440px" :close-on-click-modal="false">
  <form class="lr-form" @submit.prevent="add"><label>账号备注<el-input v-model="form.displayName" placeholder="选填，默认使用游戏昵称" maxlength="40"/></label><label>游戏账号<el-input v-model="form.username" autocomplete="off"/></label><label>游戏密码<el-input v-model="form.password" type="password" show-password autocomplete="new-password"/></label><small>账号登录凭据单独保存在攻坚池。MySQL 部署会加密保存凭据，不会显示在账号列表。</small><div class="lr-actions"><el-button @click="dialog=false">取消</el-button><el-button type="primary" native-type="submit" :loading="adding">登录并添加</el-button></div></form>
 </el-dialog>
</section>
</template>
<style scoped>
.luke-raid{display:grid;gap:18px}.lr-head,.lr-head>div:first-child,.lr-run-title,.lr-team header,.lr-member,.lr-actions{display:flex;align-items:center;justify-content:space-between;gap:12px}.lr-head h2,.lr-run h3{display:flex;align-items:center;gap:9px;margin:0}.lr-head h2 svg,.lr-run h3 svg{width:20px}.lr-head p,.lr-run-title p{margin:5px 0 0;color:var(--muted,#75819a)}.lr-head sup{font-size:12px;color:var(--muted,#75819a);font-weight:500}.lr-rules{display:flex;flex-wrap:wrap;gap:10px 22px;padding:14px 16px;border-radius:14px;background:var(--surface-2,#f5f6fc);color:var(--muted,#75819a)}.lr-rules span{display:flex;align-items:center;gap:7px}.lr-rules svg{width:16px;color:var(--primary,#6a55e8)}.lr-hint,.lr-safety{margin:0;color:var(--muted,#75819a);line-height:1.7}.lr-team-settings{display:flex;align-items:end;gap:12px;flex-wrap:wrap;padding:16px;border:1px solid var(--line,#e5e8f0);border-radius:14px}.lr-team-settings label,.lr-start label,.lr-form label{display:grid;gap:7px}.lr-team-settings>span{padding:8px;color:var(--muted,#75819a)}.lr-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.lr-team{border:1px solid var(--line,#e5e8f0);border-radius:14px;overflow:hidden}.lr-team header{padding:13px 15px;background:var(--surface-2,#f5f6fc)}.lr-team header h3{display:flex;align-items:center;gap:10px;margin:0}.lr-team header small,.lr-member-name small{display:block;color:var(--muted,#75819a);font-weight:400}.lr-team.light header h3 span{color:#d89a20}.lr-team.dark header h3 span{color:#6865d8}.lr-member{justify-content:flex-start;padding:11px 12px;border-top:1px solid var(--line,#e5e8f0)}.lr-member-name{display:grid;gap:3px;min-width:120px;flex:1}.lr-member .el-select{width:110px}.lr-empty{padding:24px 14px;color:var(--muted,#75819a)}.lr-unassigned{display:flex;gap:10px;flex-wrap:wrap;color:var(--muted,#75819a)}.lr-run{padding:17px;border:1px solid var(--line,#e5e8f0);border-radius:15px;display:grid;gap:14px}.lr-run-title small{color:var(--muted,#75819a)}.lr-start{display:flex;align-items:end;justify-content:space-between;gap:14px;flex-wrap:wrap}.lr-start>label{min-width:250px}.lr-nodes{display:flex;flex-wrap:wrap;gap:8px}.lr-nodes span{padding:5px 9px;border-radius:999px;background:var(--surface-2,#f5f6fc);color:var(--muted,#75819a)}.lr-nodes span.done{color:var(--success,#19865b);background:var(--success-soft,#e6f7ef)}.lr-error,.lr-message{color:var(--danger,#d34358)}.lr-safety{font-size:12px}.lr-form{display:grid;gap:15px}.lr-form small{color:var(--muted,#75819a)}@media(max-width:820px){.lr-grid{grid-template-columns:1fr}.lr-head{align-items:flex-start;flex-direction:column}.lr-member{flex-wrap:wrap}.lr-member-name{min-width:100px}.lr-run-title{align-items:flex-start;flex-direction:column}}
.lr-member,.lr-actions{flex-wrap:wrap}.lr-member-name{overflow-wrap:anywhere}.lr-run summary{cursor:pointer}.lr-head>div:first-child{flex-wrap:wrap}
</style>
