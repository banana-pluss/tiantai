<script setup lang="ts">
import {computed,ref} from 'vue'
import {Flag, ScrollText, NotebookText, Timer, Swords, Ticket, CircleCheck, Zap, Clock3, Coins, MapPin, Radio} from 'lucide-vue-next'
import {accounts,fmt,go,online,type Detail,type Job} from './core'
import TerritoryAccounts from './TerritoryAccounts.vue'
import TerritoryScene from './TerritoryScene.vue'

const props=defineProps<{data:Detail;job?:Job}>()
defineEmits<{reports:[]}>()
const holdings=computed(()=>props.job?.detail?.holdings)
const stale=computed(()=>holdings.value?.stale||!!online.value||props.data.mode!=='ready')
const plots=computed(()=>holdings.value?.plots||[])
const held=computed(()=>plots.value.length>0&&!stale.value)
const expanded=ref(false)
const owners=computed(()=>online.value?[]:accounts.value.filter(a=>
 a.territoryHeld&&(a.id!==props.data.account||held.value)
))
const badge=computed(()=>{
 if(held.value)return '已占领'
 if(stale.value&&holdings.value)return '上次巡检'
 return '已选 '+props.data.territoryControl.maps.filter(m=>m.selected).length+' 个区域'
})
const status=computed(()=>{
 const {job,data}=props
 const summary=job?.detail?.summary
 if(job?.lastError||job?.detail?.error)return job.lastError||job.detail?.error
 if(data.mode!=='ready')return data.modeText||'当前账号未运行'
 if(summary?.startsWith('已有地盘')&&holdings.value){
  if(stale.value)return '等待巡检更新占领状态'
  if(held.value)return data.territoryControl.autoRegister?'已有地盘，暂停报名与攻打':'仅巡检，不报名、不攻打'
 }
 return summary||'等待下一次巡检'
})
const income=computed(()=>props.data.territory.income)
const hourly=computed(()=>held.value&&plots.value.some(p=>p.perHour!=null)?plots.value.reduce((n,p)=>n+(p.perHour??0),0):null)
const skipped=computed(()=>props.job?.detail?.skips)
const skipNames={contribution:'贡献不足',rate:'胜率不足',missing:'胜率未知',stamina:'体力不足',cooldown:'地块冷却',budget:'写入受限',expired:'报名已截止'}
const duration=computed(()=>{
 const minutes=Math.floor((income.value?.heldMs||0)/60000)
 return minutes>=60?Math.floor(minutes/60)+' 时 '+minutes%60+' 分':minutes+' 分'
})
const metrics=computed(()=>{
 const stats=props.data.territory.stats
 const detail=props.job?.detail
 return [
  {title:'剩余攻打',value:detail?.attacksRemaining??'—',icon:Swords},
  {title:'待开奖',value:detail?.pendingRounds??'—',icon:Timer},
  {title:'报名',value:stats.registers||0,icon:Ticket},
  {title:'攻打',value:stats.attacks||0,icon:Flag},
  {title:'结算',value:stats.settles||0,icon:CircleCheck},
  {title:'补体力',value:stats.refills||0,icon:Zap}
 ]
})
const clock=(at:number)=>new Date(at).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})
</script>

<template>
<section class="panel land">
 <div class="head">
  <h2><Flag/>地盘概况</h2>
  <div class="links">
   <small v-if="job?.nextAt" class="next">下次执行 {{fmt(job.nextAt)}}</small>
   <button class="link" @click="$emit('reports')"><NotebookText/>最近战报</button>
   <button class="link" @click="go('logs')"><ScrollText/>查看日志</button>
  </div>
 </div>
 <div class="landscape" :class="{held}">
  <TerritoryScene :held="held"/>
  <div class="caption">
   <div class="meta">
    <span class="badge"><Flag v-if="held"/><Radio v-else/>{{badge}}<template v-if="plots.length>1"> · {{plots.length}} 处</template></span>
    <span v-if="holdings" class="checked"><Clock3/>{{stale?fmt(holdings.checkedAt):clock(holdings.checkedAt)}} 更新</span>
   </div>
   <div v-for="(plot,index) in plots" :key="index" class="plot">
    <strong>{{plot.slotName||plot.mapName}}</strong>
    <span v-if="plot.slotName&&plot.mapName"><MapPin/>{{plot.mapName}}</span>
    <span v-if="plot.perHour!=null"><Coins/>每小时贡献 {{plot.perHour.toLocaleString('zh-CN')}}</span>
   </div>
   <strong v-if="!plots.length" class="vacant">{{!holdings?'尚未获取地盘信息':stale?'上次未占领地盘':'暂未占领地盘'}}</strong>
   <p :class="{danger:job?.lastError||job?.detail?.error}">{{status}}</p>
  </div>
 </div>
 <div class="totals">
  <div v-for="m in metrics" :key="m.title"><span><component :is="m.icon"/>{{m.title}}</span><b>{{m.value}}</b></div>
 </div>
 <div v-if="income" class="income">
  <span>今日估算贡献 <b>{{income.earned.toLocaleString('zh-CN')}}{{income.partial?'（部分）':''}}</b></span>
  <span>占领时长 <b>{{duration}}</b></span>
  <span>每小时贡献 <b>{{hourly??(holdings&&!stale&&!held?0:'—')}}{{held&&plots.some(p=>p.perHour==null)&&hourly!=null?'（部分）':''}}</b></span>
  <small>仅累计同一地块连续两次确认持有的时段，重叠时长只计一次。</small>
 </div>
 <div v-if="income?.lastLoss" class="loss">上次发现地盘丢失 · {{income.lastLoss.places.join('、')}} · {{fmt(income.lastLoss.at)}}</div>
 <div v-if="skipped" class="skip"><b>最近一轮跳过 · {{clock(skipped.at)}}</b>
  <span v-for="(name,k) in skipNames" :key="k" :class="{highlight:skipped[k]}">{{name}} {{skipped[k] ?? 0}}</span>
 </div>
 <div v-if="accounts.length>1" class="holders">
  <button class="link" :aria-expanded="expanded" @click="expanded=!expanded">{{expanded?'收起总览':'多账号总览'}} · {{accounts.length}}</button>
  <small v-if="owners.length&&!expanded">已占领账号 · {{owners.length}}</small>
  <div v-if="owners.length&&!expanded" class="choices">
   <button v-for="a in owners" :key="a.id" :aria-pressed="a.id===data.account" :title="a.name+' · '+a.id+' · '+a.territoryHeld"
    @click="a.id!==data.account&&go('territory',a.id)"><Flag/>{{a.name}}<span>{{a.territoryHeld}}</span></button>
  </div>
  <slot/>
 </div>
 <TerritoryAccounts v-if="expanded" :current="data.account"/>
</section>
</template>

<style scoped>
.land{--green:color-mix(in srgb,#01966c 76%,var(--ink));--base:var(--surface,#fff);font-variant-numeric:tabular-nums}
.links,.meta,.badge,.checked,.plot,.plot span,.totals span,.choices,.choices button,.holders{display:flex;align-items:center}
.links{gap:16px}
.links .link{gap:5px}
.landscape{position:relative;isolation:isolate;overflow:hidden;margin-top:16px;border-radius:14px;--accent:var(--brand);background:linear-gradient(110deg,color-mix(in srgb,var(--accent) 8%,var(--base)),color-mix(in srgb,var(--accent) 14%,var(--base)))}
.landscape.held{--accent:var(--green)}
.caption{position:relative;max-width:72%;padding:22px 0 21px 24px;overflow-wrap:anywhere}
.meta,.plot{gap:8px 16px;flex-wrap:wrap}
.badge,.checked,.plot span,.totals span{gap:5px}
.badge{font-size:13px;font-weight:650;color:var(--accent);background:var(--base);border-radius:7px;padding:5px 10px}
.held .badge{background:var(--green);color:white}
.badge svg,.choices svg{fill:currentColor}
.badge svg:not(.lucide-flag){fill:none}
.land :is(.badge,.checked,.plot,.totals,.choices) svg{width:15px;height:15px}
.checked,.next{color:var(--soft);font-size:12px}
.plot,.vacant{margin-top:10px}
.plot strong,.vacant{font-size:clamp(21px,2vw,28px);letter-spacing:.02em;line-height:1.32;display:block}
.plot span{font-size:14px;font-weight:500}
.plot svg{color:var(--accent)}
.caption p{margin-top:7px;font-size:13px;line-height:1.6;color:color-mix(in srgb,var(--ink) 32%,var(--soft))}
.totals{display:grid;grid-template-columns:repeat(6,1fr);padding:20px 0 0}
.totals>div{padding-left:clamp(14px,2.2vw,44px);border-left:1px solid var(--line)}
.totals>div:first-child{border:none;padding-left:6px}
.totals span{color:var(--soft);font-size:13px}
.totals b{display:block;font-size:22px;margin-top:5px;line-height:1.15}
.totals svg,.totals>div:first-child b{color:var(--brand)}
.income,.skip,.loss{display:flex;flex-wrap:wrap;align-items:center;gap:9px 20px;margin-top:14px;font-size:13px;color:var(--soft)}
.income{border-top:1px solid var(--line);padding-top:14px}
.income b{color:var(--ink);font-size:15px;margin-left:4px}
.income small{font-size:12px}
.skip{gap:6px 10px;font-size:12px}
.highlight,.loss{color:var(--brand);overflow-wrap:anywhere}
.holders{gap:14px;min-width:0;margin-top:18px;border-top:1px solid var(--line);padding-top:15px}
.holders small,.holders>.link{flex:none}
.holders :deep(.copy-launch){margin-left:auto}
.choices{min-width:0}
.choices{gap:8px;flex-wrap:wrap;max-height:92px;overflow:auto;scrollbar-width:thin;padding:3px}
.choices button{border:1px solid var(--line);border-radius:9px;gap:6px;padding:8px 11px;font-weight:600;font-size:13px;overflow-wrap:anywhere;text-align:left;max-width:100%}
.choices span{color:var(--soft);font-weight:400}
.choices button:hover,.choices [aria-pressed=true]{background:color-mix(in srgb,var(--green) 7%,var(--base));border-color:color-mix(in srgb,var(--green) 38%,var(--base))}
.choices svg{color:var(--green)}
@media(max-width:900px){
 .holders{flex-wrap:wrap;gap:10px}.choices{order:3;width:100%}
 .caption{padding:18px;max-width:76%}
 .totals>div{padding-left:12px}
}
@media(max-width:680px){
 .landscape{margin-top:12px}.caption{max-width:100%;padding:16px}
 .choices button{width:100%}.choices span{margin-left:auto;text-align:right}
 .plot{gap:8px 12px}.plot strong{width:100%;padding-right:76px}.plot span{font-size:13px}
 .vacant{max-width:75%;font-size:19px}.next{display:none}
 .caption p{max-width:85%}.meta{gap:8px}.checked{font-size:11px}
 .totals{grid-template-columns:repeat(3,1fr);row-gap:16px;padding-top:16px}
 .totals>div:nth-child(4){padding-left:6px;border:none}
 .totals span{font-size:12px;gap:4px}.totals b{font-size:19px}
 .links{gap:10px}.links button{font-size:12px}
}
@media(max-width:370px){.landscape svg.terrain{display:none}.plot strong{padding-right:0}.vacant,.caption p{max-width:100%}}
</style>
