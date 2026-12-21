<script setup lang="ts">
import {ref} from 'vue'
import {Palette,Check} from 'lucide-vue-next'
import {me,theme,themes,preview,request,run,busy,type Theme} from './core'

const panel=ref<{hide:()=>void}>()
const descriptions:Record<Theme,string>={
 classic:'默认 · 原版布局',garden:'风车田野 · 绿色侧栏',night:'深色界面 · 签到与动态',
 workbench:'顶部导航 · 多条件筛选',pixel:'像素插画 · 账号卡片'
}
function choose(key:Theme){
 const user=me.value
 if(!user||busy.value.has('theme'))return
 if(theme.value===key){panel.value?.hide();return}
 run('theme',async()=>{
  if(!preview.value)await request('me/theme',{theme:key})
  if(me.value===user){
   user.theme=key
   panel.value?.hide()
  }
 })
}
</script>
<template>
 <el-popover ref="panel" trigger="click" placement="bottom-end" :width="292" popper-class="theme-pop">
  <template #reference>
   <button class="theme-trigger" aria-label="切换主题" :title="'当前主题 · '+themes[theme]"><Palette/><span>主题</span></button>
  </template>
  <div class="theme-choices">
   <b>界面主题</b>
   <button v-for="(name,key) in themes" :key="key" :data-choice="key" :aria-pressed="theme===key"
    :disabled="busy.has('theme')" @click="choose(key)">
    <i aria-hidden="true"/><span>{{name}}<small>{{descriptions[key]}}</small></span><Check v-if="theme===key"/>
   </button>
   <small>{{preview?'只读预览，退出后恢复':'自动保存到当前账号，换设备登录也生效'}}</small>
  </div>
 </el-popover>
</template>
