// Only used by qpet-preview.service. Its directory has no game secrets or live state.
import { Dashboard } from "./src/dashboard.js";
import { Socket } from "node:net";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const expected = resolve("config.json");
if (process.argv[2] !== "--config" || resolve(process.argv[3]) !== expected ||
    JSON.parse(readFileSync(expected, "utf8")).previewOnly !== true) throw Error("Preview config required");
Socket.prototype.connect = () => { throw Error("仅供预览，已阻止外连"); };
const handle = Dashboard.prototype.handle;

Dashboard.prototype.handle = async function(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  if (!url.pathname.startsWith("/api/")) return this.json(res,404,{error:"API only"});
  const safe = ["GET", "HEAD"].includes(req.method) ?
    ["/api/health", "/api/me", "/api/accounts", "/api/status", "/api/signin", "/api/gang-boss", "/api/tower", "/api/logs",
     "/api/logs/dates", "/api/egress-options", "/api/admin/users", "/api/notify-profiles"].includes(url.pathname) :
    req.method === "POST" && ["/api/login", "/api/logout"].includes(url.pathname);
  if (!safe) return this.json(res, 403, {error:"只读预览，未启动游戏任务"});
  return handle.call(this, req, res);
};
process.env.QPET_PREVIEW="1";
await import("./src/index.js");
