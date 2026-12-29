import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Dashboard } from "../src/dashboard.js";
import { PacerPool } from "../src/pacer.js";
import { SESSION_COOKIE } from "../src/sessions.js";
import { warehouseService } from "../src/warehouse.js";

function fixture(t) {
  const members = [
    { id: "one", role: "user", username: "one" },
    { id: "two", role: "user", username: "two" },
    { id: "ops", role: "admin", username: "ops" },
    { id: "root", role: "admin", username: "admin" },
  ];
  const users = { findById: id => members.find(u => u.id === id) };
  const reads = [], writes = [];
  function account(id, owner) {
    const state = {};
    let quantity = 12;
    return {
      id, name: id, owner, mode: "ready", username: "private-" + id, enabled: true,
      store: { get: key => state[key], update: fn => fn(state), async flush() {} },
      logger: { info() {}, warn() {}, error() {} },
      api: {
        async get(path) {
          reads.push(id);
          if (path === "/qpet/inventory/shared") {
            return { success: true, data: { warehouse: { id: 77, itemCapacity: 20 }, items: [], members: [{ id: 1 }] } };
          }
          const items = [{ item_type: "bead", item_id: "bead_剑君_1", item_name: "剑君魂珠", quantity }];
          if (owner === "two") items.push(
            { item_type: "material", item_id: "hidden", item_name: "私有材料", quantity: 1 },
            { item_type: "chest", item_id: "bound_box", item_name: "绑定礼盒", quantity: 3, metadata: { bound: true } },
          );
          return { success: true, data: { items } };
        },
        async post(path, body) {
          writes.push({ id, path, body });
          quantity -= body.quantity;
          return { success: true };
        },
      },
    };
  }
  const accounts = [account("A", "one"), account("B", "two"), account("C", "ops"), account("D", "")];
  const warehouse = warehouseService(accounts, users, new PacerPool({ readGapMs: 0 }), { gapMs: 0 });
  t.after(() => warehouse.stop());
  const panel = new Dashboard({ accounts, users, accountManager: { warehouse } });
  async function call(id, body, { method = body ? "POST" : "GET", origin, onRead } = {}) {
    const cookie = id ? SESSION_COOKIE + "=" + panel.sessions.create(id) : "";
    const request = Readable.from((async function* () {
      onRead?.();
      if (body) yield Buffer.from(JSON.stringify(body));
    })());
    Object.assign(request, { method, url: "/api/warehouse", headers: { cookie, origin, host: "localhost" } });
    const result = {};
    await panel.handle(request, {
      writeHead(status) { result.status = status; },
      end(data) { result.data = JSON.parse(data); },
    });
    return result;
  }
  async function refresh(id, ids) {
    assert.equal((await call(id, { action: "refresh", accounts: ids })).status, 200);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(warehouse.busy.size, 0);
    return (await call(id)).data;
  }
  return { call, refresh, reads, writes, panel };
}

test("warehouse GET isolates account rows and inventory across panel roles without contacting the game", async t => {
  const { call, refresh, reads, writes } = fixture(t);
  assert.equal((await call(null)).status, 401);
  assert.deepEqual((await call("one")).data.rows.map(row => row.id), ["A"]);
  assert.deepEqual((await call("ops")).data.rows.map(row => row.id), ["C", "D"]);
  assert.deepEqual(reads, []);
  const root = await refresh("root", ["A", "B"]);
  assert.deepEqual(root.rows.map(row => row.id), ["A", "B", "C", "D"]);
  assert.ok(root.items.some(item => item.name === "私有材料"));
  const before = reads.length;
  const mine = (await call("one")).data;
  assert.equal(mine.rows[0].counts.bead, 12);
  assert.doesNotMatch(JSON.stringify(mine), /私有材料|hidden|private-/);
  assert.equal(reads.length, before);
  assert.deepEqual(writes, []);
});

test("restricted items are returned only on the owning row and GET never contacts the game", async t => {
  const { call, refresh, reads, writes } = fixture(t);
  await refresh("root", ["A", "B"]);
  const before = reads.slice();
  for (const user of ["two", "root"]) {
    const { status, data } = await call(user);
    assert.equal(status, 200);
    const row = data.rows.find(r => r.id === "B");
    assert.deepEqual(row.excluded, [{ name: "绑定礼盒", quantity: 3, reason: "物品已绑定" }]);
    assert.deepEqual(row.counts, { bead: 12, "material:hidden": 1 });
    assert.doesNotMatch(JSON.stringify(data.items), /绑定礼盒|bound_box/);
    assert.doesNotMatch(JSON.stringify(data.rows.filter(r => r.id !== "B")), /绑定礼盒|hidden/);
  }
  for (const user of ["one", "ops"]) {
    const { status, data } = await call(user);
    assert.equal(status, 200);
    assert.doesNotMatch(JSON.stringify(data), /绑定礼盒|bound_box|私有材料|hidden/);
    assert.equal((await call(user, { action: "refresh", accounts: ["B"] })).status, 400);
  }
  assert.deepEqual(reads, before);
  assert.deepEqual(writes, []);
});

test("warehouse rejects invalid sessions, cross-origin writes, other methods and every preview action", async t => {
  const { call, reads, writes, panel } = fixture(t);
  const body = { action: "refresh", accounts: ["A"] };
  assert.equal((await call(null, body)).status, 401);
  assert.equal((await call("one", body, { origin: "https://example.org" })).status, 403);
  assert.equal((await call("one", body, { method: "PUT" })).status, 405);
  assert.equal((await call("one", body, { onRead: () => panel.sessions.destroyUser("one") })).status, 401);
  panel.deleting = true;
  assert.equal((await call("one", body)).status, 409);
  panel.deleting = false;
  panel.preview = true;
  assert.equal((await call("one")).status, 200);
  for (const action of ["refresh", "deposit", "retry"]) {
    assert.equal((await call("one", { ...body, action, confirm: true })).status, 403);
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});

test("warehouse validates the entire selection before starting and deposits only the confirmed account", async t => {
  const { call, refresh, reads, writes } = fixture(t);
  const { rows } = await refresh("root", ["A", "B"]);
  const revisions = Object.fromEntries(rows.map(row => [row.id, row.revision]));
  const deposit = { action: "deposit", accounts: ["A"], items: ["bead"], revisions: { A: revisions.A }, confirm: true };
  const before = reads.length;
  for (const action of ["refresh", "deposit", "retry"]) {
    assert.equal((await call("one", { ...deposit, action, accounts: ["A", "B"], revisions })).status, 400);
  }
  assert.equal((await call("one", { ...deposit, confirm: false })).status, 400);
  assert.equal((await call("one", { ...deposit, action: "withdraw" })).status, 400);
  assert.equal(reads.length, before);
  assert.deepEqual(writes, []);
  assert.deepEqual(await call("one", deposit), { status: 200, data: { ok: true } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, "A");
  assert.equal(writes[0].path, "/qpet/inventory/shared/deposit");
  assert.equal(writes[0].body.quantity, 12);
  assert.equal((await call("one")).data.rows[0].success, 12);
  assert.equal((await call("one", deposit)).status, 400);
});
