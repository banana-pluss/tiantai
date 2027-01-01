<script setup lang="ts">
import FreeRoom,{type Party} from './FreeRoom.vue'
import {dungeonGroups} from './dungeonGroups'
import {computed,onMounted,onBeforeUnmount,ref} from 'vue'
import {Castle,Users,Play,Plus,Save,Trash2,RefreshCw,Crown,Clock3,History,Square} from 'lucide-vue-next'
import {ElMessage} from 'element-plus'
import {preview,request,message,confirmAction,fmt,preference} from './core'

type Entry={locked?:boolean;error?:string;remaining?:number;daily?:number|null;cost?:number;tickets?:number|null;ticketCost?:number}
type Status={entries?:Record<string,Entry>;at:number;isPremium?:boolean|null;error?:string;energyError?:string;stamina?:number;cap?:number}
type Member={id:string;name:string;username:string;private?:boolean;ready:boolean;status?:Status}
type Team={id?:string;name:string;roomName?:string;defaultRoom?:string;members:string[];type:string;difficulty:string;time:string;enabled:boolean;autoPotion?:boolean}
type Result={round:number;type?:string;at:number;floors:number|null;died:boolean;rewards:{name:string;items:string[];reported:boolean}[]}
type Log={id:string;team:string;stage:string;roomCheck?:string;leaveWarning?:string;at:number;state:string;scheduled:boolean;rounds:number;type:string;difficulty:string;
 current?:string;roomId?:string;roomName?:string;players:{name:string;remaining:number;tickets:number|null;used?:number;stamina?:number;needed?:number}[];results:Result[]}
type View={party?:Party;members:Member[];teams:Team[];revision:string;active:boolean;jobId?:string;review:boolean;history:Log[];
 normal:string[];refreshing:boolean;types:Record<string,string>;difficulties:Record<string,string>}
const data=ref<View>(),teams=ref<Team[]>([]),revision=ref(''),tab=preference<number>('dungeon-tab',0,[0,1,2]),dirty=ref(false)
const error=ref(''),saving=ref(false),dialog=ref(false),size=preference('dungeon-size',4,[2,3,4]),pool=ref<string[]>([])
const form=ref({username:'',password:'',name:''})
const locked=computed(()=>!!(preview.value||saving.value||data.value?.active||data.value?.review))
const latest=computed(()=>data.value?.history[0])
const member=(id:string)=>data.value?.members.find(m=>m.id===id)
const allowOthers=ref(false)
const plan=computed(()=>dungeonGroups(pool.value.filter(id=>member(id)?.ready),size.value,
 id=>member(id)?.status?.isPremium===true,allowOthers.value))
function membership(m?:Member){
 if(!m?.ready)return '未就绪'
 if(m.status?.isPremium===true)return '会员'
 if(m.status?.isPremium===false)return '非会员'
 return data.value?.refreshing?'查询中':'会员未确认'
}
const label=(m:Member)=>m.name+' · '+m.username+(m.private?'（秘境）':'')+(!m.ready?' · 未就绪':'')
const summary=(r:Log)=>r.team+' · '+data.value?.types[r.type]+' / '+data.value?.difficulties[r.difficulty]
const prompt='会消耗队员的次数和体力，深渊类还会消耗门票。开启自动用药后可消耗背包药水，不会购买。'
const kinds=computed(()=>Object.keys(data.value?.types||{}).filter(k=>k!=='sequence'))
function count(q?:Entry){
 if(q?.locked)return '未解锁'
 if(q?.remaining==null)return '未确认'
 return q.ticketCost?(q.daily===null?'不限':('余 '+q.daily+' 次'))+' · 可打 '+q.remaining+' 次':'余 '+q.remaining+' 次'
}
function resource(s?:Status){
 if(!s)return data.value?.refreshing?'查询中…':'待查询'
 if(s.error)return s.error
 const ticket=s.entries?.abyss_dungeon?.tickets??s.entries?.abyss_epic_dungeon?.tickets
 return (s.energyError||('体力 '+s.stamina+' / '+s.cap))+' · 深渊票 '+(ticket??'—')
}
function budget(t:Team){
 const keys=t.type==='sequence'?data.value?.normal||[]:[t.type]
 const rows=t.members.map(id=>member(id)?.status?.entries)
 if(!rows.length||rows.some(r=>!r))return
 const need=rows.map(()=>0)
 let rounds=0
 for(const key of keys){
  const group=rows.map(r=>r?.[key])
  if(group.some(q=>q?.locked))continue
  if(group.some(q=>q?.remaining==null||q.cost==null))return
  const n=Math.min(...group.map(q=>q!.remaining!))
  group.forEach((q,i)=>{need[i]+=n*q!.cost!})
  rounds+=n
 }
 return {rounds,need}
}
const budgets=computed(()=>teams.value.map(budget))
function left(id:string,t:Team){
 const entries=member(id)?.status?.entries
 if(!entries)return ''
 if(t.type!=='sequence')return count(entries[t.type])
 return (data.value?.normal||[]).map(k=>data.value?.types[k]+' '+(entries[k]?.locked?'锁':entries[k]?.remaining??'—')).join(' · ')
}
let timer:number,version=0,disposed=false
function accept(v:View,reset=false){
 data.value=v;error.value=''
 if(reset||!dirty.value){
  teams.value=JSON.parse(JSON.stringify(v.teams));revision.value=v.revision;dirty.value=false
 }
}
async function load(refresh=false){
 if(saving.value)return
 const n=++version
 try{const v=await request<View>('dungeon',refresh&&!preview.value?{action:'refresh'}:undefined);if(n===version)accept(v)}
 catch(e){if(n===version)error.value=message(e)}
}
async function act(action:string,body:Record<string,unknown>={},question=''){
 if(saving.value)return
 saving.value=true;version++
 try{
  if(question)await confirmAction(question,'组队秘境')
  const v=await request<View>('dungeon',{action,revision:revision.value,...body})
  accept(v,action==='save')
  if(action==='add'||action==='remove')revision.value=v.revision
  if(action==='add'){dialog.value=false;form.value={username:'',password:'',name:''};ElMessage.success('秘境账号已保存')}
  if(action==='save')ElMessage.success('队伍和每日计划已保存')
  if(action==='remove')pool.value=pool.value.filter(k=>member(k))
 }catch(e){if(e!=='cancel'&&e!=='close')ElMessage.error(message(e))}
 finally{saving.value=false;if(action==='add'&&!dialog.value)void load(true)}
}
function add(members:string[]=[]){
 teams.value.push({name:'第 '+(teams.value.length+1)+' 队',members,type:'sequence',difficulty:'normal',time:'09:00',enabled:false,autoPotion:false})
 dirty.value=true
}
function group(){
 if(locked.value||data.value?.refreshing)return
 const {groups,rest}=plan.value
 if(!groups.length)return
 for(const ids of groups)add(ids)
 pool.value=rest;tab.value=0;allowOthers.value=false
 if(rest.length)ElMessage.info('已生成 '+groups.length+' 队，剩余 '+rest.length+' 人保留在候选列表')
}
function captain(t:Team,key:string){
 t.members=[key,...t.members.filter(k=>k!==key)];dirty.value=true
}
function pick(id:string,on:boolean){
 pool.value=on?[...pool.value,id]:pool.value.filter(k=>k!==id)
}
function changeType(t:Team){
 t.difficulty=t.type.endsWith('_dungeon')?'abyss':'normal';dirty.value=true
}
function save(){
 if(teams.value.some(t=>t.members.length<2||t.members.length>4||!t.time||t.members.some(k=>!member(k))))
  return ElMessage.warning('每队需要 2～4 名有效成员和每日时间')
 void act('save',{teams:teams.value},teams.value.some(t=>t.enabled)?'保存后，已开启定时的队伍每天按北京时间运行。'+prompt:'')
}
async function poll(initial=false){
 if(disposed)return
 if(initial||!document.hidden)await load(initial)
 if(!disposed)timer=window.setTimeout(poll,2500)
}
onMounted(()=>void poll(true))
onBeforeUnmount(()=>{disposed=true;version++;clearTimeout(timer)})
</script>

<template>
<section class="panel dungeon">
 <div class="head"><h2><Castle/>组队秘境</h2><div class="push"/>
  <el-button :disabled="saving" :loading="data?.refreshing" @click="load(true)"><RefreshCw/>{{data?.refreshing?'查询官网中':'刷新次数'}}</el-button>
  <el-button type="primary" :disabled="locked" @click="dialog=true"><Plus/>录入账号</el-button>
 </div>
 <p v-if="error" class="danger">{{error}}</p>
 <template v-if="data">
 <FreeRoom kind="dungeon" :party="data.party" :members="data.members" :disabled="locked||dirty" :busy="saving" :apply="act" :types="data.types" :difficulties="data.difficulties"/>
  <div class="tabs"><button v-for="(name,i) in ['我的队伍','账号与分组','挑战记录']" :key="name" :class="{chosen:i===tab}" @click="tab=i">
   <component :is="[Castle,Users,History][i]"/>{{name}} <b>{{[teams.length,data.members.length,data.history.length][i]}}</b>
  </button></div>
  <div v-if="latest" class="latest"><span><b>{{latest.team}} · {{latest.rounds}} 轮</b>　{{latest.stage}}<span v-if="latest.leaveWarning" class="danger"> · {{latest.leaveWarning}}</span></span>
   <el-button v-if="data.active&&data.party?.phase!=='waiting'" :disabled="saving||preview" @click="act('stop',{jobId:data.jobId},'确认停止？若已开战，请核对官网结算。')"><Square/>停止</el-button>
   <el-button v-if="data.review" :disabled="saving||preview" type="warning" @click="act('review',{runId:latest.id,confirm:true},'请确认已在官网核对房间、次数和结算，再恢复定时任务。')">已核对</el-button>
  </div>
  <template v-if="tab===0">
   <p class="hint">每队 2～4 人。普通连刷按青铜 → 白银 → 黄金 → 铂金 → 钻石 → 大师 → 传说依次挑战，跳过未解锁或次数耗尽的档位。深渊和史诗深渊需单独选择。</p>
   <div class="toolbar">
    <el-button :disabled="locked" id="addDungeon" @click="add()"><Plus/>新建队伍</el-button>
    <el-button :disabled="locked" @click="tab=1"><Users/>自动分组</el-button>
    <div class="push"/><small v-if="dirty">尚未保存</small>
    <el-button v-if="dirty" :disabled="saving" @click="accept(data,true)">撤销</el-button>
    <el-button type="primary" id="saveDungeon" :disabled="locked||!dirty" @click="save"><Save/>保存队伍</el-button>
   </div>
   <p v-if="!teams.length" class="empty">还没有保存的队伍。新建队伍手动选择成员，或在「账号与分组」批量编队。</p>
   <div class="teams">
    <article v-for="(t,i) in teams" :key="t.id||'new'+i" class="team">
     <div class="toolbar"><el-input v-model="t.name" maxlength="24" :disabled="locked" aria-label="队伍名称" @input="dirty=true"/>
      <b>{{t.members.length}} / 4</b><button class="link danger" :disabled="locked" title="移除队伍，保存后生效" @click="teams.splice(i,1);dirty=true"><Trash2/></button>
     </div>
     <label>游戏房间名
      <el-input v-model="t.roomName" maxlength="20" clearable show-word-limit :disabled="locked" aria-label="游戏房间名"
       :placeholder="t.defaultRoom||'留空默认使用天台秘境-六位编号'" @input="dirty=true"/>
     </label>
     <label>队伍成员
      <el-select class="members" v-model="t.members" multiple filterable :multiple-limit="4" placeholder="选择 2～4 个账号" :disabled="locked" @change="dirty=true">
       <el-option v-for="m in data.members" :key="m.id" :value="m.id" :label="label(m)"/>
      </el-select>
     </label>
     <label><span><Crown/>队长</span>
      <el-select :model-value="t.members[0]" :disabled="locked||!t.members.length" placeholder="先选择成员" @change="(k:string)=>captain(t,k)">
       <el-option v-for="k in t.members" :key="k" :value="k" :label="(member(k)?.name||'账号已移除')+' · '+membership(member(k))"/>
      </el-select>
     </label>
     <small v-if="t.members.length&&!data.refreshing&&member(t.members[0])?.status?.isPremium!==true" class="rule">队长会员资格未确认或非会员，非开放日可能无法建房。</small>
     <div class="pair">
      <label>秘境类型<el-select v-model="t.type" :disabled="locked" @change="changeType(t)">
       <el-option v-for="(v,k) in data.types" :key="k" :value="k" :label="v"/>
      </el-select></label>
      <label>难度<el-select v-model="t.difficulty" :disabled="locked||t.type.endsWith('_dungeon')" @change="dirty=true">
       <el-option v-for="(v,k) in data.difficulties" :key="k" :value="k" :label="v"/>
      </el-select></label>
     </div>
     <p v-if="t.members.some(k=>!member(k)?.ready)" class="danger">有账号未就绪，请检查登录或重新选择。</p>
     <div v-if="t.members.length" class="budget">
      <b>{{budgets[i]?'按全队次数与门票可打 '+budgets[i]?.rounds+' 轮':'全队轮数待确认'}}</b>
      <div v-for="(id,j) in t.members" :key="id" class="balance">
       <strong>{{member(id)?.name}}</strong><span>{{resource(member(id)?.status)}}</span>
       <small>{{left(id,t)}}</small>
       <small v-if="budgets[i]">剩余需 {{budgets[i]?.need[j]}} 体力
        <template v-if="member(id)?.status?.stamina!=null"> · 缺 {{Math.max(0,(budgets[i]?.need[j]??0)-(member(id)?.status?.stamina??0))}}</template>
       </small>
      </div>
     </div>
     <el-checkbox v-model="t.autoPotion" :disabled="locked" class="potion" @change="dirty=true">自动使用体力药水</el-checkbox>
     <small v-if="t.autoPotion" class="rule">仅在下一轮体力不足时用药。优先打完，尽量少剩体力，最多补到 300，不买药。</small>
     <div class="toolbar schedule"><Clock3/>每日<el-switch v-model="t.enabled" aria-label="每日定时" :disabled="locked" @change="dirty=true"/>
      <input type="time" v-model="t.time" :disabled="locked" aria-label="北京时间" @input="dirty=true"/>
      <div class="push"/><el-button plain type="primary" :disabled="locked||dirty||!t.id" @click="act('start',{id:t.id,confirm:true},'立即运行「'+t.name+'」？'+prompt)"><Play/>立即打</el-button>
     </div>
    </article>
   </div>
  </template>
  <template v-else-if="tab===1">
   <p class="hint">每队优先安排一名会员当队长，再按勾选顺序补齐队员。新队伍会追加到「我的队伍」，调整后请保存。已有账号沿用各自的出口，单独录入的账号使用面板用户默认出口。</p>
   <div class="toolbar">
    <el-button :disabled="locked" @click="pool=data.members.filter(m=>m.ready).map(m=>m.id)">全选可用账号</el-button>
    <el-button @click="pool=[];allowOthers=false">清空</el-button>
    <select v-model.number="size" aria-label="每队人数"><option v-for="n in [2,3,4]" :key="n" :value="n">每队 {{n}} 人</option></select>
    <el-button type="primary" :disabled="locked||data.refreshing||!plan.groups.length" @click="group">生成队伍（{{pool.length}}）</el-button>
   </div>
   <div v-if="pool.length" class="budget">
    <b v-if="data.refreshing">正在查询官网会员资格，查询完成后可分组</b>
    <template v-else>
     <b>已选会员 {{plan.eligible}} 人 · 可生成 {{plan.groups.length}} 队 · 剩余 {{plan.rest.length}} 人</b>
     <div v-if="plan.shortage" class="toolbar">
      <span>还缺 {{plan.shortage}} 名会员队长</span>
      <el-checkbox v-model="allowOthers" :disabled="locked">全员开放日允许其他账号补位当队长</el-checkbox>
     </div>
    </template>
   </div>
   <div class="roster"><div v-for="m in data.members" :key="m.id" class="person">
    <el-checkbox :model-value="pool.includes(m.id)" :disabled="locked||!m.ready" @change="(on:unknown)=>pick(m.id,!!on)">{{label(m)}}</el-checkbox>
    <small class="membership" :class="{premium:m.status?.isPremium}"><Crown v-if="m.status?.isPremium"/> {{membership(m)}}</small>
    <button v-if="m.private" class="link danger" :disabled="locked" @click="act('remove',{id:m.id},'确定移除秘境账号「'+m.name+'」？')">移除</button>
    <strong class="resources">{{m.ready?resource(m.status):'账号未就绪'}}</strong>
    <div v-if="m.status?.entries" class="quotas">
     <div v-for="key in kinds" :key="key" :class="{ticket:key.endsWith('_dungeon')}">
      <span>{{data.types[key]}}</span><b>{{count(m.status.entries[key])}}</b>
      <small v-if="m.status.entries[key]?.tickets!=null">{{m.status.entries[key]?.tickets}} 票{{m.status.entries[key]?.ticketCost?' · 每轮 '+m.status.entries[key]?.ticketCost+' 票':''}}</small>
     </div>
    </div>
    <small v-if="m.status">官网查询 {{fmt(m.status.at)}}</small>
   </div></div>
  </template>
  <template v-else>
   <p class="hint">保留最近 30 次任务，每次展示最近 20 轮个人掉落。剩余次数以最后一次官网查询为准。</p>
   <p v-if="!data.history.length" class="empty">暂无挑战记录</p>
   <details v-for="(r,i) in data.history" :key="r.id" :open="i===0">
    <summary>{{summary(r)}} · {{r.rounds}} 轮 · {{r.scheduled?'定时':'手动'}}　{{fmt(r.at)}}</summary>
    <p v-if="r.roomName">房间 {{r.roomName}} <small v-if="r.roomId">· {{r.roomId}}</small></p>
    <p :class="{danger:r.state==='review'||r.state==='stopped'}">{{r.stage}}</p>
    <p v-if="r.roomCheck" class="hint">{{r.roomCheck}}</p>
    <p v-if="r.leaveWarning" class="danger">{{r.leaveWarning}}</p>
    <div class="toolbar"><b v-if="r.current">{{data.types[r.current]}}</b><span v-for="m in r.players" :key="m.name">{{m.name}}　剩 {{m.remaining}} 次 {{m.tickets==null?'':' · '+m.tickets+' 票'}}{{m.used?' · 已用药 '+m.used+' 瓶':''}}</span></div>
    <div v-for="v in r.results" :key="v.round" class="round">
     <b>第 {{v.round}} 轮 · {{data.types[v.type||r.type]}} · {{fmt(v.at)}} {{v.floors==null?'':' · '+v.floors+' 层'}} {{v.died?' · 未通关':''}}</b>
     <p v-for="(reward,j) in v.rewards" :key="j">{{reward.name}}　{{reward.items.join('、')||(reward.reported?'无掉落':'官网未返回明细')}}</p>
    </div>
   </details>
  </template>
 </template>
 <el-dialog v-model="dialog" title="录入秘境账号" width="min(420px,92vw)" @closed="form={username:'',password:'',name:''}">
  <label>游戏账号<el-input v-model="form.username" autocomplete="off"/></label>
  <label>密码<el-input v-model="form.password" type="password" autocomplete="new-password" show-password/></label>
  <label>备注名称<el-input v-model="form.name" placeholder="可选"/></label>
  <p class="hint">仅保存到你的秘境名单，供后台登录和每日任务使用。</p>
  <template #footer><el-button @click="dialog=false">取消</el-button><el-button type="primary" :disabled="locked" @click="act('add',form)">验证并保存</el-button></template>
 </el-dialog>
</section>
</template>
<style scoped>
.dungeon{min-width:0}.tabs,.toolbar,.person,.latest{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.tabs{border-bottom:1px solid var(--line);margin:16px 0 20px}.tabs button{padding:12px 10px;border-bottom:2px solid transparent;color:var(--soft);font-weight:600}
.tabs .chosen{color:var(--brand);border-color:currentColor}.tabs b{font-size:12px}.dungeon svg{width:16px;height:16px;vertical-align:middle}.tabs svg,label svg{margin-right:6px}
.latest{justify-content:space-between;background:var(--light);color:var(--brand);border-radius:12px;padding:12px 16px}.push{flex:1}.toolbar :deep(.el-button){margin-left:0}
.teams,.roster{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,350px),1fr));gap:16px;margin-top:18px}
.team,.person,details{border:1px solid var(--line);border-radius:16px;padding:18px;min-width:0}.team{max-width:640px}.team .el-input{flex:1}
label{display:grid;gap:7px;color:var(--soft);margin-top:15px;font-size:13px}.pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.schedule,.round{border-top:1px solid var(--line);padding-top:14px;margin-top:16px}
input,select{color:var(--ink);background:var(--el-bg-color);border:1px solid var(--line);border-radius:8px;padding:7px;font:inherit}
.person{padding:10px 15px;justify-content:space-between}.person .el-checkbox{max-width:100%}.person :deep(.el-checkbox__label){overflow:hidden;text-overflow:ellipsis}
.person .membership.premium{color:var(--brand);background:var(--light);padding:3px 8px;border-radius:8px;font-weight:600}
.budget,.quotas{background:var(--light);padding:12px;border-radius:12px;font-size:13px}.budget{margin-top:14px}.budget>b,.resources{color:var(--brand)}
.balance{margin-top:9px;border-top:1px solid var(--line);padding-top:8px;overflow-wrap:anywhere}.balance strong{margin-right:8px}
.balance small,.rule,.quotas small{display:block;line-height:1.6}.potion{margin-top:10px}.resources,.quotas{width:100%;overflow-wrap:anywhere}.resources{font-size:14px}
.quotas{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 14px}.quotas>div{display:flex;justify-content:space-between;flex-wrap:wrap;gap:3px}.quotas .ticket{grid-column:1/-1;border-top:1px solid var(--line);padding-top:6px}.dungeon small{color:var(--soft);font-size:12px}
details{margin-top:12px;overflow-wrap:anywhere}summary{cursor:pointer;font-weight:600}.round{color:var(--soft)}
@media(max-width:620px){.tabs{gap:0;justify-content:space-between}.tabs button{padding:10px 1px;font-size:12px}.tabs svg{display:none}.team{padding:12px}.schedule{gap:6px}.head{flex-wrap:wrap}}
</style>
