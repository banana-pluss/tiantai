<script lang="ts">
type Side='light'|'dark'
type Player={id:string;name:string;host:boolean;managed:boolean;ready:boolean;team?:Side;captain:boolean}
export type LukeParty={id:string;name:string;roomId?:string;capacity:number;revision:string;players:Player[];
 difficulty:string;useAntuen:boolean;phase:'joining'|'waiting'|'starting'|'running'}
type RoomRun={id:string;roomName:string;roomId:string;phase:string;message:string;useAntuen:boolean;difficulty?:string;
 members:{id:string;name:string;team:string;captain:boolean}[]}
</script>
<script setup lang="ts">
import {computed,ref} from 'vue'
import {ElMessage} from 'element-plus'
import {Sun,Moon,Crown,Copy,Users,Play,Clock3,LogOut,Pause,CheckCircle2,Swords,ShieldCheck} from 'lucide-vue-next'
import {confirmAction} from './core'

const props=defineProps<{
 run:RoomRun;party?:LukeParty;busy:boolean;leaving:boolean;canLeave:boolean;canResume:boolean
 createdRoom?:{id:string;password:string}
 apply:(action:string,body:Record<string,unknown>)=>Promise<unknown>
}>()
defineEmits<{pause:[]}>()
const sides=[{id:'light',label:'光队',icon:Sun},{id:'dark',label:'暗队',icon:Moon}] as const
const teams=ref<Record<string,Side>>({})
const waiting=computed(()=>props.party?.phase==='waiting')
const paused=computed(()=>props.run.phase==='paused')
const exiting=computed(()=>props.leaving||props.run.phase==='leaving')
const secret=computed(()=>props.party&&props.createdRoom?.id===props.party.id?props.createdRoom.password:'')
const players=computed<Player[]>(()=>props.party?.players??props.run.members.map(m=>({
 ...m,team:m.team==='light'?'light':'dark',managed:!m.id.startsWith('guest:'),host:m.captain&&m.team==='light',ready:true
})))
const rows=computed(()=>players.value.map((p,i)=>({
 ...p,side:(waiting.value?teams.value[p.id]:undefined)??p.team??(i%2?'dark':'light')
})))
const groups=computed(()=>sides.map(s=>({...s,members:rows.value.filter(m=>m.side===s.id).sort((a,b)=>Number(b.captain)-Number(a.captain))})))
const unready=computed(()=>rows.value.filter(p=>!p.managed&&!p.ready))
const hint=computed(()=>{
 if(rows.value.length>8)return '房间最多 8 人，请调整人数'
 if(rows.value.length<2)return '请等待队友加入'
 if(unready.value.length)return '等待 '+unready.value.map(p=>p.name).join('、')+' 准备'
 return ''
})
const status=computed(()=>{
 if(exiting.value)return '正在退房'
 if(paused.value)return '已暂停'
 if(props.run.phase==='running')return '攻坚中'
 if(waiting.value)return '等待开战'
 return props.party?.phase==='joining'?'正在建房':'准备开战'
})
async function copyRoom(){
 if(!secret.value)return
 try{
  await navigator.clipboard.writeText('房间 '+props.run.roomName+'　密码 '+secret.value)
  ElMessage.success('已复制房名和密码，请只发给队友')
 }catch{ElMessage.warning('浏览器未允许复制，请手动分享房名和密码')}
}
async function begin(){
 const party=props.party
 if(!party||!waiting.value||hint.value||props.busy)return
 const body={partyId:party.id,rosterVersion:party.revision,confirm:true,
  teams:Object.fromEntries(rows.value.map(m=>[m.id,m.side]))}
 const note=props.run.useAntuen?'通关将使用安图恩次数。':'通关不使用安图恩次数。'
 try{await confirmAction('确认以当前 '+rows.value.length+' 人名单开战？'+note,'开始攻打')}
 catch{return}
 await props.apply('begin-room',body)
}
</script>

<template>
 <section class="lobby" aria-label="攻坚房间">
  <div class="room-top">
   <div class="room-heading">
    <div class="emblem"><Swords/></div>
    <div class="room-identity">
     <div class="room-title"><h3>{{run.roomName}}</h3><span class="room-status" :class="{paused,live:run.phase==='running'}" role="status">{{status}}</span></div>
     <small v-if="run.roomId" class="room-id">房间 ID　{{run.roomId}}</small>
    </div>
   </div>
   <el-button v-if="waiting&&secret" type="primary" plain @click="copyRoom"><Copy/>复制房名和密码</el-button>
  </div>
  <div class="room-facts">
   <span class="occupancy"><Users/>{{rows.length}} / 8 人 <span class="seats" aria-hidden="true"><i v-for="n in 8" :key="n" :class="{filled:n<=rows.length}"/></span></span>
   <span><Swords/>{{run.difficulty==='easy'?'简单':'困难'}}</span>
   <span class="bonus"><ShieldCheck/>通关{{run.useAntuen?'使用':'不使用'}}安图恩次数</span>
   <span v-if="waiting"><Clock3/>最多等待 30 分钟</span>
  </div>
  <div class="room-groups">
   <section v-for="g in groups" :key="g.id" class="room-squad" :class="g.id">
    <div class="team-title"><component :is="g.icon"/>{{g.label}}<span>{{g.members.length}} 人</span></div>
    <div v-if="!g.members.length" class="room-empty">正在同步队员…</div>
    <div v-for="m in g.members" :key="m.id" class="room-person">
     <div class="room-portrait" aria-hidden="true">{{Array.from(m.name)[0]}}<Crown v-if="m.captain"/></div>
     <div class="room-name"><b>{{m.name}}</b><small>{{m.host?'房主 · ':''}}{{m.managed?'天台托管':'官网玩家'}}</small></div>
     <span v-if="waiting" class="readiness" :class="m.ready?'ready':m.managed?'auto':'pending'">
      <component :is="m.ready?CheckCircle2:Clock3"/>{{m.ready?'已就绪':m.managed?'开战自动准备':'未准备'}}
     </span>
     <el-select v-if="!m.captain&&waiting" :model-value="m.side" :disabled="busy" :aria-label="m.name+'的分队'" @change="(v:Side)=>teams[m.id]=v">
      <el-option value="light" label="光队"/><el-option value="dark" label="暗队"/>
     </el-select>
     <span v-else-if="m.captain" class="room-role">{{g.label}}长</span>
    </div>
   </section>
  </div>
  <div class="room-bottom">
   <template v-if="party&&waiting">
    <div class="room-notice" :class="{attention:hint}" aria-live="polite">
     <component :is="hint?Clock3:CheckCircle2"/>{{hint||'队伍已就绪，可以开始攻打'}}<small v-if="rows.length<8">还可加入 {{8-rows.length}} 人</small>
    </div>
    <div class="room-actions">
     <el-button :disabled="busy" @click="apply('cancel-room',{partyId:party.id})">取消组队</el-button>
     <el-button type="primary" :disabled="busy||!!hint" @click="begin"><Play/>开始攻打</el-button>
    </div>
   </template>
   <template v-else>
    <div class="room-notice" aria-live="polite">{{exiting?'正在等待官网确认退房…':run.message}}</div>
    <div class="room-actions">
     <el-button v-if="run.phase==='running'" :disabled="busy" @click="$emit('pause')"><Pause/>暂停路线</el-button>
     <el-button v-else-if="paused&&canResume" type="primary" :disabled="busy" @click="apply('resume',{runId:run.id})"><Play/>继续攻坚</el-button>
     <el-button v-if="canLeave||exiting" type="danger" plain :loading="exiting" :disabled="busy||exiting" @click="apply('leave-room',{runId:run.id})"><LogOut v-if="!exiting"/>退出房间</el-button>
    </div>
   </template>
  </div>
 </section>
</template>

<style scoped>
.lobby{--border:var(--el-border-color-light);--text:var(--el-text-color-primary);--sub:var(--el-text-color-regular);--accent:var(--el-color-primary);--paper:var(--el-fill-color-blank);display:grid;grid-template-columns:minmax(0,1fr);container-type:inline-size;gap:16px;padding:20px;border:1px solid var(--border);border-radius:18px;background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 4%,var(--paper)),var(--paper) 48%);font-size:14px;line-height:1.5;color:var(--text);overflow-wrap:anywhere}
.lobby svg{width:17px;height:17px;flex:none}
.lobby small{font-size:12px;color:var(--sub)}
.room-top,.room-heading,.room-title,.room-facts,.room-facts>span,.team-title,.room-person,.readiness,.room-bottom,.room-notice,.room-actions{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.room-top,.room-bottom{justify-content:space-between;gap:14px}
.room-heading{flex-wrap:nowrap;gap:14px;min-width:0}
.room-identity{min-width:0}
.emblem{display:grid;place-items:center;flex:none;width:46px;height:46px;border-radius:14px;color:white;background:linear-gradient(145deg,var(--el-color-primary-light-3),var(--el-color-primary-dark-2));box-shadow:0 4px 10px color-mix(in srgb,var(--accent) 18%,transparent)}
.emblem svg{width:25px;height:25px}
.room-title h3{font-size:19px;font-weight:650;margin:0}
.room-id{font-variant-numeric:tabular-nums}
.room-status,.room-role{display:inline-flex;align-items:center;gap:6px;background:var(--el-color-primary-light-9);color:var(--accent);border-radius:30px;padding:3px 10px;font-weight:600;font-size:12px}
.room-status::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}
.room-status.live,.ready{color:var(--el-color-success-dark-2);background:var(--el-color-success-light-9)}
.room-status.paused,.pending{color:var(--el-color-warning-dark-2);background:var(--el-color-warning-light-9)}
.room-facts{gap:10px 24px;font-size:13px;color:var(--sub)}
.room-facts>span{gap:6px}.room-facts svg{color:var(--accent);width:15px}
.occupancy{color:var(--text);font-weight:600;font-variant-numeric:tabular-nums}
.seats{display:flex;gap:3px;margin-left:4px}
.seats i{width:10px;height:7px;border-radius:2px;background:var(--el-border-color)}
.seats i.filled{background:var(--accent)}
.room-groups{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.room-squad{--tone:var(--accent);--wash:var(--el-color-primary-light-9);border:1px solid color-mix(in srgb,var(--tone) 17%,var(--paper));border-radius:14px;background:linear-gradient(var(--wash),var(--paper) 140px);padding:0 12px 6px;min-width:0}
.room-squad.light{--tone:var(--el-color-warning-dark-2);--wash:var(--el-color-warning-light-9)}
.team-title{color:var(--tone);gap:7px;font-size:16px;font-weight:650;padding:13px 4px}
.team-title svg{width:19px;height:19px}
.team-title span{margin-left:auto;font-size:13px;font-weight:500}
.room-person,.room-empty{padding:12px;background:var(--paper);border:1px solid var(--border);border-radius:11px;margin-bottom:7px}
.room-portrait{position:relative;border-radius:11px;width:36px;height:36px;display:grid;place-items:center;font-size:16px;background:var(--wash);color:var(--tone);font-weight:600}
.room-portrait svg{position:absolute;right:-3px;top:-7px;width:16px;height:16px;transform:rotate(14deg);fill:var(--wash);stroke:var(--tone);stroke-width:2.4}
.room-name{display:grid;flex:1 1 82px;gap:2px}
.room-name b{font-size:15px}.room-role{background:var(--wash);color:var(--tone);border-radius:7px}
.room-person .el-select{width:88px}
.readiness{gap:4px;font-size:12px;border-radius:6px;padding:4px 7px}
.readiness svg{width:14px;height:14px}
.auto{color:var(--sub);background:var(--el-fill-color-light)}
.room-bottom{padding-top:15px;border-top:1px solid var(--border)}
.room-notice{flex:1 1 240px;color:var(--sub);gap:7px}
.room-notice.attention{color:var(--el-color-warning-dark-2)}
.room-notice small{margin-left:5px}
.room-actions .el-button+.el-button{margin:0}
.lobby .el-button svg{margin-right:6px}
@container(max-width:810px){.room-groups{grid-template-columns:minmax(0,1fr);gap:10px}}
@container(max-width:520px){
 .room-top,.room-bottom{align-items:stretch;flex-direction:column;gap:10px}
 .room-facts{gap:8px 16px}.room-heading{gap:9px}.room-title{gap:5px}.room-title h3{font-size:17px}
 .room-person{display:grid;grid-template-columns:34px minmax(0,1fr) auto;gap:6px 9px;padding:10px}
 .room-portrait{width:32px;height:32px}
 .readiness{grid-column:2;justify-self:start}
 .room-role,.room-person .el-select{grid-row:1;grid-column:3;justify-self:end}
 .room-notice{flex:auto}.room-actions .el-button{flex:1;margin:0}
 .room-squad{padding:0 6px}.team-title{padding:10px 5px}
}
@media(max-width:640px){.lobby{padding:12px;gap:12px}}
</style>
