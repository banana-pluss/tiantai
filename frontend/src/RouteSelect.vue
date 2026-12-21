<script setup lang="ts">
import {computed} from 'vue'
import {egress,type Network} from './core'
const props=defineProps<{modelValue:Network;disabled?:boolean}>()
defineEmits<{'update:modelValue':[n:Network]}>()
const id=(n:Network)=>JSON.stringify([n.proxy||'',n.bindIp||''])
const items=computed(()=>{
 const all:Network[]=[{label:'直连（服务器默认出口）',proxy:'',bindIp:''},...egress.value]
 if(!all.some(a=>id(a)===id(props.modelValue)))all.push({...props.modelValue,label:'当前自定义出口'})
 return all.map(a=>({value:id(a),name:a.label+(a.latencyMs!=null?' · '+a.latencyMs+' ms':a.latencyOk===false?' · 超时':''),a}))
})
function pick(v:string){return items.value.find(i=>i.value===v)!.a}
</script>
<template><el-select :model-value="id(modelValue)" :disabled="disabled" @change="(v:string)=>$emit('update:modelValue',pick(v))">
<el-option v-for="i in items" :key="i.value" :value="i.value" :label="i.name"/></el-select></template>
