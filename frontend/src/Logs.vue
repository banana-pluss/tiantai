<script setup lang="ts">
import {ref,shallowRef,onBeforeUnmount,onMounted,watch,computed} from 'vue'
import {ScrollText,Download,Pause,Play,Trash2,Clock3} from 'lucide-vue-next'
import {detail,selected,request,fmt,query,message,me} from './core'
type Row={id:number;level:string;scope:string;time:string;accountName:string;account:string;message:string}
const key='log-date-'+me.value?.id
const date=ref(sessionStorage.getItem(key)||''),dates=ref<{date:string;count:number}[]>([]),level=ref(''),paused=ref(false),error=ref(''),scope=ref('')
const labels:Record<string,string>={farm:'农场',territory:'抢地盘',signin:'签到',gangBoss:'帮派 Boss',tower:'自动爬塔',meridian:'紫府传法',insight:'菩提悟道',warehouse:'共享仓库',gangTrade:'帮派交易',dungeon:'组队秘境',furnace:'失落熔炉',lukeRaid:'光暗攻坚',api:'接口',scheduler:'调度',main:'服务',other:'其他'}
const category=(r:Row)=>Object.hasOwn(labels,r.scope)?r.scope:'other'
const rows=shallowRef<Row[]>([])
const totals=computed(()=>{
 const counts:Record<string,number>={}
 for(const row of rows.value){
  const k=category(row)
  counts[k]=(counts[k]||0)+1
 }
 return counts
})
const search=ref(''),warnings=ref(false),merge=ref(true)
const matches=computed(()=>{
 const term=search.value.trim().toLowerCase()
 return rows.value.filter(r=>(!scope.value||scope.value===category(r))&&
  (!warnings.value||['warn','error'].includes(r.level))&&
  (!term||[r.message,r.scope,r.account,r.accountName].join(' ').toLowerCase().includes(term)))
})
const shown=computed(()=>{
 const result:(Row&{count:number;first:string})[]=[]
 for(const row of matches.value){
  const last=result.at(-1)
  if(merge.value&&last&&last.account===row.account&&last.scope===row.scope&&last.level===row.level&&last.message===row.message){
   last.count++;last.time=row.time
  }else result.push({...row,count:1,first:row.time})
 }
 return result.reverse()
})
let since=0,version=0,fetching=false,fetchingDates=false,disposed=false,timer:number,datesTimer:number
const id=selected.value
const active=()=>!disposed&&!paused.value&&!document.hidden
async function fetchDates(){
 if(!active()||fetchingDates)return
 fetchingDates=true
 try{
  const result=await request<{dates:{date:string;count:number}[]}>('logs/dates'+query(id))
  if(active())dates.value=result.dates||[]
 }catch(e){if(active())error.value=message(e)}
 finally{fetchingDates=false}
}
async function load(){
 if(!active()||fetching)return
 fetching=true
 const v=version
 const params=new URLSearchParams({limit:'600',since:String(since),level:level.value})
 if(id)params.set('account',id)
 if(date.value)params.set('date',date.value)
 try{
 const r=await request<{rows:Row[]}>('logs?'+params)
 if(v!==version||!active())return
 error.value=''
 if(!r.rows.length)return
 since=Math.max(since,...r.rows.map(row=>row.id))
 const counts:Record<string,number>={}
 rows.value=[...rows.value,...r.rows].reverse().filter(r=>{const k=category(r);counts[k]=(counts[k]||0)+1;return counts[k]<=400}).reverse()
 }catch(e){if(v===version&&active())error.value=message(e)}
 finally{fetching=false;if(v!==version)load()}
}
function clear(){version++;rows.value=[]}
watch([date,level],()=>{clear();since=0;sessionStorage.setItem(key,date.value);load()})
function resume(){void fetchDates();void load()}
watch(paused,resume)
onMounted(()=>{
 document.addEventListener('visibilitychange',resume)
 resume()
 timer=window.setInterval(load,1500)
 datesTimer=window.setInterval(fetchDates,15000)
})
onBeforeUnmount(()=>{
 disposed=true
 document.removeEventListener('visibilitychange',resume)
 clearInterval(timer);clearInterval(datesTimer)
})
function download(){
 const text=Object.entries(labels).filter(([k])=>!scope.value||scope.value===k).map(([k,title])=>{
 const lines=matches.value.filter(r=>category(r)===k).map(r=>[r.time,r.level,r.accountName||r.account,r.scope,r.message].join(' '))
 return title+'（'+lines.length+' 条）\n'+lines.join('\n')
 }).join('\n\n')
 const a=document.createElement('a')
 a.href=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}))
 a.download='qpet-logs-'+(date.value||Date.now())+'.txt';a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),1500)
}
</script>
<template>
<section class="panel" v-if="detail">
<h2><Clock3/>定时任务</h2>
<div class="scroll"><table><thead><tr><th>任务</th><th>状态</th><th>下次执行</th><th>说明</th></tr></thead>
<tbody><tr v-for="j in detail.jobs" :key="j.name"><td>{{labels[j.name]||j.name}}</td><td><span class="status" :class="{ready:j.status==='ok',error:j.status==='error'}">{{j.status}}</span></td><td>{{fmt(j.nextAt)}}</td><td class="wrap">{{j.lastError||j.detail?.summary||j.detail?.error||'—'}}</td></tr></tbody></table></div>
<div v-if="!detail.jobs.length" class="empty">暂无任务</div>
</section>
<section class="panel">
<div class="head"><h2><ScrollText/>运行日志</h2><div class="push"/><el-button @click="paused=!paused"><component :is="paused?Play:Pause"/>{{paused?'继续':'暂停'}}刷新</el-button><el-button @click="clear"><Trash2/>清屏</el-button><el-button @click="download"><Download/>导出</el-button></div>
<div class="filters">
<input v-model="date" type="date" class="field" aria-label="日志日期"/>
<el-select v-model="level" @change="warnings=false" placeholder="全部级别"><el-option value="" label="全部级别"/><el-option v-for="l in ['info','warn','error']" :value="l" :key="l"/></el-select>
<button class="chip" :class="{picked:!date}" @click="date=''">全部日期</button>
<button v-for="d in dates.slice(0,14)" :key="d.date" class="chip" :class="{picked:d.date===date}" @click="date=d.date">{{d.date.slice(5)}} · {{d.count}}</button>
</div>
<div class="filters"><button class="chip" :class="{picked:!scope}" @click="scope=''">全部 {{rows.length}}</button><button v-for="(title,k) in labels" :key="k" class="chip" :class="{picked:scope===k}" @click="scope=String(k)">{{title}} {{totals[k]||0}}</button></div>
<div class="filters">
 <el-input v-model="search" clearable placeholder="搜索日志、账号或模块" aria-label="搜索日志" style="max-width:300px"/>
 <el-checkbox v-model="warnings" @change="level=''">只看异常</el-checkbox>
 <el-checkbox v-model="merge">合并连续重复</el-checkbox>
 <small>匹配 {{matches.length}} 条 · 显示 {{shown.length}} 条</small>
</div>
<div class="log" v-if="shown.length"><div v-for="r in shown" :key="r.id" :class="r.level"><time>{{r.time}}</time><b>{{r.accountName||r.account}} · {{r.scope}}</b><span>{{r.message}} <strong v-if="r.count>1" :title="r.first+' 至 '+r.time">× {{r.count}}</strong></span></div></div>
<div v-else class="empty">{{error||'暂无日志'}}</div>
</section>
</template>
