import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { isEntry, readJson, writeJsonAtomic } from "./utils.js";
import { Logger } from "./logger.js";
import { requestUrl } from "./net-client.js";

const webcrypto = crypto.webcrypto || globalThis.crypto;

function parseArgs(argv) {
  const args = { config: "config.json", tokenFile: process.env.QPET_TOKEN_FILE || "", secrets: "", account: "", proxy: "", bindIp: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--config" && argv[index + 1]) args.config = argv[++index];
    else if (value === "--token-file" && argv[index + 1]) args.tokenFile = argv[++index];
    else if (value === "--secrets" && argv[index + 1]) args.secrets = argv[++index];
    else if (value === "--account" && argv[index + 1]) args.account = argv[++index];
    else if (value === "--proxy" && argv[index + 1]) args.proxy = argv[++index];
    else if (value === "--bind-ip" && argv[index + 1]) args.bindIp = argv[++index];
  }
  return args;
}

function resolveSecretsTarget(config, configPath, args) {
  if (args.secrets) return { secretsFile: path.resolve(args.secrets), account: "" };
  const baseDir = path.dirname(path.resolve(configPath));
  if (Array.isArray(config.accounts) && config.accounts.length) {
    const id = String(args.account || config.accounts[0].id || "main");
    const def = config.accounts.find((item) => String(item?.id) === id);
    if (!def) throw new Error(`accounts 中不存在账号: ${id}（可用: ${config.accounts.map((item) => item.id).join("、")}）`);
    const dir = path.resolve(baseDir, def.dir || path.join("accounts", id));
    return { secretsFile: path.join(dir, "secrets.json"), account: id };
  }
  return { secretsFile: path.resolve(baseDir, config.secretsFile || "secrets.json"), account: "main" };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const logger = new Logger("info");
  const boot = await readJson(args.config, null);
  if (!boot) throw new Error(`找不到配置文件: ${args.config}`);
  const mysql=boot.users?.mysql;
  const base=path.dirname(path.resolve(args.config));
  const storage=boot.runtimeVersion || mysql?.runtime
    ? await (await import("./mysql-runtime.js")).openRuntime(mysql,base) : null;
  try {
  if(storage && (args.secrets || boot.runtimeVersion!==1)) throw Error("运行库模式请使用 --account 指定账号");
  const config=storage?await storage.config():boot;
  const target = resolveSecretsTarget(config, args.config, args);
  const secretsFile = storage?storage.document(target.account,"secrets"):target.secretsFile;
  const tokenFile = args.tokenFile;
  if (!tokenFile) {
    throw new Error("请通过 --token-file 或环境变量 QPET_TOKEN_FILE 提供只读的 token 文件（600 权限）");
  }
  const stats = await fs.stat(tokenFile);
  if (stats.mode & 0o077) {
    logger.warn("bootstrap", "token 文件权限过宽，建议 chmod 600");
  }
  const rawToken = (await fs.readFile(tokenFile, "utf8")).trim().replace(/^Bearer\s+/i, "");
  let token = rawToken;
  try {
    const parsed = JSON.parse(rawToken);
    if (typeof parsed === "string") token = parsed;
    else if (parsed && typeof parsed === "object") {
      token = String(parsed.token || parsed.accessToken || parsed.access_token || parsed.user_token || "");
    }
  } catch {}
  token = String(token).trim().replace(/^Bearer\s+/i, "");
  if (token.length < 20) throw new Error("token 长度异常，请确认文件内容是 localStorage.user_token");

  const apiBase = String(config.apiBase || "https://api.duanwuqiufenmao.top/api").replace(/\/+$/, "");
  // 命令行优先，其次读取当前存储中账号属主的网络设置。
  let network = { proxy: args.proxy, bindIp: args.bindIp };
  if (!network.proxy && !network.bindIp) {
    const baseDir = path.dirname(path.resolve(args.config));
    const usersFile = path.resolve(baseDir, config.usersFile || "users.json");
    const db=mysql?.enabled===true?await (await import("./mysql-store.js")).openUsers(mysql,base):null;
    let usersData;
    try { usersData = db ? {users:await db.load()} : await readJson(usersFile, null); }
    finally { await db?.close(); }
    const accountDef = (config.accounts || []).find((item) => String(item.id) === target.account);
    const owner = accountDef?.owner ? (usersData?.users || []).find((item) => item.id === accountDef.owner) : null;
    const configured = owner?.network || config.network || {};
    network = { proxy: String(configured.proxy || ""), bindIp: String(configured.bindIp || "") };
  }
  const keyPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicKeyJwk = await webcrypto.subtle.exportKey("jwk", keyPair.publicKey);
  const privateKeyJwk = await webcrypto.subtle.exportKey("jwk", keyPair.privateKey);

  const response = await requestUrl(`${apiBase}/auth/register-signing-key`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ publicKey: publicKeyJwk }),
    timeoutMs: 30000,
    proxy: network.proxy,
    bindIp: network.bindIp,
  });
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
  if (!response.ok || (payload && typeof payload === "object" && payload.success === false)) {
    const message = String(payload?.message || payload?.error || "").trim();
    if (response.status === 409 || /已注册|不允许覆盖|already registered/i.test(message)) {
      throw new Error(
        `当前 token 对应会话已有签名公钥，不能覆盖。请用该账号重新登录生成新会话 token 后再 bootstrap；` +
        `不要继续使用旧 token，也不要并行运行旧版浏览器程序。${message ? `服务端返回：${message}` : ""}`.trim(),
      );
    }
    throw new Error(`注册签名公钥失败: HTTP ${response.status} ${message}`.trim());
  }

  await writeJsonAtomic(secretsFile, {
    token,
    privateKeyJwk,
    publicKeyJwk,
    account: target.account || undefined,
    createdAt: Date.now(),
  }, 0o600);

  logger.info("bootstrap", "密钥已注册，登录凭据已保存");
  logger.info("bootstrap", "注意：新密钥会替换旧浏览器会话的签名密钥，切换期间不要并行运行旧版程序");
  } finally { await storage?.close(); }
}

if (isEntry(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
