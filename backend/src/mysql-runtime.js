import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {randomUUID,randomBytes,createCipheriv,createDecipheriv} from "node:crypto";
import {openPool} from "./mysql-store.js";

function ensure(ok,message="运行数据不完整，已停止操作") {
  if (!ok) throw Error(message);
}

async function transaction(pool,fn) {
  const conn=await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result=await fn(conn);
    await conn.commit();
    return result;
  } catch(e) {
    await conn.rollback().catch(()=>{});
    throw e;
  } finally { conn.release(); }
}

// Only the local startup file selects a dataset. Normal application startup never creates tables.
export async function openRuntime(mysql,baseDir) {
  const {dataset,keyFile}=mysql.runtime;
  ensure(mysql.enabled===true && /^[a-f0-9]{12}$/.test(dataset) && keyFile,"运行库配置无效");
  const key=await readFile(resolve(baseDir,keyFile));
  ensure(key.length===32,"运行库密钥格式不正确");
  const pool=await openPool(mysql,baseDir);
  const prefix="tt_"+dataset+"_";
  const games=prefix+"accounts", settings=prefix+"settings", logs=prefix+"logs";
  function seal(label,value) {
    const iv=randomBytes(12);
    const cipher=createCipheriv("aes-256-gcm",key,iv);
    cipher.setAAD(Buffer.from(prefix+label));
    const body=Buffer.concat([cipher.update(JSON.stringify(value),"utf8"),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),body]);
  }
  function unseal(label,buf) {
    const decipher=createDecipheriv("aes-256-gcm",key,buf.subarray(0,12));
    decipher.setAAD(Buffer.from(prefix+label));
    decipher.setAuthTag(buf.subarray(12,28));
    return JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)),decipher.final()]).toString());
  }
  function globalDoc(name) {
    return {
      async readDocument(fallback) {
        const [[row]]=await pool.execute(`SELECT payload FROM ${settings} WHERE label=?`,[name]);
        // Older datasets acquire this optional record on the first theme change.
        if (!row && (name==="themes" || name==="lukeRaid" || name==="furnace" || name==="dungeon" || name==="duel" || name==="taskBackups")) return fallback;
        ensure(row,"运行库缺少配置记录");
        return unseal(name,row.payload) ?? fallback;
      },
      async writeDocument(value) {
        if (name==="themes" || name==="lukeRaid" || name==="furnace" || name==="dungeon" || name==="duel" || name==="taskBackups") {
          const payload=seal(name,value);
          await pool.execute(`INSERT INTO ${settings} (label,payload) VALUES (?,?) ON DUPLICATE KEY UPDATE payload=?`,[name,payload,payload]);
          return;
        }
        const [r]=await pool.execute(`UPDATE ${settings} SET payload=? WHERE label=?`,[seal(name,value),name]);
        ensure(r.affectedRows===1);
      }
    };
  }
  const epochs=new Map();
  function document(id,kind) {
    const uuid=epochs.get(id);
    const col={config:"options_doc",state:"state_doc",secrets:"credentials"}[kind];
    ensure(uuid && col);
    return {
      async readDocument(fallback) {
        const [[row]]=await pool.execute(`SELECT ${col} AS doc FROM ${games} WHERE uuid=? AND removed IS NULL`,[uuid]);
        ensure(row,"游戏账号已移除");
        if(row.doc===null) return fallback;
        return kind==="state"?row.doc:unseal(uuid+kind,row.doc);
      },
      async writeDocument(value) {
        const raw=kind==="state"?JSON.stringify(value):seal(uuid+kind,value);
        const [r]=await pool.execute(`UPDATE ${games} SET ${col}=?, revision=revision+1 WHERE uuid=? AND removed IS NULL`,[raw,uuid]);
        ensure(r.affectedRows===1,"游戏账号已移除，保存已取消");
      }
    };
  }
  async function insert(conn,def,docs,position) {
    const uuid=randomUUID();
    const {id,owner="",...attributes}=def;
    ensure(typeof id==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) && typeof owner==="string","账号 ID 或归属无效");
    await conn.execute(`INSERT INTO ${games}
      (uuid,account_id,owner_id,attributes,position_no,options_doc,state_doc,credentials)
      VALUES (?,?,?,?,?,?,?,?)`,[uuid,id,owner,JSON.stringify(attributes),position,
      docs.config==null?null:seal(uuid+"config",docs.config),docs.state==null?null:JSON.stringify(docs.state),
      docs.secrets==null?null:seal(uuid+"secrets",docs.secrets)]);
    return uuid;
  }
  function definition(r) {
    return {...r.attributes,id:r.account_id,owner:r.owner_id};
  }
  async function config() {
    const root=await globalDoc("root").readDocument();
    ensure(root && root.version===1,"运行库版本无效");
    const [rows]=await pool.query(`SELECT uuid,account_id,owner_id,attributes FROM ${games} WHERE removed IS NULL ORDER BY position_no`);
    for(const row of rows) epochs.set(row.account_id,row.uuid);
    ensure(rows.length===root.count,"运行库账号数量校验失败");
    return {...root.config,users:{...root.config.users,mysql},accounts:rows.map(definition)};
  }
  async function adjust(conn,delta) {
    const [[row]]=await conn.query(`SELECT payload FROM ${settings} WHERE label='root' FOR UPDATE`);
    const root=unseal("root",row.payload);
    root.count+=delta;
    ensure(root.count>=0);
    if(delta>0) root.serial++;
    await conn.execute(`UPDATE ${settings} SET payload=? WHERE label='root'`,[seal("root",root)]);
    return root.serial;
  }
  async function append(conn,part,text) {
    const data=Buffer.from(text);
    for(let i=0;i<data.length;i+=262144) {
      await conn.execute(`INSERT INTO ${logs}(part,chunk) VALUES(?,?)`,[part,data.subarray(i,i+262144)]);
    }
  }
  async function history(part=0) {
    const [rows]=await pool.execute(`SELECT chunk FROM ${logs} WHERE part=? ORDER BY seq`,[part]);
    return Buffer.concat(rows.map(r=>r.chunk)).toString("utf8");
  }
  return {
    config,document,globalDoc,history,
    // A local pending settlement belongs to this dataset and cannot replace a settings record.
    lukeRecovery:{
      dataset,
      encode:rows=>seal("lukeRaid-recovery",rows).toString("base64"),
      decode:value=>unseal("lukeRaid-recovery",Buffer.from(value,"base64"))
    },
    async log(line,rotate) {
      if(!rotate) return append(pool,0,line);
      await transaction(pool,async conn=>{
        await conn.query(`DELETE FROM ${logs} WHERE part=1`);
        await conn.query(`UPDATE ${logs} SET part=1 WHERE part=0`);
        await append(conn,0,line);
      });
    },
    async add(def,secrets) {
      const uuid=await transaction(pool,async conn=>insert(conn,def,{secrets},await adjust(conn,1)));
      epochs.set(def.id,uuid);
    },
    async remove(id,stamp) {
      const uuid=epochs.get(id);
      ensure(uuid);
      await transaction(pool,async conn=>{
        await adjust(conn,-1);
        const [r]=await conn.execute(`UPDATE ${games} SET removed=? WHERE uuid=? AND removed IS NULL`,[stamp,uuid]);
        ensure(r.affectedRows===1);
      });
      epochs.delete(id);
    },
    async archived() {
      const [rows]=await pool.query(`SELECT * FROM ${games} WHERE removed IS NOT NULL`);
      return rows.map(r=>({id:r.account_id,stamp:r.removed,config:r.options_doc&&unseal(r.uuid+"config",r.options_doc),
        secrets:r.credentials&&unseal(r.uuid+"secrets",r.credentials),state:r.state_doc}));
    },
    async transfer(conn,from,to,count) {
      const [r]=await conn.execute(`UPDATE ${games} SET owner_id=? WHERE owner_id=? AND removed IS NULL`,[to,from]);
      ensure(r.affectedRows===count,"游戏账号归属已改变");
    },
    async initialize({root,accounts,profiles,egress,extras,themes,lukeRaid,furnace,dungeon,duel,log,previous}) {
      // DDL is deliberately separate. CREATE fails on collision; never truncate or reuse tables.
      await pool.query(`CREATE TABLE ${settings} (label VARCHAR(32) PRIMARY KEY,payload LONGBLOB NOT NULL) ENGINE=InnoDB`);
      await pool.query(`CREATE TABLE ${games} (
        uuid CHAR(36) PRIMARY KEY, account_id VARCHAR(128) NOT NULL, owner_id VARCHAR(40) NOT NULL,
        attributes JSON NOT NULL, position_no BIGINT NOT NULL, options_doc LONGBLOB, state_doc JSON,
        credentials LONGBLOB, revision BIGINT NOT NULL DEFAULT 0, removed VARCHAR(40),
        active_id VARCHAR(128) GENERATED ALWAYS AS (IF(removed IS NULL,account_id,NULL)) STORED,
        UNIQUE KEY active_account(active_id), KEY owner_accounts(owner_id,removed)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
      await pool.query(`CREATE TABLE ${logs} (seq BIGINT AUTO_INCREMENT PRIMARY KEY,part TINYINT NOT NULL,chunk MEDIUMBLOB NOT NULL,KEY log_order(part,seq)) ENGINE=InnoDB`);
      await transaction(pool,async conn=>{
        const base={version:1,config:root,count:accounts.length,serial:accounts.length};
        for(const [label,value] of Object.entries({root:base,profiles,egress,extras,themes,lukeRaid,furnace,dungeon,duel})) {
          if ((label==="themes" || label==="lukeRaid" || label==="furnace" || label==="dungeon" || label==="duel") && !value) continue;
          await conn.execute(`INSERT INTO ${settings} (label,payload) VALUES (?,?)`,[label,seal(label,value)]);
        }
        for(const [i,a] of accounts.entries()) await insert(conn,a.def,a,i);
        await append(conn,1,previous);
        await append(conn,0,log);
      });
    },
    close:()=>pool.end()
  };
}
