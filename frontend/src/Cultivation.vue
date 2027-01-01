<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from 'vue'
import {ElMessage} from 'element-plus'
import {BookOpen,TreeDeciduous,ExternalLink,RefreshCw,Search,Users,Play,ShieldAlert} from 'lucide-vue-next'
import {fmt,message,preview,request,preference} from './core'

type Mode='meridian'|'insight'
type Action='on'|'run'|'off'|'stop'|'refresh'|'resolve'
type Row={
 id:string;name:string;ownerName?:string;ready:boolean;enabled:boolean;busy:boolean;blocked:boolean
 review:boolean;reviewId:string;done:boolean;last:number;next:number;message:string;detail:string
 free:number|null;limit:number|null;count:number|null;capacity:number|null;buyCoupon:boolean;rewardType:string
 available?:number|null;completed?:number|null;dailyLimit?:number|null
 balance?:number|null;cost?:number|null;spent?:number|null
}
type Snapshot={serverTime:number;rewardTypes:Record<string,string>;rows:Row[]}
const titles={meridian:'紫府传法',insight:'菩提悟道'}
const labels={on:'开启每日',run:'立即执行',off:'关闭每日',stop:'停止本次',refresh:'查询进度',resolve:'已在官网核对'}
const amount=(n?:number|null)=>n==null?'—':n.toLocaleString('zh-CN')
const insightRule='先用免费次数，再消耗已有菩提贡献，直到达到当日上限或余额不足一次。不使用悟道符，不献祭物品。'
const mode=preference<Mode>('cultivation-mode','meridian',['meridian','insight']),isMeridian=computed(()=>mode.value==='meridian')
const official=computed(()=>'https://www.duanwuqiufenmao.top/qpet/'+(isMeridian.value?'meridian':'mercenaries'))
const buyCoupon=ref(true),rewardType=ref('')
const snapshot=shallowRef<Snapshot>()
const rows=computed(()=>snapshot.value?.rows??[])
const rewardNames=computed(()=>snapshot.value?.rewardTypes??{})
const error=ref(''),posting=ref<Action>(),loading=ref(false)
const clock=ref(0)
let offset=0,timer:number,ticker:number,version=0,disposed=false
const tick=()=>{clock.value=performance.now()+offset}
const remaining=(until:number)=>Math.max(0,Math.ceil((until-clock.value)/1000))
const accountKey=(r:Row)=>JSON.stringify([r.id,r.name,r.ownerName])
const searches=ref({meridian:'',insight:''}),picks=ref<Record<Mode,Set<string>>>({meridian:new Set(),insight:new Set()})
const selected=computed(()=>picks.value[mode.value])
const chosen=computed(()=>rows.value.filter(r=>selected.value.has(accountKey(r))))
const filtered=computed(()=>{
 const term=searches.value[mode.value].trim().toLowerCase()
 return rows.value.filter(r=>!term||[r.name,r.id,r.ownerName].some(f=>f?.toLowerCase().includes(term)))
})
const marked=computed(()=>filtered.value.filter(r=>selected.value.has(accountKey(r))).length)
const allMarked=computed(()=>!!filtered.value.length&&marked.value===filtered.value.length)
const review=shallowRef<{action:Action;targets:Row[]}>()
const locked=computed(()=>!!posting.value||!!review.value||preview.value||!!error.value)
const limited=(list:Row[],action:Action)=>list.filter(r=>{
 if(action==='off')return r.enabled
 if(action==='stop')return r.busy
 if(action==='resolve')return r.review&&r.reviewId&&!r.busy&&!r.blocked
 return r.ready&&!r.busy&&!r.blocked&&(!r.review||action==='refresh')
})
const eligible=(a:Action)=>limited(chosen.value,a)
const risk=computed(()=>isMeridian.value
 ?'背包满时，先升级已装配的最低级真诀，同级按先乾后坤的孔位顺序。未装配时均衡培养每种最好的真诀。融炼会消耗重复真诀，保留已锁定、已装配及每种最好的备份。'
 :'保留全部金色（卓越）、未知品质及锁定、培养位、出战、修炼中的佣兵。其余非金色佣兵全部分解，包括现有库存、高悟性和已培养的伙伴。分解无法撤销。')
const rule=computed(()=>isMeridian.value
 ?buyCoupon.value?'每个账号每天最多按官网标价花帮贡买 1 张传法符，多开 1 轮，保留原有传法符。':'只用免费轮次，不花帮贡买符，不动原有传法符。'
 :insightRule+(rewardType.value?'可领取的福利和保底奖励都选「'+rewardNames.value[rewardType.value]+'」。':'保留福利和保底的自选机会，留待手动选择。'))
function toggle(r:Row,on:boolean){
 if(on)selected.value.add(accountKey(r))
 else selected.value.delete(accountKey(r))
}
function chooseAll(on:boolean){for(const r of filtered.value)toggle(r,on)}
async function load(){
 if(disposed||document.hidden)return
 clearTimeout(timer)
 const current=++version
 loading.value=true
 try{
  const data=await request<Snapshot>('cultivation?mode='+mode.value)
  if(current!==version)return
  snapshot.value=data
  offset=Math.max(offset,data.serverTime-performance.now())
  tick()
  const valid=new Set(data.rows.map(accountKey))
  for(const key of selected.value)if(!valid.has(key))selected.value.delete(key)
  if(!isMeridian.value&&rewardType.value&&!Object.hasOwn(rewardNames.value,rewardType.value)){
   review.value=undefined
   rewardType.value=''
  }
  error.value=''
 }catch(e){if(current===version)error.value=message(e)}
 finally{
  if(current===version){
   loading.value=false
   timer=window.setTimeout(load,rows.value.some(r=>r.busy)?1600:8000)
  }
 }
}
function switchMode(next:Mode){
 if(posting.value||review.value||mode.value===next)return
 mode.value=next
 snapshot.value=undefined
 error.value=''
 void load()
}
onMounted(()=>{
 document.addEventListener('visibilitychange',load)
 ticker=window.setInterval(tick,500)
 void load()
})
onBeforeUnmount(()=>{
 disposed=true
 version++
 clearTimeout(timer)
 clearInterval(ticker)
 document.removeEventListener('visibilitychange',load)
})
function act(action:Action,row?:Row){
 if(locked.value||disposed)return
 const targets=row?limited([row],action):eligible(action)
 if(!targets.length)return
 if(action==='on'||action==='run'||action==='resolve'||action==='off')review.value={action,targets}
 else void submit(action,targets)
}
async function submit(action:Action,targets:Row[]){
 if(disposed||posting.value||preview.value||error.value)return
 const allowed=limited(rows.value,action)
 if(!targets.every(r=>allowed.some(a=>accountKey(a)===accountKey(r)&&(action!=='resolve'||a.reviewId===r.reviewId)))){
  review.value=undefined
  ElMessage.warning('账号状态已变化，请核对后再试')
  return
 }
 posting.value=action
 review.value=undefined
 try{
  await request('cultivation',{action,mode:mode.value,accounts:targets.map(r=>r.id),confirm:true,
   buyCoupon:isMeridian.value&&buyCoupon.value,rewardType:isMeridian.value?'':rewardType.value,
   ...(action==='resolve'?{reviewId:targets[0].reviewId}:{})})
  if(!disposed)ElMessage.success(labels[action]+' · 已提交 '+targets.length+' 个账号')
 }catch(e){if(!disposed)ElMessage.error(message(e))}
 finally{await load();posting.value=undefined}
}
</script>
<template>
<section class="panel cultivation">
 <div class="head">
  <div class="tabs" role="group" aria-label="选择玩法">
   <button data-mode="meridian" :aria-pressed="isMeridian" :disabled="!!posting" @click="switchMode('meridian')"><BookOpen/>紫府传法</button>
   <button data-mode="insight" :aria-pressed="!isMeridian" :disabled="!!posting" @click="switchMode('insight')"><TreeDeciduous/>菩提悟道</button>
  </div>
  <a class="link" target="_blank" rel="noopener noreferrer" :href="official">官网{{isMeridian?'紫府':'悟道'}}<ExternalLink/></a>
 </div>
 <div class="settings">
  <div>
   <h2>{{isMeridian?'免费传法与均衡融炼':'每日悟道与自动领奖'}}</h2>
   <p class="hint">{{isMeridian?'用完每日免费轮次，接续已开始的传法，自动收取真诀。':insightRule}}</p>
  </div>
  <label v-if="isMeridian" class="coupon">
   <el-switch v-model="buyCoupon" aria-label="使用帮贡加购传法符" :disabled="locked"/>
   每日花帮贡加购 1 张传法符
  </label>
  <div v-else class="reward">
   <span>福利和保底奖励</span>
   <el-select v-model="rewardType" :disabled="locked" aria-label="福利和保底奖励" placeholder="保留自选机会">
    <el-option value="" label="保留自选机会"/>
    <el-option v-for="(name,id) in rewardNames" :key="id" :value="id" :label="'自动领取 · '+name"/>
   </el-select>
  </div>
 </div>
 <div class="warning risk"><ShieldAlert/><span>{{risk}}</span></div>
 <small class="note">开启每日后立即执行，此后每天北京时间 00:10 自动执行。「立即执行」只采用本次选项，不更改每日计划。</small>
</section>

<section class="panel cultivation">
 <div class="head">
  <h2><Users/>游戏账号 <sup>{{rows.filter(r=>r.enabled).length}} / {{rows.length}} 已开启每日</sup></h2>
  <div class="tools">
   <el-input v-model="searches[mode]" :prefix-icon="Search" clearable placeholder="搜索账号、编号或所属用户" aria-label="搜索账号"/>
   <button class="icon-btn" :disabled="loading" @click="load" aria-label="刷新列表" title="刷新列表"><RefreshCw :class="{spin:loading}"/></button>
  </div>
 </div>
 <div v-if="error" role="alert" class="warning note">{{error}} <button class="link" @click="load">重新加载</button></div>
 <template v-if="rows.length">
  <div class="toolbar">
   <div class="selection">
    <el-checkbox :model-value="allMarked" :indeterminate="marked>0&&!allMarked" :disabled="locked||!filtered.length" @change="chooseAll(!!$event)">{{searches[mode]?'全选结果':'全选'}}</el-checkbox>
    <span>已选 <b>{{chosen.length}}</b> 个{{chosen.length>marked?'，含筛选外 '+(chosen.length-marked)+' 个':''}}</span>
    <button class="link" :disabled="locked||!chosen.length" @click="selected.clear()">清空</button>
   </div>
   <div class="operations">
    <el-button v-for="a in (['refresh','stop','off','on','run'] as const)" :key="a" :data-action="a"
     :type="a==='on'||a==='run'?'primary':undefined" :plain="a==='on'" :loading="posting===a"
     :disabled="locked||!eligible(a).length" @click="act(a)">
     <Play v-if="a==='run'&&posting!==a"/>{{labels[a]}}<template v-if="eligible(a).length&&eligible(a).length!==chosen.length"> ({{eligible(a).length}})</template>
    </el-button>
   </div>
  </div>
  <small v-if="chosen.length&&eligible('run').length!==chosen.length" class="note">{{eligible('run').length}} 个可执行。任务中、待核对及不可用的账号会跳过。</small>
  <table v-if="filtered.length">
   <thead><tr><th>游戏账号</th><th>每日计划</th><th>{{isMeridian?'免费剩余 / 总计':'已悟道 / 日上限'}}</th><th>{{isMeridian?'真诀背包':'佣兵收藏'}}</th><th>进度与结果</th></tr></thead>
   <tbody>
    <tr v-for="r in filtered" :key="r.id" :class="{picked:selected.has(accountKey(r))}">
     <td class="account">
      <el-checkbox :model-value="selected.has(accountKey(r))" :disabled="locked" @change="toggle(r,!!$event)">
       <b>{{r.name}}</b><small>{{r.id}}{{r.ownerName?' · '+r.ownerName:''}}</small>
      </el-checkbox>
     </td>
     <td class="plan">
      <b :class="{good:r.enabled}">{{r.enabled?'每日 00:10':'未开启'}}</b>
      <small v-if="r.enabled">{{isMeridian?(r.buyCoupon?'加购 1 张符':'仅免费轮次'):r.rewardType?'自选 '+(rewardNames[r.rewardType]||r.rewardType):'保留自选机会'}}</small>
     </td>
     <td class="free">
      <template v-if="isMeridian">
       <small class="mobile-title">免费剩余 / 总计</small>
       <b>{{r.free??'—'}}</b> / {{r.limit??'—'}} 轮
       <div v-if="r.limit&&r.free!=null" class="meter"><i :style="{width:Math.min(100,100*r.free/r.limit)+'%'}"/></div>
      </template>
      <template v-else>
       <small class="mobile-title">已悟道 / 日上限</small>
       <b>{{amount(r.completed)}}</b> / {{amount(r.dailyLimit)}} 次
       <div v-if="r.dailyLimit&&r.completed!=null" class="meter"><i :style="{width:Math.min(100,100*r.completed/r.dailyLimit)+'%'}"/></div>
       <small>还可悟道 {{amount(r.available)}} 次</small>
       <small>免费剩余 {{amount(r.free)}} 次</small>
      </template>
     </td>
     <td class="bag">
      <small class="mobile-title">{{isMeridian?'真诀背包':'佣兵收藏'}}</small>
      <b :class="{danger:r.capacity!=null&&r.count!=null&&r.count>=r.capacity}">{{r.count??'—'}}</b> / {{r.capacity??'—'}}
     </td>
     <td class="report">
      <div class="progress">
       <span class="status" :class="{error:r.review,ready:r.done&&!r.busy&&!r.review,disabled:!r.review&&!r.busy&&!r.done}">
        {{r.review?'待核对':r.busy?'执行中':!r.ready?'请启用并登录':r.blocked?'其他任务占用':r.done?'今日已完成':r.last?'未执行':'未查询'}}
       </span>
       <b v-if="r.busy&&r.next>0">{{remaining(r.next)?'剩 '+remaining(r.next)+' 秒':'即将继续'}}</b>
       <button v-if="r.review" class="link" :disabled="locked||!limited([r],'resolve').length" @click="act('resolve',r)">已在官网核对</button>
       <button v-else-if="r.busy" class="link" :disabled="locked" @click="act('stop',r)">停止本次</button>
      </div>
      <div v-if="r.message">{{r.message}}</div>
      <small v-if="!isMeridian&&r.balance!=null">菩提贡献 {{amount(r.balance)}} · {{amount(r.cost)}} / 次 · 今日天台已用 {{amount(r.spent)}}</small>
      <small v-if="r.detail&&r.detail!==r.message">{{r.detail}}</small>
      <small v-if="!r.busy&&!r.review&&r.enabled&&r.next">下次执行 {{fmt(r.next)}}</small>
      <small v-else-if="!r.busy&&r.last">最近更新 {{fmt(r.last)}}</small>
     </td>
    </tr>
   </tbody>
  </table>
  <div v-else class="empty">没有匹配的账号</div>
 </template>
 <div v-else-if="!error" class="empty">{{loading?'正在读取账号…':'暂无游戏账号'}}</div>
</section>

<el-dialog :model-value="!!review" :title="titles[mode]+' · '+(review?labels[review.action]:'')" width="min(500px,94vw)"
 :close-on-click-modal="false" @update:model-value="!$event&&(review=undefined)">
 <div v-if="review" class="review">
  <b>将处理以下 {{review.targets.length}} 个账号</b>
  <div class="targets">
   <div v-for="r in review.targets" :key="r.id">{{r.name}}（{{r.id}}）{{r.ownerName?' · '+r.ownerName:''}}</div>
  </div>
  <template v-if="review.action==='on'||review.action==='run'">
   <p>{{review.action==='on'?'保存当前选项，立即执行，并在每天北京时间 00:10 自动执行。':'按当前选项执行一次，保留原来的每日计划。'}}</p>
   <b>{{rule}}</b>
   <p class="warning">{{risk}}</p>
  </template>
  <p v-else-if="review.action==='resolve'" class="warning">请先在官网核对本次操作结果。确认后仅解除限制，不会重发该操作。每日计划保留，今天如需继续请手动执行。</p>
  <p v-else>停止当前任务并关闭每日计划，已经提交的操作仍可能生效。</p>
  <div class="actions">
   <el-button @click="review=undefined">取消</el-button>
   <el-button data-action="confirm" type="primary" :disabled="preview||!!error||!!posting" @click="submit(review.action,review.targets)">{{review.action==='resolve'?'确认已核对':'确认'+labels[review.action]}}</el-button>
  </div>
 </div>
</el-dialog>
</template>

<style scoped>
.cultivation{container-type:inline-size}
.tabs,.tabs button,.settings,.coupon,.reward,.tools,.toolbar,.selection,.operations,.progress,.risk{display:flex;align-items:center;gap:10px}
.tabs{gap:4px;padding:4px;background:var(--wash,#f6f7fc);border-radius:12px}
.tabs button{padding:10px 16px;border-radius:9px;color:var(--soft);font-weight:600}
.tabs button[aria-pressed=true]{color:var(--brand);background:var(--surface,#fff);box-shadow:0 2px 6px #19153f14}
.tabs button svg{width:17px;height:17px}
.settings,.toolbar{justify-content:space-between;flex-wrap:wrap;gap:12px 18px;margin:20px 0 14px}
.settings .hint{margin:4px 0 0}
.settings .coupon,.reward{flex-direction:row;flex-wrap:wrap;gap:8px}
.reward .el-select{width:180px}
.risk{align-items:flex-start}
.risk svg{margin-top:2px}
.note{margin-top:12px}
.tools{max-width:100%;gap:6px}
.tools .el-input{width:232px;max-width:calc(100% - 38px)}
.selection{font-size:13px;color:var(--soft);gap:14px;flex-wrap:wrap}
.selection b,.progress b{color:var(--brand)}
.operations,.progress{flex-wrap:wrap;gap:8px}
.operations .el-button{padding-inline:13px}
table{table-layout:fixed;white-space:normal;margin-top:16px}
th:nth-child(1){width:21%}
th:nth-child(2){width:16%}
th:nth-child(3){width:15%}
th:nth-child(4){width:13%}
td{overflow-wrap:anywhere;line-height:1.6}
td small{max-width:none}
td.account .el-checkbox{height:auto;max-width:100%;white-space:normal;line-height:1.5}
td.account :deep(.el-checkbox__label){min-width:0}
td.account :deep(.el-checkbox__input){flex:none}
tr.picked td{background:color-mix(in srgb,var(--light) 40%,transparent)}
tr:last-child td{border-bottom:none}
.mobile-title{display:none}
.meter{margin-top:5px;max-width:80px;height:4px;border-radius:4px;background:var(--line);overflow:hidden}
.meter i{display:block;height:100%;background:var(--brand);border-radius:inherit}
.report .progress{margin-bottom:5px}
.review{display:grid;gap:12px;line-height:1.65;overflow-wrap:anywhere}
.targets{max-height:22vh;overflow-y:auto;padding:10px 14px;border:1px solid var(--line);border-radius:10px;line-height:1.8}
.review .actions{margin:4px 0 0}
@container(max-width:800px){
 .toolbar{gap:6px}
 .operations .el-button{padding-inline:11px}
 table,tbody{display:block}
 thead{display:none}
 tr{display:grid;grid-template-columns:1fr 1fr;gap:10px 12px;padding:14px 8px;border-top:1px solid var(--line)}
 td{min-width:0;padding:0;border:0}
 tr.picked{background:color-mix(in srgb,var(--light) 40%,transparent)}
 tr.picked td{background:none}
 .plan,.bag{text-align:right}
 .mobile-title{display:block;margin:0 0 2px}
 .report{grid-column:1/-1}
 .progress button{margin-left:auto}
}
@container(max-width:530px){
 .settings{margin-top:14px}
 .tabs{width:100%}
 .tabs button{justify-content:center;flex:1;padding:9px 4px;gap:6px}
 .head>.link{margin-left:auto}
 .tools{width:100%}
 .tools .el-input{width:100%}
 .toolbar{margin-top:12px}
 .selection{gap:10px}
 .operations{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));width:100%}
 .operations .el-button{padding-inline:3px;font-size:13px}
 .operations .el-button:last-child{grid-column:1/-1}
 .risk{padding-inline:12px}
 .risk svg{display:none}
 .reward{width:100%}
 .reward .el-select{width:100%}
}
</style>
