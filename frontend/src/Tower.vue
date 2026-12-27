<script setup lang="ts">
import {computed,onBeforeUnmount,ref,watch} from 'vue'
import {useAccountRows} from './useAccountRows'
import {ElMessage} from 'element-plus'
import {ExternalLink,Layers,RefreshCw} from 'lucide-vue-next'
import {accounts,busy,confirmAction,fmt,preview,query,request,run} from './core'

type TowerRow={
 id:string;name:string;enabled:boolean;ready:boolean;busy:boolean;time:string;managed:boolean
 free:number|null;maxFloor:number|null;last:number;next:number;message:string
 serverTime:number;exitLabel:string;quota:{limit:number;remaining:number}
 wait:{reason:string;until:number}|null
 autoToken:boolean;tokenCount:number|null;tokenUsed:number|null;tokenDailyMax:number|null;pills:number|null
 run:{id:string;floor:number;state:string;auto:boolean;score:number|null;reviveCost:number|null;reviveRemaining:number|null}|null
 latest:{endState:string;endFloor:number|null;floorsCleared:number|null;totalScore:number|null}|null
 pending:{id:string;action:string;floor:number|null;at:number}|null
}
type Action='configure'|'run'|'refresh'|'pause'|'resolve'|'token'
const official='https://www.duanwuqiufenmao.top/qpet/tower?tab=climb'
const reviveRule='托管时战败会按官网要求自动使用还魂丹。还魂丹不足或复活次数用完时自动结算本轮，保留已获奖励。'
const tokenRule='优先使用官网已有次数。次数用完后，天台每天最多自动使用 1 张斗神符追加一轮。'
const endLabels:Record<string,string>={completed:'通关',exhausted:'战败',abandoned:'已结算'}
const pendingLabels:Record<string,string>={start:'开局',advance:'挑战',pause:'暂停',resume:'接续',revive:'使用还魂丹',abandon:'结算',token:'使用斗神符'}
const {rows,error,loading,load}=useAccountRows<TowerRow>('tower',5000)
// Anchor deadlines to server time. A delayed response must not rewind the clock.
const serverNow=ref(0)
let offset=0
function updateClock(){serverNow.value=offset+performance.now()}
watch(rows,list=>{
 const stamp=list[0]?.serverTime
 if(!stamp)return
 offset=Math.max(offset,stamp-performance.now())
 updateClock()
})
const timer=window.setInterval(updateClock,1000)
function countdown(until:number){
 const seconds=Math.ceil((until-serverNow.value)/1000)
 return seconds>0?'剩 '+seconds+' 秒':'等待调度'
}
const dialog=ref(false),draft=ref({id:'',time:'08:00',enabled:false})
const editing=computed(()=>rows.value.find(r=>r.id===draft.value.id))
const working=(r:TowerRow)=>busy.value.has('tower:'+r.id)||r.busy
let disposed=false
onBeforeUnmount(()=>{disposed=true;window.clearInterval(timer)})
function edit(r:TowerRow){
 draft.value={id:r.id,time:r.time||'08:00',enabled:r.enabled}
 dialog.value=true
}
function confirmationFor(r:TowerRow,action:Action){
 if(action==='token'&&!r.autoToken)
  return '为「'+r.name+'」开启自动使用斗神符？开启本身不会开局。手动确认爬塔或开启每日计划后，'+tokenRule
 if(action==='run'){
  const prompt=r.run?'接续「'+r.name+'」第 '+r.run.floor+' 层的爬塔？':'让「'+r.name+'」从第 51 层开始普通爬塔？'
  const cost=r.run?.state==='awaiting_revive'&&r.run.reviveCost!=null
   ?'本次复活需 '+r.run.reviveCost+' 颗还魂丹'+(r.pills!=null?'，上次查到 '+r.pills+' 颗。':'。'):''
  return prompt+cost+reviveRule+(r.autoToken?tokenRule:'不会使用斗神符。')
 }
 if(action==='pause')return '暂停「'+r.name+'」'+(r.run?'本轮托管？官网进度将保留。':'的追加开局？')+'每日计划不变，今天不会再自动接管。'
 if(action==='resolve')return '重新查询「'+r.name+'」的官网进度并解除待核对状态？天台会关闭每日计划、停止托管，不会自动补打。'
 return ''
}
function act(r:TowerRow,action:Action){
 const {enabled,time}=draft.value
 const data=action==='configure'?{action,enabled,time}:
  action==='token'?{action,enabled:!r.autoToken,confirm:true}:
  action==='resolve'?{action,confirm:true,pendingId:r.pending?.id}:
  action==='run'||action==='pause'?{action,confirm:true,runId:r.run?.id??null}:{action}
 const confirmation=confirmationFor(r,action)
 return run('tower:'+r.id,async()=>{
  if(confirmation)await confirmAction(confirmation,'自动爬塔')
  if(disposed)return
  try{
   const {row}=await request<{row:TowerRow}>('tower'+query(r.id),data)
   if(disposed)return
   if(action==='configure')dialog.value=false
   ElMessage.info(row.name+' · '+(action==='configure'?'设置已保存':action==='token'?(row.autoToken?'已开启自动用符':'已关闭自动用符'):row.message))
  }finally{if(!disposed)await load()}
 })
}
</script>

<template>
<section class="panel tower">
 <div class="head">
  <h2><Layers/>自动爬塔 <sup>{{rows.filter(r=>r.managed).length}} / {{rows.length}} 托管中</sup></h2>
  <el-button @click="load" aria-label="刷新列表"><RefreshCw/><span>刷新列表</span></el-button>
 </div>
 <p class="hint">经典挑战通关第 50 层后，可从第 51 层开始普通爬塔。{{reviveRule}}<br/>
  不同网络出口可并行爬塔，同一出口共用每 60 秒的写入额度。点「查进度」查看道具，自动用符默认关闭。<a class="link" :href="official" target="_blank" rel="noopener noreferrer">官网爬塔<ExternalLink/></a></p>
 <div v-if="error" class="warning">{{error}}</div>
 <div class="scroll" v-if="rows.length">
  <table>
   <thead><tr><th>游戏账号</th><th>每日计划（北京）</th><th>本轮进度</th><th>爬塔道具</th><th>爬塔记录</th><th>最新动态</th><th>操作</th></tr></thead>
   <tbody><tr v-for="r in rows" :key="r.id">
    <td class="account">
     <b>{{r.name}}</b><small>{{r.id}} {{accounts.find(a=>a.id===r.id)?.ownerName}}</small>
     <small v-if="r.exitLabel">{{r.exitLabel}}</small>
     <small v-if="r.quota" class="quota">可用写入 {{r.quota.remaining}} / {{r.quota.limit}} 次</small>
    </td>
    <td class="plan">
     <span>{{r.enabled?'每天 '+r.time:'未开启'}}</span>
     <small>免费剩余 {{r.free??'—'}} 次</small>
    </td>
    <td class="progress">
     <span v-if="working(r)" class="status">处理中</span>
     <span v-else-if="r.pending" class="status" :class="{error:!r.next}">{{r.next?'自动核对中':'待核对'}}</span>
     <span v-else-if="!r.ready" class="status">请启用并登录</span>
     <span v-else-if="r.run?.state==='awaiting_revive'" class="status">{{r.managed?'待复活或结算':'等待接续'}}</span>
     <span v-else-if="r.managed" class="status ready">{{r.run?'天台托管中':'等待追加开局'}}</span>
     <span v-else-if="r.run" class="status">{{r.run.auto?'官网自动战斗':'未托管'}}</span>
     <span v-else class="status disabled">{{r.free==null?'未查询':'当前无挑战'}}</span>
     <small v-if="r.run">第 {{r.run.floor}} 层<template v-if="r.run.score!=null"> · {{r.run.score}} 分</template><template v-if="r.run.state==='cooldown'&&!r.wait"> · 冷却中</template></small>
     <small v-if="r.run?.reviveCost!=null">复活需 {{r.run.reviveCost}} 颗还魂丹</small>
     <small v-if="r.run?.reviveRemaining!=null">还可复活 {{r.run.reviveRemaining}} 次</small>
    </td>
    <td class="items">
     <div><small>还魂丹 {{r.pills??'—'}} 颗</small><small>斗神符 {{r.tokenCount??'—'}} 张</small></div>
     <div>
      <label v-if="r.autoToken||(r.tokenCount??0)>0" class="token">
       <el-switch size="small" :model-value="r.autoToken" :aria-label="r.name+'自动用斗神符'" :disabled="preview||working(r)||(!r.autoToken&&(!r.ready||!!r.pending))" @change="act(r,'token')"/>
       自动用斗神符
      </label>
      <small v-if="r.tokenUsed!=null||r.tokenDailyMax!=null">今日用符 {{r.tokenUsed??'—'}} / {{r.tokenDailyMax??'—'}} 张</small>
     </div>
    </td>
    <td class="record">
     <b>{{r.maxFloor?'最高第 '+r.maxFloor+' 层':'暂无最高层记录'}}</b>
     <small v-if="r.latest">上轮<template v-if="r.latest.endFloor!=null">第 {{r.latest.endFloor}} 层</template> · {{endLabels[r.latest.endState]||'结束'}}
      <br v-if="r.latest.floorsCleared!=null||r.latest.totalScore!=null"/>
      <template v-if="r.latest.floorsCleared!=null">通过 {{r.latest.floorsCleared}} 层</template>
      <template v-if="r.latest.totalScore!=null">{{r.latest.floorsCleared!=null?' · ':''}}{{r.latest.totalScore}} 分</template>
     </small>
    </td>
    <td class="report">
     <div v-if="r.pending&&!r.busy" class="danger">{{pendingLabels[r.pending.action]||'操作'}}结果待核对<small><template v-if="r.pending.floor!=null">第 {{r.pending.floor}} 层 · </template>{{fmt(r.pending.at)}}</small></div>
     <div v-if="r.wait" class="wait">
      <span>{{r.wait.reason}}</span>
      <b v-if="r.wait.until>0" :title="fmt(r.wait.until)">{{countdown(r.wait.until)}}</b>
     </div>
     <small v-if="r.message&&r.message!==r.wait?.reason">{{r.message}}</small>
     <small v-if="!r.wait&&r.next">{{r.pending?'下次核对':'下次执行'}} {{fmt(r.next)}}</small>
     <small v-else-if="!r.wait&&!r.pending&&r.last">最近更新 {{fmt(r.last)}}</small>
    </td>
    <td><div class="controls">
     <button class="link" :disabled="preview||working(r)||!r.ready" @click="act(r,'refresh')">查进度</button>
     <el-button size="small" :disabled="preview||working(r)" @click="edit(r)">设置</el-button>
     <el-button v-if="r.pending" type="warning" plain size="small" :disabled="preview||working(r)||!r.ready" @click="act(r,'resolve')">核对结果</el-button>
     <el-button v-else-if="r.managed" size="small" plain :disabled="preview||working(r)||!r.ready" @click="act(r,'pause')">暂停本轮</el-button>
     <el-button v-else size="small" type="primary" plain :disabled="preview||working(r)||!r.ready||(!r.run&&r.free===0&&!r.autoToken)" @click="act(r,'run')">{{r.run?'接续本轮':'立即爬塔'}}</el-button>
    </div></td>
   </tr></tbody>
  </table>
 </div>
 <div v-else class="empty">{{loading?'正在加载…':'暂无游戏账号'}}</div>
 <el-dialog v-model="dialog" :title="'每日爬塔 · '+(editing?.name||'')" width="min(420px,92vw)" :close-on-click-modal="false">
  <form v-if="editing" class="stack" @submit.prevent="act(editing,'configure')">
   <label class="setting">每天自动开局 <el-switch v-model="draft.enabled" :disabled="!draft.enabled&&(!editing.ready||!!editing.pending)" aria-label="每天自动开局"/></label>
   <label class="setting">开始时间（北京）<input type="time" class="field" v-model="draft.time" required aria-label="开始时间"/></label>
   <small>保存时若已过开始时间，今天也可能开局。官网已有的挑战需手动接续。</small>
   <small>{{reviveRule}}{{editing.autoToken?tokenRule:'未开启自动用符，不会使用斗神符。'}}</small>
   <small>关闭每日计划后，本轮托管会继续。要停止托管，请点「暂停本轮」。</small>
   <div class="actions"><el-button @click="dialog=false">取消</el-button>
    <el-button native-type="submit" type="primary" :disabled="preview||working(editing)||!draft.time||(draft.enabled&&(!editing.ready||!!editing.pending))">保存设置</el-button>
   </div>
  </form>
 </el-dialog>
</section>
</template>

<style scoped>
.tower{container-type:inline-size}
th,td{padding-inline:8px}
.account,.report{white-space:normal;overflow-wrap:anywhere}
.account{min-width:110px;max-width:180px}
.report{min-width:160px;max-width:280px}
.report small{max-width:none}
.wait{display:flex;align-items:center;gap:4px 8px;flex-wrap:wrap;font-size:13px}
.wait b{color:var(--brand);white-space:nowrap}
.quota,.wait b{font-variant-numeric:tabular-nums}
.items small,.record small,.progress small{white-space:nowrap}
.token{display:flex;align-items:center;flex-direction:row;gap:6px;margin-top:4px;cursor:pointer}
.controls,.setting{display:flex;align-items:center;gap:10px}
.controls{white-space:nowrap}
.controls .el-button{margin-left:0}
.setting{flex-direction:row;justify-content:space-between;flex-wrap:wrap}
.setting .field{width:150px}
@container (max-width:1020px){
 .tower .head{gap:8px}
 .head h2{flex-wrap:wrap}
 .head .el-button{padding:6px 9px}
 .head .el-button span{display:none}
 .head .el-button svg{margin:0}
 table,tbody{display:block}
 thead{display:none}
 tr{display:grid;grid-template-columns:1fr 1fr;gap:12px 10px;padding:16px 0;border-top:1px solid var(--line)}
 tr:last-child{padding-bottom:0}
 td{min-width:0;white-space:normal;overflow-wrap:anywhere;border:none;padding:0}
 .account{min-width:0;max-width:none}
 .account b{font-size:16px}
 .plan,.record,.items>div:last-child{text-align:right}
 .items small,.record small,.progress small{white-space:normal}
 .plan span::before{content:"计划 · "}
 .progress .status{white-space:normal}
 .items,.report,td:last-child{order:1;grid-column:1/-1;min-width:0;max-width:none}
 .items{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
 .controls{justify-content:flex-end;flex-wrap:wrap}
 .controls .el-button{height:32px;padding:6px 13px}
 .controls button.link{margin-right:auto}
}
</style>
