import { test } from "node:test";
import assert from "node:assert/strict";
import { warehouseCatalog } from "../frontend/src/warehouseCatalog.ts";

const items = ["bead", "bead-fragment", "material:stone", "chest:box", "material:old"]
  .map(id => ({id, name:id, group:"物品"}));
const locked = {name:"礼盒", reason:"物品已绑定", quantity:2};
const rows = [
  {id:"a", ready:true, counts:{bead:4, "material:stone":5}, excluded:[locked]},
  {id:"b", ready:true, counts:{"bead-fragment":9, "material:stone":6, "chest:box":12},
    excluded:[{...locked, quantity:4}, {...locked, reason:"仅限自用"}]},
  {id:"c", ready:true, counts:null},
  {id:"d", ready:false, counts:{"material:old":8}},
];
const inspect = (...ids) => warehouseCatalog(items, rows, new Set(ids));
const totals = (...ids) => Object.fromEntries(inspect(...ids).items.map(i => [i.id,i.quantity]));

test("single-account inventory keeps both bead choices, including zero, and hides other stock", () => {
  assert.deepEqual(totals("a"), {bead:4, "bead-fragment":0, "material:stone":5});
  assert.deepEqual(totals("b"), {bead:0, "bead-fragment":9, "material:stone":6, "chest:box":12});
  assert.deepEqual(inspect("a").excluded,[locked]);
});

test("multi-selection sums quantities, groups restrictions by name and reason, and leaves snapshots untouched", () => {
  const all = {bead:4, "bead-fragment":9, "material:stone":11, "chest:box":12};
  assert.deepEqual(totals("a","b"), all);
  assert.deepEqual(totals(), all);
  assert.deepEqual(inspect("a","b").excluded,[{...locked, quantity:6}, {...locked, reason:"仅限自用"}]);
  assert.equal(locked.quantity,2);
  assert.equal(inspect().scope.length,3);
  assert.equal(inspect().loaded,2);
});

test("a selected but unread bag cannot display holdings or restrictions from another bag", () => {
  assert.deepEqual(totals("c"), {bead:0, "bead-fragment":0});
  assert.equal(inspect("c").loaded,0);
  assert.deepEqual(inspect("c").excluded,[]);
  assert.deepEqual(totals("a","c"),totals("a"));
  assert.equal(inspect("a","c").loaded,1);
});

test("an empty bag still has both fixed bead choices and never borrows another bag's stock", () => {
  const empty = {id:"empty", ready:true, updatedAt:10, warehouseId:"12", counts:{}};
  const unlinked = {id:"old", ready:true, updatedAt:10, warehouseId:null, counts:{"chest:box":7}};
  const current = warehouseCatalog(items, [...rows,empty,unlinked], new Set(["empty","old"]));
  assert.deepEqual(current.picked.map(row=>row.id),["empty"]);
  assert.deepEqual(current.items.map(i=>[i.id,i.quantity]),[["bead",0],["bead-fragment",0]]);
  assert.equal(current.loaded,1);
});
