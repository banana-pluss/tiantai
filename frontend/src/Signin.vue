<script setup lang="ts">
import {ref,computed,onMounted,onBeforeUnmount} from 'vue'
import {RefreshCw,CalendarCheck} from 'lucide-vue-next'
import {ElMessage} from 'element-plus'
import {type Sign,request,fmt,query,accounts,selected,run,busy,message,preview} from './core'
const list=ref<Sign[]>([]),error=ref(''),wait=ref(true)
let timer:number,rev=0
const rows=computed(()=>list.value.filter(r=>!selected.value||r.id===selected.value))
async function load(){
 const n=++rev
 try{const r=await request<{rows:Sign[]}>('signin')
 if(n===rev){list.value=r.rows;error.value=''}}
 catch(e){error.value=message(e)}finally{wait.value=false}
}
function action(id:string,action:string){
 run('sign'+id,async()=>{
 try{
 const {row}=await request<{row:Sign}>('signin'+query(id),{action})
 ElMessage.info(row.name+' · '+(action==='on'?'已开启每日签到':action==='off'?'已关闭每日签到':row.message))
 }finally{await load()}
 })
}
const pending=(r:Sign)=>busy.value.has('sign'+r.id)||r.busy
onMounted(()=>{load();timer=window.setInterval(()=>{if(!document.hidden)load()},10000)})
onBeforeUnmount(()=>clearInterval(timer))
</script>
<template>
<section class="panel"><div class="head"><h2><CalendarCheck/>活动签到 <sup>{{rows.filter(r=>r.signed).length}} / {{rows.length}}</sup></h2><el-button @click="load"><RefreshCw/>刷新列表</el-button></div>
<p class="hint">北京时间每天 00:10 起依次检查。仅签当天，已签到则跳过，不补签、不领取累计奖励。</p>
<div class="scroll"><table><thead><tr><th>游戏账号</th><th>活动与进度</th><th>最近结果</th><th>每日签到</th><th>操作</th></tr></thead>
<tbody id="signRows"><tr v-for="r in rows" :key="r.id">
<td><b>{{r.name}}</b><small>{{r.id}} {{accounts.find(a=>a.id===r.id)?.ownerName}}</small></td>
<td>{{r.title||'—'}}<small>{{r.progress}}</small></td>
<td><span class="status" :class="{ready:r.signed&&r.ready}">{{pending(r)?'处理中':!r.ready?'请启用并登录':r.signed?'今日已签到':r.message||'尚未查询'}}</span><small>{{fmt(r.last)}}</small></td>
<td><el-switch :model-value="r.enabled" :disabled="preview||pending(r)||(!r.enabled&&!r.ready)" @change="action(r.id,r.enabled?'off':'on')"/><small v-if="r.next&&r.ready">下次 {{fmt(r.next)}}</small></td>
<td><button class="link" :disabled="preview||pending(r)||!r.ready" @click="action(r.id,'refresh')">查询</button>
<el-button type="primary" plain size="small" style="margin-left:14px" data-sign="run" :data-id="r.id" :disabled="preview||pending(r)||!r.ready||r.signed" @click="action(r.id,'run')">签到</el-button></td>
</tr></tbody></table></div><div v-if="!rows.length||error" class="empty">{{error||(wait?'加载中…':'暂无游戏账号')}}</div></section>
</template>
