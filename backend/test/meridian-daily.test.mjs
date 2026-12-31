import { test } from "node:test";
import assert from "node:assert/strict";
import { runMeridian } from "../src/meridian-daily.js";

const root = "/qpet/meridian";
const shopPath = "/qpet/social/gang/shop";
const levels = [30, 120, 390, 900, 1710, 2880, 4470, 6540, 9150, 12360];
const card = (id, powerId, level = 1, flags = {}) =>
  ({ id, powerId, level, cultivation: levels[level - 1], locked: false, equipped: false, ...flags });

function fixture(free = 0) {
  const shop = { gangId: 7, balance: 500, meridianCoupon: {
    kind: "meridian_coupon", itemId: "shop_coupon", price: 80,
    quota: { period: "day", remaining: 1, limit: 1 },
  } };
  const data = {
    unlocked: true, version: 1, cardCap: 120, cards: [], pages: [{ pageNo: 1, yang: [], yin: [] }],
    study: { freeLimit: 3, freeRemaining: free, npcIndex: 0, freeRun: false, couponRun: false, coupons: 4 },
    masters: Array.from({length:5}, (_,i) => ({id:"teacher-" + i})),
  };
  const state = {}, reads = [], writes = [], views = [], drops = [];
  const ctx = {
    state, options:{buyCoupon:false}, refresh:false,
    progress: v => views.push(v),
    set: async patch => Object.assign(state,patch),
    async get(path) {
      reads.push(path);
      if (path === shopPath) return structuredClone(shop);
      assert.equal(path, root + "/status");
      return structuredClone(data);
    },
    async post(path,body,label,patch) {
      writes.push({path,body});
      if (path === shopPath + "/pill") {
        assert.deepEqual(body, {gangId:7,itemId:"shop_coupon",price:80});
        shop.balance -= 80;
        shop.meridianCoupon.quota.remaining--;
        data.study.coupons++;
        data.version++;
        await ctx.set(patch);
        return {balance: shop.balance};
      }
      assert.equal(body.version, data.version++);
      const s = data.study;
      if (path === root + "/study") {
        assert.equal(body.npcId, data.masters[s.npcIndex].id);
        assert.ok(data.cards.length < data.cardCap);
        if (!s.npcIndex) {
          if (s.freeRemaining) { s.freeRemaining--; s.freeRun = true; }
          else { assert.ok(s.coupons); s.coupons--; s.couponRun = true; }
        }
        const drop = drops.shift();
        data.lastStudy = drop ? {cardId:drop.id, empty:false} : {empty:true};
        if (drop) data.cards.push(drop);
        if (!drop || ++s.npcIndex === data.masters.length) {
          s.npcIndex = 0;
          s.couponRun = s.freeRun = false;
        }
      } else {
        assert.equal(path, root + "/feed");
        const target = data.cards.find(c => c.id === body.targetCardId);
        data.cards = data.cards.filter(c => {
          if (!body.materialCardIds.includes(c.id)) return true;
          assert.ok(!c.locked && !c.equipped && c.id !== target.id);
          target.cultivation += c.cultivation;
          return false;
        });
        target.level = levels.filter(v => v <= target.cultivation).length;
      }
      await ctx.set(patch);
      return structuredClone(data);
    },
  };
  return { data, shop, state, reads, writes, views, drops, ctx, run: () => runMeridian(ctx) };
}

test("紫府逐师接续免费轮，成功领卡或空手返回后不动已有传法符", async () => {
  const f = fixture(2);
  f.drops.push(...Array.from({length:5}, (_,i) => card("reward-"+i, "fumo")));
  assert.equal((await f.run()).done, true);
  assert.equal(f.data.cards.length, 5);
  assert.equal(f.views.at(-1).free, 0);
  assert.equal(f.views.at(-1).count, 5);
  assert.equal(f.data.study.coupons, 4);
  assert.deepEqual(f.reads, [root + "/status"]);
  assert.deepEqual(f.writes.map(w => w.body.npcId), [0,1,2,3,4,0].map(i => "teacher-"+i));
  assert.equal((await f.run()).done,true);
  assert.equal(f.writes.length,6);
});

test("未勾选帮派购符时仍可继续紫府跨天的免费或已开用符轮次", async () => {
  for (const flag of ["freeRun","couponRun"]) {
    const f = fixture();
    Object.assign(f.data.study, {npcIndex: 3, [flag]:true});
    f.drops.push(card(9,"fumo"));
    assert.equal((await f.run()).done,true);
    assert.deepEqual(f.writes.map(w => w.body.npcId), ["teacher-3","teacher-4"]);
    assert.equal(f.data.study.coupons,4);
  }
});

test("紫府仅在免费轮结束后买一张帮派传法符，重查确认后开启一轮，重复执行不再买", async () => {
  const f = fixture(1);
  f.ctx.options.buyCoupon = true;
  f.drops.push(null, card("a","fumo"), card("b","kuihua"));
  assert.equal((await f.run()).done, true);
  assert.equal((await f.run()).done, true);
  assert.deepEqual(f.writes.map(w => w.path), [root+"/study",shopPath+"/pill",root+"/study",root+"/study",root+"/study"]);
  assert.deepEqual(f.reads, [root+"/status",shopPath,root+"/status",root+"/status"]);
  assert.equal(f.shop.balance,420);
  assert.equal(f.state.couponBefore,4);
  assert.equal(f.state.couponStarted,true);
  assert.match(f.views.at(-1).detail,/已用帮派传法符/);
  assert.equal(f.data.study.coupons,4);
});

test("紫府购后查询断线只恢复已确认的加轮，库存异常不以老符补足", async () => {
  for (const delta of [0,-1,1]) {
    const f = fixture();
    f.ctx.options.buyCoupon = true;
    const get = f.ctx.get;
    f.ctx.get = async path => {
      if (f.writes.length) throw Error("读取中断");
      return get(path);
    };
    await assert.rejects(f.run(),/读取中断/);
    f.ctx.get = get;
    f.data.study.coupons += delta;
    assert.equal((await f.run()).done,delta === 0);
    assert.equal(f.writes.filter(w=>w.path===shopPath+"/pill").length,1);
    assert.equal(f.writes.length,delta === 0 ? 2 : 1);
  }
});

test("紫府检查帮派传法符身份、价格、帮贡及限购信息", async () => {
  for (const change of [
    shop => { shop.balance = 79; }, shop => { delete shop.gangId; },
    (_,item) => { item.itemId=""; }, (_,item) => { item.kind="experience"; },
    (_,item) => { item.price=-1; }, (_,item) => { item.quota.remaining=0; },
    (_,item) => { delete item.quota; }, (_,item) => { item.quota.period="other"; },
    (shop,item) => {shop.pills=[{itemId:item.itemId}];},(_,item)=>{item.name="锻体丹";},
    (_,item) => { item.quota.remaining=2; }, shop => { delete shop.meridianCoupon; },
  ]) {
    const f = fixture();
    f.ctx.options.buyCoupon = true;
    change(f.shop,f.shop.meridianCoupon);
    await f.run();
    assert.deepEqual(f.writes,[],String(change));
  }
});

test("真诀满仓时优先低等级并按乾坤孔位逐级轮转，保留锁定、装配、最高备份", async () => {
  const f = fixture(1);
  f.data.pages[0] = {pageNo:1,yang:["high","first"],yin:["second"]};
  f.data.cards = [
    card("second","taiji",1,{equipped:true}),card("high","fumo",4,{equipped:true}),
    card("first","niou",1,{locked:true}),card("best","fumo",4),card("locked","fumo",1,{locked:true}),
    ...Array.from({length:6},(_,i)=>card(i+1,"fumo")),
  ];
  f.data.cardCap = f.data.cards.length;
  f.drops.push(...Array.from({length:5},(_,i)=>card(i+10,"fumo")));
  assert.equal((await f.run()).done,true);
  const feeds = f.writes.filter(w => w.path === root+"/feed").map(w=>w.body);
  assert.deepEqual(feeds.map(b=>b.targetCardId),["first","second"]);
  assert.deepEqual(feeds.map(b=>b.materialCardIds),[[1,2,3],[4,5,6]]);
  assert.equal(f.state.fed,6);
  assert.deepEqual(f.data.cards.slice(0,5).map(c=>c.level),[2,4,2,4,1]);
});

test("无装配时按图鉴顺序选每种最强目标，接近下一级的组合优先", async () => {
  const f = fixture();
  f.data.cards = [card("a","longxiang"),card("b","niou"),card("best","kuihua",4),
    card("over","kuihua",2),card(1,"kuihua"),card(2,"kuihua"),card(3,"kuihua")];
  f.data.cardCap = f.data.cards.length;
  assert.equal((await f.run()).done,true);
  assert.deepEqual(f.writes,[{path:root+"/feed",body:{version:1,targetCardId:"b",materialCardIds:[1,2,3]}}]);
  assert.equal(f.data.cards.find(c=>c.id==="b").level,2);
});

test("紫府满仓无安全材料时暂停，未知种类和已培养高级卡均保留", async () => {
  const f = fixture(1);
  f.data.cards = [
    card(1,"fumo",1,{equipped:true}),card(2,"fumo",7),card(3,"fumo",6),
    card(4,"fumo",1,{locked:true}),card(5,"future"),card(6,"future"),
  ];
  f.data.pages[0].yang=[1];
  f.data.cardCap=f.data.cards.length;
  assert.match((await f.run()).message,/安全融炼/);
  assert.deepEqual(f.writes,[]);
});

test("人工确认过帮派传法符未知结果后保留免费轮，禁止重购或消耗库存", async () => {
  const f=fixture(1);
  f.ctx.options.buyCoupon=true;
  f.state.couponBlocked=true;
  f.state.couponBefore=3;
  const result=await f.run();
  assert.equal(result.done,true);
  assert.match(result.message,/人工核对/);
  assert.equal(f.writes.length,1);
  assert.equal(f.data.study.coupons,4);
  assert.deepEqual(f.reads,[root+"/status"]);
});

test("紫府按累计修为阈值提升到各级，已满级时不吃剩余材料",async()=>{
  for (const [i,cultivation] of levels.entries()) {
    const f=fixture();
    const need=Math.ceil(((levels[i+1]||cultivation+1)-cultivation)/30);
    f.data.cards=[card(1,"niou",i+1,{equipped:true}),card(2,"taiji",4),
      ...Array.from({length:need},(_,n)=>card(n+3,"taiji"))];
    f.data.pages[0].yang=[1];
    f.data.cardCap=f.data.cards.length;
    const result=await f.run();
    assert.equal(result.done,i<9);
    assert.equal(f.writes.length,i===9?0:1);
    assert.equal(f.data.cards[0].level,Math.min(i+2,10));
  }
});

test("修为非固定档位的低级重复真诀也可用于融炼，保留最强备份",async()=>{
  const f=fixture();
  f.data.cards=[card(1,"niou",1,{equipped:true,cultivation:0}),card(2,"taiji",2,{cultivation:200}),
    card(3,"taiji",1,{cultivation:40}),card(4,"taiji",1,{cultivation:80})];
  f.data.pages[0].yang=[1];
  f.data.cardCap=f.data.cards.length;
  assert.equal((await f.run()).done,true);
  assert.deepEqual(f.writes[0].body.materialCardIds,[3,4]);
  assert.equal(f.data.cards[0].level,2);
});

test("紫府刷新、未解锁、次数和孔位异常均不产生写入", async () => {
  for (const change of [
    f=>{f.ctx.refresh=true;}, f=>{f.data.unlocked=false;},
    f=>{delete f.data.study.freeRemaining;}, f=>{f.data.study.npcIndex=1;},
    f=>{f.data.study.couponRun=true;}, f=>{f.data.study.freeRemaining="0";},
    f=>{delete f.data.version;}, f=>{f.data.masters=[];},
    f=>{f.data.cardCap=2;f.data.pages[0].yang=[999];},
    f=>{f.data.cardCap=2;f.data.cards[0].id=f.data.cards[1].id;},
  ]) {
    const f=fixture(1);
    f.data.cards=[card(1,"niou"),card(2,"niou")];
    f.ctx.options.buyCoupon=true;
    change(f);
    assert.equal((await f.run()).done,false);
    assert.deepEqual(f.writes,[],String(change));
    assert.equal(f.reads.length,1);
  }
});

test("传法扣符或回执不推进时不继续提交，融炼结果不符时也停止",async()=>{
  for (const change of [
    d=>{ d.version--; },d=>{ d.study.coupons--; },d=>{ d.study.freeRemaining++; },
  ]) {
    const f=fixture(2);
    const post=f.ctx.post;
    f.ctx.post=async(...args)=>{const d=await post(...args); change(d); return d;};
    assert.equal((await f.run()).done,false);
    assert.equal(f.writes.length,1);
  }
  const f=fixture(2);
  f.data.cards=[card(1,"niou"),card(2,"niou")];
  f.data.cardCap=2;
  const post=f.ctx.post;
  f.ctx.post=async(...args)=>{const d=await post(...args); d.cards[0].cultivation++; return d;};
  assert.equal((await f.run()).done,false);
  assert.equal(f.writes.length,1);
});
