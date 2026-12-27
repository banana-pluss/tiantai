import { test } from "node:test";
import assert from "node:assert/strict";
import { Dashboard } from "../src/dashboard.js";

test("overview counts visible logs once and keeps account health and controls", () => {
  const calls = [];
  const logger = { count(filter) { calls.push(filter); return 42; } };
  const accounts = Array.from({ length: 100 }, (_, i) => ({
    id: String(i), owner: "u", mode: "ready",
    farmControl: { get: () => ({ enabled: false }) },
    territoryControl: { get: () => ({ maps: [{ selected: true }], autoRegister: true }) },
    store: { state: {
      farm: { errorStreak: 1, stats: { harvested: 3 }, profit: { coins: 2 } },
      territory: { errorStreak: 1, stats: { attacks: 4 } },
    } },
  }));
  const dashboard = new Dashboard({ logger, accounts: [...accounts, { id: "hidden", owner: "other" }] });
  const view = dashboard.overviewPayload({ id: "u", role: "user" }, "overview");
  assert.deepEqual(calls, [{ accounts: accounts.map(a => a.id), includeGlobal: false }]);
  assert.equal(view.logCount, 42);
  assert.equal(view.accounts.length, 100);
  const first = view.accounts[0];
  assert.deepEqual(first.issues, ["农场任务异常", "抢地盘任务异常"]);
  assert.equal(first.farmEnabled, false);
  assert.equal(first.territoryMode, "auto");
  assert.equal(first.farmStats.harvested, 3);
  assert.equal(first.profit.coins, 2);
  assert.equal(first.territoryStats.attacks, 4);
});

test("log and notification pages skip unused controls, full details retain them", () => {
  let reads = 0;
  const control = { get() { reads++; return { enabled: true }; } };
  const account = { id: "one", farmControl: control, territoryControl: control,
    notificationControl: { get: () => ({ enabled: true }) } };
  const dashboard = new Dashboard({ logger: { count: ({ account }) => account === "one" ? 7 : 0 } });
  for (const page of ["logs", "notify"]) {
    const view = dashboard.accountPayload(account, { page, includeDuel: false });
    assert.equal(view.logCount, 7);
    assert.equal(view.notificationControl?.enabled, page === "notify" ? true : undefined);
    for (const key of ["farm", "territory", "farmControl", "territoryControl"]) assert.ok(!(key in view));
  }
  assert.equal(reads, 0);
  for (const page of ["", "farm", "territory"]) {
    const view = dashboard.accountPayload(account, { page });
    assert.equal(view.farmControl.enabled, true);
    assert.equal(view.territoryControl.enabled, true);
  }
});
