import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { pacerFor } from "./pacer.js";
import { isRateLimitError, isSecurityVerificationError } from "./utils.js";
import { beadGroups, readInventory } from "./warehouse-items.js";

const inventory = "/qpet/inventory";
const shared = inventory + "/shared";
const sum = stacks => stacks.reduce((total, stack) => total + stack.quantity, 0);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function ids(values, message) {
  check(Array.isArray(values) && values.length && values.every(id => typeof id === "string" && id), message);
  const result = new Set(values);
  check(result.size === values.length, message);
  return result;
}

function needsLogin(error) {
  return error.status === 401 || error.status === 403 || isSecurityVerificationError(error);
}

function rejection(error) {
  if (needsLogin(error)) return "请在官网验证或重新登录";
  if (/仓库已满|容量|格子|种类上限/.test(error.message)) return "共享仓库容量不足";
  if (/绑定|成员|未加入/.test(error.message)) return "请核对官网仓库绑定关系";
  if (/库存|数量不足/.test(error.message)) return "背包库存不足";
  if (/不可|不能|禁止|不支持/.test(error.message)) return "官网不允许存入该物品";
  return "官网拒绝存入，请检查物品资格和仓库容量";
}

export function warehouseService(accounts, users, pacers, { now = Date.now, gapMs = 650, blocked = () => false,
  wait = (ms, signal) => sleep(ms, undefined, { signal }) } = {}) {
  const states = new WeakMap(), busy = new Set(), jobs = new Set();
  const shutdown = new AbortController();
  const service = { busy, view, start, paused: false, async stop() {
    shutdown.abort();
    await Promise.allSettled([...jobs]);
  } };

  function available(a) {
    const owner = a.owner && users.findById(a.owner);
    return !!(accounts.includes(a) && !a.changing && !a.savingExit && a.mode === "ready" &&
      a.enabled !== false && a.username && a.api && (!a.owner || owner && owner.enabled !== false));
  }

  function state(a) {
    let s = states.get(a);
    if (!s || s.username !== a.username || s.owner !== a.owner || s.api !== a.api) {
      s = { username: a.username, owner: a.owner, api: a.api, items: new Map(), retry: [],
        row: { revision: randomUUID(), counts: null, updatedAt: 0, warehouseId: null,
          status: "idle", message: "尚未读取背包", waitUntil: 0, success: 0, failed: 0, skipped: 0 } };
      states.set(a, s);
    }
    return s;
  }

  function catalog(visible) {
    const result = new Map(beadGroups.map(item => [item.id, item]));
    for (const a of visible) {
      for (const [id, item] of state(a).items) result.set(id, item);
    }
    return result;
  }

  function view(visible) {
    const rows = visible.map(a => {
      const { row, retry } = state(a);
      return { id: a.id, name: a.name, ready: available(a), busy: busy.has(a), ...row,
        retryable: !busy.has(a) && retry.length > 0,
        retryItems: [...new Set(retry.map(item => item.name))] };
    });
    return { items: [...catalog(visible).values()], rows, serverTime: now() };
  }

  function start(visible, body) {
    check(!shutdown.signal.aborted && !service.paused, "仓库服务已暂停");
    const { action, items, confirm, revisions } = body ?? {};
    check(["refresh", "deposit", "retry"].includes(action), "无效的共享仓库操作");
    const selected = ids(body.accounts, "请选择账号");
    const targets = visible.filter(a => selected.has(a.id));
    check(targets.length === selected.size, "账号不存在或没有权限");
    let choices;
    if (action === "deposit") {
      choices = ids(items, "请选择物品");
      const allowed = catalog(visible);
      for (const id of choices) check(allowed.has(id), "物品清单已变化，请刷新背包");
    } else check(items === undefined, "此操作无需指定物品");
    // Validate the whole batch before any account starts, including a stale confirmation from another tab.
    for (const a of targets) {
      check(available(a) && !busy.has(a), "账号不可用或有仓库操作正在执行");
      check(!blocked(a), "账号正在进行帮派交易，请稍后重试");
      if (action === "refresh") continue;
      const { row, retry } = state(a);
      check(confirm === true, "请确认存入操作");
      check(row.warehouseId && revisions?.[a.id] === row.revision, "背包或仓库已变化，请刷新后重新确认");
      if (action === "retry") check(retry.length, "没有可重试的物品");
    }
    const routes = targets.map(a => pacerFor(pacers, a));
    for (const [i, a] of targets.entries()) {
      busy.add(a);
      const job = run(a, state(a), action, choices, routes[i]).finally(() => {
        busy.delete(a);
        jobs.delete(job);
      });
      jobs.add(job);
    }
  }

  async function run(a, s, action, choices, pacer) {
    const { row, api } = s;
    const refresh = action === "refresh";
    const destination = row.warehouseId;
    const active = refresh ? "refreshing" : "running";
    const problems = [];
    let plan = [], snapshot, uncertain = 0;
    Object.assign(row, { revision: randomUUID(), status: active, message: "正在读取背包和共享仓库" });
    if (!refresh) {
      plan = action === "retry" ? s.retry : [...s.stacks.values()].filter(t => choices.has(t.group.id));
      s.retry = [];
      Object.assign(row, { success: 0, failed: 0, skipped: 0 });
    }

    function guard() {
      check(!shutdown.signal.aborted && !service.paused, "服务已暂停");
      check(available(a) && state(a) === s && pacerFor(pacers, a) === pacer, "账号或网络出口已变化");
    }

    async function ready() {
      guard();
      let waited = false;
      while (pacer.leftMs() > 0) {
        waited = true;
        Object.assign(row, { status: "waiting", waitUntil: now() + pacer.leftMs(), message: "官网限流，冷却后自动继续" });
        await wait(Math.min(pacer.leftMs(), 60_000), shutdown.signal);
        guard();
      }
      row.waitUntil = 0;
      row.status = active;
      return waited;
    }

    function limited(error, attempts) {
      if (needsLogin(error) || !isRateLimitError(error)) return false;
      pacer.noteRateLimit(error.retryAfterMs, { concurrent: true });
      check(attempts < 3, "官网持续限流，冷却后可重试");
      return true;
    }

    async function read(path, label) {
      for (let attempt = 0; ; attempt++) {
        await ready();
        guard();
        if (pacer.leftMs() > 0) continue;
        row.message = label;
        try {
          const reply = await api.get(path, {}, { label, retries: 0, timeoutMs: 12000 });
          check(reply?.success === true, label + "失败");
          return reply.data;
        } catch (error) {
          if (limited(error, attempt)) continue;
          throw Error(needsLogin(error) ? "请在官网验证或重新登录" : label + "失败，请刷新重试");
        }
      }
    }

    async function sync() {
      const bag = await read(inventory, "读取背包");
      const warehouse = await read(shared, "读取共享仓库");
      guard();
      const current = readInventory(bag, warehouse);
      if (refresh) s.items.clear();
      for (const { group } of current.stacks.values()) s.items.set(group.id, group);
      const changed = current.warehouseId !== destination;
      if (changed) s.retry = [];
      s.stacks = current.stacks;
      Object.assign(row, { counts: current.counts, excluded: current.excluded,
        warehouseId: current.warehouseId, updatedAt: now() });
      snapshot = current;
      if (!refresh) {
        check(current.warehouseId, "请先在官网创建或绑定共享仓库");
        check(!changed, "共享仓库已更换，请核对后重新确认");
      }
    }

    function failed(stack, reason) {
      row.failed += stack.quantity;
      s.retry.push(stack);
      if (problems.length < 2) problems.push(stack.name + " · " + reason);
    }

    async function deposit(stack) {
      const request = { itemType: stack.type, itemId: stack.id, quantity: stack.quantity,
        clientRequestId: "qpet-shared-deposit:" + randomUUID() };
      let attempts = 0;
      while (true) {
        if (await ready()) await sync();
        guard();
        if (pacer.leftMs() > 0) continue;
        const current = snapshot.stacks.get(stack.key);
        if (!current || current.group.id !== stack.group.id || current.quantity < stack.quantity) {
          row.skipped += stack.quantity;
          return "skip";
        }
        // A full warehouse may still accept more units of an existing stack.
        if (snapshot.capacity && snapshot.stored.size >= snapshot.capacity && !snapshot.stored.has(stack.key)) {
          failed(stack, "共享仓库已满");
          return "skip";
        }
        row.message = "正在存入 " + stack.name + " × " + stack.quantity;
        let reply;
        try {
          reply = await api.post(shared + "/deposit", request, { label: "存入共享仓库", retries: 0, timeoutMs: 12000 });
        } catch (error) {
          const rejected = error.payload?.success === false || (error.status >= 400 && error.status < 500 && error.status !== 408);
          if (rejected && limited(error, attempts++)) {
            // Retain the idempotency key, and recheck both the target and stock after the cooldown.
            await sync();
            continue;
          }
          if (needsLogin(error)) throw Error("请在官网验证或重新登录");
          if (rejected) {
            failed(stack, rejection(error));
            return "rejected";
          }
        }
        if (reply?.success === true) {
          row.success += stack.quantity;
          return "deposited";
        }
        if (reply?.success === false) {
          failed(stack, rejection(reply));
          return "rejected";
        }
        // The POST may have reached the server. Verify both sides without replaying the write.
        const prior = snapshot;
        uncertain = stack.quantity;
        await sync();
        const removed = current.quantity - (snapshot.stacks.get(stack.key)?.quantity || 0);
        const added = (snapshot.stored.get(stack.key) || 0) - (prior.stored.get(stack.key) || 0);
        check(removed === stack.quantity && added >= stack.quantity, "官网未确认存入结果");
        row.success += stack.quantity;
        uncertain = 0;
        return "verified";
      }
    }

    try {
      await sync();
      if (refresh) {
        row.status = s.retry.length ? "error" : "idle";
        if (!s.retry.length) Object.assign(row, { success: 0, failed: 0, skipped: 0 });
        row.message = !row.warehouseId ? "请先在官网创建或绑定共享仓库" :
          s.retry.length ? "背包已刷新，仍有物品可重试" : "背包已刷新";
        return;
      }
      if (action === "deposit") plan = [...snapshot.stacks.values()].filter(t => choices.has(t.group.id));
      const empty = !plan.length;
      while (plan.length) {
        const intended = plan[0], current = snapshot.stacks.get(intended.key);
        const amount = current?.group.id === intended.group.id ? Math.min(current.quantity, intended.quantity) : 0;
        row.skipped += intended.quantity - amount;
        if (!amount) {
          plan.shift();
          continue;
        }
        plan[0] = { ...intended, quantity: amount };
        const result = await deposit(plan[0]);
        plan.shift();
        if (result === "skip") continue;
        if (plan.length && gapMs > 0) await wait(gapMs, shutdown.signal);
        if (result === "deposited" || plan.length) await sync();
      }
      row.status = problems.length ? "error" : "done";
      row.message = problems.join("，") || (empty ? "未找到可存入的所选物品，已跳过" :
        row.skipped ? "已完成，库存变化的物品已跳过" : "存入完成");
    } catch (error) {
      if (!refresh && row.warehouseId === destination) {
        if (uncertain) plan.shift();
        row.failed += sum(plan);
        s.retry.push(...plan);
      }
      row.status = "error";
      row.message = uncertain ? "有 " + uncertain + " 件结果未确认，请到官网核对仓库记录，已停止重复提交" :
        shutdown.signal.aborted ? "服务已停止" : error.message;
    } finally {
      row.revision = randomUUID();
      row.waitUntil = 0;
      if (!refresh) {
        const level = row.status === "error" ? "warn" : "info";
        a.logger?.[level]?.("warehouse", "共享仓库 · 存入 " + row.success + " 件，失败 " + row.failed +
          " 件，跳过 " + row.skipped + " 件 · " + row.message);
      }
    }
  }
  return service;
}
