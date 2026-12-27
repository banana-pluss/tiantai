import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../src/errors.js";
import { FarmRunner } from "../src/farm.js";

const serverTime = "2026-02-10T03:00:00Z";
const mature = { slotIndex: 2, cropId: "carrot", plantedAt: "2026-02-10T01:00:00Z", growthMinutes: 60 };
const withered = { ...mature, slotIndex: 5, plantedAt: "2026-02-08T01:00:00Z" };
const growing = { ...mature, slotIndex: 7, plantedAt: serverTime };

function farmFixture({ premium = true, request }) {
  const state = {
    farm: {
      harvestWait: { until: 1 },
      accountAccess: { isPremium: premium, checkedAt: Date.now() },
      evening: {},
      stats: { harvests: 0, plants: 0, doubles: 0 },
      errorStreak: 0,
    },
  };
  const paths = [];
  const logs = [];
  const log = (_, message) => logs.push(message);
  const runner = new FarmRunner({
    api: { request: (method, path, options) => {
      paths.push(path);
      return request(method, path, options);
    } },
    store: { get: key => state[key], update: fn => fn(state), flush: async () => {} },
    config: { christmasPlanEnabled: false },
    logger: { info: log, warn: log, error: log },
  });
  return { runner, farmState: state.farm, paths, logs };
}

// Move past the randomized sleeps without depending on the test machine clock.
async function runPass(t, runner) {
  let complete = false;
  const task = runner.runOnce().finally(() => { complete = true; });
  for (let i = 0; i < 20 && !complete; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(3000);
  }
  await task;
  assert.equal(runner.lastRunFailed, false);
}

for (const christmas of [false, true]) {
  test(`pause after the first plot stops planting and acceleration (Christmas plan: ${christmas})`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const slots = [{ slotIndex: 1 }, { slotIndex: 2 }, { slotIndex: 3 }];
    const { runner, paths, farmState } = farmFixture({ premium: false, request: (method, path) => {
      if (method === "GET") return { serverTime, slots };
      assert.equal(path, "/farm/slots/1/plant");
      runner.applyControl({ enabled: false });
      if (christmas) runner.applyControl({ enabled: true }); // This pass must stay stopped.
      return {};
    } });
    runner.applyControl({ christmasPlanEnabled: christmas, accelerateAfterPlant: true });
    await runPass(t, runner);
    assert.deepEqual(paths, ["/farm", "/farm/slots/1/plant"]);
    assert.equal(farmState.stats.plants, 1);
    assert.equal(farmState.errorStreak, 0);
  });
}

test("pausing during the planting delay prevents even a premium batch request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runner, paths } = farmFixture({ request: () => ({ serverTime, slots: [{}] }) });
  const task = runner.runOnce();
  await new Promise(resolve => setImmediate(resolve));
  runner.applyControl({ enabled: false });
  t.mock.timers.tick(3000);
  await task;
  assert.deepEqual(paths, ["/farm"]);
  assert.equal(runner.lastRunFailed, false);
});

test("evening planting waits for the planned maturity, then runs once that Beijing day", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let time = "2026-02-10T12:00:00+08:00";
  let slots = [{}, { ...growing, plantedAt: time, growthMinutes: 540 }]; // 21:00
  const planted = [];
  const { runner, farmState } = farmFixture({ request: (method, path, { body }) => {
    if (method === "GET") return { serverTime: time, slots };
    if (path.endsWith("explore-harvest-all")) {
      slots = [{}];
      return { data: { harvestCount: 1 } };
    }
    assert.equal(path, "/farm/actions/plant-all");
    planted.push(body.cropId);
    return { count: 1 };
  } });
  runner.applyControl({ doubleBeforeHarvest: false, eveningStartMinutes: 20 * 60 });
  await runPass(t, runner);
  assert.equal(farmState.evening.pendingMatureAt, Date.parse("2026-02-10T21:00:00+08:00"));
  assert.ok(!farmState.evening.lastPlantedDate);
  time = "2026-02-10T20:30:00+08:00";
  await runPass(t, runner);
  time = "2026-02-10T21:00:00+08:00";
  farmState.harvestWait = { until: 1 };
  await runPass(t, runner);
  assert.equal(farmState.evening.lastPlantedDate, "2026-02-10");
  await runPass(t, runner);
  assert.deepEqual(planted, ["quinoa", "quinoa", "ghost_orchid", "quinoa"]);
});

test("midnight is a valid evening start, and a changed start invalidates an earlier plan", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const crops = [];
  for (const start of [0, 1200]) {
    const midnight = "2026-02-10T00:00:00+08:00";
    let slots = [{ ...mature, plantedAt: "2026-02-09T23:00:00+08:00" }];
    const { runner, farmState } = farmFixture({ request: (method, path, { body }) => {
      if (method === "GET") return { serverTime: midnight, slots };
      if (path.endsWith("explore-harvest-all")) {
        slots = [{}];
        return { data: { harvestCount: 1 } };
      }
      crops.push(body.cropId);
      return { count: 1 };
    } });
    if (start) farmState.evening = { pendingDate: "2026-02-10", pendingMatureAt: Date.parse(midnight) };
    runner.applyControl({ doubleBeforeHarvest: false, eveningStartMinutes: start });
    await runPass(t, runner);
  }
  assert.deepEqual(crops, ["ghost_orchid", "quinoa"]);
});

test("rejected double card does not block harvest, clearing withered crops or replanting", async () => {
  let slots = [mature, withered, growing];
  const { runner, farmState, paths } = farmFixture({ request: (method, path) => {
    if (method === "GET") return { serverTime, slots };
    if (path === "/farm/actions/double-exp-all") {
      throw new ApiError("当前没有可使用双倍经验卡的地块", { status: 400 });
    }
    if (path === "/farm/actions/explore-harvest-all") {
      slots = [{ slotIndex: 2 }, withered, growing];
      return { data: { harvestCount: 1 } };
    }
    if (path === "/farm/slots/5/remove") {
      slots = [{ slotIndex: 2 }, { slotIndex: 5 }, growing];
      return {};
    }
    assert.equal(path, "/farm/actions/plant-all");
    assert.equal(slots.filter(slot => !slot.cropId).length, 2);
    return { data: { count: 2 } };
  } });

  await runner.runOnce();
  assert.equal(runner.lastRunFailed, false);
  assert.deepEqual(paths, ["/farm", "/farm/actions/double-exp-all", "/farm/actions/explore-harvest-all",
    "/farm", "/farm/slots/5/remove", "/farm", "/farm/actions/plant-all"]);
  assert.deepEqual(farmState.stats, { harvests: 1, plants: 2, doubles: 0 });
  assert.equal(farmState.profit.harvestIncome, 7);
  assert.equal(farmState.profit.doubleExpenses, 0);
});

test("non-member uses a valid fallback seed after clearing the only withered plot", async () => {
  let slots = [withered];
  const { runner, paths } = farmFixture({ premium: false, request: (method, path, options) => {
    if (method === "GET") return { serverTime, slots };
    if (path === "/farm/slots/5/remove") {
      slots = [{ slotIndex: 5 }];
      return {};
    }
    assert.equal(path, "/farm/slots/5/plant");
    assert.equal(options.body.cropId, "blue_rose");
    return {};
  } });

  await runner.runOnce();
  assert.equal(runner.lastRunFailed, false);
  assert.deepEqual(paths, ["/farm", "/farm/slots/5/remove", "/farm", "/farm/slots/5/plant"]);
});

test("a cleanup refusal leaves the occupied plot untouched", async () => {
  const { runner, paths } = farmFixture({ request: (method, path) => {
    if (method === "GET") return { serverTime, slots: [withered] };
    assert.equal(path, "/farm/slots/5/remove");
    throw new ApiError("作物未枯萎", { status: 400 });
  } });

  await runner.runOnce();
  assert.deepEqual(paths, ["/farm", "/farm/slots/5/remove", "/farm"]);
  assert.equal(runner.lastSummary.empty, 0);
});

test("a failed harvest retry does not attempt the rejected double action again", async () => {
  let harvestAttempts = 0;
  const { runner, paths, farmState } = farmFixture({ request: (method, path) => {
    if (method === "GET") return { serverTime, slots: harvestAttempts > 1 ? [] : [mature] };
    if (path === "/farm/actions/double-exp-all") {
      throw new ApiError("当前没有可使用双倍经验卡的地块", { status: 400 });
    }
    assert.equal(path, "/farm/actions/explore-harvest-all");
    harvestAttempts += 1;
    if (harvestAttempts === 1) throw new ApiError("请求超时");
    return { data: { harvestCount: 1 } };
  } });

  await runner.runOnce();
  assert.equal(runner.lastRunFailed, true);
  await runner.runOnce();
  assert.equal(runner.lastRunFailed, false);
  assert.equal(farmState.stats.harvests, 1);
  assert.equal(farmState.doubleHarvestWait, null);
  assert.deepEqual(paths, ["/farm", "/farm/actions/double-exp-all", "/farm/actions/explore-harvest-all",
    "/farm", "/farm/actions/explore-harvest-all", "/farm"]);
});

for (const [status, reason] of [[400, "安全验证"], [429, "请求过于频繁"], [0, "请求超时"]]) {
  test(`double action interruption still backs off when the outcome is uncertain (${reason})`, async () => {
    const { runner, farmState, paths } = farmFixture({ request: (method, path) => {
      if (method === "GET") return { serverTime, slots: [mature, withered] };
      assert.equal(path, "/farm/actions/double-exp-all");
      throw new ApiError(reason, { status });
    } });

    assert.ok(await runner.runOnce() >= 30_000);
    assert.equal(runner.lastRunFailed, true);
    assert.equal(farmState.errorStreak, 1);
    assert.deepEqual(paths, ["/farm", "/farm/actions/double-exp-all"]);
  });
}
