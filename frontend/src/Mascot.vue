<script setup lang="ts">
withDefaults(defineProps<{pixel?:boolean;index?:number}>(),{index:0})
const colors=['#f4ab50','#64c1a8','#db9e76','#b69aea','#87b8ef','#f0909d']
</script>
<template>
<svg v-if="pixel" viewBox="0 0 13 10" shape-rendering="crispEdges" aria-hidden="true">
 <path fill="#543b30" d="M2 0h2v1h1v1h3V1h1V0h2v3h1v5h-1v1h-1v1H3V9H2V8H1V3h1Z"/>
 <path :fill="colors[index%6]" d="M3 1h1v1h1v1h3V2h1V1h1v3h1v4h-1v1H3V8H2V4h1Z"/>
 <path fill="#fff4dc" d="M3 6h7v2H9v1H4V8H3Z"/>
 <path fill="#543b30" d="M4 5h1v2H4ZM8 5h1v2H8ZM6 3h1v1H6Z"/>
 <path fill="#de7857" d="M6 7h1v1H6Z"/>
</svg>
<svg v-else viewBox="0 0 40 40" aria-hidden="true">
 <path d="M5 17V6Q5 3 8 5L16 10Q20 9 24 10L32 5Q35 3 35 6V17C43 35 26 35 20 35C10 35 -1 32 5 17Z" :fill="colors[index%6]" stroke="#543b30"/>
 <path fill="#fff4df" d="M8 27q1-6 7-5q5-3 10 0q7-1 7 5q-1 7-12 7T8 27"/>
 <path d="M8 14v-5l5 3m14 0 5-3v5" fill="#ffc0ad"/>
 <g fill="none" stroke="#42342c" stroke-linecap="round">
  <path :d="index%3?'M13 21v2m14-2v2':'M10 22q3-4 5 0m10 0q3-4 5 0'"/>
  <path d="M17 27q1 2 3 0q2 2 3 0M19 25h2"/>
  <path d="M16 11v3m4-4v5m4-4v3" stroke="#fff5df" opacity=".7"/>
  <path stroke="#ec9181" d="M8 25h3m18 0h3"/>
 </g>
</svg>
</template>
