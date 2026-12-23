<script setup lang="ts">
import {computed,ref} from 'vue'
import {Users} from 'lucide-vue-next'

const props=defineProps<{
  choices?:{id:string;name:string;username:string}[]
  disabled:boolean
  apply:(ids:string[])=>Promise<boolean|undefined>
}>()
const open=ref(false),query=ref(''),selected=ref<string[]>([]),busy=ref(false)
const rows=computed(()=>(props.choices||[]).filter(m=>
  (m.name+' '+m.username).toLowerCase().includes(query.value.trim().toLowerCase())))
function show(){
  query.value=''
  selected.value=[]
  open.value=true
}
async function submit(){
  if(props.disabled||busy.value||!selected.value.length)return
  busy.value=true
  try{if(await props.apply([...selected.value]))open.value=false}
  finally{busy.value=false}
}
</script>

<template>
 <el-button class="link-accounts" :disabled="disabled" @click="show"><Users :size="16"/>选择已登录账号</el-button>
 <el-dialog v-model="open" title="选择已登录账号" width="min(480px,92vw)" append-to-body :close-on-click-modal="!busy">
  <div class="picker">
   <p>沿用天台当前登录状态和账号出口。按勾选顺序加入，已在名单中的账号会自动隐藏。</p>
   <el-input v-model="query" clearable placeholder="搜索名称或游戏账号"/>
   <el-checkbox-group v-model="selected" class="options" :disabled="busy">
    <el-checkbox v-for="m in rows" :key="m.id" :value="m.id" border>
     <strong>{{m.name}}</strong> · {{m.username}}
    </el-checkbox>
   </el-checkbox-group>
   <p v-if="!rows.length">{{query?'没有匹配的账号':'暂无可加入的账号，请检查账号登录状态。'}}</p>
  </div>
  <template #footer>
   <el-button :disabled="busy" @click="open=false">取消</el-button>
   <el-button type="primary" :loading="busy" :disabled="disabled||!selected.length" @click="submit">加入名单（{{selected.length}}）</el-button>
  </template>
 </el-dialog>
</template>

<style scoped>
.link-accounts svg{margin-right:6px}.picker,.options{display:grid;gap:10px;min-width:0}
.picker p{font-size:13px;line-height:1.6;color:var(--soft);margin:0}
.options{max-height:45vh;overflow:auto;grid-template-columns:minmax(0,1fr)}
.options .el-checkbox{height:auto;min-height:42px;margin:0;padding:9px 12px}
.options :deep(.el-checkbox__label){white-space:normal;overflow-wrap:anywhere}
</style>
