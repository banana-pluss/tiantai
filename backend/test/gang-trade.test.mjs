import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as next } from "node:timers/promises";
import { gangTradeService } from "../src/gang-trade.js";
import { PacerPool } from "../src/pacer.js";
import { ApiError } from "../src/errors.js";

const root = "/qpet/social/gang/shop";
const spec = { sellerId:"a", buyerId:"b", itemType:"chest", itemId:"chest_bronze", quantity:10, price:6 };
const chest = { itemType:"chest", itemId:"chest_bronze", name:"青铜宝箱", quantity:10 };
const listing = { ...chest, id:333, sellerId:10, price:6 };
const ok = data => ({success:true,data});
const reject = {success:false,message:"库存不足"};
const timeout = () => { throw new ApiError("sensitive", {status:0}); };

function fixture(wait) {
  const user = { id:"owner", role:"user", enabled:true, username:"test" };
  const other = { id:"other", role:"user", enabled:true, username:"other" };
  const admin = { id:"root", role:"admin", enabled:true, username:"admin" };
  const people = [user, other, admin];
  const users = { findById:id=>people.find(p=>p.id===id) };
  let clock = 1000;
  const now = () => clock;
  const pool = new PacerPool({now});
  const calls=[], writes=[], blocked=new Set();
  const handlers = {
    list: () => ok({listingId:listing.id}),
    buy: () => ok({balance:140}),
    cancel: () => ok({}),
  };
  function player(id, userId) {
    const state={};
    const shop={gangId:9, userId, balance:200, canList:true, listings:[]};
    const account={id, gameUserId:userId, owner:"owner", username:"secret-"+id, name:"测试"+id,
      mode:"ready", enabled:true, shop, items:[{...chest}], state, logger:{info(){},warn(){}},
      store:{
        get:k=>state[k], update:fn=>fn(state),
        async flush() {
          calls.push("save");
          await account.onSave?.();
        },
      },
      api:{
        async get(path, params, options) {
          calls.push(id+" "+path.slice(root.length));
          await account.onGet?.(path,options);
          return ok(structuredClone(path===root ? shop : account.items));
        },
        async post(path, body, options) {
          clock+=2;
          options.onTradeSend?.();
          const action=path.slice(root.length+1);
          calls.push(action);
          writes.push({id,path,action,body,options});
          return handlers[action](body);
        },
      },
    };
    return account;
  }
  const a=player("a",10), b=player("b",20), accounts=[a,b];
  const build=()=>gangTradeService(accounts,users,pool,{now,blocked:x=>blocked.has(x),
    wait:wait || (async ms=>{calls.push("wait "+ms);clock+=ms;})});
  const service=build();
  const prepare=async (opts={},u=user)=>(await service.operate(u,{action:"prepare",...spec,...opts})).trade;
  const execute=async (trade,u=user,extra={})=>(await service.operate(u,{action:"execute",id:trade.id,confirm:true,...extra})).trade;
  return {a,b,user,other,admin,accounts,service,build,calls,writes,handlers,blocked,pool,prepare,execute,
    actions:()=>writes.map(w=>w.action), advance:ms=>{clock+=ms;}};
}

test("a confirmed ten-box sale goes directly from seller list to buyer buy, with no intermediate I/O", async()=>{
  const f=fixture();
  const inventory=await f.service.operate(f.user,{action:"inventory",sellerId:"a"});
  assert.deepEqual(inventory,{gangId:"9",items:[chest]});
  const quote=await f.prepare();
  assert.equal(quote.total,60);
  assert.equal(quote.balance,200);
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.service.view(f.user).trades,[]);
  f.calls.length=0;
  const warmed=new Map();
  for (const a of f.accounts) a.onGet=(path,opts)=>warmed.set(a.id,opts.tradePool);
  const result=await f.execute(quote,f.user,{quantity:1,price:1,buyerId:"a",listingId:123});
  assert.equal(result.status,"success");
  assert.equal(result.listingId,"333");
  assert.equal(result.gapMs,2);
  assert.deepEqual(f.calls.slice(-4),["save","list","buy","save"]);
  const [a,b]=f.writes;
  assert.equal(a.id,"a");
  assert.equal(b.id,"b");
  assert.equal(a.path,root+"/list");
  assert.equal(b.path,root+"/buy");
  assert.deepEqual(a.body,{gangId:9,itemType:"chest",itemId:"chest_bronze",quantity:10,price:6,clientRequestId:a.body.clientRequestId});
  assert.deepEqual(b.body,{gangId:9,listingId:333,quantity:10,price:6,clientRequestId:b.body.clientRequestId});
  assert.ok(a.body.clientRequestId&&b.body.clientRequestId);
  assert.notEqual(a.body.clientRequestId,b.body.clientRequestId);
  assert.notEqual(a.options.tradePool,b.options.tradePool);
  for(const entry of f.writes) {
    assert.equal(entry.options.retries,0);
    assert.equal(entry.options.tradePool,warmed.get(entry.id));
  }
  await assert.rejects(f.execute(quote));
  assert.equal(f.service.busy.size,0);
  assert.equal(f.build().view(f.user).trades[0].status,"success");
  assert.doesNotMatch(JSON.stringify(f.service.view(f.user)),/secret-|clientRequestId/);
});

test("inventory checks the role and preserves the selected numeric id of identical equipment",async()=>{
  const f=fixture();
  const inventory=()=>f.service.operate(f.user,{action:"inventory",sellerId:"a"});
  f.a.shop.userId=999;
  await assert.rejects(inventory(),/登录信息不一致/);
  f.a.shop.userId=10;
  f.a.items=[51,52].map(itemId=>({itemType:"equipment",itemId,name:"护腕",quantity:1}));
  assert.deepEqual((await inventory()).items.map(row=>row.itemId),["51","52"]);
  f.handlers.list=({itemType,itemId,clientRequestId})=>{
    assert.equal(itemId,52);
    assert.match(clientRequestId,/^qpet-gang-shop:\d{13}:[0-9a-f]{8}$/);
    return ok({clientRequestId,listing:{id:345,sellerId:"10",itemType,itemId,quantity:1,price:6}});
  };
  f.handlers.buy=({listingId,clientRequestId})=>ok({listingId,clientRequestId,quantity:1});
  const result=await f.execute(await f.prepare({itemType:"equipment",itemId:"52",quantity:1}));
  assert.equal(result.status,"success");
  assert.equal(f.writes[1].body.listingId,345);
  assert.deepEqual(f.actions(),["list","buy"]);
});

test("no listing when ownership, identity, balances, permissions or stock change after preview",async()=>{
  for(const mutate of [
    f=>{f.b.shop.gangId=18;}, f=>{f.a.shop.canList=false;}, f=>{f.b.shop.balance=59;},
    f=>{f.b.api={...f.b.api};}, f=>{f.a.items[0].quantity=9;}, f=>{f.a.items[0].restricted=true;},
    f=>{f.b.shop.userId=10;}, f=>{f.a.shop.userId=99;}, f=>{f.a.owner=f.other.id;},
    f=>{f.user.enabled=false;}, f=>{f.a.enabled=false;}, f=>{f.b.changing=true;},
    f=>{f.b.savingExit=true;}, f=>{f.blocked.add(f.a);}, f=>{f.advance(120000);},
    f=>{f.a.onSave=()=>{throw Error("storage down")};}, f=>{f.a.onSave=()=>{f.b.enabled=false;};},
    f=>{f.a.onSave=()=>{f.pool.forAccount(f.b).noteRateLimit();};},
  ]){
    const f=fixture();
    const quote=await f.prepare();
    mutate(f);
    const result=await f.execute(quote).catch(()=>null);
    if(result)assert.equal(result.status,"failed");
    assert.deepEqual(f.writes,[],String(mutate));
  }
});

test("foreign slots and tickets, invalid numeric inputs and missing confirmation are rejected",async()=>{
  const f=fixture();
  for(const patch of [{price:0},{price:1.5},{price:1000001},{price:"1"},{quantity:0},{quantity:100001},{buyerId:"a"},{buyerId:"unknown"}])
    await assert.rejects(f.prepare(patch));
  await assert.rejects(f.prepare({},f.other));
  const quote=await f.prepare();
  await assert.rejects(f.execute(quote,f.other));
  await assert.rejects(f.execute(quote,f.user,{confirm:false}));
  assert.equal(f.service.view(f.other).accounts.length,0);
  assert.deepEqual(f.writes,[]);
});

test("a managing admin can select existing accounts while a seller cannot see other owners' balances",async()=>{
  const f=fixture();
  f.b.owner="other";
  await assert.rejects(f.prepare());
  const trade=await f.execute(await f.prepare({},f.admin),f.admin);
  assert.equal(trade.status,"success");
  assert.equal(f.service.view(f.user).trades[0].balance,null);
  assert.equal(f.service.view(f.other).trades.length,0);
  assert.equal(f.service.view(f.admin).trades[0].balance,200);
  assert.doesNotMatch(JSON.stringify(trade),/buyerOwner|buyerRole/);
  f.b.owner=f.user.id;
  assert.equal(f.service.view(f.user).trades[0].balance,null);
  f.b.owner=f.other.id;
  f.b.gameUserId=999;
  assert.equal(f.service.view(f.admin).trades[0].buyerName,"其他账号");
});

test("without a returned id only a unique new listing from the exact seller, item, price and quantity can match",async()=>{
  for(const unmatched of [[],[{...listing,sellerId:99}],[{...listing,price:7}],[{...listing,quantity:9}],
    [{...listing,itemId:"chest_silver"}],[{...listing,restricted:true}],[listing,{...listing,id:334}],
    [{...listing,gangId:8}],[{...listing,clientRequestId:"unrelated"}],[listing,{...listing,id:334,quantity:9}]]){
    const f=fixture();
    f.b.shop.listings=[{...listing,id:299}];
    f.handlers.list=()=>{f.b.shop.listings.push(...unmatched);return ok({balance:200});};
    const result=await f.execute(await f.prepare());
    assert.equal(result.status,"review");
    assert.deepEqual(f.actions(),["list"]);
  }
  const f=fixture();
  f.handlers.list=()=>{f.b.shop.listings=[{...listing,sellerId:99,id:444},listing];return ok({});};
  const result=await f.execute(await f.prepare());
  assert.equal(result.status,"success");
  assert.equal(f.writes[1].body.listingId,333);
  assert.deepEqual(f.calls.slice(-4),["list","b ","buy","save"]);
});

test("pre-existing, mismatched and conflicting listing identifiers do not lead to a purchase",async()=>{
  for(const response of [{listingId:222},{listingId:333,listing:{id:99}},{listingId:333,sellerId:5},
    {listingId:333,itemId:"chest_silver"},{listingId:333,price:4},{listingId:333,quantity:1},
    {sellerId:20},{listing:{price:2}},{clientRequestId:"wrong"}]){
    const f=fixture();
    f.a.shop.listings=[{...listing,id:222}];
    f.handlers.list=()=>{f.b.shop.listings=[listing];return ok(response);};
    assert.equal((await f.execute(await f.prepare())).status,"review");
    assert.deepEqual(f.actions(),["list"]);
  }
});

test("a uniquely identified listing can be withdrawn if the buyer balance fell after listing",async()=>{
  const f=fixture();
  f.handlers.list=()=>{f.b.shop.listings=[listing];f.b.shop.balance=59;return ok({});};
  f.handlers.cancel=()=>ok({listingId:333,quantity:8});
  const result=await f.execute(await f.prepare());
  assert.equal(result.status,"cancelled");
  assert.deepEqual(f.actions(),["list","cancel"]);
  assert.equal(f.writes[1].body.listingId,333);
});

test("conflicting success receipts never trigger another write",async()=>{
  for(const [action,data] of [["buy",{listingId:299}],["buy",{quantity:5}],["cancel",{listingId:444}]]){
    const f=fixture();
    if(action==="cancel")f.handlers.buy=()=>reject;
    f.handlers[action]=()=>ok(data);
    assert.equal((await f.execute(await f.prepare())).status,"review");
    assert.deepEqual(f.actions(),action==="buy"?["list","buy"]:["list","buy","cancel"]);
  }
});

test("a 408 or server error with a failure body is still an uncertain write",async()=>{
  for(const status of [408,500,502,503,504])for(const action of ["list","buy"]){
    const f=fixture();
    f.handlers[action]=()=>{throw new ApiError("server error",{status,payload:reject});};
    assert.equal((await f.execute(await f.prepare())).status,"review");
    assert.deepEqual(f.actions(),action==="buy"?["list","buy"]:["list"]);
  }
});

test("explicit purchase refusal immediately cancels only the new listing; any uncertain cancellation requires review",async()=>{
  for(const fail of [false,true]){
    const f=fixture();
    f.handlers.buy=()=>{throw new ApiError("库存不足",{status:400,payload:reject});};
    if(fail)f.handlers.cancel=timeout;
    const trade=await f.execute(await f.prepare());
    assert.deepEqual(f.actions(),["list","buy","cancel"]);
    assert.equal(f.writes[2].id,"a");
    assert.equal(f.writes[2].body.listingId,333);
    assert.equal(f.writes[2].body.gangId,9);
    assert.equal(trade.status,fail?"review":"cancelled");
  }
});

test("lost write acknowledgements stop the chain, persist across restart and require explicit manual review",async()=>{
  for(const action of ["list","buy"]){
    const f=fixture();
    f.handlers[action]=timeout;
    const trade=await f.execute(await f.prepare());
    assert.equal(trade.status,"review");
    assert.doesNotMatch(trade.message,/sensitive/);
    assert.deepEqual(f.actions(),action==="buy"?["list","buy"]:["list"]);
    const restarted=f.build();
    await assert.rejects(restarted.operate(f.user,{action:"prepare",...spec}));
    await assert.rejects(restarted.operate(f.other,{action:"resolve",id:trade.id,confirm:true}));
    const result=await restarted.operate(f.user,{action:"resolve",id:trade.id,confirm:true});
    assert.equal(result.trade.status,"resolved");
    assert.equal(f.writes.length,action==="buy"?2:1);
  }
});

test("failed receipt persistence does not permit automatic re-listing after a restart",async()=>{
  const f=fixture();
  let count=0;
  f.a.onSave=()=>{if(++count===2)throw Error("disconnected");};
  const trade=await f.execute(await f.prepare());
  assert.equal(trade.status,"review");
  assert.equal(f.service.view(f.user).trades[0].listingId,"333");
  assert.equal(f.build().view(f.user).trades[0].status,"review");
  await assert.rejects(f.prepare());
  assert.deepEqual(f.actions(),["list","buy"]);
});

test("duplicate clicks and concurrent warehouse activity cannot overlap the two roles",async()=>{
  const f=fixture();
  const quote=await f.prepare();
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  f.handlers.list=async()=>{await wait;return ok({listingId:"333"});};
  const first=f.execute(quote);
  await next();
  assert.equal(f.service.busy.size,2);
  assert.equal(f.service.view(f.user).trades[0].status,"running");
  await assert.rejects(f.execute(quote));
  await assert.rejects(f.prepare());
  await assert.rejects(f.service.operate(f.user,{action:"inventory",sellerId:"b"}));
  release();
  assert.equal((await first).status,"success");
  assert.deepEqual(f.actions(),["list","buy"]);
});

test("a website cooldown stops listing and is not bypassed on cleanup",async()=>{
  const f=fixture();
  f.pool.forAccount(f.b).noteRateLimit(10000);
  await assert.rejects(f.prepare());
  assert.deepEqual(f.writes,[]);
  f.advance(11000);
  f.handlers.buy=()=>{throw new ApiError("限流",{status:429,retryAfterMs:7000});};
  const result=await f.execute(await f.prepare());
  assert.equal(result.status,"cancelled");
  // The second limit on this exit backs off to 10s, longer than the 7s Retry-After.
  assert.deepEqual(f.calls.slice(-5),["list","buy","wait 10000","cancel","save"]);
  assert.equal(f.pool.forAccount(f.a).leftMs(),0);
});

test("a separate seller exit cancels at once and long shared cooldowns defer a single cancellation",async()=>{
  const f=fixture();
  f.b.api.network={bindIp:"127.0.0.2"};
  f.handlers.buy=()=>{throw new ApiError("限流",{status:429,retryAfterMs:90000});};
  assert.equal((await f.execute(await f.prepare())).status,"cancelled");
  assert.deepEqual(f.calls.slice(-4),["list","buy","cancel","save"]);
  f.b.api.network={};
  const result=await f.execute(await f.prepare());
  assert.equal(result.status,"cancelled");
  assert.deepEqual(f.calls.slice(-6),["list","buy","wait 60000","wait 30000","cancel","save"]);
  assert.equal(f.pool.forAccount(f.a).leftMs(),0);
});

test("shutdown during a cooldown reports a pending public listing and never repeats the buy",async()=>{
  const f=fixture((ms,signal)=>new Promise((resolve,reject)=>signal.addEventListener("abort",reject,{once:true})));
  f.handlers.buy=()=>{throw new ApiError("限流",{status:429,retryAfterMs:90000});};
  const pending=f.execute(await f.prepare());
  await next();
  const snapshot=f.service.view(f.user);
  assert.equal(snapshot.trades[0].cancelAt-snapshot.serverTime,90000);
  assert.equal(snapshot.trades[0].status,"running");
  await f.service.stop();
  const result=await pending;
  assert.equal(result.status,"review");
  assert.match(result.message,/下架请求未发出/);
  assert.equal(result.cancelAt,undefined);
  assert.deepEqual(f.actions(),["list","buy"]);
});
