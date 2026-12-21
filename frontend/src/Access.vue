<script setup lang="ts">
import {ref,computed,onMounted} from 'vue'
import {Globe2,Users,Plus,RefreshCw,Save,Activity} from 'lucide-vue-next'
import {ElMessage} from 'element-plus'
import {page,me,detail,preview,run,busy,ask,confirmAction,latency,changeNetwork,testNetwork,refresh,request,type User,type Network} from './core'
import RouteSelect from './RouteSelect.vue'
const users=ref<User[]>([]),creating=ref(false),ips=ref<Record<string,string>>({})
const owner=computed(()=>detail.value?.ownerId&&detail.value.ownerId!==me.value?.id?detail.value.ownerId:'')
const direct=()=>({proxy:'',bindIp:''})
const route=ref<Network>(detail.value?.ownerNetwork||me.value?.network||direct())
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
    await confirmAction('将永久删除「'+u.username+'」并注销登录。其名下 '+u.accountCount+' 个游戏账号将转给 admin 并使用 admin 的网络出口，原用户通知配置不转移。','删除面板用户')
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
 <div class="head"><h2><Globe2/>网络出口 · {{detail?.ownerName||me?.username}}</h2><el-button :disabled="preview" :loading="busy.has('latency')" @click="run('latency',latency)"><RefreshCw/>刷新延迟</el-button></div>
 <p class="hint">同一面板用户名下的所有游戏账号共用出口。保存后从下一次请求起生效，测试使用已保存的节点。</p>
 <div class="grid two"><label>出口节点<RouteSelect v-model="route"/></label><label>当前出口<b>{{detail?.ownerNetwork?.summary||me?.network.summary||'直连'}}</b></label></div>
 <p v-if="ips[owner]" class="hint good">{{ips[owner]}}</p>
 <div class="actions"><el-button :disabled="preview" :loading="busy.has('test'+owner)" @click="test(owner)"><Activity/>测试出口 IP</el-button>
 <el-button type="primary" :disabled="preview" :loading="busy.has('network')" @click="run('network',async()=>{await changeNetwork(owner,route);delete ips[owner]},'出口已保存')"><Save/>保存网络出口</el-button></div>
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
