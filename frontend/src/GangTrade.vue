<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from 'vue'
import {ArrowRight,ArrowLeftRight,ClipboardCheck,ExternalLink,History,RefreshCw,ShieldAlert} from 'lucide-vue-next'
import {ElMessage} from 'element-plus'
import {confirmAction,fmt,message,preview,request} from './core'

type Account={id:string;name:string;ownerName?:string;ready:boolean;busy:boolean}
type Item={itemType:string;itemId:string;name:string;quantity:number}
type Inventory={gangId:string;items:Item[]}
type Trade={
 id:string;sellerId:string;sellerName:string;buyerId:string;buyerName:string;gangId:string
 itemType:string;itemId:string;name:string;quantity:number;price:number;total:number;balance:number|null
 status:'ready'|'running'|'success'|'failed'|'review'|'cancelled'|'expired'|'resolved'
 message:string;listingId:string|null;gapMs:number|null;expiresAt:number;updatedAt:number;cancelAt?:number
}
type Snapshot={accounts:Account[];trades:Trade[];serverTime:number}
const labels={ready:'待确认',running:'交易中',success:'已成交',failed:'未成交',review:'待核对',cancelled:'已下架',expired:'已过期',resolved:'已核对'}
const kinds:Record<string,string>={chest:'宝箱',material:'材料',equipment:'装备',outfit:'时装',bead:'魂珠',consumable:'消耗品',skill_book:'技能书',weapon_book:'武器书',zodiac_core:'称号'}
const number=(n:number)=>n.toLocaleString('zh-CN')
const key=(i:Item)=>i.itemType+':'+i.itemId
const label=(a:Account)=>a.name+' · '+a.id+(a.ownerName?' · '+a.ownerName:'')
const unavailable=(a:Account)=>!a.ready||a.busy
const snapshot=shallowRef<Snapshot>(),inventory=shallowRef<Inventory>(),quote=shallowRef<Trade>()
const accounts=computed(()=>snapshot.value?.accounts??[])
const history=computed(()=>snapshot.value?.trades.filter(t=>!['ready','expired'].includes(t.status))??[])
const sellerId=ref(''),buyerId=ref(''),selected=ref(''),quantity=ref('1'),price=ref('')
const seller=computed(()=>accounts.value.find(a=>a.id===sellerId.value))
const buyer=computed(()=>accounts.value.find(a=>a.id===buyerId.value))
const item=computed(()=>inventory.value?.items.find(i=>key(i)===selected.value))
const repeatedNames=computed(()=>{
 const seen=new Set<string>(),duplicate=new Set<string>()
 for(const i of inventory.value?.items??[]){
  if(seen.has(i.name))duplicate.add(i.name)
  seen.add(i.name)
 }
 return duplicate
})
const itemName=(i:Item)=>i.itemType==='equipment'||repeatedNames.value.has(i.name)?i.name+' #'+i.itemId:i.name
const limit=computed(()=>Math.min(item.value?.quantity??0,100000))
const positive=(s:string,max:number)=>/^[1-9]\d*$/.test(s)&&Number(s)<=max
const validQuantity=computed(()=>positive(quantity.value,limit.value))
const validPrice=computed(()=>positive(price.value,1000000))
const total=computed(()=>validPrice.value&&validQuantity.value?Number(quantity.value)*Number(price.value):0)
const reading=ref(false),posting=ref(''),error=ref(''),offline=ref(''),dialog=ref(false)
const now=ref(0),remaining=computed(()=>Math.max(0,Math.ceil(((quote.value?.expiresAt??0)-now.value)/1000)))
const locked=computed(()=>!!posting.value||preview.value||!!offline.value)
const needsReview=(id:string)=>history.value.some(t=>t.sellerId===id&&t.status==='review')
const available=computed(()=>seller.value&&buyer.value&&!unavailable(seller.value)&&!unavailable(buyer.value)&&
 sellerId.value!==buyerId.value&&!needsReview(sellerId.value))
const canPrepare=computed(()=>available.value&&!locked.value&&!reading.value&&item.value&&total.value>0)
const risk='挂单对全帮派公开。其他成员可能抢先购买，已成交的物品无法追回。'
const endpoint='gang-trade'
let disposed=false,seq=0,readSeq=0,offset=0,timer:number,clock:number
function tick(){now.value=performance.now()+offset}
async function load(){
 if(disposed||document.hidden)return
 clearTimeout(timer)
 const current=++seq
 try{
  const data=await request<Snapshot>(endpoint)
  if(current!==seq)return
  snapshot.value=data
  offset=data.serverTime-performance.now()
  tick()
  offline.value=''
 }catch(e){if(current===seq)offline.value=message(e)}
 finally{
  if(current===seq)timer=window.setTimeout(load,history.value.some(t=>t.status==='running')?1200:8000)
 }
}
onMounted(()=>{
 document.addEventListener('visibilitychange',load)
 clock=window.setInterval(tick,500)
 void load()
})
onBeforeUnmount(()=>{
 disposed=true
 seq++
 readSeq++
 clearTimeout(timer)
 clearInterval(clock)
 document.removeEventListener('visibilitychange',load)
})
function resetPrice(){
 quantity.value='1'
 price.value=''
 error.value=''
}
async function readItems(){
 if(locked.value)return
 const current=++readSeq
 inventory.value=undefined
 selected.value=''
 resetPrice()
 if(buyerId.value===sellerId.value)buyerId.value=''
 if(!seller.value||unavailable(seller.value)){reading.value=false;return}
 reading.value=true
 try{
  const data=await request<Inventory>(endpoint,{action:'inventory',sellerId:sellerId.value})
  if(current===readSeq)inventory.value=data
 }catch(e){if(current===readSeq)error.value=message(e)}
 finally{if(current===readSeq)reading.value=false}
}
async function prepare(){
 if(!canPrepare.value||!item.value||!inventory.value||disposed)return
 const draft={sellerId:sellerId.value,buyerId:buyerId.value,itemType:item.value.itemType,
  itemId:item.value.itemId,quantity:Number(quantity.value),price:Number(price.value)}
 posting.value='prepare'
 error.value=''
 try{
  const {trade}=await request<{trade:Trade}>(endpoint,{action:'prepare',...draft})
  if(disposed)return
  tick()
  if(trade.status!=='ready'||!trade.id||trade.name!==item.value?.name||trade.gangId!==inventory.value.gangId||trade.total!==total.value||
   trade.balance===null||trade.balance<trade.total||!(trade.expiresAt>now.value)||
   Object.entries(draft).some(([k,v])=>trade[k as keyof Trade]!==v))
   throw Error('交易条件已变化，请重新读取物品并核对')
  quote.value=trade
  dialog.value=true
 }catch(e){error.value=message(e)}
 finally{posting.value=''}
}
async function execute(){
 const trade=quote.value
 tick()
 if(disposed||locked.value||!dialog.value||!trade||!remaining.value||!available.value)return
 posting.value='execute'
 clearTimeout(timer)
 timer=window.setTimeout(load,1000)
 dialog.value=false
 quote.value=undefined
 error.value=''
 try{
  const result=await request<{trade:Trade}>(endpoint,{action:'execute',id:trade.id,confirm:true})
  if(disposed)return
  if(result.trade.status==='success')ElMessage.success('挂单 #'+result.trade.listingId+' 已成交，买家已购入 '+trade.name+' × '+number(trade.quantity))
  else if(result.trade.status!=='running')error.value=result.trade.message
 }catch(e){
  error.value=message(e)+'。请先核对交易记录和官网挂单，避免重复上架。'
 }finally{
  inventory.value=undefined
  selected.value=''
  price.value=''
  quantity.value='1'
  await load()
  posting.value=''
 }
}
async function resolve(trade:Trade){
 if(disposed||locked.value||trade.status!=='review')return
 try{
  await confirmAction('请先在官网核对「'+trade.name+'」的成交记录和剩余挂单。确认后仅解除天台对该笔交易的限制，不会买入或下架。','已在官网核对交易？')
 }catch{return}
 if(disposed||locked.value)return
 posting.value=trade.id
 error.value=''
 try{await request(endpoint,{action:'resolve',id:trade.id,confirm:true})}
 catch(e){ElMessage.error(message(e))}
 finally{await load();posting.value=''}
}
</script>
<template>
<div v-if="offline" class="warning" role="alert">{{offline}} <button class="link" @click="load">重新加载</button></div>
<section class="trade panel">
 <div class="head">
  <h2><ArrowLeftRight/>帮派拍卖行</h2>
  <a class="link" href="https://www.duanwuqiufenmao.top/qpet/gang" target="_blank" rel="noopener noreferrer">官网帮派<ExternalLink/></a>
 </div>
 <p class="hint">选择两个同帮派账号，双方在天台的登录状态都需有效。预检后确认一次，卖家上架，买家立即购买这笔挂单。</p>
 <div v-if="!snapshot" class="muted">正在读取账号…</div>
 <template v-else>
  <div v-if="accounts.length<2" class="warning">请先在天台登录同一帮派的两个游戏账号。</div>
  <div class="pair">
   <label class="seller">
    <span><b>A</b>卖家账号</span>
    <el-select v-model="sellerId" filterable placeholder="选择卖家" :disabled="locked" @change="readItems">
     <el-option v-for="a in accounts" :key="a.id" :value="a.id" :disabled="unavailable(a)||needsReview(a.id)"
      :label="label(a)+(!a.ready?' · 不可用':a.busy?' · 执行中':needsReview(a.id)?' · 待核对':'')"/>
    </el-select>
   </label>
   <ArrowRight class="arrow"/>
   <label class="buyer">
    <span><b>B</b>买家账号</span>
    <el-select v-model="buyerId" filterable placeholder="选择买家" :disabled="locked" @change="error=''">
     <el-option v-for="a in accounts" :key="a.id" :value="a.id" :disabled="unavailable(a)||a.id===sellerId"
      :label="label(a)+(a.id===sellerId?' · 卖家':!a.ready?' · 不可用':a.busy?' · 执行中':'')"/>
    </el-select>
   </label>
  </div>
  <div class="goods">
   <label class="item">
    <span>上架物品 <em v-if="inventory">共 {{inventory.items.length}} 种</em>
     <button type="button" class="link" :disabled="locked||!seller||unavailable(seller)||reading" @click.prevent="readItems">
      <RefreshCw :class="{spin:reading}"/>刷新物品
     </button>
    </span>
    <el-select v-model="selected" filterable :disabled="locked||!inventory?.items.length||reading" @change="resetPrice"
     :placeholder="reading?'正在读取可上架物品…':inventory?(inventory.items.length?'搜索或选择物品':'暂无可上架物品'):seller?'请刷新物品':'请先选择卖家'">
     <el-option v-for="i in inventory?.items" :key="key(i)" :value="key(i)"
      :label="itemName(i)+' · '+(kinds[i.itemType]||'其他')+' × '+number(i.quantity)"/>
    </el-select>
   </label>
   <label class="quantity">
    <span>数量（件）<button type="button" class="link" :disabled="!item||locked" @click.prevent="quantity=String(limit)">全部</button></span>
    <el-input v-model="quantity" inputmode="numeric" placeholder="请输入件数" :disabled="!item||locked" @input="error=''"/>
   </label>
   <label class="price">
    <span>单价（帮贡 / 件）</span>
    <el-input v-model="price" inputmode="numeric" placeholder="请输入单价" :disabled="!item||locked" @input="error=''"/>
   </label>
  </div>
  <div class="limits">
   <small v-if="inventory">帮派 #{{inventory.gangId}}</small>
   <small :class="{danger:item&&!validQuantity}">数量 1 至 {{number(item?limit:100000)}} 件</small>
   <small :class="{danger:price&&!validPrice}">单价 1 至 1,000,000 帮贡，限整数</small>
  </div>
  <div v-if="error" class="warning" role="alert">{{error}}</div>
  <div v-if="sellerId&&needsReview(sellerId)" class="warning">卖家有待核对的交易，请先查看下方记录。</div>
  <div class="checkout">
   <div>买家支付 <strong>{{total?number(total):'—'}}</strong> 帮贡</div>
   <el-button class="prepare" type="primary" :disabled="!canPrepare" :loading="posting==='prepare'||posting==='execute'" @click="prepare">
    <ClipboardCheck/>{{posting==='execute'?'正在交易…':'预检并核对'}}
   </el-button>
  </div>
  <div class="risk"><ShieldAlert/><span>{{risk}}</span></div>
 </template>
</section>

<section class="panel trade">
 <div class="head">
  <h2><History/>交易记录</h2>
  <button class="link" @click="load"><RefreshCw/>刷新记录</button>
 </div>
 <p v-if="!history.length" class="hint">暂无交易记录。预检不会上架物品或扣除帮贡。</p>
 <template v-else>
  <p class="hint">购买间隔从天台收到上架成功回复算起，到发出购买请求为止。成交情况以官网为准。</p>
  <article v-for="r in history" :key="r.id" class="record">
   <div class="record-item">
    <strong>{{r.name}} × {{number(r.quantity)}}</strong>
    <small>{{r.sellerName}}（{{r.sellerId}}） → {{r.buyerName}}（{{r.buyerId}}）</small>
    <small>{{fmt(r.updatedAt)}} · 帮派 #{{r.gangId}}</small>
   </div>
   <div>
    <strong>{{number(r.total)}} 帮贡</strong>
    <small>单价 {{number(r.price)}} 帮贡</small>
   </div>
   <div>
    <span>{{r.listingId?'挂单 #'+r.listingId:'未取得挂单号'}}</span>
    <small>购买间隔 {{r.gapMs==null?'—':r.gapMs===0?'不足 1 毫秒':r.gapMs+' 毫秒'}}</small>
   </div>
   <div class="outcome">
    <span class="status" :class="{ready:r.status==='success',error:r.status==='review'||r.status==='failed',disabled:r.status==='resolved'||r.status==='cancelled'}">{{labels[r.status]}}</span>
    <small>{{r.message}}</small>
    <small v-if="r.status==='running'&&r.cancelAt">约 {{Math.max(0,Math.ceil((r.cancelAt-now)/1000))}} 秒后尝试下架</small>
    <button v-if="r.status==='review'" class="link" :disabled="locked" @click="resolve(r)">已在官网核对</button>
   </div>
  </article>
 </template>
</section>

<el-dialog v-model="dialog" title="确认上架并购买" width="min(470px,92vw)" :close-on-click-modal="false" @closed="!dialog&&(quote=undefined)">
 <template v-if="quote">
  <div class="review">
   <div><span>卖家 A</span><b>{{quote.sellerName}}（{{quote.sellerId}}）</b></div>
   <div><span>买家 B</span><b>{{quote.buyerName}}（{{quote.buyerId}}）</b></div>
   <div><span>所在帮派</span><b>#{{quote.gangId}}</b></div>
   <div><span>上架物品</span><b>{{itemName(quote)}} × {{number(quote.quantity)}}</b></div>
   <div><span>单价</span><b>{{number(quote.price)}} 帮贡 / 件</b></div>
   <div><span>买家可用</span><b>{{number(quote.balance??0)}} 帮贡</b></div>
   <div class="pay"><span>买家将支付</span><strong>{{number(quote.total)}} 帮贡</strong></div>
  </div>
  <div class="warning">{{risk}}若买入明确失败，卖家会立即尝试下架剩余物品。</div>
  <div class="actions">
   <small>{{remaining?'请在 '+remaining+' 秒内确认':'预检已过期，请重新核对'}}</small>
   <el-button @click="dialog=false">取消</el-button>
   <el-button type="primary" class="execute" :disabled="locked||!remaining||!available" @click="execute">确认交易</el-button>
  </div>
 </template>
</el-dialog>
</template>

<style scoped>
.trade{container-type:inline-size}
.trade .warning+.warning{margin-top:8px}
.pair,.goods,.record{display:grid;gap:18px;align-items:start}
.pair{grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);margin:18px 0 22px}
.arrow{color:var(--soft);align-self:end;margin-bottom:9px}
.pair label>span,.goods label>span,.limits,.checkout,.risk,.review div{display:flex;align-items:center;gap:8px}
.pair b{display:grid;place-items:center;width:22px;height:22px;border-radius:7px;color:var(--brand);background:var(--light)}
.goods{grid-template-columns:minmax(0,2fr) repeat(2,minmax(0,1fr))}
.goods label>span{min-height:21px}
.goods .link{margin-left:auto}
.limits{gap:5px 18px;flex-wrap:wrap;margin:10px 0 18px}
.checkout{justify-content:space-between;flex-wrap:wrap;margin-top:14px;padding:15px 17px;border-radius:12px;background:var(--wash,#f8f9fc)}
strong,.review b,.trade .record{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.checkout strong{font-size:22px;color:var(--brand);margin:0 4px}
.risk{align-items:flex-start;color:var(--soft);font-size:13px;margin-top:13px;line-height:1.55}
.risk svg{margin-top:1px;color:var(--el-color-warning)}
.record{border-top:1px solid var(--line);grid-template-columns:minmax(0,1.35fr) minmax(0,.75fr) minmax(0,.9fr) minmax(0,1.2fr);padding:16px 0}
.record:last-child{padding-bottom:0}
.record small,.outcome .link{margin-top:5px}
.review{display:grid;gap:11px;margin-bottom:14px}
.review div{justify-content:space-between}
.review div span{white-space:nowrap;color:var(--soft)}
.review b{text-align:right}
.pay{margin-top:3px;padding-top:12px;border-top:1px solid var(--line)}
.pay strong{color:var(--brand);font-size:20px}
@container(max-width:740px){
 .goods,.record{grid-template-columns:repeat(2,minmax(0,1fr))}
 .item,.record-item,.outcome{grid-column:1/-1}
 .record{gap:10px}
}
@container(max-width:510px){
 .pair{grid-template-columns:minmax(0,1fr);gap:14px;margin:12px 0 16px}
 .arrow{display:none}
 .goods{gap:14px 10px}
 .checkout{padding:12px 14px}
 .checkout .el-button{width:100%}
}
@media(max-width:480px){.actions small{flex-basis:100%}}
</style>
