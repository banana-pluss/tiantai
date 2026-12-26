// Daily ledger tests for friend-duel input cache (Node 22+; fake collector and simulator only).
// Usage: node tests/duel-daily.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuelDaily, fightKey } from "../backend/src/duel-daily.js";

const root = await mkdtemp(path.join(tmpdir(), "tiantai-duel-daily-"));
const file = path.join(root, "duel.json");
let clock = Date.parse("2026-12-26T12:00:00+08:00");
const now = () => clock;
const dayKey = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
let collects = 0;
let simulated = 0;
let enemyVersion = 1;
let engineRevision = "engine-v1";
let failCollect = false;
let failSim = false;
let failMissing = false;
let requests = [];

const make = (options = {}) => new DuelDaily({
  file, now, dayKey,
  engineVersion: options.engineVersion ?? engineRevision,
  collect: options.collect || (async ({ accountId, enemyId }) => {
    collects += 1;
    requests.push({ accountId, enemyId });
    if (failCollect) throw Error("准备接口故障");
    if (failMissing) return null;
    return { isPVE: false, meridianScene: "pvp_duel", attacker: { user_id: 1, max_hp: 10, battleToken: "secret", nested: { token: "nested-secret" } }, defender: { user_id: enemyId, power: enemyVersion }, marriageContext: { intimacy: 5000, skillRate: 25 }, defMarriageContext: { intimacy: 5000, skillRate: 25 } };
  }),
  engine: async () => ({
    version: options.engineVersion ?? engineRevision,
    trials: 1000,
    simulate: async (input) => { simulated += 1; if (failSim) throw Error("计算器故障"); return { wins: Math.round(620 * (enemyVersion === 1 ? 1 : 0.5)), draws: 2, trials: 1000, seed: 777 }; },
  }),
});

try {
  let daily = make();
  await daily.init();

  const first = await daily.evaluate("acc1", "9001");
  assert.equal(first.state, "ready");
  assert.equal(first.wins, 620);
  assert.equal(first.draws, 2);
  assert.equal(first.losses, 378);
  assert.equal(first.trials, 1000);
  assert.equal(first.rate, 0.62);
  assert.equal(collects, 1);
  assert.equal(simulated, 1);
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.equal(persisted.accounts.acc1.day, "2026-12-26");
  assert.equal(persisted.accounts.acc1.enemies["9001"].input.attacker.battleToken, undefined, "tokens must not be stored");
  assert.equal(persisted.accounts.acc1.enemies["9001"].input.attacker.nested.token, undefined, "nested tokens must not be stored");
  assert.deepEqual(persisted.accounts.acc1.enemies["9001"].input.marriageContext, { intimacy: 5000, skillRate: 25 });
  assert.equal(persisted.accounts.acc1.self, undefined, "old self-snapshot schema is not used");
  console.log("PASS first opponent: one collect, one simulation, sanitized daily input cached");

  // Same opponent, same day, even if reported from another map: pure cache hit.
  const again = await daily.evaluate("acc1", "9001");
  assert.equal(again.state, "ready");
  assert.equal(again.wins, 620);
  assert.equal(collects, 1);
  assert.equal(simulated, 1);
  assert.equal(daily.rate("acc1", "9001"), 0.62);
  console.log("PASS repeated same-day evaluation hits the score cache (cross-map)");

  // A different enemy requires its own single collect; own snapshot is per pair, not shared.
  const second = await daily.evaluate("acc1", "9002");
  assert.equal(second.state, "ready");
  assert.equal(collects, 2);
  assert.equal(simulated, 2);
  assert.equal((await daily.evaluate("acc1", "9002")).state, "ready");
  assert.equal(collects, 2);
  assert.equal(simulated, 2);
  console.log("PASS a different enemy collects its own config once");

  // Different attacking account has an independent daily ledger.
  const other = await daily.evaluate("acc2", "9001");
  assert.equal(other.state, "ready");
  assert.equal(collects, 3);
  console.log("PASS caches are isolated per attacking account");

  // Restart same day: no collect, no simulation.
  daily = make();
  await daily.init();
  assert.equal((await daily.evaluate("acc1", "9001")).wins, 620);
  assert.equal((await daily.evaluate("acc1", "9002")).state, "ready");
  assert.equal(collects, 3);
  assert.equal(simulated, 3);
  console.log("PASS restart reuses today's durable results");

  // Engine upgrade: recompute locally from stored input only, never re-collect.
  engineRevision = "engine-v2";
  daily = make();
  await daily.init();
  const recomputed = await daily.evaluate("acc1", "9001");
  assert.equal(recomputed.state, "ready");
  assert.equal(recomputed.engineVersion, "engine-v2");
  assert.equal(collects, 3, "engine change must not refetch friend config");
  assert.equal(simulated, 4);
  console.log("PASS engine upgrade re-simulates stored input without another prepare");

  // Simulation failure can be retried locally; no second prepare.
  failSim = true;
  const failedSim = await daily.evaluate("acc1", "9002");
  assert.equal(failedSim.state, "failed");
  assert.equal(collects, 3);
  assert.equal(daily.rate("acc1", "9002"), null, "failed simulation is not exposed as a rate");
  failSim = false;
  assert.equal((await daily.evaluate("acc1", "9002")).state, "ready");
  assert.equal(collects, 3);
  console.log("PASS simulation failure retries locally and never refetches the config");

  // New game day: refresh once per opponent even when the content is identical.
  clock += 24 * 3600 * 1000;
  collects = 0;
  simulated = 0;
  enemyVersion = 1;
  const nextDay = await daily.evaluate("acc1", "9001");
  assert.equal(nextDay.state, "ready");
  assert.equal(collects, 1, "new day refreshes the opponent once");
  await daily.evaluate("acc1", "9001");
  assert.equal(collects, 1, "new day cache hits afterwards");
  const data = JSON.parse(await readFile(file, "utf8"));
  assert.equal(data.accounts.acc1.day, dayKey(clock));
  assert.equal(data.accounts.acc1.enemies["9001"].fetchedAt >= clock, true, "snapshot timestamp is from the new day");
  assert.equal(daily.view("acc1").rows.length, 1, "old day's enemies are not shown");
  console.log("PASS a new game day refreshes fresh config once even when content is unchanged");

  // Terminal failure for an opponent: no retry, no stale fallback; other opponents still work.
  clock += 24 * 3600 * 1000;
  failCollect = true;
  const failed = await daily.evaluate("acc1", "9001");
  assert.equal(failed.state, "failed");
  const afterFail = collects;
  assert.equal((await daily.evaluate("acc1", "9001")).state, "failed");
  assert.equal(collects, afterFail, "failed claim is not retried the same day");
  assert.equal(daily.rate("acc1", "9001"), null, "no stale score fallback");
  failCollect = false;
  const healthy = await daily.evaluate("acc1", "9002");
  assert.equal(healthy.state, "ready");
  assert.equal(collects, afterFail + 1);
  console.log("PASS failed opponent is terminal for the day but does not block others");

  // Missing/incomplete config returned by the collector is a failure, not an empty success.
  clock += 24 * 3600 * 1000;
  failMissing = true;
  const bad = await daily.evaluate("acc1", "9001");
  assert.equal(bad.state, "failed");
  assert.equal(daily.rate("acc1", "9001"), null);
  const n = collects;
  await daily.evaluate("acc1", "9001");
  assert.equal(collects, n, "incomplete config is not retried the same day");
  failMissing = false;
  console.log("PASS incomplete config is recorded as a failure without retrying");

  // Crash during collect: the durable fetching claim becomes a failed claim after restart,
  // and the same day never sends another prepare request for that opponent.
  clock += 24 * 3600 * 1000;
  const day = dayKey(clock);
  let release;
  const slow = new DuelDaily({ file, now, dayKey, engineVersion: "engine-v2",
    collect: () => new Promise((resolve) => { release = resolve; }),
    engine: async () => ({ version: "engine-v2", trials: 1000, simulate: async () => ({ wins: 1, draws: 0, trials: 1000, seed: 1 }) }) });
  await slow.init();
  const pending = slow.evaluate("acc1", "9001");
  for (let i = 0; i < 40; i += 1) {
    const durable = JSON.parse(await readFile(file, "utf8"));
    if (durable.accounts.acc1?.enemies?.["9001"]?.state === "fetching" && release) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const crashed = JSON.parse(await readFile(file, "utf8"));
  assert.equal(crashed.accounts.acc1.day, day);
  assert.equal(crashed.accounts.acc1.enemies["9001"].state, "fetching", "claim is durable before the network read");
  let restartedCollects = 0;
  const restarted = new DuelDaily({ file, now, dayKey, engineVersion: "engine-v2",
    collect: async () => { restartedCollects += 1; return null; },
    engine: async () => ({ version: "engine-v2", trials: 1000, simulate: async () => ({ wins: 1, draws: 0, trials: 1000, seed: 1 }) }) });
  await restarted.init();
  const afterCrash = await restarted.evaluate("acc1", "9001");
  assert.equal(afterCrash.state, "failed");
  assert.match(afterCrash.error, /中断/);
  assert.equal(restartedCollects, 0, "restart during fetching must not request again that day");
  console.log("PASS durable fetching claim survives a crash without a duplicate same-day prepare");

  await assert.rejects(restarted.evaluate("acc1", "not-a-user-id"), /userId/);
  await assert.rejects(restarted.evaluate("", "9001"), /userId/);
  console.log("PASS invalid identities are rejected");

  const viewText = JSON.stringify(restarted.view("acc1"));
  assert(!viewText.includes("battleToken") && !viewText.includes("nested-secret"));
  console.log("PASS panel view exposes no raw snapshots or secrets");

  const unconfigured = new DuelDaily({ file: path.join(root, "none.json"), now, dayKey });
  await unconfigured.init();
  assert.equal(unconfigured.view("acc1").status, "unconfigured");
  assert.equal(unconfigured.rate("acc1", "9001"), null);
  console.log("PASS unconfigured ledger exposes no fake result");

  assert.equal(fightKey({ a: 1, b: { c: 2, d: 3 } }), fightKey({ b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(fightKey({ a: 1 }), fightKey({ a: 2 }));
  console.log("PASS fightKey is deterministic and value-sensitive");

  const parallelFile = path.join(root, "parallel.json");
  const running = new Map();
  let fetches = 0;
  const parallel = new DuelDaily({
    file: parallelFile, now, dayKey, engineVersion: "test",
    collect: async ({enemyId}) => { fetches++; return { enemyId }; },
    engine: async () => ({
      version: "test", trials: 1000,
      simulate: ({enemyId}) => new Promise(resolve => running.set(enemyId, wins => resolve({wins, draws: 0, trials: 1000, seed: 5}))),
    }),
  });
  await parallel.init();
  const firstJob = parallel.evaluate("acc", "1");
  const sameJob = parallel.evaluate("acc", "1");
  const secondJob = parallel.evaluate("acc", "2");
  for (let i = 0; i < 100 && running.size < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(running.size, 2, "both workers can start before either finishes");
  assert.equal(fetches, 2);
  running.get("2")(850);
  await secondJob;
  running.get("1")(580);
  await Promise.all([firstJob, sameJob]);
  const stored = JSON.parse(await readFile(parallelFile, "utf8")).accounts.acc.scores;
  assert.equal(stored["1"].wins, 580);
  assert.equal(stored["2"].wins, 850);
  assert.equal(stored["2"].inputHash.length, 64);
  const late = parallel.evaluate("acc", "3");
  for (let i = 0; i < 100 && !running.has("3"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  await parallel.forget("acc");
  running.get("3")(999);
  await late;
  assert.deepEqual(parallel.view("acc").rows, [], "late completion cannot restore a removed account");
  console.log("PASS overlapping simulations deduplicate, merge out of order and discard stale results");

  console.log("ALL duel-daily tests passed");
} finally {
  await rm(root, { recursive: true, force: true });
}
