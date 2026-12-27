<script setup lang="ts">
import {ref,computed} from 'vue'
import {Bell,Send,Plus,Save,Trash2} from 'lucide-vue-next'
import {ElMessage} from 'element-plus'
import {request,type Detail,type Profile,confirmAction,preview,refresh,run,query,busy} from './core'
const props=defineProps<{data:Detail}>()
const control=computed(()=>props.data.notificationControl)
const id=ref(control.value.profileId||'')
const q=query(props.data.account)
const enabled=ref(control.value.enabled),landLoss=ref(!!control.value.landLoss)
const active=computed(()=>control.value.profiles.find(p=>p.id===id.value))
const form=ref({name:'',webhook:'',secret:'',keyword:'农场',label:''})
function select(next:string){
 id.value=next
 const p=active.value
 form.value={name:p?.name||'',webhook:p?.webhook||'',secret:'',label:p?.label||'',keyword:p?.keyword||'农场'}
}
select(id.value)
if(!id.value){form.value.label=control.value.label||'';form.value.keyword=control.value.keyword||'农场'}
function action(what:string){
 run('notify',async()=>{
 const f=form.value
 const body={id:id.value||undefined,name:f.name.trim(),webhook:f.webhook.trim(),label:f.label.trim(),keyword:f.keyword.trim()||'农场',secret:f.secret.trim()||undefined}
 if(what==='delete'){
  await confirmAction('删除这份配置？所有引用它的账号将变为未配置。','删除钉钉配置')
  await request('notify/profiles/remove'+q,{id:id.value});select('');enabled.value=false
 }else if(what==='test'){
  const {result}=await request<{result:{ok:boolean;message:string}}>('notify/test'+q,body)
  if(!result.ok)throw Error(result.message||'测试失败')
  ElMessage.success('测试消息已送达');return
 }else{
  const {profile}=await request<{profile:Profile}>('notify/profiles/save'+q,body)
  id.value=profile.id
  await request('notification/control'+q,{enabled:enabled.value,landLoss:landLoss.value,profileId:profile.id})
  form.value.secret=''
 }
 await refresh()
 ElMessage.success(what==='delete'?'已删除':'已保存并应用')
 })
}
</script>
<template>
<section class="panel"><div class="head"><h2><Bell/>钉钉群通知</h2><el-button @click="select('')"><Plus/>新建配置</el-button></div>
<p class="hint">同一面板用户的游戏账号可以共用配置。修改后，引用该配置的其他账号也会同步更新。</p>
<div class="grid two">
<label>已保存的配置<el-select v-model="id" @change="select" placeholder="新建配置"><el-option label="新建配置" value=""/><el-option v-for="p in control.profiles" :value="p.id" :key="p.id" :label="p.name+(p.hasSecret?' · 已加签':'')"/></el-select></label>
<label>配置名称<el-input v-model="form.name" placeholder="例如 农场提醒"/></label>
<label class="wide">Webhook 地址<el-input v-model="form.webhook" placeholder="https://oapi.dingtalk.com/robot/send?access_token=…"/></label>
<label>加签密钥<el-input v-model="form.secret" type="password" show-password autocomplete="new-password" :placeholder="active?.hasSecret?'留空保持原密钥':'未启用加签时留空'"/></label>
<label>通知标签<el-input v-model="form.label" placeholder="选填"/></label>
<label>安全关键词<el-input v-model="form.keyword" placeholder="农场"/></label>
<div class="switch">此账号启用通知<el-switch v-model="enabled"/></div>
<div class="switch">地盘丢失提醒<el-switch v-model="landLoss" :disabled="!enabled"/></div>
</div>
<div class="actions"><el-button type="danger" plain :disabled="preview||!active||busy.has('notify')" @click="action('delete')"><Trash2/>删除</el-button>
<el-button :disabled="preview||busy.has('notify')" @click="action('test')"><Send/>发送测试</el-button>
<el-button id="notifySave" type="primary" :disabled="preview" :loading="busy.has('notify')" @click="action('save')"><Save/>保存并应用</el-button></div>
</section>
</template>
