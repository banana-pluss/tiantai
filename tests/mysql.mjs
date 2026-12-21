// Use an isolated local schema named tt_test. Each run creates a random table.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp,writeFile,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openUsers } from "../backend/src/mysql-store.js";
import { UserStore, hashPassword } from "../backend/src/users.js";

const {TT_TEST_PORT,TT_TEST_PASS}=process.env;
assert(TT_TEST_PASS && Number(TT_TEST_PORT)>0);
const tmp=await mkdtemp(path.join(tmpdir(),"tiantai-test-"));
const opts={host:"127.0.0.1",port:Number(TT_TEST_PORT),user:"tt_test",passwordFile:"pass",
  serverPublicKeyFile:process.env.TT_TEST_PUBLIC_KEY,
  database:"tt_test",tablePrefix:"tt_"+randomBytes(6).toString("hex")+"_"};
await writeFile(path.join(tmp,"pass"),TT_TEST_PASS,{mode:0o600});
const db=await openUsers(opts,tmp);
const admin={username:"admin",id:"original",role:"admin",enabled:true,passwordHash:hashPassword("example-only")};
const store=new UserStore(null,{database:db});
try {
  await assert.rejects(openUsers({...opts,tablePrefix:"illegal;"},tmp));
  await assert.rejects(db.importEmpty([admin,admin]));
  await db.importEmpty([admin]);
  await assert.rejects(db.importEmpty([admin]),/NONEMPTY_TABLE/);
  await store.init();
  assert.equal((await store.verify("ADMIN","example-only")).id,admin.id);
  assert.equal(store.list()[0].maxAccounts,null);
  const u=await store.create({username:"测试用户",password:"initial-only",maxAccounts:6});
  await store.setPassword(u.id,"changed-only");
  await store.setNetwork(u.id,{bindIp:"127.0.0.1"});
  await store.update(u.id,{enabled:false});
  assert.equal(await store.verify(u.username,"changed-only"),null);
  await store.update(u.id,{enabled:true});
  const other=new UserStore(null,{database:await openUsers(opts,tmp)});
  try {
    await other.init();
    assert.equal(other.findById(u.id).network.bindIp,"127.0.0.1");
    assert.equal((await other.verify(u.username,"changed-only")).maxAccounts,6);
    await other.update(u.id,{maxAccounts:8});
    let restored=false;
    const body={id:u.id,confirm:u.username,count:2};
    await assert.rejects(store.deletePanelUser(admin.id,body,async()=>({count:2,rollback:async()=>{restored=true;}})),/STALE_USER/);
    assert(restored && store.findById(u.id));
    assert.equal(await other.deletePanelUser(admin.id,body,async()=>({count:2})),2);
    await store.init();
    assert.equal(store.findById(u.id),null);
    assert.equal(store.findById(admin.id).passwordHash,admin.passwordHash);
    console.log("PASS MySQL import rollback, existing users, login, permissions, password, network, stale write and deletion");
  } finally { await other.close(); }
} finally { await store.close(); await rm(tmp,{recursive:true,force:true}); }
