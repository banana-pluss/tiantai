<script setup lang="ts">
defineProps<{slug:string}>()
</script>

<template>
<svg class="postcard" :class="slug" viewBox="0 0 160 76" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
 <path fill="var(--sky)" d="M0 0h160v76H0z"/>
 <circle cx="42" cy="25" r="14" fill="#fff6c9"/>
 <path fill="white" opacity=".78" d="M-4 30q5-7 12-6c4-12 21-10 23 1q9-1 11 5zm90-14q3-4 8-4c4-8 16-6 17 1q6-1 8 3z"/>
 <path fill="var(--far)" d="m0 44 31-10 25 12 36-16 23 9 31-13 14 8v43H0Z"/>
 <path fill="var(--mid)" d="M0 54q28-17 62-5t98-7v34H0Z"/>
 <g v-if="slug==='happy_town'">
  <path fill="#fff1c4" d="M44 42h29v19H44zM82 39h24v24H82z"/>
  <path fill="#d96947" d="m38 44 19-17 20 17zm39-4 17-14 17 14z"/>
  <path fill="#fff2d3" d="M64 37h22v29H64z"/>
  <path fill="#ad4a35" d="m60 38 15-22 15 22z"/>
  <path fill="#654f59" d="M72 55v-9a3 3 0 0 1 6 0v9zM51 48h5v6h-5zm43-4h5v6h-5z"/>
  <circle cx="33" cy="55" r="10" fill="#409571"/><circle cx="117" cy="53" r="12" fill="#378363"/>
  <path fill="var(--front)" d="M0 59q35 10 68 0t92 2v15H0z"/>
  <path fill="#ffdf9c" d="M78 56q-17 6 4 9t-3 12H62q25-5 11-9T78 56"/>
 </g>
 <g v-else-if="slug==='sunshine_beach'">
  <path fill="var(--front)" d="M0 46h160v31H0z"/><path fill="#fff0b1" d="M0 50q52 1 80 16t80-6v16H0Z"/>
  <path stroke="#904b31" stroke-width="4" fill="none" d="M36 63q2-18 14-33"/>
  <path fill="#157d69" d="M49 32q-13-13-27 2l23-1q-12 3-11 16l15-15q11 14 16 11-2-9-11-13l21 1q-9-11-22-5 1-8 12-11-17-3-16 15"/>
  <path fill="#fefaff" d="M104 22v27H85Z"/><path fill="#ff9452" d="M106 28v21h13z"/><path fill="#8c4938" d="M83 51h38l-6 6H90Z"/>
  <path stroke="#ddfffc" stroke-width="2" d="M62 50h13m39 10h13m-36 3h12m34-13h16"/>
 </g>
 <g v-else-if="slug==='cloud_city'||slug==='celestial_realm'">
  <path fill="var(--front)" d="M30 49h87L79 71 53 62zM0 35h23L8 46zm129 13h40l-20 13z"/>
  <path stroke="#fcf2b6" stroke-width="3" d="M32 49h84"/>
  <path fill="#fdf9ea" d="M68 20h17v29H68zM49 37h15v12H49zm40-5h11v17H89z"/>
  <path fill="var(--mid)" d="M73 25h5v5h-5zm0 15h5v9h-5zM54 41h4v5h-4z"/>
  <path v-if="slug==='cloud_city'" fill="#6364c8" d="M64 21 76 4l13 17zM45 38l11-13 12 13zm40-5 9-14 11 14z"/>
  <path v-else fill="#ad4667" d="M54 21q14-2 22-14 8 11 22 14zm-3 13q17-3 25-12 10 11 26 12zm-14 5 18-13 13 13zm50-6 9-10 16 10z"/>
  <path fill="white" opacity=".92" d="M0 63q12-11 23-4c7-15 30-11 32 2q14-2 19 7H0zm82 0q5-8 18-7c6-16 28-16 33-7q16-3 30 14Z"/>
 </g>
 <g v-else-if="slug==='abyssal_trench'">
  <path fill="#226da0" d="M0 0h160v76H0z"/><path fill="#42abca" d="M0 0h160v14Q94 3 52 13T0 9Z"/>
  <path fill="#8ee5ec" opacity=".35" d="M44 0h23L11 76H0zm36 0h10L28 76H16z"/>
  <path fill="#133f76" d="M0 25q18 2 20 21t59 20q41 0 50-23t31-17v51H0Z"/>
  <path fill="#9bf2ef" d="M69 39q18-15 40-3l9-6-1 14-9-5q-18 11-39 0m-22-9q7-8 16-2l5-4v9l-5-3q-9 6-16 0"/>
  <path d="M39 69V49m0 11q-11 0-11-11m11 6q9-1 9-11m76 23V48m0 11q-9-1-9-10" stroke="#ff8b87" stroke-linecap="round" stroke-width="4" fill="none"/>
  <g fill="#9be8fc"><circle cx="68" cy="31" r="2"/><circle cx="72" cy="23" r="3"/><circle cx="32" cy="37" r="2"/></g>
 </g>
 <g v-else-if="slug==='nether_fortress'">
  <path fill="#4d326b" d="M0 77V54l30 8 15-13 5-27 6 18h11L78 8l12 32h10l6-20 6 30 23 10 25-11v28Z"/>
  <path fill="#251f49" d="M0 76V65l53-9V43l8-15 8 15v6l10-20 10 20v-7l7-15 7 15v14l57 7v13Z"/>
  <path fill="#ffba6d" d="m74 62 1-11 4-5 4 5 1 11 9 14H62zm-15-21h3v5h-3zm36 1h3v6h-3z"/>
 </g>
 <g v-else>
  <path fill="#6884a4" d="M9 71 63 22l12 13 18-28 54 64Z"/><path fill="#3f5b80" d="m93 7 4 30-22 34h72zM63 22l-12 41 24-28Z"/>
  <path fill="#f5fbff" d="m71 41 22-34 23 27-17-7-4 12-7-14zm-24-4 16-15 12 13-11-3-5 5-3-5Z"/>
  <path fill="var(--front)" d="m0 58 31 7-5-1 11-22 11 23h12l49-4 10-20 8 18 33-13v30H0Z"/>
 </g>
</svg>
</template>
<style scoped>
svg.postcard{display:block;width:100%;height:100%}
.postcard{--sky:#bde3fb;--far:#92c4df;--mid:#7fa6c5;--front:#284f67}
.happy_town{--sky:#abe7f3;--far:#97ce99;--mid:#7cc78a;--front:#55a969}
.sunshine_beach{--sky:#a2e4fe;--far:#6fcac5;--mid:#48b5b6;--front:#21b6cf}
.cloud_city{--sky:#c7d4ff;--far:#a9b7f0;--mid:#849ada;--front:#7476c7}
.nether_fortress{--sky:#f09c87;--far:#c86d86;--mid:#975280}
.celestial_realm{--sky:#ffd4df;--far:#ecb0ce;--mid:#ce89ba;--front:#a668a3}
</style>
