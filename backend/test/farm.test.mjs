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
