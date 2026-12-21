#!/usr/bin/python3 -I
"""Deploy QPet on Ubuntu. Existing data stays outside the versioned code tree."""
import argparse, base64, getpass, hashlib, http.client, ipaddress, json, os, platform
import re, shutil, socket, ssl, subprocess, sys, tarfile, tempfile, time, uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent
APP = Path("/opt/qpet-api-bot")
UNIT = Path("/etc/systemd/system")
LIVE, PRE, WEB = "qpet-api.service", "qpet-preview.service", "qpet-https.service"
ENV = dict(PATH="/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL="C.UTF-8", TZ="Asia/Shanghai")
STATIC = ("index.html", "app.js", "style.css")
DROP = "80-qpet-split.conf"
class Problem(Exception):
    pass

def check(ok, message):
    if not ok:
        raise Problem(message)

def run(*cmd, data=None, allow=False, env=ENV, cwd="/", timeout=100):
    p = subprocess.run(list(map(str, cmd)), input=data if data is not None else b"",
                       cwd=cwd, env=env, capture_output=True, timeout=timeout)
    if not allow:
        check(p.returncode == 0, "命令执行失败 " + " ".join(map(str,cmd[:3])) + " " +
              (p.stderr.decode(errors="replace")[-360:] if cmd[0]=="systemctl" else ""))
    return p.stdout.decode().strip()

def ctl(*args, **kwargs):
    return run("systemctl", *args, **kwargs)

def prop(unit, key):
    return ctl("show", unit, "-p", key, "--value")

def safe(path):
    check(path.exists() and path.resolve() == path and path.stat().st_uid == 0
          and not path.stat().st_mode & 0o022, "路径或权限不符合预期 " + str(path))

def mkdir(path, mode=0o755):
    if not path.exists():
        path.mkdir(mode=mode)
        path.chmod(mode)
    safe(path)
    return path

def atomic(path, data, mode=0o644):
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd,"wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)

def routes():
    return (ROOT/"deploy/routes.caddy").read_text("utf8").rstrip()

def convert(text):
    # Preserve the existing IP, TLS settings, response headers and optional outer password.
    needle = re.compile(r"(?m)^\treverse_proxy 127\.0\.0\.1:18082 \{\n"
                        r"\t\theader_up -Authorization\n\t\theader_up -Proxy-Authorization\n\t\}")
    check(text.count("reverse_proxy")==1 and len(needle.findall(text))==1 and
          "# QPet split" not in text and text.count("https://")>=1,
          "网关与原部署版本不匹配，未覆盖。")
    return needle.sub(lambda _:routes(),text)

def fresh_gateway(ip):
    addr=ipaddress.IPv4Address(ip)
    check(addr.is_global and not addr.is_multicast, "请使用服务器的公网 IPv4 地址。")
    return (ROOT/"deploy/Caddyfile.in").read_text("utf8").replace("__IP__",str(addr)).replace("__ROUTES__",routes())

def validate_web(app,text):
    with tempfile.TemporaryDirectory(dir=app) as t:
        env=dict(ENV, HOME=t, XDG_CONFIG_HOME=t, XDG_DATA_HOME=t)
        run(app/"caddy","validate","--adapter","caddyfile","--config","-",data=text.encode(),env=env,cwd=t)

def code_files(base, part):
    if part == "frontend":
        if (base/"dist").is_dir():
            base=base/"dist"
        names = list(STATIC)
    else:
        names = ["package.json","preview.mjs","init-admin.mjs","config.example.json"]
        names += sorted("src/"+p.name for p in (base/"src").glob("*.js") if re.fullmatch("[a-z-]+[.]js",p.name))
        check("src/index.js" in names and "src/dashboard.js" in names,"缺少后端源码")
    result={}
    for n in names:
        p=base/n
        check(p.is_file() and p.resolve()==base.resolve()/n, "文件缺失或为链接 "+str(p))
        result[n]=p.read_bytes()
    return result

def prepare(app, old, action):
    parts=("frontend","backend")
    contents={}
    changed=[]
    for part in parts:
        current=code_files(old/part,part) if old else None
        desired=code_files(ROOT/part,part) if action in ("install",part,"init") else current
        check(desired is not None,"首次升级请执行 install")
        if current!=desired:
            changed.append(part)
        contents[part]=desired
    if not changed:
        return old, []
    releases=mkdir(app/"releases")
    target=mkdir(releases/("v2-"+uuid.uuid4().hex))
    try:
        for part,items in contents.items():
            folder=mkdir(target/part)
            if part=="backend":
                mkdir(folder/"src")
            for name,body in items.items():
                atomic(folder/name,body)
                if name.endswith((".js",".mjs")):
                    run(app/"node","--check",folder/name)
        check(b"/api/login" in contents["frontend"]["index.html"],"前端缺少登录入口。")
        return target, changed
    except BaseException:
        shutil.rmtree(target)
        raise

def link(app,target):
    p=app/"split"
    if target is None:
        check(p.is_symlink() or not p.exists(),"split 目录不是部署链接")
        p.unlink(missing_ok=True)
        return
    tmp=app/(".next-"+uuid.uuid4().hex)
    tmp.symlink_to("releases/"+target.name,target_is_directory=True)
    os.replace(tmp,p)

def release(name):
    if not name:
        return None
    check(re.fullmatch("v2-[a-f0-9]{32}",name),"版本名不合法")
    p=APP/"releases"/name
    safe(p)
    return p

def current_release():
    p=APP/"split"
    if not p.is_symlink():
        check(not p.exists(),"split 路径被占用")
        return None
    target=release(p.resolve().name)
    check(p.resolve()==target,"版本链接不在项目内")
    return target

def backend_ok(unit,split=True):
    for _ in range(60):
        c=http.client.HTTPConnection("127.0.0.1",18082,timeout=2)
        try:
            c.request("GET","/api/health")
            r=c.getresponse()
            j=json.loads(r.read())
            if r.status==200 and j["status"]=="ok" and str(j["pid"])==prop(unit,"MainPID") and (not split or j.get("apiVersion")==2):
                c.close()
                c.request("GET","/api/accounts")
                check(c.getresponse().status==401,"未登录请求检查失败")
                return
        except (OSError,ValueError,KeyError,http.client.HTTPException):
            pass
        finally:
            c.close()
        time.sleep(.5)
    raise Problem("后端启动失败，请检查 sudo journalctl -u "+unit+" -n 30")

def get_https(ip,path,auth):
    headers={"Host":ip,"Connection":"close"}
    if auth:
        headers["Authorization"]=auth
    with socket.create_connection(("127.0.0.1",443),timeout=3) as sock:
        with ssl.create_default_context().wrap_socket(sock,server_hostname=ip) as tls:
            tls.sendall(("GET "+path+" HTTP/1.1\r\n"+"".join(k+": "+v+"\r\n" for k,v in headers.items())+"\r\n").encode())
            with http.client.HTTPResponse(tls) as res:
                res.begin()
                return res.status,res.read(5*2**20)

def web_ok(text, target, wait=15):
    match=re.search(r"(?m)^https://([0-9.]+) \{",text)
    check(match,"无法识别原站点 IP")
    ip=match[1]
    auth=""
    if "basic_auth " in text:
        access=dict(l.split("=",1) for l in (APP/"https/access").read_text().splitlines())
        auth="Basic "+base64.b64encode(("qpet:"+access["WEB_PASSWORD"]).encode()).decode()
    until=time.monotonic()+wait
    while True:
        try:
            if auth:
                check(get_https(ip,"/","")[0]==401,"原入口认证未生效")
            if target:
                for name in STATIC:
                    code,body=get_https(ip,"/" if name=="index.html" else "/"+name,auth)
                    check(code==200 and body==(target/"frontend"/name).read_bytes(),"静态文件检查失败 "+name)
                check(get_https(ip,"/backend/package.json",auth)[0]==404,"前端路径隔离失败")
            else:
                check(get_https(ip,"/",auth)[0]==200,"旧版首页检查失败")
            check(get_https(ip,"/api/me",auth)[0]==401 and get_https(ip,"/api/health",auth)[0]==200,
                  "API 转发检查失败")
            print("已验证 HTTPS 和 API 登录保护 https://"+ip)
            return
        except (OSError,Problem,http.client.HTTPException) as e:
            if time.monotonic()>=until:
                raise Problem("本机 HTTPS 检查失败 "+str(e)) from e
            time.sleep(1)

def drop_path(unit):
    return UNIT/(unit+".d")/DROP

def override(unit):
    role,entry=("data","src/index.js") if unit==LIVE else ("preview","preview.mjs")
    return (f"[Service]\nExecStart=\nExecStart={APP}/node {APP}/split/backend/{entry} "
            f"--config {APP}/bundle/{role}/config.json\n").encode()

def gateway_and_units(split,text):
    for unit in (LIVE,PRE):
        p=drop_path(unit)
        if split:
            mkdir(p.parent)
            atomic(p,override(unit))
        elif p.exists():
            check(p.read_bytes()==override(unit),"服务配置已变化，请检查 "+str(p))
            p.unlink()
    atomic(APP/"Caddyfile",text.encode())
    ctl("daemon-reload")

def swap(old, target, service, before, after, restart, transition, backup=None):
    # A gateway change is required only between the legacy and split layouts.
    try:
        if restart:
            ctl("stop",service)
        if backup:
            snapshot(backup)
        if transition:
            gateway_and_units(bool(target),after)
        link(APP,target)
        if restart:
            ctl("start",service)
        backend_ok(service,bool(target))
        if transition:
            ctl("restart",WEB)
        web_ok(after,target)
    except BaseException:
        print("切换失败，正在恢复原程序。",flush=True)
        if restart:
            ctl("stop",service)
        link(APP,old)
        if transition:
            gateway_and_units(bool(old),before)
        if restart:
            ctl("start",service)
        backend_ok(service,bool(old))
        if transition:
            ctl("restart",WEB)
        print("已恢复原程序，请检查 HTTPS 状态。")
        raise

def snapshot(folder):
    archive=folder/"data-before.tar.gz"
    # Archive as the service user without following symlinks. Never send this file to the browser.
    with archive.open("xb") as f:
        subprocess.run(["runuser","-u","qpetbot","--","tar","--exclude=./logs",
                        "--exclude=./trash","-czf","-","-C",str(APP/"bundle/data"),"."],
                       env=ENV,cwd="/",stdout=f,check=True,timeout=180)
    os.chmod(archive,0o600)
    print("正式数据已备份到 "+str(archive),flush=True)

def migrate(action):
    for p in (APP,APP/"node",APP/"caddy",APP/"Caddyfile"):
        safe(p)
    old=current_release()
    if action=="panel":
        action="frontend" if old else "install"
        print("已识别分离版，仅发布前端。" if old else "已识别一体版，首次切换将备份数据并重启面板。",flush=True)
    prev=(APP/"Caddyfile").read_text("utf8")
    states={u:prop(u,"ActiveState") for u in (LIVE,WEB)}
    states[PRE]=prop(PRE,"ActiveState") if (UNIT/PRE).exists() else "inactive"
    active=[u for u in (LIVE,PRE) if states[u]=="active"]
    check(len(active)==1 and states[WEB]=="active" and all(s in ("active","inactive","failed") for s in states.values()),
          "需要原面板及 HTTPS 正在运行。请先查看系统服务状态。")
    unit=active[0]
    backend_ok(unit,bool(old))
    if action=="status":
        print("当前服务",unit,"版本",old.name if old else "旧版")
        web_ok(prev,old,3)
        return
    check(old or action=="install","首次升级请执行 install")
    if old:
        check("# QPet split v2" in prev,"网关配置不匹配")
    else:
        for u in (LIVE,PRE):
            safe(UNIT/u)
            p=drop_path(u)
            check(not p.exists() and not p.is_symlink() and not p.parent.is_symlink(),
                  "发现已有服务覆盖配置 "+str(p))
            check(str(APP/"bundle") in (UNIT/u).read_text(),"未识别原版服务 "+u)
        safe(APP/"bundle")
    after=prev
    record=APP/".split-last.json"
    if action=="rollback":
        check(record.is_file(),"没有上一版本记录")
        safe(record)
        meta=json.loads(record.read_bytes())
        check(meta["active"]==old.name and meta["gateway"]==hashlib.sha256(prev.encode()).hexdigest(),
              "站点或版本已改变，请检查后再回退")
        target=release(meta["previous"])
        restart=meta["restart"]
        if not target:
            for u in (LIVE,PRE):
                safe(drop_path(u))
                check(drop_path(u).read_bytes()==override(u),"服务已手动修改，请检查。")
            after=(APP/".split-backups"/old.name/"Caddyfile").read_text("utf8")
    else:
        if not old:
            after=convert(prev)
        target,changed=prepare(APP,old,action)
        if not changed:
            web_ok(prev,old)
            print("代码相同，无需重启。")
            return
        restart="backend" in changed
        print("更新范围"," + ".join(changed),flush=True)
    transition=not old or not target
    if transition:
        validate_web(APP,after)
        web_ok(prev,old,5)
    folder=None
    if not old:
        backups=mkdir(APP/".split-backups",0o700)
        folder=mkdir(backups/target.name,0o700)
        atomic(folder/"Caddyfile",prev.encode(),0o600)
    swap(old,target,unit,prev,after,restart,transition,folder)
    if action=="rollback":
        record.unlink()
        print("已回退一个代码版本。业务数据未回退。")
    else:
        atomic(record,json.dumps(dict(active=target.name,previous=old.name if old else None,restart=restart,
               gateway=hashlib.sha256(after.encode()).hexdigest())).encode(),0o600)
        print("部署完成。"+("请刷新浏览器并重新登录。" if restart else "仅更新了前端，刷新即可。"))
    if unit==PRE:
        print("仍处于只读预览。启动正式服务请执行 sudo /opt/qpet-api-bot/qpetctl start")

def runtimes(app):
    node="node-v24.24.0-linux-x64"
    for name,sha,prefix,binary in [
        (node+".tar.xz","e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",node+"/","node"),
        ("caddy-linux-amd64.tar.gz","5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb","","caddy")]:
        archive=ROOT/"runtime"/name
        check(archive.is_file(),"新装需要完整离线包")
        check(hashlib.sha256(archive.read_bytes()).hexdigest()==sha,"运行时校验失败 "+name)
        with tarfile.open(archive) as f:
            for src,dest,mode in [(("bin/" if binary=="node" else "")+binary,binary,0o755),
                                  ("LICENSE",binary.upper()+"-LICENSE",0o644)]:
                item=f.getmember(prefix+src)
                check(item.isfile(),"运行时格式异常")
                with f.extractfile(item) as content, (app/dest).open("xb") as out:
                    shutil.copyfileobj(content,out)
                (app/dest).chmod(mode)

def fresh(ip):
    import pwd,grp
    check(not APP.exists() and not APP.is_symlink(),"已装过 QPet，请用 install 进行升级，不能初始化。")
    text=fresh_gateway(ip)
    for u in (LIVE,PRE,WEB):
        check(prop(u,"LoadState")=="not-found" and not (UNIT/u).exists() and not (UNIT/(u+".d")).exists(),
              "已有服务 "+u)
    for getter in (pwd.getpwnam,grp.getgrnam):
        try:
            getter("qpetbot")
        except KeyError:
            continue
        raise Problem("系统已存在 qpetbot 用户或组")
    for host,port in [("127.0.0.1",18082),("0.0.0.0",443)]:
        with socket.socket() as s:
            s.bind((host,port))
    check(sys.stdin.isatty(),"请在交互式终端设置初始密码。")
    password=getpass.getpass("新面板 admin 密码（12 至 128 位） ")
    check(12<=len(password)<=128 and password==getpass.getpass("再次输入 "),"密码长度或两次输入不符")
    created=[]
    added=False
    moved=False
    stage=Path(tempfile.mkdtemp(dir="/opt",prefix=".qpet-new-"))
    try:
        runtimes(stage)
        release_dir,_=prepare(stage,None,"init")
        link(stage,release_dir)
        validate_web(stage,text)
        atomic(stage/"Caddyfile",text.encode())
        mkdir(stage/"https",0o700)
        bundle=mkdir(stage/"bundle")
        data=mkdir(bundle/"data",0o700)
        atomic(data/"config.json",(release_dir/"backend/config.example.json").read_bytes(),0o600)
        run("useradd","--system","--user-group","--no-create-home","--home-dir",APP,
            "--shell","/usr/sbin/nologin","qpetbot")
        added=True
        user=pwd.getpwnam("qpetbot")
        for p in (data,data/"config.json"):
            os.chown(p,user.pw_uid,user.pw_gid)
        stage.chmod(0o755)
        stage.rename(APP)
        moved=True
        run("runuser","-u","qpetbot","--",APP/"node",APP/"split/backend/init-admin.mjs",
            APP/"bundle/data/users.json",data=password.encode())
        for u in (LIVE,WEB):
            with (UNIT/u).open("xb") as f:
                created.append(u)
                f.write((ROOT/"deploy"/u).read_bytes())
            (UNIT/u).chmod(0o644)
        ctl("daemon-reload")
        ctl("enable","--now",LIVE)
        backend_ok(LIVE)
    except BaseException:
        for u in reversed(created):
            ctl("disable","--now",u,allow=True)
            (UNIT/u).unlink(missing_ok=True)
        if created:
            ctl("daemon-reload",allow=True)
        if moved:
            APP.rename(stage)
        if added:
            run("userdel","qpetbot",allow=True)
        raise
    finally:
        if stage.exists():
            shutil.rmtree(stage)
    print("已创建全新空面板，管理员 admin。正在启动 HTTPS。",flush=True)
    ctl("enable","--now",WEB)
    web_ok(text,current_release(),75)

def main():
    import fcntl
    p=argparse.ArgumentParser(description="QPet 分离版部署工具")
    p.add_argument("action",choices=("panel","install","frontend","backend","rollback","status","init"))
    p.add_argument("--ip",help="仅全新安装需要，填写公网 IPv4")
    args=p.parse_args()
    check(os.geteuid()==0 and platform.machine()=="x86_64" and Path("/run/systemd/system").is_dir(),
          "请在 Ubuntu x86_64 服务器上用 sudo 执行")
    os.umask(0o077)
    with open("/run/qpet-api-control.lock","a") as f:
        fcntl.flock(f,fcntl.LOCK_EX)
        if args.action=="init":
            check(args.ip,"全新安装请加 --ip 公网IPv4")
            fresh(args.ip)
        else:
            check(not args.ip,"升级沿用已有地址，请勿传入 --ip")
            migrate(args.action)

if __name__=="__main__":
    try:
        main()
    except (Problem,ValueError,KeyError,OSError,subprocess.SubprocessError,tarfile.TarError) as e:
        sys.exit("未完成。"+str(e))
