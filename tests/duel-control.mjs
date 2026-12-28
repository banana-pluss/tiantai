// Run the actual panel against disposable accounts with no game credentials.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { farmSettings, territorySettings } from "../frontend/src/controlSettings.ts";
import { hashPassword } from "../backend/src/users.js";

test("account-specific preheat, permissions and fractional territory settings survive restart", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "tiantai-duel-panel-"));
  const write = (name, obj) => writeFile(path.join(dir, name), JSON.stringify(obj));
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const url = "http://127.0.0.1:" + port;
  let app, cookie;
  async function api(route, body, status = 200) {
    const response = await fetch(url + "/api/" + route, {
      headers: { cookie: cookie || "", "content-type": "application/json", origin: url },
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    const data = await response.json();
    assert.equal(response.status, status, route + " " + (data.error || ""));
    if (response.headers.has("set-cookie")) cookie = response.headers.get("set-cookie").split(";")[0];
    return data;
  }
  async function start() {
    const entry = fileURLToPath(new URL("../backend/src/index.js", import.meta.url));
    app = spawn(process.execPath, [entry, "--config", path.join(dir, "config.json")], { cwd: dir, stdio: ["ignore", "ignore", "inherit"] });
    for (let i = 0; i < 100; i++) {
      assert.equal(app.exitCode, null);
      if ((await api("health").catch(() => null))?.pid === app.pid) {
        await api("login", { username: "tester", password: "local-test-only" });
        return;
      }
      await delay(50);
    }
    assert.fail("panel did not start");
  }
  async function stop() {
    if (app && app.exitCode === null && !app.signalCode) {
      const done = once(app, "exit");
      app.kill();
      await done;
    }
  }
  try {
    await write("users.json", { users: [{ id: "owner", username: "tester", role: "user", enabled: true, passwordHash: hashPassword("local-test-only") }] });
    const accounts = ["a","b","c"].map(id => ({ id, owner: id === "c" ? "other" : "owner", enabled: false }));
    await write("config.json", { apiBase: url, accounts, dashboard: { port }, logFile: false });
    await write("duel-control.json", { enabled: true, leadMinutes: 0, maxWorkers: 2 });
    await start();
    const control = "duel/control?account=";
    const territory = "territory/control?account=a";
    assert.equal((await api(control + "a")).duel.enabled, true);
    assert.equal((await api(control + "a")).duel.refreshMinutes, 600);
    await api(control+"c", {action:"refresh-self"},404);
    await api(control+"a", {action:"refresh-self"},400);
    await api(control+"a", {refreshMinutes:10},400);
    for(const refreshMinutes of [-1,0,1.5,1441,"15"])
      await api(control+"a",{customRefresh:true,refreshMinutes},400);
    assert.equal((await api(control+"a",{customRefresh:true,refreshMinutes:12})).duel.refreshMinutes,12);
    await api(control + "c", { enabled: false }, 404);
    await api(control + "c", undefined, 404);
    await api(control + "a", { enabled: false, maxWorkers: 4 }, 403);
    assert.equal((await api(control + "a", { enabled: false })).duel.enabled, false);
    assert.equal((await api(control + "b")).duel.enabled, true);
    const patch = { slugs: ["happy_town"], smartOrder: true, duelFilterEnabled: true, duelMinRate: 62.5 };
    await api("territory/control?account=c", patch, 404);
    await api("farm/control?account=c", {enabled:true}, 404);
    assert.equal((await api(territory, patch)).control.duelMinRate, 62.5);
    await stop();
    await start();
    const a = await api("status?account=a"), b = await api("status?account=b");
    const first=await api("status?account=a&view=territory");
    assert.ok(first.duel && first.tags.duel);
    assert.equal(first.notificationControl,null);
    const again=await api("status?account=a&view=territory&duelTag="+first.tags.duel);
    assert.equal(again.duel,undefined);
    assert.ok(again.unchanged.includes("duel"));
    const logs=await api("status?account=a&view=logs");
    assert.equal(logs.duel,null);
    assert.equal(logs.farmControl,undefined);
    assert.equal((await api("status?view=logs")).accounts.length,2);
    await api("status?account=c&view=territory&reportDay=2026-12-26",undefined,404);
    assert.equal(a.duel.enabled, false);
    assert.equal(a.duel.leadMinutes, 0);
    assert.equal(b.duel.enabled, true);
    assert.equal(a.duel.refreshMinutes,12);
    assert.equal(a.duel.customRefresh,true);
    assert.equal(b.duel.refreshMinutes,600);
    assert.equal(b.duel.customRefresh,false);
    assert.equal((await api(control+"a",{customRefresh:false})).duel.refreshMinutes,600);
    assert.equal(a.territoryControl.smartOrder, true);
    assert.equal(b.territoryControl.smartOrder, false);
    assert.equal(a.territoryControl.duelFilterEnabled, true);
    assert.equal(a.territoryControl.duelMinRate, 62.5);
    assert.equal(b.territoryControl.duelFilterEnabled, false);
    const farm = farmSettings({...a.farmControl, enabled:true, secret:"not copied"});
    assert.ok(!("enabled" in farm || "crops" in farm || "secret" in farm));
    await api("farm/control?account=b", {enabled:false});
    assert.equal((await api("farm/control?account=b", farm)).control.enabled, false);
    const land = territorySettings({...a.territoryControl, writeGapMs:12345, secret:"not copied"});
    assert.ok(!("writeGapMs" in land || "secret" in land));
    assert.deepEqual(land.slugs, ["happy_town"]);
    const copied = (await api("territory/control?account=b", land)).control;
    assert.equal(copied.smartOrder, true);
    assert.equal(copied.duelMinRate, 62.5);
    assert.equal((await api(control + "b")).duel.enabled, true);
    assert.equal((await api(territory, { ...patch, duelMinRate: 0 })).control.duelMinRate, 0);
  } finally {
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
});
