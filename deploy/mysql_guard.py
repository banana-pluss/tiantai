"""Standalone MySQL 8.4 binlog limits for Tiantai. Never run by the web app."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

GIB = 1024 ** 3
ROOT = Path("/var/lib/tiantai-binlog")
BACKUP = ROOT / "original.json"
SCRIPT = Path("/usr/local/sbin/tiantai-binlog.py")
UNITS = Path("/etc/systemd/system")
FLAG = Path("/run/tiantai-binlog/pressure")
NAME = "tiantai-binlog"
POLICY = {"binlog_row_image": "MINIMAL", "binlog_expire_logs_seconds": "43200",
          "binlog_expire_logs_auto_purge": "ON"}
SERVICE = """[Unit]
Description=Tiantai standalone MySQL binlog guard
After=mysql.service mysqld.service

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I /usr/local/sbin/tiantai-binlog.py run
TimeoutStartSec=110
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
RestrictAddressFamilies=AF_UNIX
RuntimeDirectory=tiantai-binlog
RuntimeDirectoryPreserve=yes
RuntimeDirectoryMode=0755
"""
TIMER = """[Unit]
Description=Check Tiantai MySQL log and disk usage every five minutes

[Timer]
OnActiveSec=1min
OnUnitActiveSec=5min
AccuracySec=10s

[Install]
WantedBy=timers.target
"""


def require(ok, why):
    if not ok:
        raise RuntimeError(why)


def atomic(path, data, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(f.name, mode)
    os.replace(f.name, path)


def ctl(*args):
    subprocess.run(["/usr/bin/systemctl", *args], check=True, timeout=30)


def sql(sock, statement, timeout=12):
    # Use socket auth or the local root user's mysql_config_editor login path.
    # No password in process arguments, unit files, backup or the journal.
    r = subprocess.run(["/usr/bin/mysql", "--no-defaults", "--login-path=tiantai-guard",
                        "--protocol=socket", "--socket=" + sock, "--connect-timeout=5",
                        "--batch", "--skip-column-names", "--raw"],
                       input=statement + ";\n", text=True, capture_output=True, timeout=timeout)
    if r.returncode:
        code = re.search(r"ERROR \d+", r.stderr)
        raise RuntimeError("MySQL 操作失败，请检查本机 socket、管理权限及版本 " +
                           (code[0] if code else ""))
    return [line.split("\t") for line in r.stdout.splitlines()]


def info(sock):
    row, = sql(sock, """SELECT VERSION(), @@server_uuid, @@log_bin, @@binlog_format,
            @@log_bin_basename, @@performance_schema, @@persisted_globals_load,
            @@global.binlog_row_image, @@global.binlog_expire_logs_seconds,
            IF(@@global.binlog_expire_logs_auto_purge,'ON','OFF')""")
    version, uuid, enabled, fmt, base, ps, persist, *values = row
    require(version.startswith("8.4.") and enabled == ps == persist == "1" and fmt == "ROW",
            "仅支持启用 ROW、binlog、performance_schema 和持久化参数的 MySQL 8.4")
    require(Path(base).is_absolute() and re.fullmatch(r"[A-Za-z0-9_-]+", Path(base).name),
            "日志路径异常，已停止")
    return {"uuid": uuid, "socket": sock, "base": base, "values": dict(zip(POLICY, values))}


def standalone(sock):
    row, = sql(sock, """SELECT
        (SELECT COUNT(*) FROM performance_schema.threads WHERE PROCESSLIST_COMMAND LIKE 'Binlog Dump%'),
        (SELECT COUNT(*) FROM performance_schema.replication_connection_configuration),
        (SELECT COUNT(*) FROM performance_schema.replication_group_members WHERE MEMBER_STATE <> 'OFFLINE')""")
    require(row == ["0", "0", "0"] and not sql(sock, "SHOW REPLICAS"),
            "检测到复制或组复制，拒绝自动清理")


def logs(sock, base):
    entries = []
    pattern = re.escape(Path(base).name) + r"\.(\d{6,})"
    last = -1
    for row in sql(sock, "SHOW BINARY LOGS"):
        match = re.fullmatch(pattern, row[0])
        require(match and int(match[1]) > last and row[1].isdigit(), "日志清单异常，拒绝清理")
        last = int(match[1])
        entries.append((row[0], int(row[1])))
    require(entries, "没有找到二进制日志")
    return entries


def boundary(entries, usage):
    total = sum(size for _, size in entries)
    if total <= 4 * GIB and usage < 85:
        return None
    target = (1 if usage >= 85 else 2) * GIB
    # PURGE TO keeps the named file. Never remove the active file or split a transaction.
    keep = len(entries) - 1
    size = entries[keep][1]
    while keep and size + entries[keep - 1][1] <= target:
        keep -= 1
        size += entries[keep][1]
    return entries[keep][0] if keep else None


def usage_of(directory):
    stat = os.statvfs(directory)
    used = stat.f_blocks - stat.f_bfree
    return 100 * used / max(1, used + stat.f_bavail)


def check(db, apply=False):
    sock, base = db["socket"], db["base"]
    usage = usage_of(Path(base).parent)
    if apply:
        if usage >= 90:
            FLAG.touch()
        else:
            FLAG.unlink(missing_ok=True)
    if usage >= 75:
        print(("<2>紧急" if usage >= 90 else "<4>预警") + f" MySQL 日志分区使用率 {usage:.1f}%", flush=True)
    entries = logs(sock, base)
    name = boundary(entries, usage)
    print(f"磁盘 {usage:.1f}%  binlog {len(entries)} 份  {sum(s for _,s in entries)/GIB:.3f} GiB",
          "建议保留起点 " + name if name else "无需清理", flush=True)
    if apply and name:
        standalone(sock)
        sql(sock, "PURGE BINARY LOGS TO '" + name + "'", timeout=45)
        fresh = logs(sock, base)
        require(int(fresh[0][0].rsplit(".", 1)[1]) >= int(name.rsplit(".", 1)[1]),
                "日志没有按计划清理，请检查 MySQL 告警")
        print(f"清理后 {sum(s for _,s in fresh)/GIB:.3f} GiB，最早保留 {fresh[0][0]}")
        if usage_of(Path(base).parent) < 90:
            FLAG.unlink(missing_ok=True)


def setting(key, value):
    require(key in POLICY, "参数名无效")
    if key == "binlog_expire_logs_seconds":
        require(value.isdigit(), "保留秒数无效")
        return value
    if key == "binlog_row_image":
        require(value in ("MINIMAL", "NOBLOB", "FULL"), "行模式无效")
    else:
        require(value in ("ON", "OFF", "0", "1"), "自动清理参数无效")
    return "'" + value + "'"


def restore(old):
    sock = old["socket"]
    for key in POLICY:
        if key in old["persisted"]:
            sql(sock, f"SET PERSIST_ONLY {key} = " + setting(key, old["persisted"][key]))
        else:
            sql(sock, f"RESET PERSIST IF EXISTS {key}")
        sql(sock, f"SET GLOBAL {key} = " + setting(key, old["values"][key]))
    require(info(sock)["values"] == old["values"], "原运行参数恢复校验失败")


def install(sock):
    require(Path(sock).is_absolute() and Path(sock).is_socket(), "请指定本机 MySQL socket")
    db = info(sock)
    standalone(sock)
    check(db)
    ROOT.mkdir(mode=0o700, exist_ok=True)
    if not BACKUP.exists():
        require(not any(p.exists() for p in [SCRIPT, UNITS/(NAME+".service"), UNITS/(NAME+".timer")]),
                "存在未识别的旧安装，未覆盖")
        names = ",".join("'" + key + "'" for key in POLICY)
        db["persisted"] = dict(sql(sock,
            "SELECT LOWER(VARIABLE_NAME),UPPER(VARIABLE_VALUE) FROM performance_schema.persisted_variables "
            f"WHERE LOWER(VARIABLE_NAME) IN ({names})"))
        for key, value in db["persisted"].items():
            setting(key, value)
        atomic(BACKUP, json.dumps(db).encode(), 0o600)
    else:
        same_instance(db, json.loads(BACKUP.read_text()))
    atomic(SCRIPT, Path(__file__).read_bytes(), 0o755)
    atomic(UNITS/(NAME+".service"), SERVICE.encode(), 0o644)
    atomic(UNITS/(NAME+".timer"), TIMER.encode(), 0o644)
    ctl("daemon-reload")
    try:
        for key, value in POLICY.items():
            sql(sock, f"SET PERSIST {key} = " + setting(key, value))
        require(info(sock)["values"] == POLICY, "新参数校验失败")
        ctl("enable", "--now", NAME+".timer")
        ctl("is-active", "--quiet", NAME+".timer")
    except Exception:
        try:
            ctl("disable", "--now", NAME+".timer")
        finally:
            restore(json.loads(BACKUP.read_text()))
        raise
    print("已启用 12 小时过期、MINIMAL、5 分钟检查。首次检查约在 1 分钟后。")


def same_instance(db, old):
    require(all(db[k] == old[k] for k in ("uuid", "socket", "base")), "MySQL 实例已变化，拒绝操作")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["status","install","run","rollback"])
    parser.add_argument("--standalone", action="store_true", help="确认单机且无需 binlog 恢复链")
    parser.add_argument("--socket", default="/run/mysqld/mysqld.sock")
    args = parser.parse_args()
    require(os.geteuid() == 0, "请使用 sudo")
    os.environ["HOME"] = "/root"
    if args.action == "install":
        require(args.standalone, "确认无复制、增量备份或历史恢复需求后使用 --standalone")
        return install(args.socket)
    if args.action == "status" and not BACKUP.exists():
        db = info(args.socket)
        print("尚未安装", db["values"])
        standalone(args.socket)
        return check(db)
    old = json.loads(BACKUP.read_text())
    sock = old["socket"]
    if args.action == "rollback":
        ctl("disable", "--now", NAME+".timer")
        ctl("stop", NAME+".service")
        FLAG.unlink(missing_ok=True)
        same_instance(info(sock), old)
        restore(old)
        print("定时器已停，原参数已恢复。已清理的历史日志无法恢复。")
        return
    db = info(sock)
    same_instance(db, old)
    if args.action == "status":
        print(db["values"])
        subprocess.run(["/usr/bin/systemctl","is-active",NAME+".timer"])
        return check(db)
    require(db["values"] == POLICY, "日志参数已变动，请复核，未清理")
    ctl("is-active", "--quiet", NAME+".timer")
    standalone(sock)
    check(db, apply=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit("<3>未完成 " + str(exc))
