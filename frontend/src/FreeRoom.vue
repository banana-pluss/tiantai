<script lang="ts">
type Side='light'|'dark'
type Player={id:string;name:string;host:boolean;managed:boolean;ready:boolean;team?:Side;captain:boolean}
export type Party={id:string;name:string;roomId?:string;capacity:number;revision:string;players:Player[];
 difficulty:string;useAntuen?:boolean;autoPotion:boolean;bid:boolean;phase:'joining'|'waiting'|'starting'|'running'}
</script>
<script setup lang="ts">
import {computed,ref,watch,nextTick} from 'vue'
import {ElMessage} from 'element-plus'
import {Users,ChevronDown,ChevronUp,Crown,Play} from 'lucide-vue-next'
import {confirmAction} from './core'

const props=defineProps<{
 kind:'dungeon'|'luke'|'furnace';party?:Party;busy:boolean;disabled:boolean
 members:{id:string;name?:string;displayName?:string;username:string;ready?:boolean}[]
 types?:Record<string,string>;difficulties?:Record<string,string>;createdRoom?:{id:string;password:string}
 apply:(action:string,body:Record<string,unknown>)=>Promise<unknown>
}>()
const expanded=ref(false),ids=ref<string[]>([]),autoPotion=ref(false),bid=ref(false)
const luke=props.kind==='luke',dungeon=props.kind==='dungeon'
const max=dungeon?4:3
const roomName=ref(dungeon?'天台秘境':'天台熔炉')
const password=ref(''),createdId=ref(''),type=ref('sequence'),difficulty=ref(dungeon?'normal':'hard')
const teams=ref<Record<string,Side>>({})
const selected=computed(()=>ids.value.map(id=>props.members.find(m=>m.id===id)))
const label=(m:typeof props.members[number])=>m.displayName||m.name||m.username
const formReady=computed(()=>ids.value.length>=1&&selected.value.every(m=>m&&m.ready!==false)
 &&roomName.value.trim()&&password.value.trim()&&password.value===password.value.trim())
const side=(p:Player,i:number)=>teams.value[p.id]??p.team??(i%2?'dark':'light')
const hint=computed(()=>{
 const p=props.party
 if(!p||p.phase!=='waiting')return ''
 if(p.players.length<(props.kind==='furnace'?3:2))return props.kind==='furnace'?'熔炉需满 3 人':'请等待其他玩家加入'
 if(p.players.some(m=>!m.managed&&!m.ready))return '等待官网玩家准备'
 if(luke&&p.players.length>8)return '房间最多 8 人，请先调整人数'
 return ''
})
const phaseNames={joining:'正在建房',waiting:'等待开战',starting:'核对队伍中',running:'自动挑战中'}
watch(ids,()=>{bid.value=false},{deep:true})
watch(()=>props.party?.id,(id,old)=>{
 teams.value={}
 if(old&&old!==id){expanded.value=false;password.value='';createdId.value='';bid.value=false}
})
watch(()=>props.party?.phase,phase=>{if(phase==='running')password.value=''})
function toggle(){
 expanded.value=!expanded.value
 if(expanded.value&&!password.value){
  password.value=crypto.getRandomValues(new Uint32Array(1))[0]!.toString(16).padStart(8,'0')
 }
}
async function create(){
 if(!formReady.value||props.disabled)return
 await props.apply('open-room',{roomName:roomName.value.trim(),password:password.value,ids:[...ids.value],
  type:type.value,difficulty:difficulty.value,autoPotion:autoPotion.value,bid:bid.value&&ids.value.length>1})
 await nextTick()
 if(props.party)createdId.value=props.party.id
}
function roomPassword(p:Party){
 if(luke)return props.createdRoom?.id===p.id?props.createdRoom.password:''
 return createdId.value===p.id?password.value:''
}
async function copyRoom(p:Party){
 const secret=roomPassword(p)
 if(!secret)return
 try{
  await navigator.clipboard.writeText('房间 '+p.name+'　密码 '+secret)
  ElMessage.success('已复制房名和密码，请只发给队友')
 }catch{ElMessage.warning('浏览器未允许复制，请手动分享房名和密码')}
}
async function begin(p:Party){
 const body={partyId:p.id,rosterVersion:p.revision,confirm:true,
  teams:Object.fromEntries(p.players.map((m,i)=>[m.id,side(m,i)]))}
 const note=dungeon?'将自动连刷，消耗体力和所需门票。'+(p.autoPotion?'托管账号可自动用药。':'')
  :luke?(p.useAntuen===false?'通关不使用安图恩次数。':'通关将使用安图恩次数。'):p.bid?'第二个托管账号每件最多出价 1 经验。':'仅记录拍卖，不自动出价。'
 try{await confirmAction('确认以当前 '+p.players.length+' 人名单开战？'+note,'开始攻打')}
 catch{return}
 await props.apply('begin-room',body)
}
</script>

<template>
 <div class="free-room">
  <div class="fr-line"><strong><Users/>自由组队</strong>
   <template v-if="party">
    <span>{{party.name}} · {{party.players.length}} / {{party.capacity}} 人</span>
    <span class="fr-state">{{phaseNames[party.phase]}}</span>
   </template>
   <template v-else-if="!luke">
    <span>托管账号建房，邀请官网玩家加入后手动开始</span>
    <el-button class="fr-end" :disabled="disabled&&!expanded" @click="toggle">
     {{expanded?'收起':'创建组队房间'}}<component :is="expanded?ChevronUp:ChevronDown"/>
    </el-button>
   </template>
  </div>
  <template v-if="party||expanded">
   <div v-if="party" class="fr-line">
    <strong>{{difficulties?.[party.difficulty]||(party.difficulty==='easy'?'简单':'困难')}}</strong>
    <span v-if="dungeon">{{party.autoPotion?'自动补药':'不自动补药'}}</span>
    <span v-if="kind==='furnace'">{{party.bid?'第二个托管账号自动出价':'仅记录拍卖'}}</span>
    <span v-if="party.roomId">房间 ID　{{party.roomId}}</span>
    <span v-if="party.phase==='waiting'">请将房名和密码发给队友，等待上限 30 分钟</span>
    <el-button v-if="party.phase==='waiting'&&roomPassword(party)" @click="copyRoom(party)">复制房名和密码</el-button>
   </div>
   <div v-else class="fr-grid">
    <label>房间名称<el-input v-model="roomName" maxlength="20" :disabled="disabled"/></label>
    <label>房间密码 · 请提前记下<el-input v-model="password" maxlength="20" show-password type="password" autocomplete="new-password" :disabled="disabled"/></label>
    <label class="fr-full">托管账号 · 第一个为房主兼队长
     <el-select v-model="ids" multiple filterable :multiple-limit="max" :disabled="disabled" placeholder="按顺序选择，给官网玩家留出空位">
      <el-option v-for="m in members" :key="m.id" :value="m.id" :label="label(m)" :disabled="m.ready===false"/>
     </el-select>
    </label>
    <label v-if="dungeon">秘境类型
     <el-select v-model="type" :disabled="disabled" @change="difficulty=type.endsWith('_dungeon')?'abyss':'normal'">
      <el-option v-for="(v,k) in types" :key="k" :value="k" :label="v"/>
     </el-select>
    </label>
    <label v-if="dungeon">难度
     <el-select v-model="difficulty" :disabled="disabled||type.endsWith('_dungeon')">
      <el-option v-for="(v,k) in (difficulties||{easy:'简单',hard:'困难'})" :key="k" :value="k" :label="v"/>
     </el-select>
    </label>
    <el-checkbox v-if="dungeon" v-model="autoPotion" :disabled="disabled">托管账号自动使用体力药水</el-checkbox>
    <el-checkbox v-if="kind==='furnace'" v-model="bid" class="fr-full" :disabled="disabled||ids.length<2">第二个托管账号每件最多出价 1 经验</el-checkbox>
   </div>
   <div class="fr-note">
    <template v-if="dungeon">2–4 人同房连刷。官网玩家请自行补充体力和门票，每轮如需准备请在官网点击。</template>
    <template v-else-if="luke">房间最多 8 人（含房主和官网队友）。通关{{party?.useAntuen===false?'不使用':'使用'}}安图恩次数。开战前可为其他成员分队。</template>
    <template v-else>困难挑战 · 3 人同队。官网玩家请在开战后开启跟随，结算时自行竞拍。</template>
   </div>
   <div v-if="party" class="fr-players">
    <div v-for="(m,i) in party.players" :key="m.id" class="fr-player">
     <strong><Crown v-if="m.host||m.captain"/>{{m.name}}</strong>
     <span>{{m.host?'房主 · ':''}}{{m.managed?'天台托管':'官网玩家'}}</span>
     <span v-if="party.phase==='waiting'" :class="{'fr-ok':m.ready}">{{m.ready?'已就绪':m.managed?'开战时自动准备':'未准备'}}</span>
     <template v-if="luke">
      <el-select v-if="!m.captain&&party.phase==='waiting'" :model-value="side(m,i)" @change="(v:Side)=>teams[m.id]=v">
       <el-option value="light" label="光队"/><el-option value="dark" label="暗队"/>
      </el-select>
      <span v-else>{{side(m,i)==='light'?'光队':'暗队'}}{{m.captain?'长':''}}</span>
     </template>
    </div>
   </div>
   <div v-if="!party" class="fr-line">
    <span>已选 {{ids.length}} 人 · 预留 {{max-ids.length}} 个空位</span>
    <el-button type="primary" class="fr-end" :disabled="disabled||!formReady" @click="create">建房并等待</el-button>
   </div>
   <div v-else-if="party.phase==='waiting'" class="fr-line">
    <span>{{hint||'名单已就绪，等待你开始'}}</span>
    <el-button class="fr-end" :disabled="busy" @click="apply('cancel-room',{partyId:party.id})">取消组队</el-button>
    <el-button type="primary" :disabled="busy||!!hint" @click="begin(party)"><Play/>开始攻打</el-button>
   </div>
  </template>
 </div>
</template>

<style scoped>
.free-room{display:grid;gap:14px;margin:12px 0;min-width:0;padding:16px;border:1px solid var(--el-border-color-light);border-radius:16px;background:var(--el-fill-color-blank);color:var(--el-text-color-secondary);font-size:14px;overflow-wrap:anywhere}
.fr-line,.free-room strong{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.free-room strong{font-size:16px;color:var(--el-text-color-primary)}
.free-room svg{width:18px;height:18px;color:var(--el-color-primary)}
.fr-end,.fr-state{margin-left:auto}.fr-state{color:var(--el-color-primary);font-weight:600}
.fr-grid,.fr-players{display:grid;gap:14px;grid-template-columns:repeat(2,minmax(0,1fr))}
.fr-grid label:not(.el-checkbox){display:grid;gap:6px}.fr-full{grid-column:1/-1}
.fr-full :deep(.el-checkbox__label){white-space:normal}
.fr-players{grid-template-columns:repeat(auto-fit,minmax(min(195px,100%),1fr))}
.fr-player{display:grid;gap:6px;align-content:start;background:var(--el-fill-color-light);padding:14px;border-radius:12px}
.fr-ok{color:var(--el-color-success)}.fr-note{line-height:1.7}
@media(max-width:700px){.fr-grid{grid-template-columns:minmax(0,1fr)}.fr-line>span{flex-basis:100%}.fr-end{margin-left:0}}
</style>
