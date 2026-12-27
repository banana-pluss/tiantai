<script setup lang="ts">
import {computed} from 'vue'
import {Bell,CalendarCheck,Cat,ChevronRight,Flag,Globe2,LogIn,MoreHorizontal,ScrollText,Sprout,Swords,Trash2} from 'lucide-vue-next'
import {fmt,go,me,mode,preview,theme,type Account} from './core'
import {signState} from './overviewActivity'
import Mascot from './Mascot.vue'

const props=defineProps<{account:Account;index:number;compact?:boolean}>()
defineEmits<{renew:[];remove:[]}>()
const colors=['violet','mint','gold','blue','pink']
const identity=computed(()=>{
 const a=props.account
 return [a.id,a.username!==a.id&&a.username,me.value?.managesAll&&(a.ownerName||'未分配')].filter(Boolean).join(' · ')
})
type Feature={id:'farm'|'territory'|'signin'|'boss';label:string;icon:typeof Sprout;tone:string;
 state?:string|null;info?:string;tip?:string;alert?:boolean}
const features=computed<Feature[]>(()=>{
 const a=props.account,s=a.signin,b=a.boss
 const sign=signState(a)
 const territory=a.territoryMode&&{auto:'自动',watch:'仅巡检',paused:'暂停'}[a.territoryMode]
 const contribution=b?.contribution==null?'未查询':'贡献 '+b.contribution+(b.limit==null?'':' / '+b.limit)
 const bossState=!b?'未知':b.checking?'核对中':b.needsReview?'待核对':b.busy?'处理中':
   !b.ready?'未就绪':b.limit!=null&&b.contribution!=null&&b.contribution>=b.limit?'已满':
   !b.enabled?'手动':b.resting?'休战':'自动'
 return [
  {id:'farm',label:'农场',icon:Sprout,tone:'mint',state:a.farmEnabled?'开启':'暂停',
   info:'收获 '+(a.farmStats.harvests||0)+' · 补种 '+(a.farmStats.plants||0)},
  {id:'territory',label:'抢地盘',icon:Flag,tone:a.territoryHeld?'mint':'blue',state:a.territoryHeld?'已占领':territory,
   info:a.territoryHeld||'报名 '+(a.territoryStats.registers||0)+' · 攻打 '+(a.territoryStats.attacks||0),tip:a.territoryHeld||a.territorySummary},
  {id:'signin',label:'活动签到',icon:CalendarCheck,tone:'gold',state:s?(s.enabled?'自动':'手动'):'',
   info:sign==='查看详情'?s?.message:[sign,s?.progress].filter(Boolean).join(' · '),tip:s?.message},
  {id:'boss',label:'帮派 Boss',icon:Swords,tone:'violet',state:bossState,alert:b?.needsReview,
   info:contribution,tip:b?'挑战书可用次数 '+(b.books??'未查询')+' · 背包 '+(b.inventoryBooks??'未查询'):''}
 ]
})
</script>

<template>
<article class="panel account-card" :class="{compact}" :data-account="account.id" :aria-label="account.name">
 <div class="identity">
  <i :class="colors[index%colors.length]"><Cat v-if="theme==='classic'"/><Mascot v-else :index="index" :pixel="theme==='pixel'"/></i>
  <div class="account-name"><b :title="account.name">{{account.name}}</b><small :title="identity">{{identity}}</small></div>
  <el-popover placement="top" width="250">
   <template #reference><button class="status" :class="account.mode">{{mode(account.mode)}}</button></template>
   <div class="stack">{{account.modeText?.replace(/^：/,'')||mode(account.mode)}}<small class="danger" v-if="account.issues?.length">{{account.issues.join(' · ')}}</small><small>登录到期 {{fmt(account.tokenExpiresAt)}}</small><small>{{account.territorySummary}}</small></div>
  </el-popover>
  <el-popover trigger="click" width="160" placement="bottom-end">
   <template #reference><button class="icon-btn" title="更多操作" aria-label="更多操作"><MoreHorizontal/></button></template>
   <div class="pop">
    <button :disabled="preview" @click="$emit('renew')"><LogIn/>账号续登</button>
    <button class="danger" :disabled="preview" @click="$emit('remove')"><Trash2/>移除账号</button>
   </div>
  </el-popover>
 </div>
 <button v-if="!compact" class="exit-label" :title="account.exitSummary" @click="go('network',account.id)"><Globe2/>{{account.localExit?.label||('跟随默认 · '+(account.exitSummary||'未连接'))}}</button>
 <div class="feature-list">
  <button v-for="f in features" :key="f.id" :data-feature="f.id" :title="f.tip||f.info" @click="go(f.id,account.id)">
   <i :class="f.tone"><component :is="f.icon"/></i>
   <b>{{f.label}}</b><span :class="{alert:f.alert}">{{f.state}}</span>
   <span class="info">{{f.info}}</span>
  </button>
 </div>
 <div class="shortcuts">
  <button :class="{enabled:account.notifyEnabled}" :title="account.notifyEnabled?'钉钉通知已开启':'钉钉通知'" @click="go('notify',account.id)"><Bell/>通知</button>
  <button :title="account.exitSummary||'网络出口'" @click="go('network',account.id)"><Globe2/>网络</button>
  <button :class="{danger:account.issues?.length}" :title="account.issues?.join(' · ')||'任务与日志'" @click="go('logs',account.id)"><ScrollText/>日志</button>
  <button class="link" title="管理账号" :data-manage="account.id" @click="go('farm',account.id)">管理<ChevronRight/></button>
 </div>
</article>
</template>

<style scoped>
.account-card{padding:18px 19px 11px;font-variant-numeric:tabular-nums;display:flex;flex-direction:column}
.exit-label{color:var(--brand);font-size:12px;white-space:nowrap;text-align:left;overflow:hidden;text-overflow:ellipsis;margin-top:9px}
.exit-label svg{width:14px;height:14px;vertical-align:middle;margin-right:5px}
.account-card .shortcuts{margin-top:auto}
.account-card:hover{box-shadow:0 5px 20px #34366d0c}
.identity{gap:9px}
.identity i{width:42px;height:42px;border-radius:13px}
.account-name{flex:1;min-width:0}
.account-name b,.account-name small,.info{max-width:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.account-name b{font-size:16px}
.account-name small{font-size:12px;color:var(--soft)}
.identity .icon-btn{width:26px;margin-right:-5px}
.feature-list{display:grid;gap:1px;margin:13px -6px 10px}
.feature-list button,.shortcuts button{display:flex;align-items:center;border-radius:9px}
.feature-list button{min-width:0;gap:8px;padding:6px;font-size:13px}
.feature-list i{display:grid;place-items:center;width:26px;height:26px;border-radius:8px;flex:none}
.feature-list svg,.shortcuts svg{width:15px;height:15px}
.feature-list b{font-weight:550;white-space:nowrap}
.feature-list span{color:var(--soft);font-size:12px;white-space:nowrap}
.feature-list .alert{color:var(--el-color-danger);font-weight:bold}
.feature-list .info{margin-left:auto;font-size:13px;color:var(--ink)}
.feature-list button:hover,.shortcuts button:hover{background:var(--light);color:var(--brand)}
.shortcuts{display:flex;align-items:center;justify-content:space-between;border-top:1px solid var(--line);padding-top:7px;gap:4px}
.shortcuts button{padding:7px 4px;font-size:13px;gap:4px}
.shortcuts button:not(.link){color:var(--soft)}
.shortcuts .enabled svg,.shortcuts button:hover:not(.link){color:var(--brand)}
@media(max-width:370px){
 .feature-list button,.identity{gap:5px}
 .feature-list .info,.shortcuts button{font-size:12px}
}
.account-card.compact{display:grid;padding:12px 15px;gap:9px}
.compact .identity i{width:34px;height:34px;border-radius:11px}
.compact .account-name b{font-size:14px}
.compact .feature-list{grid-template-columns:repeat(4,minmax(0,1fr));margin:0;gap:4px}
.compact .feature-list button{display:grid;text-align:left;gap:3px;padding:6px;grid-template-columns:auto 1fr}
.compact .feature-list i{background:none;width:17px;height:17px}
.compact .feature-list span{grid-column:1/-1;font-size:12px;min-width:0;overflow:hidden;text-overflow:ellipsis}
.compact .feature-list .info{margin:0}
.compact .shortcuts{padding-top:4px}
@container(min-width:870px){
 .account-card.compact{grid-template-columns:minmax(230px,1fr) minmax(390px,2fr) auto;align-items:center;gap:16px}
 .compact .shortcuts{border:0;padding:0;margin:0}
 .compact .feature-list button{grid-template-columns:auto auto 1fr;gap:4px;padding-inline:3px}
 .compact .feature-list span:not(.info){grid-column:auto}
}
@container(min-width:870px) and (max-width:1100px){
 .compact .shortcuts button:not(.link){font-size:0;gap:0;padding:7px}
 .compact .feature-list b{font-size:12px}
 .compact .feature-list button{gap:2px}
}
@container(min-width:870px) and (max-width:980px){
 .compact .shortcuts .link{font-size:0;gap:0}
 .compact .feature-list i{display:none}
 .compact .feature-list button{grid-template-columns:auto 1fr}
}
@container(max-width:560px){
 .compact .feature-list{grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 9px}
 .compact .feature-list button{grid-template-columns:auto auto 1fr;padding:4px 0}
 .compact .feature-list span:not(.info){grid-column:auto;text-align:right}
 .compact .feature-list b{font-size:12px}
 .compact .shortcuts button{padding-block:5px}
}
</style>
