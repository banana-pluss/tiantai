<script setup lang="ts">
import {ref,computed,onMounted,onBeforeUnmount} from 'vue'
import {RefreshCw,Swords,Moon,Clock3,BookOpen} from 'lucide-vue-next'
import {accounts,selected,preview,request,run,busy,query,fmt,message,confirmAction} from './core'

type Boss={id:string;name:string;unlocked:boolean;canChallenge:boolean;free:boolean}
type Failure={stage:string;detail:string;httpStatus:number;at:number}
type Row={id:string;name:string;enabled:boolean;useBooks:boolean;ready:boolean;busy:boolean;resting:boolean;
 needsReview:boolean;message:string;last:number;next:number;contribution:number|null;limit:number|null;books:number|null;inventoryBooks?:number|null;bosses:Boss[];
 bookTarget?:{id:string;name:string;level:number}|null;failure?:Failure|null;checkFailure?:Failure|null;checking?:boolean;nextCheck?:number}
const list=ref<Row[]>([]),error=ref(''),loading=ref(true)
const rows=computed(()=>list.value.filter(r=>!selected.value||r.id===selected.value))
let timer:number,version=0
async function load(){
 const v=++version
 try{
  const r=await request<{rows:Row[]}>('gang-boss')
  if(v===version){list.value=r.rows;error.value=''}
 }catch(e){if(v===version)error.value=message(e)}
 finally{if(v===version)loading.value=false}
}
const pending=(r:Row)=>r.busy||busy.value.has('boss-'+r.id)
function act(r:Row,action:string,extra:Record<string,unknown>={}){
 run('boss-'+r.id,async()=>{
  try{
   if(action==='resolve')await confirmAction('请先在官网核对这次挑战的结果和挑战书消耗。确认后允许继续发起新的挑战。','解除待核对暂停')
   if(action==='configure'&&extra.useBooks===true&&!r.useBooks)
    await confirmAction('启用后先打完所有 Boss 的免费次数，再挑战最高已解锁的 Boss。可用次数为 0 时，自动从背包使用一本帮派挑战书，确认增加次数后继续。达到贡献上限或挑战书用完后停止，不购买道具。','自动使用帮派挑战书')
   await request('gang-boss'+query(r.id),{action,...extra,...(action==='resolve'?{confirm:true}:{})})
  }finally{await load()}
 })
}
onMounted(()=>{void load();timer=window.setInterval(()=>{if(!document.hidden)void load()},10000)})
onBeforeUnmount(()=>{version++;clearInterval(timer)})
</script>
<template>
<section class="panel">
 <div class="head"><h2><Swords/>帮派 Boss <sup>{{rows.length}}</sup></h2><el-button @click="load"><RefreshCw/>刷新列表</el-button></div>
 <div class="boss-rules">
  <span><Clock3/>北京时间 08:00–22:00 自动挑战</span>
  <span><Moon/>22:00–次日 08:00 停打</span>
  <span><BookOpen/>每日免费次数优先</span>
 </div>
 <p class="hint">先打完所有 Boss 的免费次数，勾选后再用挑战书打最高已解锁的 Boss。帮派升级解锁更高等级 Boss 后自动切换，例如源大侠 → 马大帅。达到贡献上限后停止挑战。21:59 起停止发起新战斗，预留结算时间。</p>
 <p class="hint">关闭网页后任务仍会运行。挑战书使用结果未确认时暂停消耗并自动查询，确认可用次数增加后恢复。无法确认的结果保留暂停，不会反复使用挑战书。</p>
 <p class="hint">「可用」是 Boss 额外挑战次数，「背包」是尚未使用的帮派挑战书。勾选后，可用次数不足时每次从背包使用一本，确认成功后继续挑战。</p>
 <div class="scroll"><table>
  <thead><tr><th>游戏账号</th><th>挑战状态</th><th>今日贡献 / 上限</th><th>挑战书</th><th>每日自动挑战</th><th>自动使用帮派挑战书</th><th>操作</th></tr></thead>
  <tbody id="bossRows">
   <tr v-for="r in rows" :key="r.id">
    <td><b>{{r.name}}</b><small>{{r.id}} {{accounts.find(a=>a.id===r.id)?.ownerName}}</small></td>
    <td class="boss-result">
     <span class="status" :class="{ready:r.ready&&r.enabled&&!r.resting&&!r.needsReview,error:r.needsReview}">
      {{pending(r)?'处理中':r.checking?'自动核对中':r.needsReview?'需人工核对':!r.ready?'请启用并登录':r.resting?'夜间停打':r.contribution!==null&&r.limit!==null&&r.contribution>=r.limit?'今日贡献已满':r.enabled?'自动任务已开启':'未开启'}}
     </span>
     <small v-if="r.message!==r.failure?.detail">{{r.message}}</small><small v-if="r.last&&!r.failure&&!r.checkFailure">最近更新 {{fmt(r.last)}}</small>
     <small v-if="r.failure" class="danger">失败环节 {{r.failure.stage}}<template v-if="r.failure.httpStatus"> · HTTP {{r.failure.httpStatus}}</template><br/>{{fmt(r.failure.at)}} · {{r.failure.detail}}</small>
     <small v-if="r.checkFailure" class="danger">核对查询失败<template v-if="r.checkFailure.httpStatus"> · HTTP {{r.checkFailure.httpStatus}}</template><br/>{{fmt(r.checkFailure.at)}} · {{r.checkFailure.detail}}</small>
     <small v-if="r.checking&&r.nextCheck">下次只读核对 {{fmt(r.nextCheck)}}</small>
     <el-popover v-if="r.bosses.length" placement="bottom" :width="260">
      <template #reference><button class="link">查看 Boss 列表</button></template>
      <div v-for="b in r.bosses" :key="b.id" class="boss-preview"><b>{{b.name}}</b><small>{{!b.unlocked?'未解锁':!b.canChallenge?'当前不可挑战':b.free?'可免费挑战':'需要挑战书'}}</small></div>
     </el-popover>
    </td>
    <td>{{r.contribution??'—'}} / {{r.limit??'—'}}</td><td>可用 {{r.books??'—'}}<small>背包 {{r.inventoryBooks??'未查询'}}</small></td>
    <td><el-switch :model-value="r.enabled" :aria-label="r.name+'每日自动挑战'" :disabled="preview||pending(r)||(!r.enabled&&!r.ready)" @change="act(r,'configure',{enabled:!r.enabled,useBooks:r.useBooks})"/><small v-if="r.next&&r.ready&&!r.needsReview">下次 {{fmt(r.next)}}</small></td>
    <td><el-checkbox :model-value="r.useBooks" :aria-label="r.name+'自动使用帮派挑战书'" :disabled="preview||pending(r)" @change="act(r,'configure',{enabled:r.enabled,useBooks:!r.useBooks})">自动使用</el-checkbox><small v-if="r.bookTarget">目标 {{r.bookTarget.name}} · Lv.{{r.bookTarget.level}}</small><small v-else>查询状态后显示目标</small></td>
    <td><div class="inline">
     <button class="link" :disabled="preview||pending(r)||!r.ready" @click="act(r,'refresh')">查询状态</button>
     <el-button v-if="r.checking" plain :disabled="preview||pending(r)||!r.ready" @click="act(r,'verify')">立即核对</el-button>
     <el-button v-if="r.needsReview" type="warning" plain :disabled="preview||pending(r)" @click="act(r,'resolve')">核对后继续</el-button>
     <el-button v-else type="primary" plain data-boss="run" :data-id="r.id" :disabled="preview||pending(r)||!r.ready||r.resting" @click="act(r,'run')">执行一轮</el-button>
    </div></td>
   </tr>
  </tbody>
 </table></div>
 <div v-if="error||!rows.length" class="empty">{{error||(loading?'正在读取…':'暂无游戏账号')}}</div>
</section>
</template>
