# 天台

天台（Tiantai）是一个可自部署的 QPet 多账号管理面板，支持农场、抢地盘、活动签到、钉钉通知、用户权限、网络出口和任务日志。前端采用 Vue 3、TypeScript、Vite 和 Element Plus，后端使用 Node.js。

适用 Ubuntu 22.04 或 24.04，x86_64，systemd。使用原有的游戏账号和登录方式。服务器只需开放公网 TCP 443 和你自己的 SSH 管理端口，后端仅监听本机 127.0.0.1:18082。

## 使用说明

- 登录后点右上角的调色板选择主题。默认沿用经典紫，也可切换到田园晨光、暗夜监控、蓝白工作台或像素农场。选择按面板账号保存在当前服务器，换设备登录后自动应用。只读预览中的选择仅临时生效。
- 账号总览支持按状态、账号名称和所属用户查找游戏账号。
- 在农场、抢地盘和活动签到页面按账号设置任务。开启后，服务会按配置执行操作，关闭页面不会停止任务。
- 「帮派 Boss」按游戏账号单独开启每日自动挑战，使用北京时间，每天 08:00 起运行，22:00 至次日 08:00 停打，21:59 起停止发起新战斗以预留结算时间。先打完所有 Boss 的免费次数，自动使用帮派挑战书默认关闭。勾选并确认后，只用挑战书挑战最高已解锁的 Boss，按官网返回的 Boss 等级选取目标。例如当前最高解锁源大侠时打源大侠，帮派升至 7 级解锁马大帅后自动改打马大帅。最高 Boss 暂时不可挑战时等待状态刷新，不使用挑战书挑战较低等级 Boss。达到贡献上限或挑战书不足后停止，不购买道具。未加入帮派或账号失效时等待后续检查。
- Boss 战斗复用官网公开的计算模块。首次使用需能访问游戏官网，模块仅在内存中缓存，并校验固定版本。官网模块不可用或版本变化时暂停挑战，需更新适配。准备或结算结果未确认时暂停该账号的 Boss 任务，在官网核对消耗后点击「核对后继续」。设置和状态沿用当前 JSON 或 MySQL 存储模式。
- Boss 页「可用」是已兑换的额外挑战次数，「背包」是尚未使用的帮派挑战书。开启自动使用后，所有免费次数结束且可用次数为 0 时，每次使用一本背包中的 `consumable / challenge_book`，确认次数增加后继续挑战。贡献达到上限、挑战书开关关闭、夜间停打时不会自动使用。使用结果未确认时暂停等待核对，避免重复消耗，不购买或移动仓库道具。
- Boss 失败信息展示操作环节、HTTP 状态和脱敏后的错误原因。挑战书使用结果不确定时持久化保留待确认记录，每分钟只读查询官网状态，不再次提交使用请求；确认已有可用次数后自动解除暂停，下一轮优先使用已有次数。只看到背包减少不能证明可用次数到账，继续暂停并重查。查询失败会显示独立错误并退避，限流至少等待 15 分钟。旧版待确认记录也可核对。夜间允许只读核对，停打时段不发起使用或挑战。官网明确拒绝本次使用请求时按退避重试；网络中断、HTTP 5xx 和后续查询失败均不视为明确拒绝。无法确认的战斗结算仍需人工核对。
- 「光暗核心攻坚」使用独立账号池。录入账号后手动分队，光暗两队各选一名队长，点「另存队伍」保存多套阵容。每队 1–8 人，合计最多 12 人，可不对称。人数设置仅用于自动补位和分组。选择队伍并点「载入队伍」后，可临时换人或更新所选队伍。点「创建困难房间并攻坚」才会启动。
  - 启动时创建困难密码房，勾选通关使用安图恩次数。核对成员、两队队长、难度、奖励开关和准备状态后开战。两队分别推进官网开放的必选节点，共享节点等待双队确认，王座外层按本局协议决定确认顺序。
  - 进入模块和结算后同步全池官网资格，添加时查询新账号，建房前复查本场成员。光暗资格以官网开放状态和剩余次数为准，查询失败、次数用尽或旧房间待核对时不建房。安图恩次数不足仅影响额外奖励。旧攻坚账号首次查询可能需要绑定签名密钥或续登。
  - 页面按角色展示最近 10 场的能量核心、远征豆子、阶段翻牌、通关翻牌和安图恩额外奖励。只记录本模块收到的结算，缺少的数据以横线标识。
  - 暂停后仍连接时可查询地图，继续前重新同步。断线或服务重启后请先在官网核对再归档，不自动重建。发布前请等当前攻坚结束。
  - 账号池保存在独立 JSON 文件，启用全量 MySQL 后写入加密设置记录，运行数据迁移包含这份数据。Socket.IO 客户端随后端源码发布，无需额外安装。
- 请仅使用自己有权管理的账号，并遵守所用平台的规则。发布代码或提交问题时请移除账号、凭据、通知地址、日志和备份。

## 面板用户存储

启用全量 MySQL 存储时，主题偏好在首次修改后写入现有运行库的加密设置记录，无需改表。其他模式保存在数据目录的 `themes.json`，随运行数据迁移和导出。

默认使用本地 JSON。也可以使用 MySQL 8 保存面板用户、原有密码哈希、权限、账号配额和网络设置。游戏数据可单独迁入 MySQL，未迁移的实例继续读写原数据目录。代码更新不会自动切换存储。两台独立服务器应使用各自的数据库和密钥。

启用 MySQL 时，在 `backend` 目录执行 `npm ci --omit=dev --ignore-scripts`。从发布目录运行的服务可以将锁定的运行依赖放在发布目录的公共上级，例如安装根目录的 `node_modules`。当前部署脚本只切换应用文件，启用 MySQL 前请准备好驱动，依赖变更时单独更新。未启用 MySQL 时无需安装驱动。

把下面的 `users` 配置合并进本机的 `config.json`。密码文件相对于该配置文件解析，权限设为 600，仅供服务用户读取。请使用单独的 MySQL 用户。已有表运行时只需 SELECT、INSERT、UPDATE、DELETE 权限。不要将密码、用户表或备份放入仓库。

```json
{
  "users": {
    "mysql": {
      "enabled": false,
      "host": "127.0.0.1",
      "port": 3306,
      "user": "tiantai",
      "database": "tiantai",
      "tablePrefix": "panel_",
      "passwordFile": "mysql-password.txt",
      "connectionLimit": 3
    }
  }
}
```

可通过 `socketPath` 指定本机 MySQL Unix 套接字，或用 `serverPublicKeyFile` 指定经核对的本机 MySQL 服务端公钥文件。首次连接时请确认连接方式与数据库账号的主机限制匹配。请勿开放数据库公网端口。

1. 停止原服务写入并做好备份。以下命令在后端目录运行，将示例路径换成实际路径。
2. 已有兼容的 `panel_users` 表时，直接执行 `node src/mysql-store.js check /path/to/config.json`。检查只读取用户和账号归属，不导入旧 JSON。
3. 从 JSON 首次迁移时，先创建独立数据库。使用有建表权限的账号执行 `node src/mysql-store.js import-empty /path/to/config.json`。仅空表允许导入，保留用户 ID 和密码哈希。确认检查通过后收回建表权限。
4. 将 `enabled` 改为 `true` 并重启服务，确认登录、账号数、归属和权限。若数据库不可用，启动会失败。保留的旧 JSON 不会被重新导入。切回 JSON 前需先同步之后发生的用户变更。

## 游戏数据迁入 MySQL

先部署支持运行库的版本，确认面板用户已在 MySQL。每台服务器单独迁移，启动时不会自动建表。迁移后保留原用户表，新增带独立数据集标识的三张表。

- `tt_*_accounts` 按账号存储归属、启用状态、设置、登录凭据、农场、抢地盘和签到进度。已移除的账号带有归档标记。删除用户与转移其账号使用同一事务。
- `tt_*_settings` 存储全局业务配置、通知、网络出口及历史文件。游戏登录凭据、账号设置和全局配置使用独立的服务器密钥加密。
- `tt_*_logs` 保存当前和上一轮应用日志，沿用原日志大小限制。系统日志、临时登录会话和进程缓存仍由系统或内存管理。

在后端目录以服务账号执行 `node src/mysql-migrate.js inspect /绝对路径/数据目录` 可核对当前数据。导入和导出需要先停写，备份数据库及整个数据目录，再使用匹配本机的迁移工具。底层 `import` 只向全新的数据集写入，并在回读比对成功后生成启动文件。`export` 将最新数据导出到空目录，面板用户继续从原数据库加载。切换目录后要检查 `/api/health` 中的 `fullMysql` 和面板账号归属。

迁移后本地仅需启动配置、数据库连接材料和密钥。启动配置中的 `previewOnly` 用于阻止旧版后端误启动。不要手改开关或用旧文件覆盖新配置。定期备份数据库和启动配置，另行安全保管密钥，遗失密钥将无法恢复加密数据。回退到旧版代码前先导出最新业务数据。

## 从源码构建

在项目根目录使用 Node.js 22.12+ 或 24 和 npm 执行以下命令。已取得编译好的部署包时可以跳过此步骤。

```bash
cd frontend
npm ci
npm run build
cd ..
```

源码仓库不含账号数据、编译产物和 Linux 运行时。构建完成后，在项目根目录执行以下命令，为已有服务器制作升级包。

```bash
tar -czf tiantai.tar.gz --transform='s,^,tiantai/,' frontend/dist backend/src backend/config.example.json backend/init-admin.mjs backend/preview.mjs backend/package.json deploy deploy.py
```

此打包命令使用 GNU tar。站点显示名称为天台，保留已有服务器的 qpet 服务名和安装路径，便于从旧版本升级。

## 现有 QPet 服务器升级

适用于已安装在 /opt/qpet-api-bot 的独立 HTTPS 版和分离版。使用 MobaXterm 把 tiantai.tar.gz 上传到 Ubuntu 用户主目录。保留原服务运行，部署工具会识别当前版本。压缩包中已带生产构建结果，不需要在服务器上安装 npm。

```bash
cd ~
tar -xzf tiantai.tar.gz
cd ~/tiantai
sudo python3 -I deploy.py panel
```

成功后按 Ctrl + F5 强制刷新原站点，使用原面板用户重新登录。请检查账号总数、用户归属、农场、抢地盘和活动签到。升级以服务器当前数据为准，不导入旧快照，不重置密码。没有启用的签到开关默认关闭。若原先运行的是只读预览，升级后仍是只读预览。需要正式启动时可用原管理命令 `sudo /opt/qpet-api-bot/qpetctl start`。

已是分离版时，panel 命令只更新前端，原后端和任务保持运行。若为旧的一体版，则先检查原 API 和 HTTPS，备份正式数据，再切换到分离版。首次分离会短暂重启 Node.js 和 Caddy。若检查失败，请保留终端输出。若原版服务或 HTTPS 尚未就绪，可先用 `sudo /opt/qpet-api-bot/qpetctl status` 排查，勿重新导入交接数据。

- 原数据继续保存在 `/opt/qpet-api-bot/bundle/data`。首次升级在 `/opt/qpet-api-bot/.split-backups/版本号/` 保存原 Caddyfile 和 data-before.tar.gz。备份不含日志和回收站，包含账号凭据，请留在服务器上由 root 管理。
- 新代码位于 `/opt/qpet-api-bot/releases/版本号/`，当前版本由 `/opt/qpet-api-bot/split` 指向。原版 src 目录和服务文件保留，systemd 使用覆盖配置启动分离版。旧版自行改过的代码不会合并。
- 已集成 admin 管理全部账号、管理员添加数量不限、普通用户配额、删除用户并转移游戏账号、活动签到。不再向原 src 目录叠加旧补丁。删除面板用户需输入用户名确认，其游戏账号改用 admin 的网络出口，原用户通知配置不会转移。
- 原 HTTPS 网关上的证书、域名或 IP 设置和入口认证方式保持不变。升级工具识别本项目原版的单个 IPv4 站点。其他反向代理配置请先核对。

## 检查、更新和回退

在 `~/tiantai` 运行。程序数据与代码分开存放。

| 操作 | 命令 |
| --- | --- |
| 检查本机证书、静态资源和 API 鉴权 | `sudo python3 -I deploy.py status` |
| 只发布 frontend，不重启服务 | `sudo python3 -I deploy.py frontend` |
| 只发布 backend，重启当前 Node.js 服务 | `sudo python3 -I deploy.py backend` |
| 发布前端和后端，跳过未改动部分 | `sudo python3 -I deploy.py install` |
| 回退最近一次代码发布 | `sudo python3 -I deploy.py rollback` |
| 查看后端日志 | `sudo journalctl -u qpet-api -n 40 --no-pager` |
| 查看网关日志 | `sudo journalctl -u qpet-https -n 40 --no-pager` |

回退仅覆盖一次版本切换，首次从旧版升级后可回退至旧版。不会还原账号、删除记录、配额或游戏状态。避免直接修改 releases 中的代码，发布目录用于保存可回退的版本。

## 在空服务器上安装

全新安装需要包含 Linux Node.js 和 Caddy 的 tiantai-offline.tar.gz 完整包。源码 ZIP 和升级包均不包含这两个运行时。新装会创建空面板和 admin 用户，不能恢复旧服务器数据。已有数据请使用前面的升级命令。

确认公网 IPv4 已指向这台服务器，系统时间正确，443 和 18082 未被占用。上传完整包到用户主目录后执行下列命令。按提示输入实际公网地址。

```bash
cd ~
tar -xzf tiantai-offline.tar.gz
cd ~/tiantai
read -rp "公网 IPv4 " PUBLIC_IP
sudo python3 -I deploy.py init --ip "$PUBLIC_IP"
```

在终端输入两次新 admin 密码，长度 12 至 128 位。首次签发公网证书需要联网。如果已提示创建空面板但证书尚未就绪，请检查 TCP 443 入站、云防火墙、证书日志和系统时间，稍后执行 status。全新安装使用 systemd 管理 qpet-api 和 qpet-https，已设置开机启动。

## 源码结构

- `frontend/src` 是 Vue 3 + TypeScript 源码。采用 Element Plus、Lucide 图标和本地 SVG 插画，浏览器通过同源 /api/ 路径请求数据。`frontend/dist` 中的 index.html、style.css 和 app.js 为 Vite 生产构建产物，网关仅发布这三个文件。保留页面中的 /api/login 元信息，兼容原管理工具。
- 需要修改界面时，在开发机使用 Node.js 22.12+ 或 24，在 frontend 目录执行 `npm ci`，然后 `npm run build`。构建会先执行 vue-tsc 类型检查。将生成的 dist 目录上传到服务器 ~/tiantai/frontend/，回到 ~/tiantai 执行 `sudo python3 -I deploy.py frontend`。开发时可以用 `npm run dev`，默认将 /api/ 代理到本机 127.0.0.1:18082。
- `backend/src/index.js` 启动 Node.js 服务和任务，`dashboard.js` 负责 HTTP API，`users.js` 和 `sessions.js` 负责面板用户和登录状态，`activity.js` 负责签到。`mysql-store.js` 提供可选的面板用户数据库支持。
- `deploy/routes.caddy` 仅对外提供上述三个静态文件，/api/* 转发到本机后端，其他路径返回 404。需要新增文件时，同步修改 deploy.py 的 STATIC、网关路由和对应检查。独立发布命令只切换前后端，不会覆盖已安装的网关规则。
- `tests/empty_install.py` 测试空库、模拟账号和重启。`tests/deploy_test.py` 模拟 systemd 和切换故障。`tests/e2e.py` 使用本地临时证书和浏览器测试同源 HTTPS、权限及模拟签到。测试需要 Python 3.10+、Node.js 22+，浏览器测试还需 Caddy、OpenSSL、Python Playwright 和 Chromium。可通过 NODE_BINARY、CADDY_BINARY、OPENSSL_BINARY、CHROME_BINARY 指定本机程序。测试依赖无需安装到生产机。
