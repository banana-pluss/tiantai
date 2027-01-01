<script setup lang="ts">
import {computed} from 'vue'
import {ElAlert} from 'element-plus'
import {MapPinned,Check,Flag,SlidersHorizontal,ChevronDown,Save} from 'lucide-vue-next'
import {busy,preview,detail,fmt,request,query,run,confirmAction,refresh,type Territory} from './core'
import TerritoryMap from './TerritoryMap.vue'

const props=defineProps<{draft:Territory;count:number;heldMaps:Set<string>;dirty:boolean;preheat:boolean}>()
const emit=defineEmits<{change:[];save:[]}>()
const switches=[['autoRegister','报名与攻打'],['skipAttackWhenHasTerritory','已有地盘时暂停报名']] as const
const limits=[['contributionFilterEnabled','贡献值筛选','contributionMin','最低贡献值',0,10000],
 ['duelFilterEnabled','胜率筛选','duelMinRate','最低胜率（%）',1,100],
 ['supplyEnabled','补充体力','supplyMaxAttempts','补体力次数上限',0,60]] as const
const advanced=[['readGapMs','读取间隔（毫秒）',300,10000],['detailTtlMs','详情缓存（毫秒）',5000,60000],
 ['maxWritesPerMinute','每分钟写入次数上限',1,60]] as const
const all=computed(()=>props.count===props.draft.maps.length)
const review=computed(()=>detail.value?.territoryControl.attackReview)
function acknowledge(){
 const account=detail.value?.account,pending=review.value
 if(!account||!pending||preview.value)return
 run('territory-review',async()=>{
  await confirmAction('请先在官网确认「'+pending.mapName+' · '+pending.slotName+'」已结束。确认后将重新读取地盘和次数，并按已保存的设置恢复巡检。','核对攻打结果')
  if(detail.value?.account!==account||review.value?.id!==pending.id)throw Error('账号或待核对记录已变化，请刷新')
  await request('territory/control'+query(account),{action:'acknowledge-attack',attackId:pending.id,confirm:true})
  await refresh()
 },'攻打结果已核对')
}
const hour=(n:number)=>String(n).padStart(2,'0')+':00'
const mode=computed(()=>{
 if(review.value)return '攻打结果待核对，暂停新的报名与攻打'
 if(!props.count)return '未选区域，暂停巡检、报名和攻打'
 if(!props.draft.autoRegister)return '仅巡检，不报名、不攻打'
 if(props.heldMaps.size&&props.draft.skipAttackWhenHasTerritory)return '已有地盘，暂停报名与攻打'
 return '在所选区域自动报名与攻打'
})
function selectAll(){
 const checked=!all.value
 for(const map of props.draft.maps)map.selected=checked
 emit('change')
}
</script>
<template>
<section class="panel patrol">
 <el-alert v-if="review" type="warning" title="有一场攻打未确认结果，已暂停新的报名和攻打" :closable="false">
  <p>{{fmt(review.at)}} · {{review.mapName}} · {{review.slotName}}</p>
  <el-button size="small" :disabled="preview" :loading="busy.has('territory-review')" @click="acknowledge">已在官网核对</el-button>
 </el-alert>
 <div class="head"><h2><MapPinned/>巡检区域 <sup>{{count}} / {{draft.maps.length}}</sup></h2>
  <button class="link" :disabled="preview" @click="selectAll">{{all?'清空选择':'全部选择'}}</button>
 </div>
 <div class="regions" role="group" aria-label="选择巡检区域">
  <button v-for="m in draft.maps" :key="m.slug" :aria-pressed="m.selected" :disabled="preview"
   @click="m.selected=!m.selected;emit('change')">
   <div class="picture"><TerritoryMap :slug="m.slug"/></div>
   <i class="tick"><Check v-if="m.selected"/></i>
   <span v-if="heldMaps.has(m.name)" class="claimed"><Flag/><span>已占领</span></span>
   <b>{{m.name}}</b>
  </button>
 </div>
 <div class="settings">
  <div class="rule" v-for="[key,name] in switches" :key="key">
   <el-switch v-model="draft[key]" :active-text="name" :aria-label="name" :disabled="preview" @change="emit('change')"/>
  </div>
  <div class="rule" v-for="[key,name,field,label,precision,max] in limits" :key="key">
   <el-switch v-model="draft[key]" :active-text="name" :aria-label="name" :disabled="preview" @change="emit('change')"/>
    <div class="value"><small>{{field==='supplyMaxAttempts'?'每轮最多':'最低'}}</small>
    <el-input-number v-model="draft[field]" :aria-label="label" :disabled="preview" controls-position="right" :precision="precision" :step="precision?0.1:1"
     :min="field==='supplyMaxAttempts'?1:0" :max="max" @change="emit('change')"/>
    <small>{{field==='supplyMaxAttempts'?'次':precision?'%':'点'}}</small>
   </div>
  </div>
  <div class="rule">
   <el-switch v-model="draft.restEnabled" active-text="休战期暂停请求" aria-label="休战期暂停请求" :disabled="preview" @change="emit('change')"/>
   <div class="value">
    <template v-for="(key,i) in (['openHourStart','openHourEnd'] as const)" :key="key">
     <small v-if="i">至</small>
     <select v-model="draft[key]" :aria-label="i?'休战结束':'休战开始'" :disabled="preview" @change="emit('change')">
      <option v-for="n in 24" :key="n" :value="n-1">{{hour(n-1)}}</option>
     </select>
    </template>
   </div>
  </div>
 </div>
 <div class="rule smart">
  <el-switch v-model="draft.smartOrder" active-text="智能排序" aria-label="智能排序" :disabled="preview" @change="emit('change')"/>
  <small>同轮候选按胜率 × 每小时贡献从高到低排列，缺少数据的排在后面。<b v-if="draft.smartOrder&&!preheat">需开启下方胜率预热才会生效。</b></small>
 </div>
 <p v-if="draft.autoRegister&&draft.supplyEnabled&&draft.duelFilterEnabled&&preheat" class="hint">
  胜率达标后，开窗前 30 秒内巡检会检查体力。不足 25 点时按需使用背包补给，多个地块共用一次检查。已有地盘时不提前补给。
 </p>
 <details class="advanced">
  <summary><SlidersHorizontal/>请求频率与缓存<ChevronDown/></summary>
  <div class="grid">
   <label v-for="[key,name,min,max] in advanced" :key="key">{{name}}
    <el-input-number v-model="draft[key]" :min="min" :max="max" :disabled="preview" :precision="0" @change="emit('change')"/>
   </label>
  </div>
  <p v-if="draft.maxWritesPerMinute<2" class="hint">直攻需为开战和结算预留 2 次写入。当前上限只能用于抽签报名。</p>
 </details>
 <div class="bottom">
  <small><b v-if="dirty">未保存 · </b>{{mode}}<template v-if="draft.duelFilterEnabled&&!preheat">。胜率筛选未生效，请在下方开启胜率预热与排序</template><template v-else-if="draft.duelFilterEnabled&&count&&draft.autoRegister"> · 仅保留胜率 ≥ {{draft.duelMinRate}}% 的对手</template></small>
  <el-button type="primary" id="terrSave" :disabled="preview" :loading="busy.has('territory')" @click="emit('save')"><Save/>保存抢地盘设置</el-button>
 </div>
</section>
</template>
<style scoped>
.patrol{container-type:inline-size;--surface-bg:var(--surface,#fff)}
.regions{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:12px;margin:17px 0}
.regions button{position:relative;border:1px solid var(--line);border-radius:12px;overflow:hidden;color:var(--soft);background:var(--surface-bg);transition:box-shadow .15s,border-color .15s}
.regions button:hover,.regions [aria-pressed=true]{border-color:var(--brand);color:var(--brand)}
.regions [aria-pressed=true]{background:color-mix(in srgb,var(--light) 50%,var(--surface-bg));box-shadow:0 0 0 .5px var(--brand)}
.picture{aspect-ratio:2.14;opacity:.64;filter:saturate(.65)}
[aria-pressed=true] .picture,button:hover .picture{opacity:1;filter:none}
.regions b{display:block;padding:8px 0;font-weight:600;font-size:13px}
.tick,.claimed,.rule,.value,.bottom,summary{display:flex;align-items:center}
.tick,.claimed{position:absolute;top:6px;justify-content:center;color:white}
.tick{right:6px;width:18px;height:18px;background:#ffffffed;border:1px solid #45547933;border-radius:6px}
[aria-pressed=true] .tick{background:var(--el-color-primary);border:1px solid white;color:var(--surface-bg)}
.tick svg{width:13px;height:13px;stroke-width:3.2}
.claimed{left:5px;gap:3px;background:#087458;font-size:11px;font-weight:600;padding:2px 5px;border-radius:5px}
.claimed svg{width:11px;height:11px;fill:currentColor}
.settings{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:36px}
.rule{min-height:55px;padding:8px 0;gap:6px;flex-wrap:wrap;justify-content:space-between;border-top:1px solid var(--line)}
.rule.smart{justify-content:flex-start;column-gap:20px}
.smart b{color:var(--brand)}
.rule :deep(.el-switch__label){font-size:13px;color:var(--ink)}
.rule :deep(.el-switch__core){min-width:34px}
.value{gap:7px;margin-left:auto}
.value .el-input-number{width:102px}
.value small{font-size:12px}
select{background:var(--surface-bg);color:var(--ink);border:1px solid var(--el-border-color);border-radius:var(--el-border-radius-base);padding:5px;height:32px;font-size:13px}
summary{cursor:pointer;list-style:none;color:var(--soft);gap:7px;font-size:13px;padding:14px 0}
summary:hover,.bottom b{color:var(--brand)}
summary svg{width:15px;height:15px}
[open] summary svg:last-child{transform:rotate(180deg)}
.advanced{border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.advanced .grid{margin:0 0 17px}
.bottom{gap:12px;margin-top:15px;justify-content:space-between}
@container(max-width:820px){
 .regions{grid-template-columns:repeat(4,minmax(0,1fr))}
 .settings{column-gap:18px}
 .rule :deep(.el-switch__label){margin-left:6px}
}
@container(max-width:720px){
 .settings{grid-template-columns:1fr}
 .bottom{flex-wrap:wrap}.bottom .el-button{margin-left:auto}
 .rule{min-height:49px}
}
@container(max-width:470px){
 .regions{grid-template-columns:repeat(12,minmax(0,1fr));gap:8px}
 .regions button{grid-column:span 3}
 .regions button:nth-child(n+5){grid-column:span 4}
 .picture{aspect-ratio:auto;height:clamp(40px,11cqw,54px)}
 .claimed span{position:absolute;clip-path:inset(50%);height:1px;width:1px;overflow:hidden}
 .claimed{width:16px;height:16px}
 .regions b{padding:6px 0;font-size:12px}
 .tick{right:3px;top:3px;width:16px;height:16px;border-radius:5px}
 .claimed{top:3px;left:3px;gap:2px;padding:1px 3px;font-size:10px}
 .value{gap:4px}.value .el-input-number{width:88px}
 .value select{font-size:12px;padding:2px}
 .bottom .el-button{width:100%}
}
</style>
