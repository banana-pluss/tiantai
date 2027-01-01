<script setup lang="ts">
import LukeRoom,{type LukeParty} from './LukeRoom.vue'
import RaidAccounts from './RaidAccounts.vue'
import {computed,onBeforeUnmount,onMounted,ref,shallowRef,watch} from 'vue'
import {Sun,Moon,Settings2,Crown,Users,RefreshCw,Plus,Trash2,Play,ShieldCheck,Route,Clock3} from 'lucide-vue-next'
import {ElMessage,ElMessageBox,ElRadioButton,ElRadioGroup,ElTag} from 'element-plus'
import {preview,request,message,preference} from './core'

type Difficulty='easy'|'hard'
const difficultyName=(mode?:Difficulty)=>mode==='easy'?'简单':'困难'
type Limit={remaining?:number;limit?:number;unlimited?:boolean}
type Entry={daily?:Limit|null;weekly?:Limit|null;antuenDaily?:Limit|null;antuenWeekly?:Limit|null;antuenClosed?:boolean;level?:number|null;at:number}
type Mode='free'|'fixed'
type Config={useAntuen?:boolean;roomName?:string;difficulty?:Difficulty}
type Preset=Config & {id:string;revision:string;name:string;rows:{id:string;team:string;captain:boolean}[]}
type Drop={id:string;name:string;team:string;beans?:number;energy?:number;phaseOne?:string;completion?:string;bonus?:{shards:number|null;beans:number|null};skipped?:boolean}
type Result={useAntuen?:boolean;difficulty?:Difficulty;id:string;roomName:string;teamName:string;at:number;phase:string;rows:Drop[]}
type Member={linked?:boolean;entry:Entry|null;quota:string;id:string;username:string;displayName:string;userId:string|number;team:''|'light'|'dark';captain:boolean;level:number;connected:boolean;status:string}
type Node={id:string;name:string;owner:string;status:string;cleared:boolean}
type Run={mode:Mode;useAntuen:boolean;difficulty?:Difficulty;id:string;phase:string;message:string;roomId:string;roomName:string;startedAt:number;updatedAt:number;error?:{stage:string;message:string;at:number}|null;members:{id:string;name:string;team:string;captain:boolean;status:string}[];nodes:Node[]}
type Pool=Config & {choices?:{id:string;name:string;username:string}[];presets:Preset[];members:Member[]}
type View=Pool & {refreshingModes?:Record<Mode,boolean>;free:Pool;party?:LukeParty;canLeave?:boolean;results:Result[];refreshing:boolean;teamSizes:{light:number;dark:number};running:boolean;canResume:boolean;canRelease:boolean;run:Run|null;history:{at:number;message:string;level:string}[]}
type RoomUpdate=Pick<View,'run'|'party'|'running'|'canLeave'|'canRelease'|'canResume'> & {roomOnly:true}
const view=shallowRef<View>({free:{members:[],presets:[]},presets:[],results:[],refreshing:false,members:[],teamSizes:{light:4,dark:4},running:false,canResume:false,canRelease:false,run:null,history:[]})
const tab=preference<Mode>('luke-tab','free',['free','fixed']),free=computed(()=>tab.value==='free')
const data=computed(()=>({...view.value,...(free.value?view.value.free:{}),
 refreshing:view.value.refreshingModes?.[tab.value]??view.value.refreshing}))
const showRoom=computed(()=>view.value.running&&view.value.run?.mode===tab.value)
const leaving=ref(false)
const modeName=computed(()=>free.value?'自由组队':'固定队伍')
const drafts=ref<Record<Mode,Config & {presetId?:string}>>({free:{},fixed:{}})
const draft=computed(()=>drafts.value[tab.value])
const randomPassword=()=>crypto.getRandomValues(new Uint32Array(1))[0]!.toString(16).padStart(8,'0')
const password=ref(randomPassword()),createdRoom=ref<{id:string;password:string}>()
watch(()=>view.value.party,p=>{
 if(!p||p.id!==createdRoom.value?.id||p.phase==='running')createdRoom.value=undefined
})
const loading=ref(true),error=ref(''),adding=ref(false),working=ref(false),dialog=ref(false)
const form=ref({username:'',password:'',displayName:''})
const sizes=ref({light:4,dark:4})
const roomName=computed({
 get:()=>draft.value.roomName??(data.value.roomName||(free.value?'天台光暗核心':'')),
 set:(value:string)=>{draft.value.roomName=value}
})
let timer:number,epoch=0,disposed=false
const resultId=ref('')
const presetId=computed({get:()=>draft.value.presetId||'',set:(v:string)=>{draft.value.presetId=v}})
const selected=computed(()=>data.value.presets.find(p=>p.id===presetId.value))
const result=computed(()=>data.value.results.find(p=>p.id===resultId.value)??data.value.results[0])
const roster=computed(()=>data.value.members.filter(m=>m.team).map(m=>({id:m.id,team:m.team,captain:m.captain})))
const difficulty=computed<Difficulty>({
 get:()=>data.value.running&&data.value.run?.mode===tab.value?(data.value.run.difficulty??'hard'):(draft.value.difficulty??data.value.difficulty??'hard'),
 set:value=>{draft.value.difficulty=value}
})
const useAntuen=computed<boolean>({
 get:()=>data.value.running&&data.value.run?.mode===tab.value?data.value.run.useAntuen:(draft.value.useAntuen??data.value.useAntuen??true),
 set:value=>{draft.value.useAntuen=value}
})
const bonusText=(use:boolean)=>use?'通关时使用安图恩次数':'通关时不使用安图恩次数'
const rosterKey=computed(()=>JSON.stringify(roster.value))
const current=computed(()=>data.value.presets.find(p=>(p.roomName||'')===roomName.value.trim()&&(p.difficulty??'hard')===difficulty.value&&(p.useAntuen??true)===useAntuen.value&&JSON.stringify(p.rows)===rosterKey.value))
function limit(value?:Limit|null){
 return value?.unlimited?'不限':value?.remaining==null?'未确认':value.remaining+'/'+value.limit
}
function antuen(e:Entry){
 if(e.antuenClosed)return '暂时关闭'
 return (e.antuenDaily?'日 '+limit(e.antuenDaily)+' · ':'')+'周 '+limit(e.antuenWeekly)
}
function noBonus(e:Entry|null){
 return e?.antuenClosed||e?.antuenDaily?.remaining===0||e?.antuenWeekly?.remaining===0
}
const editable=computed(()=>!loading.value&&!preview.value&&!working.value&&!data.value.running&&!adding.value)


const teams=[{id:'light' as const,name:'光队',tone:'light'},{id:'dark' as const,name:'暗队',tone:'dark'}]
const membersFor=(team:'light'|'dark')=>data.value.members.filter(m=>m.team===team)
const counts=computed(()=>({light:data.value.members.filter(m=>m.team==='light').length,dark:data.value.members.filter(m=>m.team==='dark').length}))
const valid=computed(()=>roster.value.length<=8&&teams.every(t=>counts.value[t.id]>=1&&counts.value[t.id]<=7&&
 membersFor(t.id).filter(m=>m.captain).length===1))
const dirty=computed(()=>sizes.value.light!==data.value.teamSizes.light||sizes.value.dark!==data.value.teamSizes.dark)
const eligible=computed(()=>data.value.members.filter(m=>!m.quota).length)
const blocked=computed(()=>data.value.members.some(m=>m.team&&m.quota))
const ready=computed(()=>editable.value&&valid.value&&!blocked.value)
const canOpen=computed(()=>ready.value&&!!roomName.value.trim()&&!!password.value.trim()&&password.value===password.value.trim())
const shanghaiDay=(at:number)=>Math.floor((at+8*3600000)/86400000)
function switchTab(mode:Mode){
 if(mode===tab.value)return
 tab.value=mode
 error.value=''
 epoch++
 clearTimeout(timer)
 const now=Date.now()
 const stale=data.value.members.some(m=>!m.entry||now<m.entry.at||now-m.entry.at>=30000||
  shanghaiDay(now)!==shanghaiDay(m.entry.at)||
  (m.quota&&(!m.entry.daily||!m.entry.weekly)))
 if(loading.value)void load('auto')
 else if(!view.value.running&&stale)
  timer=window.setTimeout(()=>void load('auto'),100)
 else schedule()
}
const phaseText=computed(()=>{
 const p=data.value.run?.phase
 return !p?'尚未开始':({waiting:'等待组队',connecting:'连接账号',creating:'创建房间',joining:'邀请队员',assigning:'分配队伍',readying:'等待队员准备',starting:'启动攻坚',running:'自动推进中',leaving:'正在退出房间',paused:'已暂停，等待核对',complete:'攻坚已完成',failed:'攻坚未完成',stopped:'已停止'} as Record<string,string>)[p]||p
})
const dateFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})
function dateText(at:number){return at?dateFormat.format(at):''}
let lastRoom=''
function schedule(){
 clearTimeout(timer)
 if(disposed)return
 const {running,run,party,refreshing}=data.value
 const delay=error.value?3000:refreshing?50:!running?5000:party?.phase==='waiting'?500:
  run?.phase==='running'||run?.phase==='paused'?1400:250
 timer=window.setTimeout(poll,document.hidden?5000:delay)
}
async function load(kind:'read'|'auto'|'manual'|'poll'='read'){
 if(disposed)return
 clearTimeout(timer)
 const requestId=++epoch
 const mode=tab.value
 try{
  const {running,run,refreshing}=data.value
  const sync=kind==='auto'||kind==='manual'
  const query=kind!=='poll'?'':refreshing?'?wait='+mode:
   running&&run?'?room='+encodeURIComponent(run.id):''
  const next=await request<View|RoomUpdate>('luke-raid'+query,
   sync&&!preview.value?{action:'refresh-entries',mode,automatic:kind==='auto'}:undefined)
  if(requestId!==epoch)return
  error.value=''
  if('roomOnly' in next){
   const key=JSON.stringify(next)
   if(key!==lastRoom)view.value={...view.value,...next}
   lastRoom=key
   return
  }
  lastRoom=''
  if(!dirty.value||next.running)sizes.value={...next.teamSizes}
  if(loading.value&&next.running&&next.run)tab.value=next.run.mode
  view.value=next
 }
 catch(e){if(requestId===epoch)error.value=message(e)}
 finally{if(requestId===epoch){loading.value=false;schedule()}}
}
async function act(action:string,input:Record<string,unknown>={}){
 if(working.value||preview.value)return
 clearTimeout(timer)
 epoch++
 lastRoom=''
 working.value=true;leaving.value=action==='leave-room';error.value=''
 try{
  const keepDraft=dirty.value&&(free.value||!['team-sizes','load-team'].includes(action))
  const next=await request<View>('luke-raid',{action,mode:tab.value,runId:data.value.run?.id,...input})
  epoch++
  view.value=next
  if(!keepDraft)sizes.value={...next.teamSizes}
  if(action==='open-room'&&next.party){
   createdRoom.value={id:next.party.id,password:password.value}
   password.value=randomPassword()
  }
  if(['load-team','save-team','start','open-room'].includes(action))drafts.value[tab.value]={presetId:presetId.value}
  if(action==='save-team')presetId.value=data.value.presets.find(p=>p.name===input.name)?.id||''
  if(action==='delete-team')presetId.value=''
  if(action==='start'||action==='open-room')resultId.value=''
  const tips:Record<string,string>={'open-room':'正在建房','begin-room':'正在核对分队','cancel-room':'正在取消组队',start:'攻坚流程已启动',stop:'路线已暂停',resume:'已同步并继续',refresh:'房间状态已同步','auto-assign':'已按可用账号重新分组'}
  if(action==='leave-room'){
   if(next.run?.phase==='stopped')ElMessage.success('已退出房间')
   else ElMessage.warning(next.run?.message||'请核对官网退房状态')
  }else ElMessage.success(tips[action]||'设置已保存')
  return true
 }
 catch(e){error.value=message(e);ElMessage.error(error.value);await load()}
 finally{working.value=false;leaving.value=false;schedule()}
}
function openAdd(){form.value={username:'',password:'',displayName:''};dialog.value=true}
async function add(){
 if(!form.value.username.trim()||!form.value.password){ElMessage.warning('请填写游戏账号和密码');return}
 if(adding.value||preview.value||working.value)return
 clearTimeout(timer)
 epoch++
 adding.value=true
 try{view.value=await request<View>('luke-raid',{action:'add',mode:tab.value,...form.value});form.value.password='';dialog.value=false;ElMessage.success('攻坚账号登录并添加成功')}
 catch(e){ElMessage.error(message(e));await load()}finally{adding.value=false;schedule()}
}
async function assign(m:Member,team:string,captain?:boolean){await act('assign',{memberId:m.id,team,...(captain===undefined?{}:{captain})})}
function joinSide(id:string,side:'light'|'dark'){
 const member=data.value.members.find(m=>m.id===id&&!m.team)
 if(member)void assign(member,side,!membersFor(side).some(m=>m.captain))
}
async function saveSizes(){await act('team-sizes',sizes.value)}
async function remove(m:Member){
 try{await ElMessageBox.confirm(`从${modeName.value}名单移除「${m.displayName}」？不会删除天台其他账号。`,'移除攻坚账号',{type:'warning',confirmButtonText:'移除',cancelButtonText:'取消'});await act('remove',{memberId:m.id})}catch{}
}
function config(){
 return {difficulty:difficulty.value,useAntuen:useAntuen.value,roomName:roomName.value.trim(),roster:roster.value}
}
async function openRoom(){
 if(canOpen.value)await act('open-room',{...config(),password:password.value})
}
async function saveTeam(overwrite=false,open=false){
 const target=overwrite?selected.value:undefined
 if(overwrite&&!target)return
 const settings=config()
 const title=open?'保存并开房':target?'更新队伍':'保存队伍'
 try{
  const {value}=await ElMessageBox.prompt(modeName.value+' · '+settings.roster.length+' 人 · '+difficultyName(settings.difficulty)+' · '+bonusText(settings.useAntuen)+(free.value?'。不保存房间密码。':'。'),
   title,{inputValue:target?.name||(free.value?current.value?.name:'')||'',inputPlaceholder:'队伍名称',inputValidator:v=>!!v?.trim()&&v.trim().length<=30||'请输入 1–30 个字符'})
  const name=value.trim()
  const existing=target||(free.value?data.value.presets.find(p=>p.name===name):undefined)
  if(existing&&!target)await ElMessageBox.confirm('更新自由组队中的「'+name+'」？','已有同名队伍',{confirmButtonText:'更新',cancelButtonText:'取消'})
  if(JSON.stringify(settings)!==JSON.stringify(config())){ElMessage.warning('分队或设置已变化，请重新保存');return}
  const saved=await act('save-team',{...settings,presetId:existing?.id,revision:existing?.revision,name})
  if(saved&&open){
   if(JSON.stringify(settings)!==JSON.stringify(config())||!canOpen.value){ElMessage.warning('已保存，开房条件已变化，请核对后手动建房');return}
   await openRoom()
  }
 }catch{}
}
async function deleteTeam(){
 const team=selected.value
 if(!team)return
 try{
  await ElMessageBox.confirm('删除队伍「'+team.name+'」？已录入账号和奖励记录会保留。','删除队伍',{type:'warning'})
  await act('delete-team',{presetId:team.id,revision:team.revision})
 }catch{}
}
async function start(){
 const settings=config()
 const warning=data.value.members.filter(m=>settings.useAntuen&&m.team&&noBonus(m.entry)).map(m=>m.displayName).join('、')
 const summary=(current.value?.name||'临时分队')+' · 光队 '+counts.value.light+' 人 / 暗队 '+counts.value.dark+' 人。'

 try{await ElMessageBox.confirm(summary+'复查官网资格后创建'+difficultyName(settings.difficulty)+'房间，'+bonusText(settings.useAntuen)+'。'+(warning?'以下账号可能无法领取额外奖励：'+warning:''),'启动光暗核心攻坚',{type:'warning',confirmButtonText:'创建并启动',cancelButtonText:'取消'});await act('start',settings)}catch{}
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
function poll(){
 if(!document.hidden&&!adding.value&&!working.value)void load('poll')
 else schedule()
}
function onVisible(){if(!document.hidden&&!adding.value&&!working.value&&!loading.value)poll()}
onMounted(()=>{
 document.addEventListener('visibilitychange',onVisible)
 void load('auto')
})
onBeforeUnmount(()=>{
 disposed=true;epoch++;clearTimeout(timer)
 document.removeEventListener('visibilitychange',onVisible)
})
</script>
<template>
<section class="panel luke-raid">
 <div class="lr-head">
  <img src="./luke-sky.svg" class="lr-sky" alt=""/>
  <div><h2><Sun/>光暗核心攻坚</h2><p>房间最多 8 人（含房主和官网队友） · 光暗两队各需 1 名队长</p></div>
  <el-button :loading="loading||data.refreshing" :disabled="working||adding" @click="load('manual')"><RefreshCw/>{{data.refreshing?'同步官网次数':'刷新次数'}}</el-button>
 </div>
 <div class="lr-tabs" role="tablist" aria-label="组队方式">
  <button type="button" role="tab" :aria-selected="free" :disabled="working||adding" @click="switchTab('free')"><Users/>自由组队</button>
  <button type="button" role="tab" :aria-selected="!free" :disabled="working||adding" @click="switchTab('fixed')"><ShieldCheck/>固定队伍</button>
 </div>
 <div v-if="error||loading" class="lr-message">{{error||'正在读取攻坚账号…'}}</div>
 <div v-if="data.running&&data.run&&data.run.mode!==tab" class="lr-actions">
  另一页有进行中的攻坚，请先处理当前房间。
  <el-button @click="switchTab(data.run!.mode)">查看当前房间</el-button>
 </div>
 <LukeRoom v-if="view.running&&view.run" v-show="showRoom" :key="view.run.id" :run="view.run" :party="view.party"
  :created-room="createdRoom" :busy="working||preview" :leaving="leaving" :can-leave="!!view.canLeave"
  :can-resume="view.canResume" :apply="act" @pause="pause"/>
 <div v-if="!showRoom" class="lr-layout">
  <div class="lr-presets">
   <div class="lr-run-title">
    <h3>{{free?'托管账号':'固定队员'}} <el-tag :type="roster.length>8?'danger':'primary'">{{roster.length}} / 8 人</el-tag></h3>
    <div class="lr-actions">
     <RaidAccounts :key="tab" :disabled="!editable||(!free&&dirty)||loading" :choices="data.choices" :apply="ids=>act('link',{ids})"/>
     <el-button type="primary" plain :disabled="!editable||(!free&&dirty)||loading" @click="openAdd"><Plus/>添加账号</el-button>
    </div>
   </div>
   <div class="lr-actions">
    <el-select v-model="presetId" :placeholder="current?.name||'选择已保存的队伍'" clearable :disabled="!editable">
     <el-option v-for="p in data.presets" :key="p.id" :value="p.id" :label="p.name+' · '+difficultyName(p.difficulty)+' · '+p.rows.length+' 人'+(p.rows.length>8?'（超员）':'')"/>
    </el-select>
    <el-button :disabled="!selected||!editable||selected.rows.length>8" @click="act('load-team',{presetId,revision:selected?.revision})">载入队伍</el-button>
    <el-button :disabled="!valid||!editable" @click="saveTeam()">{{free?'保存队伍':'另存队伍'}}</el-button>
    <el-button v-if="selected" plain :disabled="!editable||!valid" @click="saveTeam(true)">更新所选队伍</el-button>
    <el-button v-if="selected" text type="danger" :disabled="!editable" @click="deleteTeam">删除队伍</el-button>
   </div>
   <div class="lr-grid">
    <article v-for="team in teams" :key="team.id" class="lr-team" :class="team.tone">
     <header><h3><component :is="team.id==='light'?Sun:Moon"/>{{team.name}}</h3><small>{{counts[team.id]}} 人</small></header>
     <div v-for="m in membersFor(team.id)" :key="m.id" class="lr-player">
      <span aria-hidden="true" class="lr-avatar">{{Array.from(m.displayName)[0]}}</span>
      <div class="lr-member-name">
       <b>{{m.displayName}}</b>
       <small v-if="m.captain" class="lr-captain"><Crown/>{{team.id==='light'?'光队长 · 房主':'暗队长'}}</small>
       <small v-else>队员</small>
      </div>
      <el-button v-if="!m.captain" text size="small" :disabled="!editable" @click="assign(m,team.id,true)">设为队长</el-button>
      <el-button text circle :aria-label="'移出队伍 '+m.displayName" :disabled="!editable" @click="assign(m,'')">×</el-button>
     </div>
     <el-select v-if="roster.length<8&&counts[team.id]<7" :key="tab+team.id+roster.length" :model-value="''" filterable :placeholder="counts[team.id]?'+ 添加成员':'+ 选择队长'" :disabled="!editable" no-data-text="请先添加账号或移出已有队员" @change="(id:string)=>joinSide(id,team.id)">
      <el-option v-for="m in data.members.filter(m=>!m.team)" :key="m.id" :value="m.id" :label="m.displayName+' · '+m.username"/>
     </el-select>
    </article>
   </div>
   <p v-if="selected&&selected.rows.length>8" class="lr-error">所选旧队伍超过 8 人，无法直接载入。请调整当前阵容后点「更新所选队伍」。</p>
   <p v-else-if="roster.length>8" class="lr-error">旧阵容超过 8 人，请移出多余成员后更新队伍。</p>
   <p v-else-if="blocked&&!data.running" class="lr-hint">部分成员暂时无法参战，请在下方核对资格。</p>
   <p v-else-if="!valid&&roster.length" class="lr-hint">请为光队、暗队各安排一名托管队长。</p>
   <p class="lr-hint">{{free?'新增账号和保存的队伍仅用于自由组队。':'固定队伍独立保存账号和阵容。'}}移出队伍后，账号仍保留在下方名单中。</p>
  </div>
  <div class="lr-presets lr-room">
   <h3><Settings2/>{{free?'开房设置':'攻坚设置'}}</h3>
   <label>房间名<el-input v-model="roomName" maxlength="20" :placeholder="free?'输入房间名':'留空使用默认名称'" :disabled="!editable"/></label>
   <label v-if="free">房间密码 · 仅本次使用<el-input v-model="password" maxlength="20" type="password" show-password autocomplete="new-password" :disabled="!editable"/></label>
   <div class="lr-difficulty">
    <b>攻坚难度</b>
    <el-radio-group v-model="difficulty" aria-label="攻坚难度" :disabled="!editable||loading">
     <el-radio-button value="easy">简单</el-radio-button>
     <el-radio-button value="hard">困难</el-radio-button>
    </el-radio-group>
   </div>
   <div class="lr-reward">
    <label>通关时使用安图恩次数<el-switch v-model="useAntuen" aria-label="通关时使用安图恩次数" :disabled="!editable||loading"/></label>
    <p class="lr-hint">{{useAntuen?'有剩余次数时使用，可领取额外奖励。':'保留安图恩次数，不领取对应的额外奖励。'}}</p>
   </div>
   <template v-if="free">
    <p class="lr-hint">含房主共 {{roster.length}} 人，还可邀请 {{Math.max(0,8-roster.length)}} 名官网队友。</p>
    <div class="lr-actions">
     <el-button plain type="primary" :disabled="!canOpen" @click="saveTeam(false,true)">保存并开房</el-button>
     <el-button type="primary" :disabled="!canOpen" @click="openRoom">建房并等待</el-button>
    </div>
   </template>
   <el-button v-else type="primary" :loading="working" :disabled="!ready" @click="start"><Play/>创建{{difficultyName(difficulty)}}房间并攻坚</el-button>
  </div>
 </div>
 <div v-if="!free&&!showRoom" class="lr-team-settings">
  <label>光队人数<el-input-number v-model="sizes.light" :min="1" :max="7" :disabled="!editable"/></label>
  <label>暗队人数<el-input-number v-model="sizes.dark" :min="1" :max="7" :disabled="!editable"/></label>
  <span>自动分组 {{sizes.light+sizes.dark}} / 8 人 · 可分组 {{eligible}} 人</span>
  <el-button :disabled="!editable||!dirty||sizes.light+sizes.dark>8" @click="saveSizes">保存人数</el-button>
  <el-button type="primary" plain :disabled="!editable||dirty||data.refreshing||sizes.light+sizes.dark>8||eligible<sizes.light+sizes.dark" @click="act('auto-assign')">自动分组并指定队长</el-button>
  <p v-if="sizes.light+sizes.dark>8||dirty" class="lr-hint">{{sizes.light+sizes.dark>8?'房间最多 8 人，请调整分组人数。':'请先保存人数，再添加账号或自动分组。'}}</p>
 </div>
 <div v-if="!showRoom" class="lr-rules">
  <span><Clock3/>周二、周四、周日开放 · 每日 1 次 · 每周 3 次</span>
  <span>开战前复查资格，安图恩次数不足只影响额外奖励。</span>
 </div>
 <div v-if="data.members.length&&!showRoom" class="lr-unassigned">
  <b>{{modeName}}账号 · {{data.members.length}} 个</b>
  <div v-for="m in data.members" :key="m.id" class="lr-member">
   <div class="lr-member-name"><b>{{m.displayName}}</b><small>{{m.username}} · {{m.linked?'天台账号':'单独录入'}} · Lv.{{m.entry?.level||m.level||'?'}}</small></div>
   <select class="lr-side" :aria-label="m.displayName+' 分队'" :value="m.team" :disabled="!editable"
    @change="assign(m,($event.target as HTMLSelectElement).value)">
    <option value="">未分组</option>
    <option v-for="t in teams" :key="t.id" :value="t.id" :disabled="(!m.team&&roster.length>=8)||(t.id!==m.team&&counts[t.id]>=7)">{{t.name}}</option>
   </select>
   <el-button text type="danger" :aria-label="'删除账号 '+m.displayName" :disabled="!editable" @click="remove(m)"><Trash2/></el-button>
   <div class="lr-quota">
    <span :class="m.quota?'lr-warn':'lr-ok'">{{m.quota||'可挑战'}}</span>
    <template v-if="m.entry">
     <span>光暗今日 <b>{{limit(m.entry.daily)}}</b></span><span>本周 <b>{{limit(m.entry.weekly)}}</b></span>
     <span :class="{'lr-warn':useAntuen&&noBonus(m.entry)}">安图恩 {{antuen(m.entry)}}</span>
     <small>{{dateText(m.entry.at)}}</small>
    </template>
   </div>
  </div>
 </div>
 <div class="lr-run">
  <div class="lr-run-title"><div><h3><Route/>攻坚流程 <el-tag :type="data.run?.phase==='complete'?'success':data.run?.phase==='paused'||data.run?.phase==='failed'?'warning':'info'">{{phaseText}}</el-tag></h3><p>{{data.run?.message||'确认账号和队伍安排后，手动启动一次攻坚。'}}</p></div><small v-if="data.run?.startedAt">{{data.run.mode==='free'?'自由组队':'固定队伍'}} · {{difficultyName(data.run.difficulty)}} · {{bonusText(data.run.useAntuen)}} · {{dateText(data.run.startedAt)}}</small></div>
  <div v-if="data.run?.error" class="lr-error">{{data.run.error.stage}}：{{data.run.error.message}}</div>
  <div v-if="data.run?.nodes?.length" class="lr-nodes"><span v-for="node in data.run.nodes" :key="node.id" :class="{done:node.cleared}">{{node.cleared?'✓':'•'}} {{node.name}}</span></div>
  <div v-if="data.running&&data.run?.mode===tab" class="lr-start">
   <div class="lr-actions">
    <el-button v-if="data.canResume" :disabled="preview||working" @click="act('refresh')"><RefreshCw/>查询房间状态</el-button>
    <el-button v-if="data.run?.phase==='paused'" type="warning" plain :disabled="preview||working" @click="acknowledgeEnded">官网已结束，归档记录</el-button>
    <el-button v-if="data.run?.phase==='paused'&&(!data.run.roomId||data.canRelease)" type="warning" plain :disabled="preview||working" @click="acknowledgeNoRoom">已核对未开战，解除预占</el-button>
    <el-tag v-if="data.run?.phase==='paused'&&!data.canResume&&!data.canLeave" type="warning">远征连接已结束，请先核对官网记录</el-tag>
   </div>
  </div>
  <details v-if="data.history.length"><summary>最近操作记录</summary>
   <p v-for="(row,i) in data.history" :key="i" class="lr-hint">{{dateText(row.at)}} · {{row.message}}</p>
  </details>
  <p class="lr-safety">自动路线只推进服务器标记为可执行的节点；不自动使用补给、复活或额外物品。房间创建或战斗结果超时会保留核对状态，不重复创建或重复发起。</p>
 </div>
 <section class="lr-run lr-results">
  <div class="lr-run-title">
   <h3><ShieldCheck/>攻坚奖励</h3>
   <el-select v-if="result" :model-value="result.id" @change="(id:string)=>resultId=id" aria-label="查看最近十场">
    <el-option v-for="item in data.results" :key="item.id" :value="item.id" :label="dateText(item.at)+' · '+difficultyName(item.difficulty)+' · '+item.teamName+' · '+(item.phase==='complete'?'已通关':'未通关')"/>
   </el-select>
  </div>
  <template v-if="result">
   <p class="lr-hint">{{result.roomName}} · {{difficultyName(result.difficulty)}}模式 · 保留最近 10 场。横线表示官网未返回该项，安图恩额外奖励单独列出。</p>
   <div class="lr-scroll">
    <table>
     <thead><tr><th>角色</th><th>能量核心</th><th>远征豆子</th><th>一阶段翻牌</th><th>通关翻牌</th><th>安图恩额外奖励</th></tr></thead>
     <tbody>
      <tr v-for="row in result.rows" :key="row.id">
       <td><b>{{row.name}}</b><small>{{row.team==='light'?'光队':'暗队'}}</small></td>
       <td>{{row.energy??'—'}}</td><td>{{row.beans??'—'}}</td>
       <td>{{row.phaseOne||'—'}}</td><td>{{row.completion||'—'}}</td>
       <td><template v-if="row.bonus">精魄 {{row.bonus.shards??'—'}} · 豆子 {{row.bonus.beans??'—'}}</template><template v-else>{{result.useAntuen===false?'未启用':row.skipped?'次数不足':'—'}}</template></td>
      </tr>
     </tbody>
    </table>
   </div>
  </template>
  <p v-else class="lr-hint">暂无结算记录。通过天台完成攻坚后，这里会按角色展示两次翻牌、能量核心、豆子和安图恩额外奖励。</p>
 </section>
 <el-dialog v-model="dialog" :title="'添加账号 · '+modeName" width="min(440px,92vw)" :close-on-click-modal="false">
  <form class="lr-form" @submit.prevent="add"><label>账号备注<el-input v-model="form.displayName" placeholder="选填，默认使用游戏昵称" maxlength="40"/></label><label>游戏账号<el-input v-model="form.username" autocomplete="off"/></label><label>游戏密码<el-input v-model="form.password" type="password" show-password autocomplete="new-password"/></label><small>账号只添加到{{modeName}}名单。MySQL 部署会加密保存凭据，不会显示在账号列表。</small><div class="lr-actions"><el-button @click="dialog=false">取消</el-button><el-button type="primary" native-type="submit" :loading="adding">登录并添加</el-button></div></form>
 </el-dialog>
</section>
</template>
<style scoped>
.luke-raid{display:grid;gap:16px;container-type:inline-size}
.lr-head,.lr-run-title,.lr-team header,.lr-member,.lr-actions,.lr-player{display:flex;align-items:center;justify-content:space-between;gap:10px}
.lr-head{position:relative;isolation:isolate;padding:22px;border-radius:14px;background:var(--el-color-primary-light-9);overflow:hidden}
.lr-sky{position:absolute;right:0;top:0;width:52%;height:100%;object-fit:cover;object-position:right center;z-index:-1}
.lr-head h2,.lr-run h3,.lr-team header h3,.lr-tabs button,.lr-rules span{display:flex;align-items:center;gap:8px;margin:0}
.lr-head h2 svg,.lr-run h3 svg,.lr-presets h3 svg{width:19px;color:var(--el-color-primary)}
.lr-head p,.lr-run-title p{margin:5px 0 0;color:var(--soft);font-size:14px}
.lr-tabs{display:flex;gap:22px;border-bottom:1px solid var(--line)}
.lr-tabs button{border:0;border-bottom:3px solid transparent;background:none;font:inherit;font-size:16px;color:var(--soft);padding:8px 5px 13px;cursor:pointer}
.lr-tabs button[aria-selected=true]{border-color:var(--el-color-primary);font-weight:600;color:var(--el-color-primary)}
.lr-tabs svg{width:18px}
.lr-layout{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(300px,1fr);gap:16px}
.lr-layout .lr-presets{min-width:0;align-content:start;grid-template-columns:minmax(0,1fr);background:var(--el-fill-color-blank)}
.lr-layout .lr-actions{gap:8px}
.lr-layout .lr-actions .el-button+.el-button,.lr-player .el-button+.el-button{margin:0}
.lr-room label,.lr-team-settings label,.lr-form label{display:grid;gap:7px;min-width:0}
.lr-room label,.lr-difficulty b{font-size:14px;font-weight:500}
.lr-reward{border-top:1px solid var(--line);padding-top:10px}
.lr-reward label{display:flex;align-items:center;justify-content:space-between}
.lr-room .lr-actions .el-button{flex:auto}
.lr-rules,.lr-team-settings,.lr-start{display:flex;flex-wrap:wrap;gap:10px 18px}
.lr-rules,.lr-team-settings{padding:14px 16px;border-radius:14px;background:var(--el-fill-color-light);color:var(--soft);font-size:14px}
.lr-team-settings{align-items:end}.lr-team-settings>span{padding:8px 0}
.lr-rules svg{width:16px;color:var(--el-color-primary)}
.lr-hint,.lr-safety{margin:0;color:var(--soft);line-height:1.7;font-size:13px}
.lr-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.lr-team{--tone:var(--el-color-primary);--wash:var(--el-color-primary-light-9);min-width:0;display:grid;align-content:start;gap:9px;padding:12px;background:linear-gradient(var(--wash),var(--el-fill-color-blank) 130px);border:1px solid var(--line);border-radius:12px}
.lr-team.light{--tone:var(--el-color-warning-dark-2);--wash:var(--el-color-warning-light-9)}
.lr-team header h3,.lr-team header h3 svg,.lr-member-name small.lr-captain{color:var(--tone)}
.lr-team header small,.lr-member-name small{color:var(--soft);font-weight:400;font-size:12px}
.lr-member-name .lr-captain{display:flex;align-items:center;gap:4px}
.lr-captain svg{width:14px;height:14px}
.lr-player{flex-wrap:wrap;background:var(--el-fill-color-blank);padding:9px 6px 9px 9px;gap:5px;border-radius:9px;border:1px solid var(--line)}
.lr-player .el-button.is-circle{font-size:18px;color:var(--soft)}
.lr-avatar{display:grid;place-items:center;background:var(--wash);color:var(--tone);border-radius:9px;width:33px;height:33px;font-weight:600}
.lr-player .lr-member-name{min-width:58px}
.lr-player .lr-member-name b{font-size:14px}
.lr-team :deep(.el-select__wrapper){min-height:38px;box-shadow:none;border:1px dashed var(--el-border-color)}
.lr-member{justify-content:flex-start;padding:11px 12px;border-top:1px solid var(--line)}
.lr-member-name{display:grid;gap:3px;min-width:110px;flex:1}
.lr-side{width:105px;height:32px;border:1px solid var(--el-border-color);border-radius:var(--el-border-radius-base);padding:0 8px;color:var(--el-text-color-regular);background:var(--el-fill-color-blank);font:inherit;cursor:pointer}
.lr-side:focus-visible{outline:2px solid var(--el-color-primary)}
.lr-side:disabled{cursor:not-allowed;color:var(--el-text-color-disabled);background:var(--el-disabled-bg-color)}
.lr-unassigned{gap:10px;color:var(--soft)}
.lr-run{padding:17px;border:1px solid var(--line);border-radius:15px;display:grid;gap:14px}
.lr-run-title small,.lr-form small{color:var(--soft)}
.lr-nodes{display:flex;flex-wrap:wrap;gap:8px}
.lr-nodes span{padding:5px 9px;border-radius:999px;background:var(--el-fill-color-light);color:var(--soft)}
.lr-nodes span.done{color:var(--el-color-success);background:var(--el-color-success-light-9)}
.lr-error,.lr-message{color:var(--el-color-danger)}
.lr-form{display:grid;gap:15px}
@container(max-width:940px){.lr-layout{grid-template-columns:minmax(0,1fr)}.lr-sky{width:46%}.lr-head>div{max-width:56%}}
@container(max-width:600px){.lr-grid{grid-template-columns:minmax(0,1fr)}.lr-head,.lr-run-title{align-items:flex-start;flex-direction:column}.lr-head{padding:15px}.lr-sky{width:45%;opacity:.5}.lr-head>div{max-width:80%}.lr-head p{max-width:72%}.lr-tabs{gap:12px}.lr-tabs button{font-size:14px}.lr-layout .lr-presets{padding:11px}.lr-actions .el-button+.el-button{margin:0}}
.lr-member,.lr-actions{flex-wrap:wrap}.lr-member-name{overflow-wrap:anywhere}.lr-run summary{cursor:pointer}

.luke-raid,.luke-raid>*{min-width:0}
.lr-presets{display:grid;gap:14px;border:1px solid var(--line,#e5e8f0);border-radius:15px;padding:17px}
.lr-difficulty{display:flex;align-items:center;gap:10px 16px;flex-wrap:wrap}
.lr-difficulty .lr-hint{font-size:13px}
.lr-presets h3{display:flex;align-items:center;gap:9px;margin:0}
.lr-presets .lr-actions,.lr-quota{justify-content:flex-start}
.lr-presets .lr-actions .el-select{flex:1 1 170px;min-width:0}
.lr-quota{display:flex;align-items:center;flex-wrap:wrap;gap:6px 14px;flex-basis:100%;font-size:13px;color:var(--muted,#75819a)}
.lr-quota small{margin-left:auto}
.lr-quota b{font-variant-numeric:tabular-nums;color:var(--primary,#6a55e8)}
.lr-quota span:first-child{padding:3px 9px;border-radius:9px;background:var(--surface-2,#f5f6fc)}
.lr-ok{color:var(--success,#19865b)}
.lr-warn{color:var(--danger,#d34358)}
.lr-unassigned{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr))}
.lr-unassigned>b{grid-column:1/-1}
.lr-results .el-select{width:min(100%,340px)}
.lr-scroll{overflow-x:auto}
.lr-results table{width:100%;min-width:760px;border-collapse:collapse;font-size:14px;line-height:1.6}
.lr-results td,.lr-results th{text-align:left;padding:12px;overflow-wrap:anywhere;min-width:90px;border-bottom:1px solid var(--line,#e5e8f0)}
.lr-results th{color:var(--muted,#75819a);background:var(--surface-2,#f5f6fc)}
.lr-results td small{display:block;color:var(--muted,#75819a)}
</style>
