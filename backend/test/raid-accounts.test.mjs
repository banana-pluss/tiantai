import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {raidAccounts} from "../src/raid-accounts.js";
import {furnaceService} from "../src/furnace.js";
import {lukeRaidService} from "../src/luke-raid.js";

function fixture(){
  const user={id:"u",enabled:true},db={},reservations=new Set();
  const users={findById:id=>id===user.id?user:null};
  const accounts=["a","b"].map((id,i)=>({
    id,owner:"u",mode:"ready",name:"name-"+id,username:id,role:i+1,
    signer:{token:"secret-"+id},api:{network:{},async get(path){
      if(path==="/user/profile")return {data:{user:{id:accounts[i].role,gameLobbyExp:42}}};
      if(path==="/qpet/furnace/shop")return {data:{isOpen:true,dailyRemaining:1}};
      assert.equal(path,"/qpet/raid/bean-status");
      return {data:{level:100,lukeEntry:{isOpen:true,dailyLimit:1,dailyUsed:0,weeklyLimit:3,weeklyUsed:1}}};
    }}
  }));
  const storage={globalDoc:key=>({
    readDocument:async fallback=>structuredClone(db[key]??fallback),
    writeDocument:async value=>{db[key]=structuredClone(value);}
  })};
  const apiBase="https://example.invalid";
  const linked=raidAccounts({users,available:u=>accounts.filter(a=>a.owner===u.id),apiBase,reservations});
  return {user,accounts,db,reservations,linked,options:{users,apiBase,storage,linked,networkForOwner:()=>({})}};
}

for(const [name,init] of [["furnace",furnaceService],["light/dark",opts=>lukeRaidService(opts).init()]]){
  test(name+" persists ordered links without sharing credentials or allowing duplicate roles",async()=>{
    const {options,user,db,accounts}=fixture();
    const service=await init(options);
    const add=ids=>service.operate(user,"link",{ids,revision:service.view(user).revision});
    await assert.rejects(add(["a","unknown"]),/请选择/);
    accounts[1].role=1;
    await assert.rejects(add(["a","b"]),/重复/);
    assert.equal(service.view(user).members.length,0);
    accounts[1].role=2;
    await add(["b","a"]);
    while(service.view(user).refreshing)await new Promise(resolve=>setImmediate(resolve));
    const view=service.view(user);
    assert.deepEqual(view.choices,[]);
    assert.ok(view.members.every(m=>m.linked&&m.entry?.reason===""));
    await assert.rejects(add(["b"]),/请选择/);
    const restored=(await init(options)).view(user);
    assert.deepEqual(restored.members.map(m=>m.username),["b","a"]);
    assert.doesNotMatch(JSON.stringify({db,view,restored}),/secret-|password|token|privateKey/i);
  });
}

test("linked roles use the current session and exit and cannot enter simultaneous teams",async()=>{
  const {linked,accounts,reservations}=fixture(),a=accounts[0];
  const [member]=await linked.link("u",[],["a"]);
  const release=linked.reserve([member]);
  assert.ok(reservations.has("game:a"));
  assert.throws(()=>linked.reserve([member]),/其他组队/);
  release();
  assert.equal(reservations.size,0);
  a.signer.token="renewed";
  a.api.network={proxy:"socks5://127.0.0.1:23011"};
  let auth;
  await linked.connect("u",member,(_,opts)=>{
    assert.equal(Number(opts.agent.egress.proxy.port),23011);
    const socket=new EventEmitter();
    socket.on("authenticate",data=>{auth=data;socket.emit("authenticated",{success:true});});
    queueMicrotask(()=>socket.emit("connect"));
    return socket;
  });
  assert.equal(auth.token,"renewed");
  assert.equal(member.experience,42);
  assert.equal(member.token,undefined);
  a.role=99;
  await assert.rejects(linked.connect("u",member,()=>assert.fail()),/角色已变化/);
  a.owner="other";
  await assert.rejects(linked.read("u",member,"/qpet/furnace/shop"),/无权/);
  a.owner="u";a.mode="offline";
  await assert.rejects(linked.link("u",[],["a"]),/请选择/);
});
