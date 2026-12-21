<script setup lang="ts">
import {ref,onBeforeUnmount,onMounted,watch,computed} from 'vue'
import {ScrollText,Download,Pause,Play,Trash2,Clock3} from 'lucide-vue-next'
import {detail,selected,request,fmt,query,message,me} from './core'
type Row={id:number;level:string;scope:string;time:string;accountName:string;account:string;message:string}
const key='log-date-'+me.value?.id
const date=ref(sessionStorage.getItem(key)||''),dates=ref<{date:string;count:number}[]>([]),level=ref(''),paused=ref(false),error=ref(''),scope=ref('')
const labels:Record<string,string>={farm:'农场',territory:'抢地盘',signin:'签到',gangBoss:'帮派 Boss',api:'接口',scheduler:'调度',main:'服务',other:'其他'}
const category=(r:Row)=>Object.hasOwn(labels,r.scope)?r.scope:'other'
const rows=ref<Row[]>([])
const shown=computed(()=>rows.value.filter(r=>!scope.value||scope.value===category(r)).slice().reverse())
let since=0,version=0,fetching=false,timer:number,datesTimer:number
const id=selected.value
async function fetchDates(){
 try{dates.value=(await request<{dates:{date:string;count:number}[]}>('logs/dates'+query(id))).dates||[]}catch(e){error.value=message(e)}
}
async function load(){
 if(paused.value||document.hidden||fetching)return
 fetching=true
 const v=version
 const params=new URLSearchParams({limit:'600',since:String(since),level:level.value})
 if(id)params.set('account',id)
 if(date.value)params.set('date',date.value)
 try{
 const r=await request<{rows:Row[]}>('logs?'+params)
 if(v!==version||paused.value)return
 error.value=''
 if(!r.rows.length)return
 since=Math.max(since,...r.rows.map(row=>row.id))
 const counts:Record<string,number>={}
 rows.value=[...rows.value,...r.rows].reverse().filter(r=>{const k=category(r);counts[k]=(counts[k]||0)+1;return counts[k]<=400}).reverse()
 }catch(e){error.value=message(e)}
 finally{fetching=false;if(v!==version)load()}
}
function clear(){version++;rows.value=[]}
watch([date,level],()=>{clear();since=0;sessionStorage.setItem(key,date.value);load()})
watch(paused,()=>load())
onMounted(()=>{fetchDates();load();timer=window.setInterval(load,1500);datesTimer=window.setInterval(fetchDates,15000)})
onBeforeUnmount(()=>{clearInterval(timer);clearInterval(datesTimer)})
function download(){
 const text=Object.entries(labels).filter(([k])=>!scope.value||scope.value===k).map(([k,title])=>{
 const lines=rows.value.filter(r=>category(r)===k).map(r=>[r.time,r.level,r.accountName||r.account,r.scope,r.message].join(' '))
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
<el-select v-model="level" placeholder="全部级别"><el-option value="" label="全部级别"/><el-option v-for="l in ['info','warn','error']" :value="l" :key="l"/></el-select>
<button class="chip" :class="{picked:!date}" @click="date=''">全部日期</button>
<button v-for="d in dates.slice(0,14)" :key="d.date" class="chip" :class="{picked:d.date===date}" @click="date=d.date">{{d.date.slice(5)}} · {{d.count}}</button>
</div>
<div class="filters"><button class="chip" :class="{picked:!scope}" @click="scope=''">全部 {{rows.length}}</button><button v-for="(title,k) in labels" :key="k" class="chip" :class="{picked:scope===k}" @click="scope=String(k)">{{title}} {{rows.filter(r=>category(r)===k).length}}</button></div>
<div class="log" v-if="shown.length"><div v-for="r in shown" :key="r.id" :class="r.level"><time>{{r.time}}</time><b>{{r.accountName||r.account}} · {{r.scope}}</b><span>{{r.message}}</span></div></div>
<div v-else class="empty">{{error||'暂无日志'}}</div>
</section>
</template>
