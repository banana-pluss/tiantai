<script setup lang="ts">
import {computed} from 'vue'
import {Activity,ChevronRight,TriangleAlert} from 'lucide-vue-next'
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
const percent=(n:number,d:number)=>d?Math.round(1000*n/d)/10+'%':'—'
const num=(n:number)=>n.toLocaleString('zh-CN',{maximumFractionDigits:2})
const limited=computed(()=>sum(a=>a.metrics?.limited||0))
const backup=computed(()=>overview.value?.backup)
</script>
<template>
<section v-if="accounts.length" class="panel health">
 <div class="figures">
  <div><small>今日农场净收益</small><strong>{{num(sum(net))}}</strong><small>收获扣除种植及道具支出</small></div>
  <div><small>今日地盘贡献估算</small><strong>{{num(sum(a=>a.landIncome?.earned||0))}}</strong><small>仅计连续巡检的已知贡献</small></div>
  <div><small>地盘持有率</small><strong>{{percent(held,confirmed.length)}}</strong><small>{{held}} 个持有 / {{confirmed.length}} 个已确认</small></div>
  <div><small>每日任务完成率</small><strong>{{percent(task.done,task.total)}}</strong><small>自动签到及 Boss 达上限 · {{task.done}} / {{task.total}}</small></div>
 </div>
 <details>
  <summary><Activity/>今日接口请求 <b>{{num(sum(a=>a.metrics?.requests||0))}}</b> 失败 <b>{{sum(a=>a.metrics?.failed||0)}}</b> 限频 <b :class="{danger:limited}">{{limited}}</b><ChevronRight/></summary>
  <small>按账号统计游戏接口调用，包含重试。重启或重新建立连接后重新计数。</small>
  <div class="rows">
   <button v-for="a in accounts" :key="a.id" @click="go('logs',a.id)"><b>{{a.name}}</b><span>{{a.metrics?.requests||0}} 次 · 失败 {{a.metrics?.failed||0}} · 限频 {{a.metrics?.limited||0}}</span>
    <small v-if="a.metrics?.lastLimit">最近限频 {{fmt(a.metrics.lastLimit)}}</small><ChevronRight/></button>
  </div>
 </details>
 <div v-if="alerts.length" class="alerts">
  <b><TriangleAlert/>需关注 · {{alerts.length}} 个账号</b>
  <div class="rows">
   <button v-for="a in alerts" :key="a.id" @click="go('logs',a.id)"><b>{{a.name}}</b>{{a.issues?.join(' · ')}}<ChevronRight/></button>
  </div>
 </div>
 <small v-if="backup" class="backup" :class="{danger:backup.failed}">{{backup.failed?'任务配置备份失败，请检查日志':backup.at?'任务配置已备份 · '+fmt(backup.at)+' · 保留近 7 天':'等待首次配置备份'}}</small>
</section>
</template>
<style scoped>
.health{font-size:13px;font-variant-numeric:tabular-nums;container-type:inline-size}
.figures{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:18px}
.figures>div{display:grid;align-content:start;gap:5px;overflow-wrap:anywhere}
strong{font-size:24px;color:var(--ink)}
small{font-size:12px;line-height:1.5}
details,.alerts{margin-top:14px;border-top:1px solid var(--line);padding-top:12px}
summary,button,.alerts>b{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px}
summary{color:var(--soft);cursor:pointer}
summary b,summary svg{color:var(--brand)}
details[open] summary svg:last-child{transform:rotate(90deg)}
summary svg:last-child,button svg{margin-left:auto}
.rows{max-height:200px;overflow:auto}
button{width:100%;padding:9px 0;text-align:left;color:var(--ink);overflow-wrap:anywhere}
button:hover{color:var(--brand)}
.alerts>b{color:var(--el-color-warning)}
.backup{display:block;margin-top:9px}
@container(max-width:700px){.figures{grid-template-columns:1fr 1fr;gap:14px}strong{font-size:20px}summary{gap:5px;font-size:12px}}
</style>
