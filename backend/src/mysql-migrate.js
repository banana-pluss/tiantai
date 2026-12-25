import fs from "node:fs/promises";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import {isEntry} from "./utils.js";
import {openUsers} from "./mysql-store.js";
import {openRuntime} from "./mysql-runtime.js";

function check(ok,msg="运行数据校验不一致"){ if(!ok) throw Error(msg); }
function local(dir,file) {
  const target=path.resolve(dir,file);
  check(target.startsWith(dir+path.sep),"数据文件不在应用数据目录内");
  return target;
}
function paths(dir,cfg) {
  return {
    user:local(dir,cfg.usersFile||"users.json"),
    themes:local(dir,"themes.json"),
    lukeRaid:local(dir,"luke-raid.json"), furnace:local(dir,"furnace.json"), dungeon:local(dir,"dungeon.json"),
    winrate:local(dir,cfg.winrateFile||"winrate.json"),
    profiles:local(dir,cfg.notificationProfilesFile||"notify-profiles.json"),
    egress:local(dir,cfg.egressOptionsFile||"egress-options.json"),
    log:local(dir,cfg.logFile||"logs/qpet.log")
  };
}
const kinds=["config","state","secrets"];

async function collect(dir,cfg) {
  const files=new Map();
  async function walk(d) {
    for(const item of await fs.readdir(d,{withFileTypes:true})) {
      const p=path.join(d,item.name);
      if(item.isDirectory()) await walk(p);
      else {
        check(item.isFile(),"发现链接或特殊文件，未迁移");
        files.set(p,await fs.readFile(p));
      }
    }
  }
  await walk(dir);
  function take(p) {
    const data=files.get(p);
    files.delete(p);
    return data;
  }
  const json=p=>{
    const data=take(p);
    if(!data) return null;
    const value=JSON.parse(data.toString());
    check(value && typeof value==="object","数据内容格式异常");
    return value;
  };
  const {accounts,users,...root}=cfg;
  check(Array.isArray(accounts),"需要多账号目录布局");
  const {mysql,...others}=users;
  root.users=others;
  const p=paths(dir,cfg);
  // Keep exported paths relative to the new data directory, even if legacy paths were absolute.
  for(const [field,file] of Object.entries({usersFile:p.user,logFile:p.log,
      notificationProfilesFile:p.profiles,egressOptionsFile:p.egress})) {
    if(root[field] && path.isAbsolute(root[field])) root[field]=path.relative(dir,file);
  }
  take(path.join(dir,"config.json"));
  // The active panel users are already in MySQL. An old users.json can contain deleted users.
  take(p.user);
  const data={root,profiles:json(p.profiles),egress:json(p.egress),themes:json(p.themes),lukeRaid:json(p.lukeRaid),furnace:json(p.furnace),dungeon:json(p.dungeon),winrate:json(p.winrate),accounts:[],
    log:take(p.log)?.toString()||"",previous:take(p.log+".1")?.toString()||"",extras:[]};
  const dirs=new Set();
  for(const def of accounts) {
    const d=local(dir,def.dir||path.join("accounts",def.id));
    check(!dirs.has(d) && (await fs.stat(d)).isDirectory(),"游戏账号目录缺失或重复");
    dirs.add(d);
    const record={def:{owner:"",...def}};
    if(def.dir && path.isAbsolute(def.dir)) record.def.dir=path.relative(dir,d);
    for(const kind of kinds) record[kind]=json(path.join(d,kind+".json"));
    data.accounts.push(record);
  }
  // Preserve archived accounts, historical files and unused legacy state separately.
  for(const [file,content] of files) data.extras.push([path.relative(dir,file),content.toString("base64")]);
  data.extras.sort(([a],[b])=>a.localeCompare(b));
  return data;
}

async function extract(store) {
  const {accounts,users,...root}=await store.config();
  const {mysql,...others}=users;
  root.users=others;
  const data={root,accounts:[],log:await store.history(),previous:await store.history(1)};
  for(const name of ["profiles","egress","extras","themes","lukeRaid","furnace","dungeon","winrate"]) data[name]=await store.globalDoc(name).readDocument(null);
  for(const def of accounts) {
    const item={def};
    for(const kind of kinds) item[kind]=await store.document(def.id,kind).readDocument(null);
    data.accounts.push(item);
  }
  return data;
}
async function put(dir,file,content) {
  const target=local(dir,file);
  await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});
  const f=await fs.open(target,"wx",0o600);
  try { await f.writeFile(content); await f.sync(); } finally { await f.close(); }
  check((await fs.readFile(target)).equals(Buffer.from(content)),"导出写入检查失败");
}
const encode=v=>JSON.stringify(v,null,2)+"\n";
const active=(data,users)=>{
  const ids=new Set(users.map(u=>u.id));
  check(data.accounts.every(a=>!a.def.owner||ids.has(a.def.owner)),"游戏账号归属异常");
  check(data.accounts.length===new Set(data.accounts.map(a=>a.def.id)).size,"游戏账号 ID 重复");
  return {users:users.length,accounts:data.accounts.length,states:data.accounts.filter(a=>a.state).length,
    credentials:data.accounts.filter(a=>a.secrets).length,extraFiles:data.extras.length,
    logBytes:Buffer.byteLength(data.log)+Buffer.byteLength(data.previous)};
};

async function exportFiles(output,data,users,mysql,archived) {
  const {runtime,...connection}=mysql;
  const cfg={...data.root,users:{...data.root.users,mysql:connection},accounts:data.accounts.map(a=>a.def)};
  const p=paths(output,cfg);
  await put(output,p.user,encode({version:1,users}));
  for(const type of ["profiles","egress","themes","lukeRaid","furnace","dungeon","winrate"]) if(data[type]) await put(output,p[type],encode(data[type]));
  if(data.log) await put(output,p.log,data.log);
  if(data.previous) await put(output,p.log+".1",data.previous);
  async function account(d,a) {
    await fs.mkdir(local(output,d),{recursive:true,mode:0o700});
    for(const kind of kinds) if(a[kind]!=null) await put(output,path.join(d,kind+".json"),encode(a[kind]));
  }
  for(const a of data.accounts) await account(a.def.dir||path.join("accounts",a.def.id),a);
  for(const a of archived) await account(path.join("trash",a.id+"-"+a.stamp),a);
  for(const [file,raw] of data.extras) await put(output,file,Buffer.from(raw,"base64"));
  await put(output,"config.json",encode(cfg));
  const saved=await collect(output,cfg);
  const extras=new Map(saved.extras);
  check(data.extras.every(([file,raw])=>extras.get(file)===raw) &&
    isDeepStrictEqual({...saved,extras:data.extras},data),"导出校验失败");
}

// Requires a stopped writer for import/export. The supervisor owns locking and the directory switch.
export async function migrate(action,dir,output,runtime) {
  dir=path.resolve(dir);
  const cfg=JSON.parse(await fs.readFile(path.join(dir,"config.json"),"utf8"));
  const mysql=cfg.users?.mysql;
  check(mysql?.enabled===true,"需要先启用 MySQL 面板用户");
  const full=!!cfg.runtimeVersion;
  check(full===!!mysql.runtime,"运行库配置不完整");
  check(["inspect","import","export","check"].includes(action),"操作无效");
  const db=await openUsers(mysql,dir);
  let store;
  try {
    const users=await db.load();
    if(action==="inspect" && !full) return {...active(await collect(dir,cfg),users),full};
    if(action==="import"||action==="export") {
      output=path.resolve(output);
      check(output!==dir && !output.startsWith(dir+path.sep) && (await fs.realpath(output))===output &&
        !(await fs.readdir(output)).length,"目标目录需要为空");
    }
    if(action==="import") {
      check(!full && runtime,"已启用或缺少运行库配置");
      const data=await collect(dir,cfg);
      active(data,users);
      const connection={...mysql,runtime};
      store=await openRuntime(connection,dir);
      await store.initialize(data);
      const actual=await extract(store);
      check(isDeepStrictEqual(actual,data),"数据库回读校验未通过");
      // A pre-upgrade backend must refuse this launcher instead of starting an empty legacy account.
      const launcher={runtimeVersion:1,previewOnly:true,users:{mysql:connection}};
      await put(output,"config.json",encode(launcher));
      return {...active(actual,users),full:true};
    }
    check(full && cfg.runtimeVersion===1,"尚未启用运行库");
    store=await openRuntime(mysql,dir);
    const data=await extract(store);
    const report=active(data,users);
    const archived=await store.archived();
    if(action==="export") await exportFiles(output,data,users,mysql,archived);
    return {...report,full,archived:archived.length};
  } finally {
    await store?.close();
    await db.close();
  }
}
if(isEntry(import.meta.url)) {
  try {
    const [action,dir,output]=process.argv.slice(2);
    let text="";
    if(action==="import") for await(const chunk of process.stdin) text+=chunk;
    const runtime=action==="import"?JSON.parse(text):null;
    console.log(JSON.stringify(await migrate(action,dir,output,runtime)));
  } catch(e) {
    console.error(e.code || (/^[\u4e00-\u9fff]/.test(e.message)?e.message:"运行库读写失败"));
    process.exitCode=1;
  }
}
