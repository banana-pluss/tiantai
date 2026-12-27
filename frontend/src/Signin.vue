<script setup lang="ts">
import {ref} from 'vue'
import {useAccountRows} from './useAccountRows'
import {RefreshCw,CalendarCheck,Trophy} from 'lucide-vue-next'
import {ElMessage} from 'element-plus'
import {type Sign,request,fmt,query,accounts,run,busy,preview} from './core'

const {rows,error,loading,load}=useAccountRows<Sign>('signin')
const tournament=ref(false)
const clock=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hour12:false})
const pending=(r:Sign)=>busy.value.has('sign'+r.id)||r.busy
const complete=(r:Sign)=>!!r.tournaments?.items.length&&r.tournaments.items.every(item=>item.done)
type Action='on'|'off'|'refresh'|'run'|'tournamentOn'|'tournamentOff'|'tournamentRun'
function act(id:string,action:Action){
 run('sign'+id,async()=>{
  try{
   const {row}=await request<{row:Sign}>('signin'+query(id),{action})
   const messages={
    on:'已开启每日签到',off:'已关闭每日签到',refresh:row.message,run:row.message,
    tournamentOn:'已开启大会自动报名',tournamentOff:'已关闭大会自动报名',tournamentRun:row.tournaments?.message
   }
   ElMessage.info(row.name+' · '+messages[action])
  }finally{await load()}
 })
}
</script>

<template>
<section class="panel signin">
 <div class="head">
  <div class="tabs" role="group" aria-label="签到与报名">
   <button :aria-pressed="!tournament" @click="tournament=false">
    <CalendarCheck/>活动签到 <sup title="今日已签到的账号">{{rows.filter(r=>r.signed).length}} / {{rows.length}}</sup>
   </button>
   <button :aria-pressed="tournament" @click="tournament=true">
    <Trophy/>大会报名 <sup title="今日四项均已报名的账号">{{rows.filter(complete).length}} / {{rows.length}}</sup>
   </button>
  </div>
  <el-button aria-label="刷新列表" @click="load"><RefreshCw/><span>刷新列表</span></el-button>
 </div>
 <p v-if="tournament" class="hint">大会自动报名与活动签到分别开启。每天北京时间 00:10 起检查四项大会，未成功的每小时重试。已报名的当天自动跳过，无需重复报名。</p>
 <p v-else class="hint">北京时间每天 00:10 起依次检查。仅签当天，已签到则跳过，不补签、不领取累计奖励。大会自动报名请在「大会报名」中单独开启。</p>
 <div v-if="error" class="warning">{{error}}</div>
 <div v-if="!rows.length" class="empty">{{loading?'正在加载…':'暂无游戏账号'}}</div>
 <div v-else-if="tournament&&rows.some(r=>!r.tournaments)" class="empty">当前服务暂不支持大会报名</div>
 <div v-else class="scroll">
  <table>
   <thead><tr>
    <th>游戏账号</th>
    <template v-if="tournament">
     <th v-for="item in rows[0].tournaments.items" :key="item.id">{{item.name}}</th>
     <th>自动报名</th>
    </template>
    <template v-else><th>活动与进度</th><th>最近结果</th><th>每日签到</th></template>
    <th>操作</th>
   </tr></thead>
   <tbody :id="tournament?'tournamentRows':'signRows'">
    <tr v-for="r in rows" :key="r.id">
     <td class="account"><b>{{r.name}}</b><small>{{r.id}} {{accounts.find(a=>a.id===r.id)?.ownerName}}</small></td>
     <template v-if="tournament">
      <td v-for="item in r.tournaments.items" :key="item.id" class="contest">
       <small class="label">{{item.name}}</small>
       <span class="status" :class="{ready:item.done,disabled:!item.done&&!item.last}">{{item.done?'已报名':item.message||'待检查'}}</span>
       <small v-if="item.last" :title="fmt(item.last)">{{clock.format(item.last)}} 更新</small>
      </td>
      <td class="plan">
       <label><span class="label">自动报名</span><el-switch :model-value="r.tournaments.enabled" :aria-label="r.name+'大会自动报名'"
        :disabled="preview||pending(r)||(!r.tournaments.enabled&&!r.ready)" @change="act(r.id,r.tournaments.enabled?'tournamentOff':'tournamentOn')"/></label>
       <small>{{pending(r)?'处理中':!r.ready?'请启用并登录':r.tournaments.message}}</small>
       <small v-if="r.tournaments.enabled&&r.tournaments.next&&r.ready">下次 {{fmt(r.tournaments.next)}}</small>
      </td>
      <td class="controls"><el-button type="primary" plain size="small" data-sign="tournamentRun" :data-id="r.id"
       :disabled="preview||pending(r)||!r.ready||complete(r)" @click="act(r.id,'tournamentRun')">{{complete(r)?'已全部报名':'立即报名'}}</el-button></td>
     </template>
     <template v-else>
      <td>{{r.title||'—'}}<small>{{r.progress}}</small></td>
      <td><span class="status" :class="{ready:r.signed&&r.ready}">{{pending(r)?'处理中':!r.ready?'请启用并登录':r.signed?'今日已签到':r.message||'尚未查询'}}</span><small>{{fmt(r.last)}}</small></td>
      <td class="plan">
       <label><span class="label">每日签到</span><el-switch :model-value="r.enabled" :aria-label="r.name+'每日签到'"
        :disabled="preview||pending(r)||(!r.enabled&&!r.ready)" @change="act(r.id,r.enabled?'off':'on')"/></label>
       <small v-if="r.next&&r.ready">下次 {{fmt(r.next)}}</small>
      </td>
      <td class="controls">
       <button class="link" :disabled="preview||pending(r)||!r.ready" @click="act(r.id,'refresh')">查询</button>
       <el-button type="primary" plain size="small" data-sign="run" :data-id="r.id" :disabled="preview||pending(r)||!r.ready||r.signed" @click="act(r.id,'run')">签到</el-button>
      </td>
     </template>
    </tr>
   </tbody>
  </table>
 </div>
</section>
</template>

<style scoped>
.signin{container-type:inline-size}
.tabs,.tabs button,.plan label{display:flex;align-items:center;gap:7px;flex-direction:row}
.tabs{gap:22px}
.tabs button{position:relative;font-size:17px;font-weight:650;color:var(--soft);line-height:32px}
.tabs button[aria-pressed=true],.tabs button:hover{color:var(--brand)}
.tabs button[aria-pressed=true]::after{content:'';position:absolute;bottom:-6px;left:0;right:0;height:3px;background:currentColor;border-radius:5px}
.tabs [aria-pressed=false] sup{background:var(--line);color:var(--soft)}
th,td{padding-inline:8px}
td,.status{white-space:normal;overflow-wrap:anywhere}
.status:before{flex:none}
.account,.contest{min-width:100px;max-width:165px}
.account b{display:block}
.controls{white-space:nowrap}
.controls .link{margin-right:14px}
.label{display:none}
@container (max-width:850px){
 table,tbody{display:block}
 thead{display:none}
 tr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px 10px;padding:16px 0;border-top:1px solid var(--line)}
 td{min-width:0;max-width:none;border:none;padding:0}
 .account,.contest{min-width:0;max-width:none}
 .account{grid-column:1/-1}
 .account b{font-size:16px}
 .label{display:block;margin:0 0 4px}
 .controls{display:flex;justify-content:flex-end;align-items:center;flex-wrap:wrap}
 .controls .el-button{height:32px}
 .plan label{font-size:13px;gap:8px;flex-wrap:wrap}
}
@container (max-width:540px){
 .tabs{gap:14px}
 .tabs button{font-size:15px;gap:5px}
 .tabs svg,.head .el-button span{display:none}
 .tabs sup{font-size:11px;padding:0 5px}
 .head .el-button{padding:6px 9px}
}
@container (max-width:305px){
 .tabs sup{display:none}
}
</style>
