<script setup lang="ts">
import {ref,computed,onMounted} from 'vue'
import {Globe2,Users,Plus,RefreshCw,Save,Activity} from 'lucide-vue-next'
import {ElMessage} from 'element-plus'
import {page,me,detail,current,egress,preview,run,busy,ask,confirmAction,latency,changeNetwork,testNetwork,refresh,request,type User,type Network} from './core'
import RouteSelect from './RouteSelect.vue'
const users=ref<User[]>([]),creating=ref(false),ips=ref<Record<string,string>>({})
const owner=computed(()=>detail.value?.ownerId&&detail.value.ownerId!==me.value?.id?detail.value.ownerId:'')
const direct=()=>({proxy:'',bindIp:''})
const route=ref<Network>(detail.value?.ownerNetwork||me.value?.network||direct())
const localPort=ref(current.value?.localExit?.port??-1)
const localIp=ref('')
const localOptions=computed(()=>egress.value.flatMap(n=>{
 const match=/^socks5:\/\/127\.0\.0\.1:(2[3-6]\d{3})$/.exec(n.proxy)
 return match&&!n.bindIp?[{port:Number(match[1]),label:n.label}]:[]
}))
function localAction(test:boolean){
 const account=current.value
 if(!account)return
 const port=localPort.value===-1?null:localPort.value
 localIp.value=''
 run('localExit',async()=>{
  const url='account/exit'+(test?'/test':'')+'?account='+encodeURIComponent(account.id)
  const response=await request<{ip?:string}>(url,{port})
  if(test)localIp.value=response.ip||''
  else await refresh()
 },test?'':'已保存「'+account.name+'」的出口')
}
const empty=()=>({username:'',password:'',maxAccounts:4,role:'user',network:direct() as Network})
const draft=ref(empty())
const canEdit=(u:User)=>u.username!=='admin'||me.value?.managesAll
async function load(){
 const res=await request<{users:User[]}>('admin/users')
 users.value=res.users
}
function create(){
 const f=draft.value
 if(!f.username.trim()||f.password.length<8)return ElMessage.warning('请填写用户名和至少 8 位密码')
 run('create',async()=>{
  await request('admin/users',{username:f.username.trim(),password:f.password,role:f.role,maxAccounts:f.role==='admin'?undefined:f.maxAccounts,proxy:f.network.proxy,bindIp:f.network.bindIp})
  creating.value=false;draft.value=empty();await load()
 },'用户已创建')
}
function edit(u:User,action:string,n?:Network){
 const id=u.id
 run('user'+id,async()=>{
  if(action==='delete'){
    await confirmAction('将永久删除「'+u.username+'」并注销登录。其名下 '+u.accountCount+' 个游戏账号将转给 admin，独立出口保持不变，跟随默认的账号改用 admin 的出口。原用户通知配置不转移。','删除面板用户')
    const confirm=await ask('再次确认','输入用户名 '+u.username+' 确认删除')
    if(confirm!==u.username)throw Error('用户名不匹配，已取消删除')
    await request('admin/users/delete',{id,confirm,count:u.accountCount})
    await refresh()
  }else if(action==='password'){
    const password=await ask('重置密码','为 '+u.username+' 设置新密码（8 至 128 位）',true,'',/^.{8,128}$/)
    await request('admin/users/password',{id,password})
  }else if(action==='quota'){
    const num=await ask('修改配额','游戏账号上限（1 至 20）',false,String(u.maxAccounts),/^([1-9]|1\d|20)$/)
    await request('admin/users/update',{id,maxAccounts:Number(num)})
  }else if(action==='toggle'){
    await confirmAction('确定'+(u.enabled?'停用':'启用')+'「'+u.username+'」？')
    await request('admin/users/update',{id,enabled:!u.enabled})
  }else if(action==='network'&&n){
    await changeNetwork(id,n);delete ips.value[id]
  }
  await load()
  ElMessage.success(action==='delete'?'已删除用户，转入 '+u.accountCount+' 个游戏账号':'已更新 '+u.username)
 })
}
function test(id:string){run('test'+id,async()=>{ips.value[id]=await testNetwork(id)})}
onMounted(()=>{
 if(page.value==='users')run('load-users',load)
 if(!preview.value)run('latency',latency)
})
</script>
<template>
<section class="panel" v-if="page==='network'">
 <template v-if="current">
  <div class="head"><h2><Globe2/>游戏账号 · {{current.name}}</h2><sup>仅此账号</sup></div>
  <p class="hint">单独选择的节点优先于用户默认出口。节点离线时请求会失败，不自动切回直连。</p>
  <div class="grid two">
   <label>账号出口
    <el-select id="gameExit" v-model="localPort" filterable :disabled="preview||busy.has('localExit')" @change="localIp=''">
     <el-option label="跟随用户默认出口" :value="-1"/>
     <el-option label="服务器直连" :value="0"/>
     <el-option v-for="node in localOptions" :key="node.port" :label="node.label" :value="node.port"/>
    </el-select>
   </label>
   <label>已保存的出口<b>{{current.localExit?.label||'跟随用户默认出口'}}</b><small v-if="current.exitSummary">当前线路　{{current.exitSummary}}</small></label>
  </div>
  <p v-if="localIp" class="hint good">所选出口 IP　{{localIp}}</p>
  <div class="actions">
   <el-button :disabled="preview||busy.has('localExit')" @click="localAction(true)"><Activity/>测试所选节点</el-button>
   <el-button type="primary" id="saveGameExit" :disabled="preview||busy.has('localExit')" @click="localAction(false)"><Save/>保存此账号出口</el-button>
  </div>
  <hr style="border:0;border-top:1px solid var(--line);margin:24px 0"/>
 </template>
 <div class="head"><h2><Globe2/>用户默认出口 · {{detail?.ownerName||me?.username}}</h2><el-button :disabled="preview" :loading="busy.has('latency')" @click="run('latency',latency)"><RefreshCw/>刷新延迟</el-button></div>
 <p class="hint">影响该用户名下所有跟随默认出口的账号。失落熔炉和光暗核心攻坚开团需要用户默认出口保持直连。</p>
 <div class="grid two"><label>出口节点<RouteSelect v-model="route"/></label><label>当前出口<b>{{detail?.ownerNetwork?.summary||me?.network.summary||'直连'}}</b></label></div>
 <p v-if="ips[owner]" class="hint good">{{ips[owner]}}</p>
 <div class="actions"><el-button :disabled="preview" :loading="busy.has('test'+owner)" @click="test(owner)"><Activity/>测试出口 IP</el-button>
 <el-button :disabled="preview" :loading="busy.has('network')" @click="run('network',async()=>{await confirmAction('将同时更改该用户名下所有跟随默认出口的游戏账号。已单独指定直连或节点的账号不受影响。','保存用户默认出口');await changeNetwork(owner,route);delete ips[owner]},'用户默认出口已保存')"><Save/>保存用户默认出口</el-button></div>
</section>
<section v-else class="panel list">
 <div class="head"><h2><Users/>面板用户 <sup>{{users.length}}</sup></h2><div class="push"/><el-button :disabled="preview" :loading="busy.has('latency')" @click="run('latency',latency)"><RefreshCw/>刷新延迟</el-button><el-button type="primary" :disabled="preview" @click="creating=true"><Plus/>创建用户</el-button></div>
 <p class="hint">管理员添加账号不限数量。名下账号按实际归属统计，admin 可统一管理全部游戏账号。</p>
 <div class="scroll"><table><thead><tr><th>用户</th><th>角色</th><th>状态</th><th>名下账号 / 配额</th><th>网络出口</th><th>操作</th></tr></thead>
 <tbody id="usersBody"><tr v-for="u in users" :key="u.id">
 <td><b>{{u.displayName||u.username}}</b><small>@{{u.username}}</small></td>
 <td>{{u.username==='admin'?'超级管理员':u.role==='admin'?'管理员':'普通用户'}}</td>
 <td><span class="status" :class="{ready:u.enabled}">{{u.enabled?'启用':'停用'}}</span></td>
 <td>{{u.accountCount}} / {{u.role==='admin'?'不限':u.maxAccounts}}</td>
 <td style="min-width:194px"><RouteSelect :model-value="u.network" :disabled="!canEdit(u)||preview||busy.has('user'+u.id)" @update:model-value="n=>edit(u,'network',n)"/><small v-if="ips[u.id]">{{ips[u.id]}}</small></td>
 <td><div v-if="canEdit(u)&&!preview" class="inline">
  <button class="link" v-if="u.id!==me?.id" data-act="toggle" @click="edit(u,'toggle')">{{u.enabled?'停用':'启用'}}</button>
  <button class="link" @click="edit(u,'password')">改密</button>
  <button class="link" v-if="u.role!=='admin'" data-act="quota" @click="edit(u,'quota')">配额</button>
  <button class="link" :disabled="busy.has('test'+u.id)" @click="test(u.id)">测 IP</button>
  <button class="link danger" v-if="me?.managesAll&&u.id!==me.id&&u.username!=='admin'" data-act="delete" :data-id="u.id" @click="edit(u,'delete')">删除</button>
 </div><span v-else>—</span></td>
 </tr></tbody></table></div>
 <el-dialog v-model="creating" title="创建面板用户" width="490px" :close-on-click-modal="false" @closed="draft=empty()">
  <form class="stack" @submit.prevent="create">
   <label>用户名<el-input id="newUserName" v-model="draft.username" autocomplete="off" placeholder="2 至 24 位"/></label>
   <label>初始密码<el-input id="newUserPass" v-model="draft.password" type="password" show-password autocomplete="new-password" placeholder="至少 8 位"/></label>
   <label>角色<el-select id="newUserRole" v-model="draft.role"><el-option label="普通用户" value="user"/><el-option label="管理员" value="admin"/></el-select></label>
   <label>游戏账号上限<el-input-number id="newUserQuota" v-if="draft.role==='user'" v-model="draft.maxAccounts" :min="1" :max="20" :precision="0"/><span v-else id="unlimited">不限</span></label>
   <label>网络出口<RouteSelect v-model="draft.network"/></label>
   <div class="actions"><el-button @click="creating=false">取消</el-button><el-button type="primary" native-type="submit" :loading="busy.has('create')">创建用户</el-button></div>
  </form>
 </el-dialog>
</section>
</template>
