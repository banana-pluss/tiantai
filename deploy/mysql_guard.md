# 天台单机 MySQL 日志保护

适用于 Ubuntu、systemd 和本机 MySQL 8.4。脚本修改整个 MySQL 实例的参数，清理范围包括该实例所有库的 binlog。仅用于没有从库、增量备份、变更订阅或按时间点恢复需求的独立实例。离线从库无法靠连接检查排除。安装前确认已有独立备份。回滚参数无法找回删除的日志。

## 安装

在服务器上的仓库根目录执行，或将同版本的 `deploy/mysql_guard.py` 单独上传后调整路径。第一次命令只读。第二次命令备份参数并启用保护。后续 Jenkins 构建不会安装或替换这个系统服务。

```bash
sudo python3 -I deploy/mysql_guard.py status
sudo python3 -I deploy/mysql_guard.py install --standalone
sudo python3 -I /usr/local/sbin/tiantai-binlog.py status
```

默认套接字为 `/run/mysqld/mysqld.sock`。其他位置需在首次检查及安装时追加 `--socket /实际路径/mysql.sock`。脚本使用本机 root 的 MySQL socket 登录。需要密码时可先用 `sudo -H mysql_config_editor set --login-path=tiantai-guard --user=root --password` 在终端交互录入，避免将密码放在命令行。凭据由 root 用户管理，脚本不接收密码。

## 运行规则

- 持久化设置 binlog 自动过期 12 小时、自动清理开启、行镜像 MINIMAL。已有连接需要重连才能采用新的行镜像，建议先安装再构建后端。
- 启用后首次检查约在 1 分钟后，之后约每 5 分钟检查。binlog 超过 4 GiB 时向 2 GiB 清理。日志所在分区使用率达到 85% 时向 1 GiB 清理。只通过 MySQL 的 PURGE BINARY LOGS TO 删除已关闭文件，始终保留活动文件。容量阈值不保证硬上限，也不保证保留满 12 小时。
- 使用率达到 75% 会在系统日志中预警。达到 90% 时，天台通过 /run/tiantai-binlog/pressure 暂时把普通状态合并窗口放宽至 5 分钟。关键写入和退出保存不延迟。无新信号约 12 分钟后恢复正常。若磁盘占用来自其他文件，需单独处理。
- 参数、实例身份或复制检查异常时，定时任务拒绝执行清理。原始参数保存在 /var/lib/tiantai-binlog/original.json，重复安装沿用初始备份。未来要启用复制或增量备份时，先回滚并重新做全量备份。

## 检查与回滚

```bash
sudo python3 -I /usr/local/sbin/tiantai-binlog.py status
sudo journalctl -u tiantai-binlog.service -n 20 --no-pager
df -h /
```

以下命令停用定时器并恢复首次安装前的运行参数和持久化参数。现有连接需重连。

```bash
sudo python3 -I /usr/local/sbin/tiantai-binlog.py rollback
```
