import type {Farm,Territory} from './core'

// Only editable fields. Keep the target's farm power switch and hidden pacing settings.
export function farmSettings(f:Farm){
 const {crop,eveningCrop,eveningStartMinutes,doubleBeforeHarvest,accelerateAfterPlant,
  christmasPlanEnabled,harvestWaitMaxSeconds,doubleHarvestWaitMaxSeconds}=f
 return {crop:{id:crop.id},eveningCrop:{id:eveningCrop.id},eveningStartMinutes,doubleBeforeHarvest,
  accelerateAfterPlant,christmasPlanEnabled,harvestWaitMaxSeconds,doubleHarvestWaitMaxSeconds}
}

export function territorySettings(t:Territory){
 const {maps,autoRegister,skipAttackWhenHasTerritory,contributionFilterEnabled,contributionMin,
  smartOrder,duelFilterEnabled,duelMinRate,restEnabled,openHourStart,openHourEnd,
  readGapMs,detailTtlMs,maxWritesPerMinute,supplyEnabled,supplyMaxAttempts}=t
 return {slugs:maps.filter(m=>m.selected).map(m=>m.slug),autoRegister,skipAttackWhenHasTerritory,
  contributionFilterEnabled,contributionMin,smartOrder,duelFilterEnabled,duelMinRate,restEnabled,
  openHourStart,openHourEnd,readGapMs,detailTtlMs,maxWritesPerMinute,supplyEnabled,supplyMaxAttempts}
}
