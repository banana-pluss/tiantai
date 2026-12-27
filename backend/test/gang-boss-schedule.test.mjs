import assert from "node:assert/strict";
import { test } from "node:test";
import { gangBossService } from "../src/gang-boss.js";

function schedule(options, blocked) {
  let time = Date.parse("2026-12-21T08:00:00+08:00");
  const queries = [], challenges = [];
  const accounts = options.map(({ free = false, ...settings }, index) => {
    const username = "account-" + index;
    const data = { gangBoss: { identity: username, enabled: true, ...settings } };
    return {
      username, mode: "ready", logger: { info() {}, warn() {} },
      store: { get: key => data[key], update: change => change(data), flush: async () => {} },
      api: {
        async get(path) {
          if (path === "/qpet/inventory") return { success: true, data: { items: [] } };
          time += 200;
          queries.push(index);
          return { success: true, data: {
            todayTotalContrib: 0, dailyContribLimit: 200, challengeBookCount: 0,
            bossList: [{ id: 1, name: "boss", level: 1, unlocked: true, canChallenge: free, isFirstToday: free }]
          } };
        },
        async post(path) {
          challenges.push([index, path.split("/").at(-1)]);
          return { success: true, data: path.endsWith("/prepare") ? { battleToken: "demo" } : { won: true } };
        }
      }
    };
  });
  const pacer = { paced: (_, task) => task(), canWrite: () => true, takeWrite() {} };
  const service = gangBossService(accounts, {}, pacer, {
    now: () => time, timer: false, engine: async () => async () => true, blocked
  });
  async function tick() {
    const start = time;
    await service.tick();
    time = start + 5000;
  }
  return { accounts, queries, challenges, tick, service };
}

test("both manual and scheduled boss runs wait for a tower battle on the same account", async () => {
  let inTower = true;
  const f = schedule([{ free: true }], () => inTower);
  await f.tick();
  await assert.rejects(f.service.operate(f.accounts[0], "run"), /斗神塔/);
  assert.deepEqual(f.queries, []);
  inTower = false;
  await f.tick();
  assert.deepEqual(f.challenges, [[0, "prepare"], [0, "settle"]]);
});

test("a free challenge at the end of the list runs even when earlier accounts are due again", async () => {
  const f = schedule([...Array.from({ length: 25 }, () => ({})), { free: true }]);
  for (let i = 0; i < 26; i++) await f.tick();
  assert.deepEqual(f.queries, Array.from({ length: 26 }, (_, i) => i));
  assert.deepEqual(f.challenges, [[25, "prepare"], [25, "settle"]]);
});

test("overdue book verification cannot monopolize daytime scheduling", async () => {
  const pending = { enabled: false, pending: { kind: "book" } };
  const f = schedule([...Array(14).fill(pending), { free: true }]);
  for (let i = 0; i < 15; i++) await f.tick();
  assert.deepEqual(f.queries, Array.from({ length: 15 }, (_, i) => i));
  assert.deepEqual(f.challenges, [[14, "prepare"], [14, "settle"]]);
  await f.tick();
  assert.equal(f.queries.at(-1), 0);
});

test("oldest due time wins and equally due accounts take turns", async () => {
  const f = schedule([{ next: 300 }, { next: 100 }, { next: 200 }]);
  for (let i = 0; i < 3; i++) await f.tick();
  assert.deepEqual(f.queries, [1, 2, 0]);
  for (let i = 0; i < 4; i++) {
    for (const account of f.accounts) account.store.update(data => { data.gangBoss.next = 0; });
    await f.tick();
  }
  assert.deepEqual(f.queries.slice(3), [1, 2, 0, 1]);
});
