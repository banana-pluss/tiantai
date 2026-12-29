import {test} from "node:test";
import assert from "node:assert/strict";
import {setImmediate as nextTurn} from "node:timers/promises";
import {ApiError} from "../src/errors.js";
import {PacerPool} from "../src/pacer.js";
import {warehouseService} from "../src/warehouse.js";

const item=(item_type,item_id,item_name,quantity,metadata={})=>({item_type,item_id,item_name,quantity,metadata});
const bead=(name,level,n)=>item("bead",`bead_${name}_${level}`,level?`${level}级${name}魂珠`:`${name}碎片`,n);
const stone=n=>item("material","forge_stone","锻造石",n);
const deposit=(accounts,items)=>({action:"deposit",confirm:true,accounts,items});
const retry=id=>({action:"retry",confirm:true,accounts:[id]});

function player(id,bag,owner="alice"){
  const inventory={items:bag};
  const shared={warehouse:{id:77,itemCapacity:20},items:[],members:[{id:1}]};
  const reads=[],writes=[];
  return {id,name:id,username:id,owner,mode:"ready",enabled:true,logger:{info(){},warn(){}},
    inventory,shared,reads,writes,
    api:{
      network:{},
      async get(path){
        reads.push(path);
        if(path==="/qpet/inventory")return {success:true,data:structuredClone(inventory)};
        if(path==="/qpet/inventory/shared")return {success:true,data:structuredClone(shared)};
        throw Error("Unexpected read " + path);
      },
      async post(path,body){
        writes.push({path,...body});
        if(path!=="/qpet/inventory/shared/deposit")throw Error("Unexpected write " + path);
        await this.beforeDeposit?.(body);
        const matches=x=>x.item_type===body.itemType&&x.item_id===body.itemId;
        const src=inventory.items.find(matches);
        if(!src||src.quantity<body.quantity)throw new ApiError("库存不足",{status:400});
        src.quantity-=body.quantity;
        inventory.items=inventory.items.filter(x=>x.quantity>0);
        const existing=shared.items.find(matches);
        if(existing)existing.quantity+=body.quantity;
        else shared.items.push({...src,quantity:body.quantity});
        return {success:true};
      },
    },
  };
}

function fixture(...accounts){
  const pool=new PacerPool({readGapMs:0});
  const users={findById:id=>({id,enabled:true})};
  const service=warehouseService(accounts,users,pool,{gapMs:0});
  async function drain(){
    for(let i=0;i<100&&service.busy.size;i++)await nextTurn();
    assert.equal(service.busy.size,0,"warehouse batch did not finish");
  }
  function revisions(visible=accounts){
    return Object.fromEntries(service.view(visible).rows.map(r=>[r.id,r.revision]));
  }
  function start(body,visible=accounts){
    if(body.action==="refresh")return service.start(visible,body);
    const targets=visible.filter(a=>body.accounts.includes(a.id));
    return service.start(visible,{revisions:revisions(targets),...body});
  }
  const run=async(body,visible)=>{start(body,visible);await drain();};
  const refresh=(visible=accounts)=>run({action:"refresh",accounts:visible.map(x=>x.id)},visible);
  const row=a=>service.view([a]).rows[0];
  const items=visible=>service.view(visible).items.map(x=>x.id).sort();
  return {service,start,drain,run,refresh,row,items,revisions};
}

test("the two bead choices aggregate all grades and submit only the selected stacks",async()=>{
  const a=player("a",[bead("剑君",1,2),bead("剑君",5,3),bead("菜菜",2,4),
    bead("剑君",0,12),item("bead","bead_菜菜_0","魂珠碎片·菜菜",8),stone(19)]);
  const f=fixture(a);
  await f.refresh();
  const first=f.row(a);
  assert.equal(first.warehouseId,"77");
  assert.ok(first.updatedAt>0);
  assert.equal(first.counts.bead,9);
  assert.equal(first.counts["bead-fragment"],20);
  assert.deepEqual(f.items([a]),["bead","bead-fragment","material:forge_stone"]);
  assert.equal(a.writes.length,0);

  await f.run(deposit(["a"],["bead-fragment"]));
  assert.deepEqual(a.writes.map(w=>[w.itemId,w.quantity]).sort(),[["bead_剑君_0",12],["bead_菜菜_0",8]]);
  assert.equal(f.row(a).success,20);
  assert.equal(f.row(a).counts.bead,9);
  assert.equal(f.row(a).counts["bead-fragment"]??0,0);

  a.inventory.items.push(bead("血灵",0,6));
  await f.run(deposit(["a"],["bead"]));
  assert.deepEqual(a.writes.slice(2).map(w=>[w.itemId,w.quantity]).sort(),
    [["bead_剑君_1",2],["bead_剑君_5",3],["bead_菜菜_2",4]]);
  assert.equal(f.row(a).success,9);
  assert.equal(f.row(a).counts["bead-fragment"],6);
  assert.equal(f.row(a).counts["material:forge_stone"],19);
  assert.equal(new Set(a.writes.map(w=>w.clientRequestId)).size,5);
  assert.ok(a.writes.every(w=>w.path==="/qpet/inventory/shared/deposit"&&w.itemType==="bead"&&w.clientRequestId));
});

test("the catalog filters protected items and the live bag is checked again before depositing",async()=>{
  const a=player("a",[
    item("consumable","revive","还魂丹",2,{tradable:false}),
    item("consumable","doushen_tower_token","斗神符",4,{tradable:false}),
    item("material","forge_stone","锻造石",3,{auctionable:false}),
    item("material","tower_doushen_energy","斗神能量",50),
    item("consumable","duanti_pill","锻体丹",8),
    item("chest","level_5_bead_select_box","5级魂珠自选礼盒",5),
    item("consumable","skill_forget_book_signin_bound","遗忘书",1),
    item("consumable","christmas_realm_reset","境界重置",3),
    item("material","other_material","限制材料",1,{tradable:false}),
    item("chest","chest_bronze","青铜宝箱",1,{warehouseable:false}),
    item("weapon_book","weapon_a","绑定武器书",1,{bound:true}),
    {...bead("教主",5,10),metadata:{selfUseOnly:true}},
  ]);
  const f=fixture(a);
  await f.refresh();
  assert.deepEqual(f.items([a]),["bead","bead-fragment","consumable:doushen_tower_token",
    "consumable:revive","material:forge_stone"]);
  assert.equal(f.row(a).counts.bead??0,0);
  a.inventory.items[0].quantity=9;
  a.inventory.items[1].metadata.selfUseOnly=true;
  a.inventory.items[2].metadata.warehouseable=false;
  await f.run(deposit(["a"],f.items([a])));
  assert.deepEqual(a.writes.map(w=>[w.itemType,w.itemId,w.quantity]),[["consumable","revive",9]]);
  a.shared.canDepositRealmReset=true;
  await f.refresh();
  assert.ok(f.items([a]).includes("consumable:christmas_realm_reset"));
});

test("inventory rows track each account's current quantities independently of the shared catalog",async()=>{
  const a=player("a",[stone(8),bead("剑君",1,3),bead("月璇",0,6)]);
  const b=player("b",[item("consumable","flower","鲜花",9)]);
  const f=fixture(a,b);
  const fixed=["bead","bead-fragment"];
  assert.deepEqual(f.items([a,b]),fixed);
  assert.equal(a.reads.length,0);
  await f.refresh();
  const reads=[a.reads.length,b.reads.length],before=f.revisions();
  assert.deepEqual(f.items([a,b]),[...fixed,"consumable:flower","material:forge_stone"]);
  const {rows}=f.service.view([a,b]);
  assert.deepEqual(rows.map(row=>row.id),["a","b"]);
  assert.deepEqual(rows[0].counts,{bead:3,"bead-fragment":6,"material:forge_stone":8});
  assert.deepEqual(rows[1].counts,{"consumable:flower":9});
  assert.deepEqual(f.revisions(),before);
  assert.deepEqual([a.reads.length,b.reads.length],reads);
  assert.deepEqual([a.writes,b.writes],[[],[]]);

  await f.run(deposit(["a"],["material:forge_stone"]));
  assert.deepEqual(f.row(a).counts,{bead:3,"bead-fragment":6});
  a.inventory.items.push(item("consumable","revive","还魂丹",12));
  await f.refresh([a]);
  assert.deepEqual(f.items([a,b]),[...fixed,"consumable:flower","consumable:revive"]);
  assert.deepEqual(f.row(a).counts,{bead:3,"bead-fragment":6,"consumable:revive":12});
  assert.deepEqual(f.row(b).counts,{"consumable:flower":9});
  assert.equal(b.reads.length,reads[1]);
  assert.deepEqual(b.writes,[]);
});

test("an unlinked account still reports its stock and restrictions without authorizing deposits",async()=>{
  const a=player("a",[stone(20),item("material","ore","金矿",3,{bound:true})]),b=player("b",[stone(4)]);
  a.shared.warehouse=null;
  a.shared.members=[];
  const f=fixture(a,b);
  await f.refresh();
  const {rows,items}=f.service.view([a,b]);
  assert.equal(rows[0].warehouseId,null);
  assert.equal(rows[0].counts["material:forge_stone"],20);
  assert.deepEqual(rows[0].excluded,[{name:"金矿",quantity:3,reason:"物品已绑定"}]);
  assert.deepEqual(rows[1].excluded,[]);
  assert.ok(items.some(i=>i.id==="material:forge_stone"));
  assert.throws(()=>f.start(deposit(["a"],["material:forge_stone"])));
  await f.run(deposit(["b"],["material:forge_stone"]));
  assert.deepEqual(a.writes,[]);
  assert.deepEqual(b.writes.map(w=>[w.itemId,w.quantity]),[["forge_stone",4]]);
});

test("excluded stock is explained per account and cannot be submitted",async()=>{
  const a=player("a",[
    item("material","bound_ore","矿石","7",{bound:true}),
    item("consumable","self_pill","丹药",5,{selfUseOnly:true}),
    item("chest","private_box","礼盒",3,{warehouseable:false}),
    item("material","empty","空材料",0,{bound:true}),
    item("material","ore","金矿",2,{tradable:false}),
  ]);
  const b=player("b",[stone(2)]);
  const f=fixture(a,b);
  await f.refresh();
  const {items,rows}=f.service.view([a,b]);
  assert.deepEqual(rows[0].excluded,[
    {name:"矿石",quantity:7,reason:"物品已绑定"},
    {name:"丹药",quantity:5,reason:"仅限自用"},
    {name:"礼盒",quantity:3,reason:"禁止存入仓库"},
    {name:"金矿",quantity:2,reason:"不可交易"},
  ]);
  assert.deepEqual(items.map(i=>i.id).sort(),["bead","bead-fragment","material:forge_stone"]);
  assert.deepEqual(rows[0].counts,{});
  assert.deepEqual(rows[1].excluded,[]);
  const before=a.reads.length;
  assert.throws(()=>f.start(deposit(["a"],["bead","material:bound_ore"])));
  assert.equal(a.reads.length,before);
  assert.deepEqual(a.writes,[]);
  a.inventory.items=[stone(4)];
  await f.refresh([a]);
  assert.deepEqual(f.row(a).excluded,[]);
});

test("the same item can be restricted on one account and transferable on another",async()=>{
  const a=player("a",[item("material","forge_stone","锻造石",9,{bound:true})]);
  const b=player("b",[stone(3)]);
  const f=fixture(a,b);
  await f.refresh();
  const {rows}=f.service.view([a,b]);
  assert.deepEqual(rows[0].excluded,[{name:"锻造石",quantity:9,reason:"物品已绑定"}]);
  assert.deepEqual(rows[0].counts,{});
  assert.deepEqual(rows[1].counts,{"material:forge_stone":3});
  await f.run(deposit(["a","b"],["material:forge_stone"]));
  assert.deepEqual(a.writes,[]);
  assert.equal(a.inventory.items[0].quantity,9);
  assert.deepEqual(b.writes.map(w=>[w.itemId,w.quantity]),[["forge_stone",3]]);
});

test("shards with bead names are grouped separately from other shard materials",async()=>{
  const a=player("a",[item("shard","bead_菜菜_3","3级菜菜魂珠碎片",6),
    item("shard","rune_3","符文碎片",9),bead("菜菜",3,2)]);
  const f=fixture(a);
  await f.refresh();
  assert.equal(f.row(a).counts["bead-fragment"],6);
  assert.equal(f.row(a).counts.bead,2);
  assert.equal(f.row(a).counts["shard:rune_3"],9);
  await f.run(deposit(["a"],["bead-fragment"]));
  assert.deepEqual(a.writes.map(w=>[w.itemType,w.itemId,w.quantity]),[["shard","bead_菜菜_3",6]]);
});

test("one slow account cannot hold up a selected peer or trigger writes to an unselected account",async()=>{
  const a=player("a",[bead("教主",3,2)]),b=player("b",[bead("月璇",1,4)]),c=player("c",[bead("教主",3,99)]);
  const f=fixture(a,b,c);
  await f.refresh();
  c.reads.length=0;
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  a.api.beforeDeposit=()=>gate;
  f.start(deposit(["a","b"],["bead"]));
  try{
    await nextTurn();
    assert.equal(a.writes.length,1);
    assert.equal(f.row(a).busy,true);
    assert.equal(f.row(b).success,4);
    assert.equal(f.row(b).busy,false);
    assert.throws(()=>f.start(deposit(["a"],["bead"])));
    assert.throws(()=>f.start(deposit(["c","a"],["bead"])));
    assert.throws(()=>f.start({action:"refresh",accounts:["a"]}));
  }finally{
    release();
    await f.drain();
  }
  assert.equal(f.row(a).success,2);
  assert.deepEqual([a.writes.length,b.writes.length,c.writes.length,c.reads.length],[1,1,0,0]);
});

test("unlinked and empty accounts never send deposits while other accounts can complete",async()=>{
  const a=player("a",[stone(15)]),b=player("b",[]),c=player("c",[stone(6)]);
  const f=fixture(a,b,c);
  await f.refresh();
  a.shared.warehouse=null;
  a.shared.members=[];
  await f.run(deposit(["a","b","c"],["material:forge_stone"]));
  assert.equal(f.row(a).warehouseId,null);
  assert.equal(a.writes.length,0);
  assert.equal(b.writes.length,0);
  assert.equal(f.row(b).success,0);
  assert.equal(f.row(b).failed,0);
  assert.equal(f.row(c).success,6);
  assert.equal(c.writes.length,1);
});

test("a full warehouse accepts existing stacks and retries only new types once space opens",async()=>{
  const a=player("a",[bead("剑君",1,5),stone(20)]);
  a.shared.warehouse.itemCapacity=1;
  a.shared.items=[stone(8)];
  const f=fixture(a);
  await f.refresh();
  await f.run(deposit(["a"],["bead","material:forge_stone"]));
  assert.deepEqual(a.writes.map(w=>w.itemId),["forge_stone"]);
  assert.equal(a.shared.items[0].quantity,28);
  assert.equal(f.row(a).success,20);
  assert.equal(f.row(a).failed,5);
  assert.equal(f.row(a).retryable,true);
  a.shared.warehouse.itemCapacity=2;
  await f.run(retry("a"));
  assert.deepEqual(a.writes.map(w=>w.itemId),["forge_stone","bead_剑君_1"]);
  assert.equal(f.row(a).success,5);
  assert.equal(f.row(a).failed,0);
  assert.equal(f.row(a).retryable,false);
});

test("retry after refresh only touches the failed stack and uses its new available quantity",async()=>{
  const a=player("a",[bead("剑君",1,5),bead("剑君",2,9)]);
  const f=fixture(a);
  await f.refresh();
  a.api.beforeDeposit=({itemId})=>{
    if(itemId==="bead_剑君_2")throw new ApiError("存入失败",{status:400,payload:{success:false}});
  };
  await f.run(deposit(["a"],["bead"]));
  assert.equal(f.row(a).success,5);
  assert.equal(f.row(a).failed,9);
  assert.equal(f.row(a).retryable,true);
  assert.ok(f.row(a).retryItems.length);
  a.api.beforeDeposit=undefined;
  a.inventory.items=[bead("剑君",1,7),bead("剑君",2,2),bead("剑君",3,3)];
  await f.refresh();
  assert.equal(f.row(a).retryable,true);
  assert.throws(()=>f.start({...retry("a"),confirm:false}));
  await f.run(retry("a"));
  assert.deepEqual(a.writes.slice(2).map(w=>[w.itemId,w.quantity]),[["bead_剑君_2",2]]);
  assert.equal(f.row(a).retryable,false);
  assert.equal(f.row(a).counts.bead,10);
  assert.throws(()=>f.start(retry("a")));
});

test("catalog visibility and validation are scoped to the caller and reject the whole bad batch",async()=>{
  const a=player("a",[stone(6)]),b=player("b",[item("consumable","flower","鲜花",8)],"bob");
  const f=fixture(a,b);
  await f.refresh([a]);
  await f.refresh([b]);
  assert.ok(f.items([b]).includes("consumable:flower"));
  assert.ok(!f.items([a]).includes("consumable:flower"));
  assert.deepEqual(f.service.view([a]).rows.map(r=>r.id),["a"]);
  const reads=[a.reads.length,b.reads.length];
  for(const body of [
    deposit(["a","b"],["bead"]),deposit([],["bead"]),deposit(["a"],[]),
    deposit(["a"],["consumable:flower"]),deposit(["a"],["bead","material:fake"]),
    deposit(["a"],[{itemType:"bead",itemId:"bead_剑君_1",quantity:1}]),
    {...deposit(["a"],["bead"]),revisions:{}},
    {...deposit(["a"],["bead"]),confirm:false},{action:"withdraw",accounts:["a"]},
    {action:"refresh",accounts:["a","unknown"]},retry("a"),
  ])assert.throws(()=>f.start(body,[a]));
  assert.equal(f.service.busy.size,0);
  assert.deepEqual([a.reads.length,b.reads.length],reads);
  assert.deepEqual([a.writes.length,b.writes.length],[0,0]);
});

test("a preview of a different warehouse can no longer authorize the deposit",async()=>{
  const a=player("a",[stone(6)]);
  const f=fixture(a);
  await f.refresh();
  const revisions=f.revisions();
  a.shared.warehouse.id=88;
  await f.refresh();
  assert.throws(()=>f.start({...deposit(["a"],["material:forge_stone"]),revisions}));
  assert.equal(a.writes.length,0);
  await f.run(deposit(["a"],["material:forge_stone"]));
  assert.equal(f.row(a).success,6);
});
