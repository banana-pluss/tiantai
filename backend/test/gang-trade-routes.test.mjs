import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Dashboard } from "../src/dashboard.js";
import { SESSION_COOKIE } from "../src/sessions.js";
import { PacerPool } from "../src/pacer.js";
import { warehouseService } from "../src/warehouse.js";

function fixture() {
  const members = {
    owner: { id: "owner", username: "A", role: "user", enabled: true },
    admin: { id: "admin", username: "admin", role: "admin", enabled: true },
  };
  const users = { findById: id => members[id] };
  const calls = [];
  const gangTrade = {
    view(user) {
      calls.push({ user });
      return { accounts: [{ id: "a" }], trades: [], serverTime: 100 };
    },
    async operate(user, body) {
      calls.push({ user, body });
      return { trade: { id: "trade1", status: "success" } };
    },
  };
  const panel = new Dashboard({ users, accountManager: { gangTrade } });
  async function call(body, { user = "owner", method = body ? "POST" : "GET",
    origin, url = "/api/gang-trade", onRead } = {}) {
    const cookie = user ? SESSION_COOKIE + "=" + panel.sessions.create(user) : "";
    const request = Readable.from((async function* () {
      onRead?.();
      if (body) yield Buffer.from(JSON.stringify(body));
    })());
    Object.assign(request, { method, url, headers: { host: "localhost", cookie, origin } });
    const result = {};
    await panel.handle(request, {
      writeHead(status) { result.status = status; },
      end(data) { result.data = JSON.parse(data); },
    });
    return result;
  }
  return { panel, call, members, calls, gangTrade };
}

test("gang trade routes pass the current session identity and return the service response", async () => {
  const { call, members, calls } = fixture();
  const body = { action: "execute", id: "trade1", confirm: true, user: "admin" };
  assert.deepEqual(await call(null, { url: "/api/gang-trade?user=admin" }), {
    status: 200, data: { accounts: [{ id: "a" }], trades: [], serverTime: 100 },
  });
  const updated = { ...members.owner, displayName: "updated" };
  assert.deepEqual(await call(body, { onRead: () => { members.owner = updated; } }), {
    status: 200, data: { trade: { id: "trade1", status: "success" } },
  });
  assert.equal(calls[0].user.id, "owner");
  assert.equal(calls[1].user, updated);
  assert.deepEqual(calls[1].body, body);
});

test("gang trade enforces session, origin, method, preview and account transfer guards", async () => {
  const { call, panel, members, calls } = fixture();
  const body = { action: "execute", id: "trade1", confirm: true };
  assert.equal((await call(null, { user: "" })).status, 401);
  assert.equal((await call(body, { user: "" })).status, 401);
  assert.equal((await call(body, { origin: "https://other.invalid" })).status, 403);
  assert.equal((await call(body, { method: "PUT" })).status, 405);
  assert.equal((await call(body, { onRead: () => panel.sessions.destroyUser("owner") })).status, 401);
  assert.equal((await call(body, { onRead: () => { members.owner.enabled = false; } })).status, 401);
  members.owner.enabled = true;
  panel.deleting = true;
  assert.equal((await call(body)).status, 409);
  panel.deleting = false;
  panel.preview = true;
  for (const action of ["inventory", "prepare", "execute"]) {
    assert.equal((await call({ ...body, action })).status, 403);
  }
  assert.deepEqual(calls, []);
  assert.equal((await call()).status, 200);
  assert.equal(panel.pendingWrites, 0);
});

test("the write guard covers the entire asynchronous trade and releases on failure", async () => {
  const { call, panel, gangTrade } = fixture();
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  gangTrade.operate = async () => {
    started.resolve();
    await release.promise;
    throw Error("帮贡余额不足");
  };
  const trade = call({ action: "execute", id: "trade1", confirm: true });
  await started.promise;
  try {
    assert.equal(panel.pendingWrites, 1);
    const removal = await call({ id: "owner" }, { user: "admin", url: "/api/admin/users/delete" });
    assert.equal(removal.status, 400);
    assert.match(removal.data.error, /有操作正在进行/);
  } finally {
    release.resolve();
  }
  assert.deepEqual(await trade, { status: 400, data: { ok: false, error: "帮贡余额不足" } });
  assert.equal(panel.pendingWrites, 0);
});

test("a participant in a trade blocks an entire warehouse batch without hiding accounts", async t => {
  const reads = [], writes = [];
  const accounts = ["one", "two"].map(id => ({
    id, name: id, username: id, mode: "ready", enabled: true,
    api: {
      async get(path) {
        reads.push(id);
        const data = path.endsWith("/shared") ? { warehouse: { id: 7 }, items: [], members: [{ id: 1 }] }
          : { items: [{ item_type: "chest", item_id: "chest_bronze", item_name: "青铜宝箱", quantity: 10 }] };
        return { success: true, data };
      },
      async post() { writes.push(id); return { success: true }; },
    },
  }));
  const trading = new Set([accounts[1]]);
  const warehouse = warehouseService(accounts, {}, new PacerPool(), { blocked: a => trading.has(a) });
  t.after(() => warehouse.stop());
  const refresh = { action: "refresh", accounts: accounts.map(a => a.id) };
  assert.ok(warehouse.view(accounts).rows.every(r => r.ready));
  assert.throws(() => warehouse.start(accounts, refresh), /帮派交易/);
  assert.equal(warehouse.busy.size, 0);
  assert.deepEqual(reads, []);
  trading.clear();
  warehouse.start(accounts, refresh);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warehouse.busy.size, 0);
  const before = reads.slice();
  const revisions = Object.fromEntries(warehouse.view(accounts).rows.map(r => [r.id, r.revision]));
  trading.add(accounts[1]);
  assert.throws(() => warehouse.start(accounts, {
    action: "deposit", accounts: refresh.accounts, items: ["chest:chest_bronze"], revisions, confirm: true,
  }), /帮派交易/);
  assert.deepEqual(reads, before);
  assert.deepEqual(writes, []);
  assert.equal(warehouse.busy.size, 0);
});
