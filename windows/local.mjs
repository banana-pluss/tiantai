// Windows adapter. Leave all game operations, workers and persistence in the upstream modules.
import fs from "node:fs";
import path from "node:path";
import { Dashboard } from "./src/dashboard.js";
import { UserStore } from "./src/users.js";
import { readJson, writeJsonAtomic } from "./src/utils.js";

const [mode, configPath] = process.argv.slice(2);
const dir = path.dirname(configPath);
const resource = file => new URL(file, import.meta.url);
async function run() {
  if (mode === "check" && !fs.existsSync(configPath)) {
    const config = JSON.parse(fs.readFileSync(resource("config.example.json"), "utf8"));
    config.dashboard.cookieSecure = false;
    await writeJsonAtomic(configPath, config);
  }
  const config = await readJson(configPath);
  if (!config || config.users?.mysql?.enabled || config.runtimeVersion || config.previewOnly)
    throw Error("本地版需要本地 JSON 数据目录，不支持 MySQL 或预览配置。");
  const usersPath = path.resolve(dir, config.usersFile || "users.json");
  const port = Number(config.dashboard?.port ?? 18082);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || config.dashboard?.enabled === false)
    throw Error("请检查 config.json 中 dashboard.enabled 和端口。");
  if (mode === "check" || mode === "check-existing") {
    const existing = fs.existsSync(usersPath);
    if (!existing && (mode === "check-existing" || config.accounts?.length || fs.existsSync(path.join(dir,"accounts"))))
      throw Error("原数据目录缺少面板用户文件，请恢复完整备份。未重置管理员。");
    if (existing && !(await readJson(usersPath))?.users?.length) throw Error("面板用户文件为空或格式不正确，请检查备份。");
    console.log(port + "|" + (existing ? "ready" : "new"));
    return;
  }
  if (mode === "init") {
    if (fs.existsSync(usersPath)) throw Error("已存在面板账号，未改写。");
    const password = fs.readFileSync(0, "utf8");
    const users = new UserStore(usersPath);
    await users.init();
    await users.create({ username:"admin", displayName:"主人", role:"admin", password });
    return;
  }
  if (mode !== "start") throw Error("启动参数不正确。");
  const files = new Map([
    ["/", "text/html"], ["/app.js", "text/javascript"], ["/style.css", "text/css"],
  ].map(([url, type]) => [url, { type, content:fs.readFileSync(resource("web" + (url === "/" ? "/index.html" : url)), "utf8") }]));
  const handle = Dashboard.prototype.handle;
  Dashboard.prototype.handle = async function(req, res) {
    const host = "127.0.0.1:" + this.port;
    if (req.headers.host !== host && req.headers.host !== "localhost:" + this.port) {
      this.json(res, 403, { error:"仅允许本机访问" });
      return;
    }
    const url = req.url.split("?")[0];
    const file = files.get(url === "/index.html" ? "/" : url);
    if (file && (req.method === "GET" || req.method === "HEAD")) {
      this.send(res, 200, file.content, file.type + "; charset=utf-8");
      return;
    }
    return handle.call(this, req, res);
  };
  const start = Dashboard.prototype.start;
  Dashboard.prototype.start = async function() {
    this.cookieSecure = false;
    this.host = "127.0.0.1";
    this.port = port;
    await start.call(this);
    // The launcher's stdin pipe is closed on tray exit or if the parent terminates.
    process.stdin.resume();
    process.stdin.once("end", () => process.emit("SIGTERM"));
    console.log("TIANTAI_LOCAL_READY");
  };
  process.argv = [process.execPath, "src/index.js", "--config", configPath];
  await import("./src/index.js");
}
run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
