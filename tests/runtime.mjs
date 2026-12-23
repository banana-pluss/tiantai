// Run only against an isolated, disposable MySQL schema called tt_test.
import assert from "node:assert/strict";
import {mkdtemp,writeFile,readFile,readdir,mkdir,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {randomBytes} from "node:crypto";
import {createServer} from "node:net";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {openUsers,openPool} from "../backend/src/mysql-store.js";
import {openRuntime} from "../backend/src/mysql-runtime.js";
import {Store} from "../backend/src/store.js";
import {ApiClient} from "../backend/src/api-client.js";
import {migrate} from "../backend/src/mysql-migrate.js";
import {hashPassword} from "../backend/src/users.js";
import {chinaDateKey} from "../backend/src/utils.js";
import {fileURLToPath} from "node:url";

const root=await mkdtemp(path.join(tmpdir(),"tt-runtime-"));
const {TT_TEST_PORT,TT_TEST_PASS,TT_TEST_PUBLIC_KEY}=process.env;
assert(TT_TEST_PASS && Number(TT_TEST_PORT)>0);
const random=()=>randomBytes(6).toString("hex");
const mysql={enabled:true,host:"127.0.0.1",user:"tt_test",port:Number(TT_TEST_PORT),database:"tt_test",
  tablePrefix:"tt_"+random()+"_",passwordFile:path.join(root,"db.pass"),serverPublicKeyFile:TT_TEST_PUBLIC_KEY};
const runtime={dataset:random(),keyFile:path.join(root,"runtime.key")};
const input=path.join(root,"data"),active=path.join(root,"active"),out=path.join(root,"export");
const write=(p,v)=>writeFile(p,JSON.stringify(v));
const json=async p=>JSON.parse(await readFile(p,"utf8"));
let app,store;
const net=createServer().listen(0,"127.0.0.1");
await once(net,"listening");
const port=net.address().port;
net.close();
const url="http://127.0.0.1:"+port;
const pass=random();
let cookie="";
async function request(route,body) {
  const res=await fetch(url+route,{method:body?"POST":"GET",headers:{"Content-Type":"application/json",cookie,origin:url},
    body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(5000)});
  if(res.headers.get("set-cookie")) cookie=res.headers.get("set-cookie").split(";")[0];
  const result=await res.json();
  assert.equal(res.status,200,route+" "+(result.error||""));
  return result;
}
async function start() {
  app=spawn(process.execPath,[fileURLToPath(new URL("../backend/src/index.js",import.meta.url)),"--config",path.join(active,"config.json")],
    {cwd:active,stdio:["ignore","ignore","inherit"]});
  for(let i=0;i<100;i++) {
    assert.equal(app.exitCode,null);
    const r=await request("/api/health").catch(()=>null);
    if(r?.pid===app.pid) {
      assert.equal(r.fullMysql,true);
      await request("/api/login",{username:"admin",password:pass});
      return;
    }
    await delay(100);
  }
  throw Error("API startup failed");
}
async function stop(){
  if(app && app.exitCode===null && !app.signalCode){
    const done=once(app,"exit");app.kill();await done;
  }
  app=null;
}

try {
  await writeFile(mysql.passwordFile,TT_TEST_PASS);
  await writeFile(runtime.keyFile,randomBytes(32));
  for(const d of [input,active,out])await mkdir(d);
  const db=await openUsers(mysql,root);
  try {
    await db.importEmpty([{id:"a",username:"admin",role:"admin",passwordHash:hashPassword(pass)},
      {id:"b",username:"test",role:"user",passwordHash:hashPassword(random())}]);
  } finally { await db.close(); }
  const accounts=Array.from({length:6},(_,i)=>({id:"acc"+i,name:"测试"+i,enabled:false,owner:i?"a":"b"}));
  accounts[1].dir=path.join(input,"accounts","acc1");
  const cfg={apiBase:url,accounts,users:{mysql},dashboard:{port,enabled:true},usersFile:path.join(input,"users.json")};
  await write(path.join(input,"config.json"),cfg);
  await write(path.join(input,"users.json"),{users:[{id:"stale"}]});
  await write(path.join(input,"notify-profiles.json"),{version:1,owners:{a:[]}});
  await write(path.join(input,"egress-options.json"),[{label:"local",proxy:"socks5://127.0.0.1:23001"}]);
  const token=random();
  for(const a of accounts){
    const d=path.join(input,"accounts",a.id);
    await mkdir(d,{recursive:true});
    await write(path.join(d,"config.json"),{farm:{enabled:true},territory:{enabled:false}});
    await write(path.join(d,"state.json"),{farm:{date:chinaDateKey(),stats:{plants:27}},activity:{done:"sample",enabled:false}});
    if(a.id==="acc0")await write(path.join(d,"secrets.json"),{token});
  }
  await mkdir(path.join(input,"logs"));
  await writeFile(path.join(input,"logs/qpet.log"),'{"id":81,"message":"start"}\n');
  await writeFile(path.join(input,"logs/qpet.log.1"),"previous\n");
  await mkdir(path.join(input,"trash"));
  await writeFile(path.join(input,"trash/extra"),"retained");
  const before=await migrate("inspect",input);
  assert.equal(before.users,2);
  assert.equal(before.accounts,6);
  const summary=await migrate("import",input,active,runtime);
  assert.deepEqual(summary,{...before,full:true});
  await assert.rejects(migrate("import",input,out,runtime));
  assert.equal((await readdir(out)).length,0);
  assert.equal((await migrate("check",active)).accounts,6);
  const cli=fileURLToPath(new URL("../backend/src/mysql-store.js",import.meta.url));
  assert.match(execFileSync(process.execPath,[cli,"check",path.join(active,"config.json")],{encoding:"utf8"}),/游戏账号 6/);
  const pool=await openPool(mysql,root);
  try {
    const [[row]]=await pool.query("SELECT credentials FROM tt_"+runtime.dataset+"_accounts WHERE account_id='acc0'");
    assert(!row.credentials.includes(token));
  } finally { await pool.end(); }
  const originalKey=await readFile(runtime.keyFile);
  await writeFile(runtime.keyFile,randomBytes(32));
  await assert.rejects(migrate("check",active));
  await writeFile(runtime.keyFile,originalKey);
  await start();
  assert.equal((await request("/api/me")).theme,"classic");
  await assert.rejects(request("/api/me/theme",{theme:"invalid"}),/无效的主题/);
  await request("/api/me/theme",{theme:"night",id:"b"});
  await request("/api/gang-boss?account=acc0",{action:"configure",enabled:false,useBooks:true});
  await request("/api/account/exit?account=acc0",{port:23001});
  await request("/api/account/exit?account=acc1",{port:0});
  const dungeon=await request("/api/dungeon");
  assert.equal(dungeon.members.length,6);
  await request("/api/dungeon",{action:"save",revision:dungeon.revision,teams:[
    {name:"fixture",members:["game:acc1","game:acc2"],time:"09:30",enabled:false,type:"legend",difficulty:"king"}
  ]});
  await request("/api/farm/control?account=acc0",{enabled:false});
  await request("/api/admin/users/delete",{id:"b",count:1,confirm:"test"});
  await stop();
  await start();
  assert.equal((await request("/api/me")).theme,"night");
  assert.equal((await request("/api/dungeon")).teams[0].difficulty,"king");
  assert.match((await request("/api/status?account=acc0")).exitSummary,/23001/);
  assert.equal((await request("/api/status?account=acc1")).localExit.port,0);
  assert.equal((await request("/api/status?account=acc2")).localExit,null);
  assert.equal((await request("/api/gang-boss")).rows.find(a=>a.id==="acc0").useBooks,true);
  await stop();
  assert.deepEqual(await readdir(active),["config.json"]);
  store=await openRuntime({...mysql,runtime},active);
  const loaded=await store.config();
  const meter=await openPool(mysql,root);
  try {
    const revision=async()=>Number((await meter.query("SELECT revision FROM tt_"+runtime.dataset+"_accounts WHERE account_id='acc0'"))[0][0].revision);
    const before=await revision();
    const live=new Store(store.document("acc0","state"),console);
    await live.init();
    const client=new ApiClient({store:live});
    for(let i=0;i<1000;i++) {
      client.observeServerNow({serverNow:Date.now()+100});
      live.update(s=>{s.territory.errorStreak=0;});
    }
    await live.flush();
    assert.equal(await revision(),before);
    for(let i=0;i<1000;i++) live.update(s=>s.territory.stats.maps++);
    await live.flush();
    assert.equal(await revision(),before+1);
    assert.equal((await store.document("acc0","state").readDocument()).territory.stats.maps,1000);
    live.dispose();
    console.log("PASS MySQL 1000 clock + no-op cycles: 0 updates; 1000 counters in one batch: 1 update");
  } finally {await meter.end();}
  assert.equal(loaded.accounts[0].owner,"a");
  assert.equal((await store.document("acc0","config").readDocument()).farm.enabled,false);
  assert.equal((await store.document("acc0","state").readDocument()).activity.done,"sample");
  assert.equal((await store.document("acc0","secrets").readDocument()).token,token);
  const bossState=await store.document('acc0','state').readDocument();
  const pendingBook={kind:'book',beforeCredits:0,beforeInventory:52,requestId:'fixture',submittedAt:123};
  const bossFailure={stage:'使用后查询可用次数',detail:'上游超时',httpStatus:504,at:123};
  bossState.gangBoss={...bossState.gangBoss,pending:pendingBook,failure:bossFailure,nextCheck:456};
  await store.document('acc0','state').writeDocument(bossState);
  await store.close();store=await openRuntime({...mysql,runtime},active);
  await store.config();
  const restoredBoss=(await store.document('acc0','state').readDocument()).gangBoss;
  assert.deepEqual(restoredBoss.pending,pendingBook);
  assert.deepEqual(restoredBoss.failure,bossFailure);
  assert.equal(restoredBoss.nextCheck,456);
  const newDef={id:"acc6",owner:"a",enabled:false};
  await store.add(newDef,{token:"old"});
  const stale=store.document("acc6","secrets");
  await store.remove("acc6","removed");
  await store.add(newDef,{token:"new"});
  await assert.rejects(stale.writeDocument({token:"stale"}));
  await store.close();store=null;
  await migrate("export",active,out);
  assert.equal((await json(path.join(out,"dungeon.json"))).a.teams[0].time,"09:30");
  assert.deepEqual(await json(path.join(out,"themes.json")),{a:"night"});
  assert.equal((await json(path.join(out,"accounts/acc0/state.json"))).gangBoss.useBooks,true);
  assert.deepEqual((await json(path.join(out,'accounts/acc0/state.json'))).gangBoss.pending,pendingBook);
  assert.equal((await json(path.join(out,"users.json"))).users.length,1);
  assert.equal((await json(path.join(out,"accounts/acc6/secrets.json"))).token,"new");
  assert.equal((await json(path.join(out,"trash/acc6-removed/secrets.json"))).token,"old");
  assert.equal(await readFile(path.join(out,"trash/extra"),"utf8"),"retained");
  assert.equal(await readFile(path.join(out,"logs/qpet.log.1"),"utf8"),"previous\n");
  assert.equal((await json(path.join(input,"config.json"))).accounts[0].owner,"b");
  console.log("PASS MySQL runtime import, refusal, encryption, login, transfer, restart, farm, state, archive, export");
} finally {
  await stop();
  await store?.close();
  await rm(root,{recursive:true,force:true});
}
