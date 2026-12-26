<script setup lang="ts">
defineProps<{held:boolean}>()
</script>
<template>
<svg class="terrain" :class="{claimed:held}" aria-hidden="true" viewBox="0 0 460 172" preserveAspectRatio="xMaxYMax meet" fill="none">
 <defs>
  <linearGradient id="hill" x1="0" x2=".9" y1="0" y2="1">
   <stop stop-color="#a1dfaa"/><stop offset="1" stop-color="#48b395"/>
  </linearGradient>
  <g id="pine">
   <path stroke="#365972" stroke-width="3" d="M0 0v-19"/>
   <path fill="#267f77" d="M0-50l-10 24h5l-10 18h30L5-26h5Z"/>
   <path fill="#145e64" d="M0-50v42h15L5-26h5Z"/>
  </g>
  <g id="cloud" fill="white">
   <path d="M0 0q2-9 15-9c4-20 32-19 35 1q14-4 18 8Z"/>
   <rect x="44" y="5" rx="2" width="38" height="3"/>
  </g>
 </defs>
 <circle cx="376" cy="70" r="45" fill="#ffe6a3"/>
 <use href="#cloud" x="116" y="55" opacity=".86"/><use href="#cloud" x="387" y="55" opacity=".88"/>
 <path d="M204 40q6-2 10 5 1-8 9-9m6-10q5-1 7 4 2-5 6-5" stroke="#528a91" stroke-width="2" stroke-linecap="round"/>
 <path fill="#a5d8cd" d="M0 142 101 77l39 24 41-31 61 38 37-40 45 30 58-34 23 15 55-38v131H0Z"/>
 <path fill="#70b6af" d="M0 155 66 114l36 11 56-26 54 12 33-13 48 19 55-13 38-21 21 11 53-26v104H0Z"/>
 <path fill="#399787" d="M0 139q62-37 128-14t116 3q128-26 216-23v67H0Z"/>
 <g opacity=".95">
  <use href="#pine" transform="translate(397 131) scale(.7)"/><use href="#pine" transform="translate(422 139) scale(1.15)"/>
  <use href="#pine" transform="translate(448 128) scale(.78)"/>
  <use href="#pine" transform="translate(138 143) scale(.8)"/><use href="#pine" transform="translate(166 137) scale(.55)"/>
 </g>
 <path fill="#5fac8d" d="M0 127q76-24 170 12t194 1q62-35 96-26v58H0Z"/>
 <path fill="url(#hill)" d="M0 172q130-7 210-55t170 8l80 46v1Z"/>
 <path d="M298 100c-77 22 50 22 22 44q-25 18-40 28h-63q24-17 64-28c61-15-55-27 17-44" fill="#e8e7ac"/>
 <ellipse cx="303" cy="102" rx="35" ry="5" fill="#438b70" opacity=".54"/>
 <path fill="#718885" d="m277 97 11-11 22-1 13 10 4 7h-57Z"/>
 <path fill="#b6bf9b" d="m277 97 11-11 22-1-10 10-20 6h-10Z"/>
 <g v-if="held">
  <path fill="#544a43" d="M290 17h5v78h-5z"/>
  <path fill="#d46b23" d="m348 37 36 5-12 13 9 15-49-6 4-15Z"/>
  <path fill="#bc511f" d="m332 64 20-9-2-13-15 5Z"/>
  <path fill="#ffac32" d="M294 23q14-7 32 0t27 4v29q-12 2-28-5t-31 1Z"/>
  <path fill="#ffce55" d="M294 23q14-7 32 0t27 4v6q-11 3-28-4t-31 1Z"/>
  <path fill="#fff8d3" d="m320 26 3 7 8 2-6 5 1 8-7-5-7 2 2-7-5-7 8 1Z"/>
  <circle cx="292.5" cy="17" r="5" fill="#ed962e"/>
 </g>
 <use v-else href="#pine" transform="translate(298 97) scale(1.23)"/>
 <use href="#pine" transform="translate(206 141) scale(.68)"/>
 <use href="#pine" transform="translate(182 163) scale(1.12)"/>
 <use href="#pine" transform="translate(379 168) scale(1.36)"/>
 <use href="#pine" transform="translate(352 163) scale(.83)"/>
 <path fill="#237870" d="M0 158q108-37 220 14H0Zm312 14q84-45 148-33v33Z"/>
 <g stroke="#f9f9cf" stroke-linecap="round" stroke-width="3"><path d="M226 127h8m11 5h4m81-17h4m-95 30h-4m98 5h-5"/></g>
</svg>
</template>
<style scoped>
svg.terrain{position:absolute;z-index:-1;right:0;bottom:0;width:auto;height:100%;max-width:48%;pointer-events:none;mask-image:linear-gradient(to right,transparent,#000 44%);filter:hue-rotate(80deg) saturate(.7);opacity:.72}
svg.claimed{filter:none;opacity:1}
:global([data-theme=night]) svg.terrain{opacity:.78}
@media(max-width:680px){
 svg.terrain{width:175px;height:auto;max-width:none;right:-24px;bottom:auto;top:11px;mask-image:linear-gradient(to right,transparent,#000 51%),linear-gradient(to top,transparent,#000 37%);mask-composite:intersect}
}
</style>
