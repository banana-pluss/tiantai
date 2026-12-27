<script setup lang="ts">
import {computed} from 'vue'
import {Activity,ChevronRight,TriangleAlert,ShieldCheck,Coins,MapPin,Flag,ListChecks} from 'lucide-vue-next'
import {accounts,overview,go,fmt,online,type Account} from './core'

const net=(a:Account)=>{
 const p=a.profit
 return (p?.harvestIncome||0)-(p?.seedExpenses||0)-(p?.doubleExpenses||0)-(p?.accelerateExpenses||0)
}
const sum=(value:(a:Account)=>number)=>accounts.value.reduce((total,a)=>total+value(a),0)
const confirmed=computed(()=>online.value?[]:accounts.value.filter(a=>a.mode==='ready'&&a.territoryHoldings&&!a.territoryHoldings.stale))
const held=computed(()=>confirmed.value.filter(a=>a.territoryHoldings!.plots.length).length)
const alerts=computed(()=>accounts.value.filter(a=>a.issues?.length))
const task=computed(()=>{
 let total=0,done=0
 for(const {signin,boss} of accounts.value){
  if(signin?.enabled){total++;if(signin.signed)done++}
  if(boss?.enabled){
   total++
   if(!boss.needsReview&&boss.limit!=null&&boss.limit>0&&boss.contribution!=null&&boss.contribution>=boss.limit)done++
  }
 }
 return {total,done}
})
const rates=computed(()=>[
 {label:'地盘持有率',icon:Flag,done:held.value,total:confirmed.value.length,caption:'已确认账号'},
 {label:'每日任务完成率',icon:ListChecks,done:task.value.done,total:task.value.total,caption:'签到及 Boss 达标'}
].map(row=>({...row,percent:row.total?Math.round(1000*row.done/row.total)/10:null})))
const num=(n:number)=>n.toLocaleString('zh-CN',{maximumFractionDigits:2})
const limited=computed(()=>sum(a=>a.metrics?.limited||0))
const backup=computed(()=>overview.value?.backup)
</script>
<template>
<section v-if="accounts.length" class="panel health">
 <div class="figures">
  <div class="figure"><span><Coins/>今日农场净收益</span><strong>{{num(sum(net))}}</strong><small>已扣种植及道具支出</small></div>
  <div class="figure"><span><MapPin/>今日地盘贡献估算</span><strong>{{num(sum(a=>a.landIncome?.earned||0))}}</strong><small>仅计连续巡检的已知贡献</small></div>
  <div class="figure rate" v-for="r in rates" :key="r.label">
   <span><component :is="r.icon"/>{{r.label}}</span>
   <strong>{{r.percent===null?'—':r.percent+'%'}}</strong>
   <small>{{r.done}} / {{r.total}} · {{r.caption}}</small>
   <i aria-hidden="true" :style="{'--progress':(r.percent||0)+'%'}"><component :is="r.icon"/></i>
  </div>
 </div>
 <div class="checks">
 <details>
  <summary><Activity/>今日接口请求 <b>{{num(sum(a=>a.metrics?.requests||0))}}</b> 失败 <b>{{sum(a=>a.metrics?.failed||0)}}</b> 限频 <b :class="{danger:limited}">{{limited}}</b><ChevronRight/></summary>
  <small>按账号统计游戏接口调用，包含重试。重启或重新建立连接后重新计数。</small>
  <div class="rows">
   <button v-for="a in accounts" :key="a.id" @click="go('logs',a.id)"><b>{{a.name}}</b><span>{{a.metrics?.requests||0}} 次 · 失败 {{a.metrics?.failed||0}} · 限频 {{a.metrics?.limited||0}}</span>
    <small v-if="a.metrics?.lastLimit">最近限频 {{fmt(a.metrics.lastLimit)}}</small><ChevronRight/></button>
  </div>
 </details>
 <details v-if="alerts.length" class="alerts">
  <summary><TriangleAlert/>需关注 · {{alerts.length}} 个账号<ChevronRight/></summary>
  <div class="rows">
   <button v-for="a in alerts" :key="a.id" @click="go('logs',a.id)"><b>{{a.name}}</b>{{a.issues?.join(' · ')}}<ChevronRight/></button>
  </div>
 </details>
 <small v-if="backup" class="backup" :class="{danger:backup.failed}"><ShieldCheck v-if="!backup.failed"/><TriangleAlert v-else/>{{backup.failed?'任务配置备份失败，请检查日志':backup.at?'任务配置已备份 · '+fmt(backup.at)+' · 保留近 7 天':'等待首次配置备份'}}</small>
 </div>
</section>
</template>
<style scoped>
.health{font-size:13px;font-variant-numeric:tabular-nums;container-type:inline-size}
.figures{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:18px}
.figure{display:grid;align-content:start;gap:4px;overflow-wrap:anywhere;position:relative}
.figure+.figure{border-left:1px solid var(--line);padding-left:clamp(14px,2cqw,36px)}
.figure span,.backup{display:flex;align-items:center;gap:6px;color:var(--soft)}
.figure span svg,.backup svg{height:15px;width:15px}
.figure span svg{color:var(--brand)}
strong{font-size:clamp(21px,2.2cqw,28px);letter-spacing:-.4px}
small{font-size:12px;line-height:1.5}
.rate{--accent:var(--brand)}
.rate:last-child{--accent:#1cb591}
.rate i{display:block;margin-top:3px;background:linear-gradient(90deg,var(--accent) var(--progress),var(--line) 0);border-radius:5px;height:4px}
.rate i svg{display:none}
@container(min-width:930px){
 .rate span svg{display:none}
 .rate i{display:grid;place-items:center;position:absolute;right:4%;top:50%;transform:translateY(-50%);width:clamp(48px,5.4cqw,68px);aspect-ratio:1;border-radius:50%;color:var(--accent);background:conic-gradient(currentColor var(--progress),var(--line) 0)}
 .rate i:before{content:"";position:absolute;inset:6px;background:var(--surface,white);border-radius:50%}
 .rate i{height:auto;margin:0}
 .rate i svg{display:block;position:relative}
}
.checks{margin-top:16px;border-top:1px solid var(--line);padding-top:12px;display:flex;gap:8px 16px;align-items:center;flex-wrap:wrap}
details{min-width:0}
details[open]{flex-basis:100%}
summary,button{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px}
summary{color:var(--soft);cursor:pointer;min-height:30px}
summary::-webkit-details-marker{display:none}
summary b,summary svg{color:var(--brand)}
details[open] summary svg:last-child{transform:rotate(90deg)}
button svg{margin-left:auto}
.rows{max-height:200px;overflow:auto}
button{width:100%;padding:9px 0;text-align:left;color:var(--ink);overflow-wrap:anywhere}
button:hover{color:var(--brand)}
.alerts summary{padding:5px 10px;color:color-mix(in srgb,var(--ink) 32%,#ee8500);background:color-mix(in srgb,#f5a128 13%,transparent);border-radius:9px;font-weight:600}
.alerts summary svg{color:inherit;width:16px;height:16px}
.backup{margin-left:auto}
@container(max-width:700px){
 .backup{margin-left:0}
 .figures{grid-template-columns:1fr 1fr;gap:16px 10px}
 .figure:nth-child(3){border:0;padding:0}
 .figure span{font-size:12px;gap:4px}
 .figure small{font-size:11px}
 summary{gap:5px;font-size:12px}
}
@container(max-width:310px){
 .figure span svg{display:none}
 .figure+.figure{padding-left:6px}
 .figure:nth-child(3){padding:0}
 .checks{gap:5px}
}
</style>
