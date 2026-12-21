import { readFileSync, existsSync } from "node:fs";
import { UserStore } from "./src/users.js";
const file = process.argv[2];
if (!file || existsSync(file)) throw Error("请指定新的用户文件");
const store = new UserStore(file);
await store.init();
await store.create({username: "admin", role: "admin", displayName: "主人", password: readFileSync(0,"utf8")});
