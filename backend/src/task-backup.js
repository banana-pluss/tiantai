import path from "node:path";
import { promises as fs } from "node:fs";
import { chinaDateKey, writeJsonAtomic, readJson } from "./utils.js";

// Back up editable task options only. Credentials, webhooks, network routes,
// combat snapshots and login sessions never enter the JSON backup.
function snapshot(accounts,duel,now) {
  return {version:1,day:chinaDateKey(now),at:now,accounts:accounts.map(a=>{
    const {crops,...farm}=a.farmControl.get();
    const {enabled,profileId,landLoss}=a.notificationControl.get();
    const {maps,attackReview,...territory}=a.territoryControl.get();
    return {id:a.id,farm,territory:{...territory,slugs:maps.filter(m=>m.selected).map(m=>m.slug)},
      notification:{enabled,profileId,landLoss},duel:duel.getControl(a.id)};
  })};
}

export async function backupTasks({accounts,duel,baseDir,storage},now=Date.now()) {
  const cutoff=chinaDateKey(now-6*86400000);
  const next=snapshot(accounts,duel,now);
  const same=old=>old?.day===next.day && JSON.stringify(old.accounts)===JSON.stringify(next.accounts);
  if (storage) {
    const doc=storage.globalDoc("taskBackups");
    const saved=await doc.readDocument([]);
    const current=saved.find(b=>b.day===next.day);
    const rest=saved.filter(b=>b.day>=cutoff && b.day<next.day);
    if (!same(current) || rest.length+1!==saved.length) await doc.writeDocument([next,...rest].slice(0,7));
    return same(current)?current.at:now;
  }
  const dir=path.join(baseDir,"task-backups");
  await fs.mkdir(dir,{recursive:true,mode:0o700});
  const file=path.join(dir,next.day+".json");
  const old=await readJson(file,null);
  if (!same(old)) await writeJsonAtomic(file,next,0o600);
  for(const name of await fs.readdir(dir)) {
    if (/^\d{4}-\d\d-\d\d\.json$/.test(name) && name.slice(0,10)<cutoff)
      await fs.unlink(path.join(dir,name));
  }
  return same(old)?old.at:now;
}

export function scheduleBackups(options,logger) {
  const status={at:0,failed:false};
  let active;
  function save(){
    return active??=backupTasks(options).then(at=>{status.at=at;status.failed=false;})
      .catch(()=>{status.failed=true;logger.warn("main","任务配置自动备份失败，请检查存储空间和权限");})
      .finally(()=>{active=null;});
  }
  const timer=setInterval(save,15*60000);
  timer.unref();
  void save();
  return {status,async stop(){clearInterval(timer);await active;await save();}};
}
