import path from "node:path";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const fields = [
  "id", "username", "username_lower", "display_name", "role", "enabled", "max_accounts",
  "network_proxy", "network_bind_ip", "password_hash", "created_at", "updated_at", "last_login_at",
];
function encode(u) {
  return [u.id, u.username, u.username.toLowerCase(), u.displayName ?? u.username, u.role,
    u.enabled === false ? 0 : 1, u.maxAccounts ?? 4, u.network?.proxy ?? "", u.network?.bindIp ?? "",
    u.passwordHash, u.createdAt ?? 0, u.updatedAt ?? 0, u.lastLoginAt ?? 0];
}
function decode(r) {
  return { id:r.id, username:r.username, displayName:r.display_name, role:r.role, enabled:!!r.enabled,
    maxAccounts:Number(r.max_accounts), network:{proxy:r.network_proxy,bindIp:r.network_bind_ip},
    passwordHash:r.password_hash, createdAt:Number(r.created_at), updatedAt:Number(r.updated_at),
    lastLoginAt:Number(r.last_login_at) };
}
function validate(users) {
  if (!users.some(u=>u.username==="admin" && u.role==="admin" && u.enabled!==false))
    throw Error("缺少已启用的 admin，未切换用户存储");
  for (const u of users) {
    if (!u.id || !u.username || !["admin","user"].includes(u.role) ||
        !String(u.passwordHash).startsWith("scrypt$")) throw Error("用户数据格式不兼容");
  }
}
function failure(e) {
  return Error("MySQL 面板用户操作失败 (" + (e.code || "检查配置与权限") + ")");
}
export async function openPool(config, baseDir) {
  if (!config.database || !config.user || !config.passwordFile) throw Error("请配置 MySQL 库、用户和密码文件");
  const password=(await readFile(path.resolve(baseDir,config.passwordFile),"utf8")).trim();
  if (!password) throw Error("MySQL 密码文件为空");
  const mysql=await import("mysql2/promise");
  return mysql.createPool({
    socketPath:config.socketPath || undefined,
    serverPublicKey:config.serverPublicKeyFile
      ? await readFile(path.resolve(baseDir,config.serverPublicKeyFile),"utf8") : undefined,
    host:config.host || "127.0.0.1", port:Number(config.port || 3306), database:config.database,
    user:config.user, password, charset:"utf8mb4", connectTimeout:8000,
    connectionLimit:Math.min(10,Math.max(1,Number(config.connectionLimit)||3)), multipleStatements:false,
  });
}
export async function openUsers(config, baseDir) {
  const name=(config.tablePrefix || "panel_")+"users";
  if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) throw Error("用户表前缀不合法");
  const pool=await openPool(config,baseDir);
  const table="`"+name+"`";
  const select="SELECT "+fields.join(",")+" FROM "+table+" ORDER BY created_at,id";
  const insert="INSERT INTO "+table+" ("+fields.join(",")+") VALUES ("+fields.map(()=>"?").join(",")+")";
  let saved;
  async function transaction(fn) {
    let db;
    try {
      db=await pool.getConnection();
      await db.beginTransaction();
      await fn(db);
      await db.commit();
    } catch(e) {
      if (db) await db.rollback().catch(()=>{});
      throw failure(e);
    } finally { db?.release(); }
  }
  return {
    async load() {
      let rows;
      try { [rows]=await pool.query(select); } catch(e) { throw failure(e); }
      const users=rows.map(decode);
      validate(users);
      saved=new Map(users.map(u=>[u.id,encode(u)]));
      return users;
    },
    async save(users, beforeCommit) {
      validate(users);
      const next=new Map(users.map(u=>[u.id,encode(u)]));
      const changes=[];
      for (const id of new Set([...saved.keys(),...next.keys()])) {
        const before=saved.get(id), after=next.get(id);
        if (JSON.stringify(before)!==JSON.stringify(after)) changes.push({id,before,after});
      }
      if (!changes.length) return;
      await transaction(async db=>{
        if (beforeCommit) await beforeCommit(db);
        for (const {id,before,after} of changes) {
          if (!before) { await db.execute(insert,after); continue; }
          const [rows]=await db.execute("SELECT "+fields.join(",")+" FROM "+table+" WHERE id=? FOR UPDATE",[id]);
          if (!rows.length || JSON.stringify(encode(decode(rows[0])))!==JSON.stringify(before))
            throw Object.assign(Error(),{code:"STALE_USER"});
          if (!after) { await db.execute("DELETE FROM "+table+" WHERE id=?",[id]); continue; }
          const cols=fields.map((_,i)=>i).filter(i=>after[i]!==before[i]);
          await db.execute("UPDATE "+table+" SET "+cols.map(i=>fields[i]+"=?").join(",")+" WHERE id=?",
            [...cols.map(i=>after[i]),id]);
        }
      });
      saved=next;
    },
    async importEmpty(users) {
      validate(users);
      await pool.query("CREATE TABLE IF NOT EXISTS "+table+` (
        id VARCHAR(40) PRIMARY KEY, username VARCHAR(40) NOT NULL, username_lower VARCHAR(40) NOT NULL UNIQUE,
        display_name VARCHAR(60) NOT NULL DEFAULT '', role VARCHAR(16) NOT NULL DEFAULT 'user',
        enabled TINYINT(1) NOT NULL DEFAULT 1, max_accounts INT NOT NULL DEFAULT 4,
        network_proxy VARCHAR(500) NOT NULL DEFAULT '', network_bind_ip VARCHAR(64) NOT NULL DEFAULT '',
        password_hash VARCHAR(255) NOT NULL, created_at BIGINT NOT NULL DEFAULT 0,
        updated_at BIGINT NOT NULL DEFAULT 0, last_login_at BIGINT NOT NULL DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await transaction(async db=>{
        const [rows]=await db.query("SELECT id FROM "+table+" LIMIT 1 FOR UPDATE");
        if (rows.length) throw Object.assign(Error(),{code:"NONEMPTY_TABLE"});
        for (const user of users) await db.execute(insert,encode(user));
      });
    },
    close:()=>pool.end(),
  };
}

async function cli(action, file) {
  if (!file || !["check","import-empty"].includes(action)) throw Error("用法 mysql-store.js check|import-empty config.json");
  const dir=path.dirname(path.resolve(file));
  const cfg=JSON.parse(await readFile(file,"utf8"));
  if (cfg.runtimeVersion || cfg.users?.mysql?.runtime) {
    if (action!=="check") throw Error("已启用游戏运行库，禁止重复导入面板用户");
    const result=await (await import("./mysql-migrate.js")).migrate("check",dir);
    console.log("MySQL 面板用户",result.users,"游戏账号",result.accounts,"归属检查通过");
    return;
  }
  const db=await openUsers(cfg.users?.mysql || {},dir);
  try {
    if (action==="import-empty") {
      const json=JSON.parse(await readFile(path.resolve(dir,cfg.usersFile || "users.json"),"utf8"));
      await db.importEmpty(json.users);
    }
    const users=await db.load();
    const ids=new Set(users.map(u=>u.id));
    const accounts=cfg.accounts || [];
    if (accounts.some(a=>a.owner && !ids.has(a.owner))) throw Error("存在未匹配的账号归属");
    console.log("MySQL 面板用户",users.length,"游戏账号",accounts.length,"归属检查通过");
  } finally { await db.close(); }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)
  cli(...process.argv.slice(2)).catch(e=>{ console.error(e.code || e.message); process.exitCode=1; });
