import { randomDelay, sleep } from "./utils.js";

export class Scheduler {
  constructor({ store, logger, notifier }) {
    this.store = store;
    this.logger = logger;
    this.notifier = notifier;
    this.stopped = false;
    this.jobs = [];
  }

  add(name, runner, enabled = true) {
    this.jobs.push({ name, runner, enabled, nextAt: 0, running: false, status: "idle", lastError: "" });
  }

  async start() {
    this.logger.info("scheduler", `启动 ${this.jobs.filter((job) => job.enabled).length} 个任务`);
    await Promise.all(this.jobs.map((job) => this.#loop(job)));
  }

  stop() {
    this.stopped = true;
  }

  getStatus() {
    return this.jobs.map((job) => ({
      name: job.name,
      enabled: job.enabled,
      status: job.status,
      nextAt: job.nextAt,
      lastError: job.lastError,
      detail: typeof job.runner.getStatus === "function" ? job.runner.getStatus() : null,
    }));
  }

  async #loop(job) {
    if (!job.enabled) {
      job.status = "disabled";
      return;
    }
    while (!this.stopped) {
      const now = Date.now();
      if (job.nextAt > now) {
        await sleep(Math.min(job.nextAt - now, 1000));
        continue;
      }
      job.running = true;
      job.status = "running";
      try {
        const delay = await job.runner.runOnce();
        const numericDelay = Number(delay);
        job.nextAt = Date.now() + (Number.isFinite(numericDelay) ? Math.max(500, numericDelay) : 30_000);
        job.status = "ok";
        job.lastError = "";
        if (job.name === "farm" && job.runner.lastRunFailed === false) await this.notifier.recovery();
      } catch (error) {
        job.status = "error";
        job.lastError = error?.message || String(error);
        job.nextAt = Date.now() + 60_000;
        this.logger.error("scheduler", `${job.name} 未捕获异常: ${job.lastError}`);
        if (job.name === "farm") await this.notifier.failure(error);
      } finally {
        job.running = false;
        this.store.update((state) => {
          state.meta.jobs ||= {};
          state.meta.jobs[job.name] = {
            status: job.status,
            nextAt: job.nextAt,
            lastError: job.lastError,
            updatedAt: Date.now(),
          };
        });
      }
      if (this.stopped) break;
      await sleep(randomDelay(200, 800));
    }
    job.status = "stopped";
  }
}
