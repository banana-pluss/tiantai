import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { ApiError } from "../src/errors.js";
import { PacerPool } from "../src/pacer.js";
import { warehouseService } from "../src/warehouse.js";

async function fixture({ wait } = {}) {
  let time = 5_000;
  const now = () => time;
  const delays = [], writes = [], logs = [];
  const pool = new PacerPool({ now, cooldownStartMs: 1000 });
  const inventory = { items: [{ item_type: "bead", item_id: "bead_血灵_4", item_name: "血灵魂珠", quantity: 7 }] };
  const shared = { warehouse: { id: 11 }, items: [], members: [{ id: 1 }] };
  function move() {
    shared.items = structuredClone(inventory.items);
    inventory.items = [];
  }
  const api = {
    async get(path) {
      await this.beforeRead?.(path);
      return { success: true, data: structuredClone(path === "/qpet/inventory" ? inventory : shared) };
    },
    async post(path, body) {
      writes.push({ path, ...body });
      return this.deposit();
    },
    deposit() { move(); return { success: true }; },
  };
  const account = { id: "one", name: "一", username: "u", mode: "ready", api,
    logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) } };
  const accounts = [account];
  const service = warehouseService(accounts, {}, pool, { now, gapMs: 0,
    wait: wait ?? (async ms => {
      delays.push({ ms, row: row() });
      time += ms;
    }) });
  const row = () => service.view(accounts).rows[0];
  const submit = () => service.start(accounts, { action: "deposit", accounts: ["one"],
    revisions: { one: row().revision }, items: ["bead"], confirm: true });
  async function drain() {
    for (let i = 0; i < 10 && service.busy.size; i++) await tick();
    assert.equal(service.busy.size, 0);
  }
  service.start(accounts, { action: "refresh", accounts: ["one"] });
  await drain();
  return { service, account, api, inventory, shared, delays, writes, move, row, submit, drain, logs,
    pacer: pool.forAccount(account) };
}

test("a rejected deposit honors Retry-After, checks stock and reuses its request id", async () => {
  const f = await fixture();
  const deposit = f.api.deposit;
  f.api.deposit = () => {
    f.api.deposit = deposit;
    throw new ApiError("限流", { status: 429, retryAfterMs: 12_000 });
  };
  f.submit();
  await f.drain();
  assert.equal(f.delays.length, 1);
  assert.equal(f.delays[0].ms, 12_000);
  assert.equal(f.delays[0].row.status, "waiting");
  assert.equal(f.delays[0].row.waitUntil, 17_000);
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.writes[0], f.writes[1]);
  assert.equal(f.row().success, 7);
  assert.equal(f.row().waitUntil, 0);
  assert.equal(f.row().retryable, false);
  assert.equal(f.pacer.leftMs(), 0);
});

test("a changing warehouse during cooldown cancels the next write", async () => {
  const f = await fixture();
  f.api.deposit = () => {
    f.shared.warehouse.id = 12;
    throw new ApiError("限流", { status: 429 });
  };
  f.submit();
  await f.drain();
  assert.equal(f.writes.length, 1);
  assert.equal(f.row().warehouseId, "12");
  assert.equal(f.row().retryable, false);
  assert.match(f.row().message, /更换/);
});

test("repeated website throttling has a bounded retry budget, without a second request id", async () => {
  const f = await fixture();
  f.api.deposit = () => { throw new ApiError("请求过于频繁", { status: 429 }); };
  f.submit();
  await f.drain();
  assert.deepEqual(f.delays.map(d => d.ms), [1000, 2000, 4000]);
  assert.equal(f.writes.length, 4);
  assert.equal(new Set(f.writes.map(w => w.clientRequestId)).size, 1);
  assert.equal(f.row().failed, 7);
  assert.equal(f.row().retryable, true);
  assert.equal(f.row().status, "error");
});

test("a lost acknowledgement reconciles both inventories and never repeats a successful deposit", async () => {
  const f = await fixture();
  f.api.deposit = () => {
    f.move();
    throw new ApiError("网络超时，请稍后再试", { status: 0 });
  };
  f.submit();
  await f.drain();
  assert.equal(f.writes.length, 1);
  assert.equal(f.row().success, 7);
  assert.equal(f.row().retryable, false);
  assert.equal(f.row().status, "done");
  assert.deepEqual(f.row().counts, {});
});

test("a one-sided change, a malformed response or an unavailable inventory cannot prove delivery", async () => {
  for (const scenario of ["bag", "warehouse", "malformed", "unavailable"]) {
    const f = await fixture();
    f.api.deposit = () => {
      if (scenario === "bag") f.inventory.items = [];
      if (scenario === "warehouse") f.shared.items = structuredClone(f.inventory.items);
      if (scenario === "malformed") return "<html>OK";
      if (scenario === "unavailable") f.api.beforeRead = () => { throw Error("private detail"); };
      throw new ApiError("private detail", { status: 502 });
    };
    f.submit();
    await f.drain();
    assert.equal(f.writes.length, 1);
    assert.equal(f.row().success, 0);
    assert.equal(f.row().status, "error");
    assert.equal(f.row().retryable, false);
    assert.match(f.row().message, /核对/);
    assert.doesNotMatch(JSON.stringify([f.row(), f.logs]), /private detail/);
  }
});

test("partial bags, verification challenges and identity changes block pending writes", async () => {
  for (const scenario of ["partial", "captcha", "disabled", "changed", "moved"]) {
    const f = await fixture();
    f.api.beforeRead = path => {
      if (!path.endsWith("shared")) return;
      if (scenario === "captcha") throw new ApiError("请稍后再试，需安全验证", { status: 403 });
      if (scenario === "disabled") f.account.enabled = false;
      if (scenario === "changed") f.account.username = "new";
      if (scenario === "moved") f.api.network = { bindIp: "192.0.2.123" };
    };
    if (scenario === "partial") f.inventory.pagination = { hasMore: true };
    f.submit();
    await f.drain();
    assert.equal(f.writes.length, 0);
    assert.equal(f.delays.length, 0);
    if (scenario === "changed") assert.equal(f.row().counts, null);
    else assert.equal(f.row().status, "error");
  }
});

test("shutdown releases a long website cooldown without allowing another job", async () => {
  const f = await fixture({ wait: (ms, signal) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }) });
  f.pacer.noteRateLimit(120_000);
  f.submit();
  await tick();
  assert.equal(f.row().status, "waiting");
  await f.service.stop();
  assert.equal(f.writes.length, 0);
  assert.equal(f.row().busy, false);
  assert.throws(f.submit);
});
