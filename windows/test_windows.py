"""End-to-end portable build checks. Only uses temporary directories, fake accounts and loopback."""
import hashlib, http.cookiejar, json, os, secrets, shutil, socket, subprocess, tempfile, time
from pathlib import Path
from urllib import request, error
root=Path(__file__).resolve().parent
exe=root/"dist/天台.exe"
password=secrets.token_hex(14)+"本地"
def cli(*args, data=None):
    return subprocess.run([app,*args],input=data,timeout=40,creationflags=subprocess.CREATE_NO_WINDOW).returncode

def visit(url,body=None,status=200):
    req=request.Request(base+url, headers={"Content-Type":"application/json","Origin":base},data=None if body is None else json.dumps(body).encode())
    try: r=client.open(req,timeout=4)
    except error.HTTPError as e:r=e
    with r:
        assert r.status==status,(url,r.status)
        content=r.read()
        return json.loads(content) if "json" in r.headers.get("Content-Type","") else content

def save(path,data):path.write_text(json.dumps(data,ensure_ascii=False),'utf-8')
def load(path):return json.loads(path.read_text('utf-8'))
def run(restart,previous=None,patrolled=False):
    global client
    client=request.build_opener(request.ProxyHandler({}), request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    p=subprocess.Popen([app,"--no-browser"],creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        for i in range(160):
            assert p.poll() is None,"Unexpected exit"
            try:
                info=visit("/api/health")
                break
            except error.URLError:time.sleep(.1)
        else:raise AssertionError("startup timeout")
        assert info['status']=="ok"
        print("PASS local process ready")
        for name in (() if previous else ('index.html','app.js','style.css')):
            got=visit('/'+name)
            assert hashlib.sha256(got).digest()==hashlib.sha256((root.parent/'frontend/dist'/name).read_bytes()).digest()
        assert '天台'.encode() in visit("/")
        bundle=visit("/app.js")
        for label in ("报名已截止","最低胜率","已占领账号","每小时贡献","尚未获取地盘信息",
                      "智能排序","多账号总览","批量复制设置","选择巡检区域","搜索对手 ID","每页条数","搜索地块或结果","胜率从高到低"):
            assert label.encode() in bundle, label
        for page in ("/config.json","/users.json","/src/index.js","/web/../config.json","/qpet-api-bot-data/config.json"):
            visit(page,status=404)
        visit("/api/status",status=401)
        print("PASS exact browser assets + private files not served")
        assert visit("/api/login",{"username":"admin","password":password})["ok"]
        assert visit("/api/status")["accounts"][0]["territoryHeld"]==""
        assert visit("/api/status?view=overview")["version"]==(previous or "1.0.25")
        if not previous:
            assert "开窗前 30 秒".encode() in bundle
        print("PASS panel version, territory display and inactive account ownership")
        assert '结算包含打手奖励'.encode() in visit("/app.js")
        assert "官网上限".encode() in visit("/app.js")
        furnace=visit("/api/furnace")
        runs=furnace['history']
        assert runs[0]['fighterRewarded'] and not runs[1].get('fighterRewarded')
        print("PASS furnace settlement warnings for existing history")
        status=visit("/api/status?account=acc1")
        opponents={r["enemyId"]:r for r in status["duel"]["rows"]}
        assert opponents["321"]["rate"]==0.8
        if previous=="1.0.22":
            assert "nickname" not in opponents["321"]
        else:
            assert opponents["321"]["nickname"]=="快照对手"
            assert "nickname" not in opponents["323"]
            assert "input" not in opponents["321"]
            if patrolled:
                assert opponents["322"]["locations"]==["开心小镇 · 市集"]
                assert opponents["322"]["nickname"]=="巡检对手"
        if not restart:
            visit("/api/me/theme",{"theme":"night"})
            visit("/api/farm/control?account=acc1",{"enabled":False,"eveningStartMinutes":1123,"accelerateAfterPlant":True})
            visit("/api/notification/control?account=acc1",{"enabled":True,"landLoss":True})
            visit("/api/tower?account=acc1",{"action":"configure","enabled":False,"time":"15:37"})
            visit("/api/gang-boss?account=acc1",{"action":"configure","enabled":False,"useBooks":True})
            visit("/api/furnace",dict(action="save",revision=furnace["revision"],fighter="c",teams=[dict(members=["a","b"])]))
            assert not status["duel"]["enabled"]
            assert visit("/api/duel/control?account=acc1",{"enabled":True,"customRefresh":True,"refreshMinutes":123})["duel"]["enabled"]
            result=visit("/api/territory/control?account=acc1",{"slugs":["happy_town"],"smartOrder":True,"duelFilterEnabled":True,"duelMinRate":62.5})
            assert result['control']['smartOrder'] and result['control']['duelMinRate']==62.5
            assert cli("--no-browser")==0
            assert visit("/api/health")['pid']==info['pid']
            print("PASS credential setup, login, settings save, single-instance")
        else:
            assert visit("/api/me")["theme"]=="night"
            farm=status["farmControl"]
            assert not farm['enabled'] and farm['eveningStartMinutes']==1123 and farm['accelerateAfterPlant']
            assert status["notificationControl"]["enabled"] and status["notificationControl"]["landLoss"]
            assert visit("/api/tower")["rows"][0]["time"]=="15:37"
            assert visit("/api/gang-boss")["rows"][0]["useBooks"]
            assert furnace["fighter"]=="c" and furnace["teams"][0]["members"]==["a","b"]
            assert status['duel']['enabled'] and status['territoryControl']['duelFilterEnabled']
            assert status['duel']['customRefresh'] and status['duel']['refreshMinutes']==123
            assert status['territoryControl']['smartOrder'] and status['territoryControl']['duelMinRate']==62.5
            print("PASS restart retains admin, theme, farm, notification, tower, boss, furnace team, territory and preheat")
        if not previous and os.environ.get("TIANTAI_UI_CHECK"):
            subprocess.run(["node",root/"test_ui.cjs"],input=json.dumps(dict(base=base,password=password,restart=restart,patrolled=patrolled,profile=str(d/'browser'))).encode(),timeout=50,check=True,creationflags=subprocess.CREATE_NO_WINDOW)
        assert cli("--stop")==0
        assert p.wait(timeout=35)==0
        assert 'Stopped 0' in (folder/'launcher.log').read_text('utf-8').splitlines()[-1]
        print("PASS clean shutdown")
    finally:
        if p.poll() is None:
            cli("--stop")
            try:p.wait(timeout=35)
            except subprocess.TimeoutExpired:p.kill();p.wait()
        if p.returncode!=0: print((folder/'launcher.log').read_text('utf-8'))

with tempfile.TemporaryDirectory(prefix="天台 本地测试-") as test:
    d=Path(test)
    home=d/'用户目录'
    os.environ['TIANTAI_WINDOWS_HOME']=str(home)
    app=Path(shutil.copy2(exe,d))
    folder=d/'qpet-api-bot-data'
    runtime=d/'tiantai-runtime'
    assert cli("--init-stdin",data=password.encode())==0
    original=(folder/'users.json').read_bytes()
    assert password.encode() not in original
    assert cli("--init-stdin",data=b"should_not_reset")==1
    assert original==(folder/'users.json').read_bytes()
    owner=load(folder/'users.json')['users'][0]['id']
    history=[dict(bidderIndex=0,state='done',fighterDetached=True,rewards=[{}, {},reward])
             for reward in [dict(confirmed=True,items=[dict(name='test',count=25)]),dict(confirmed=False)]]
    save(folder/'furnace.json',{owner:dict(members=[dict(id=i,name=i,username=i) for i in "abc"],teams=[],history=history,revision="test")})
    today=time.strftime('%Y-%m-%d',time.gmtime(time.time()+8*3600))
    enemies={str(i):dict(state="ready",input=dict(defender=dict(user_id=i,nickname=name)))
             for i,name in [(321,"快照对手"),(322,"旧昵称"),(323,"角色323")]}
    scores={i:dict(engineVersion="duel-engine-v2:fixture",wins=800,draws=0,trials=1000) for i in enemies}
    save(folder/'duel.json',dict(version=1,accounts=dict(acc1=dict(day=today,enemies=enemies,scores=scores))))
    cfg=load(folder/'config.json')
    assert cfg['accounts']==[] and not cfg['dashboard']['cookieSecure']
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port=sock.getsockname()[1]
        sock.listen()
        base="http://127.0.0.1:"+str(port)
        cfg['apiBase']=base
        cfg['dashboard']['port']=port
        cfg['accounts']=[{"id":"acc1","name":"本地测试","enabled":False}]
        save(folder/'config.json',cfg)
        assert cli("--no-browser")==1
        assert "端口" in (folder/'launcher.log').read_text("utf-8")
        print("PASS no user reset + port conflict detection")
    run(False)
    run(True)
    assert load(folder/'duel-control.json')['accounts']['acc1']
    assert load(folder/'accounts/acc1/config.json')['territory']['duelMinRate']==62.5
    assert password not in (folder/'launcher.log').read_text("utf-8")
    assert not home.exists()
    assert (runtime/'node.exe').is_file() and (runtime/'Apply.exe').is_file()
    assert not (runtime/'config.json').exists()
    tasks=load(next((folder/'task-backups').glob('*.json')))
    assert tasks['accounts'][0]['territory']['smartOrder']
    assert password not in json.dumps(tasks)
    print("PASS portable layout and daily configuration backup")
    # A stale v1.0.21 pointer must not redirect a new or existing installation.
    home.mkdir()
    pointer=home/'data-directory.txt'
    pointer.write_text(str(folder),'utf8')
    update=d/'独立安装'
    update.mkdir()
    app=Path(shutil.copy2(exe,update/'新版.exe'))
    assert cli("--init-stdin",data=secrets.token_hex(14).encode())==0
    other=update/'qpet-api-bot-data'
    assert load(other/'config.json')['accounts']==[]
    assert (other/'users.json').read_bytes()!=(folder/'users.json').read_bytes()
    assert pointer.read_text('utf8')==str(folder) and list(home.iterdir())==[pointer]
    print("PASS separate EXE directories stay independent of v1.0.21 pointer")
    app=d/exe.name
    previous = next((v for v in ("1.0.24","1.0.23","1.0.22")
                     if os.environ.get("TIANTAI_V"+v.replace(".","")+"_EXE")), None)
    legacy = previous and os.environ["TIANTAI_V"+previous.replace(".","")+"_EXE"]
    if legacy:
        # Seed the legacy directory through the actual previous release before replacing it.
        shutil.copyfile(legacy,app)
        (folder/'duel-control.json').unlink()
        (folder/'accounts/acc1/config.json').unlink()
        (folder/'accounts/acc1/state.json').unlink()
        (folder/'themes.json').unlink()
        save(folder/'furnace.json',{owner:dict(members=[dict(id=i,name=i,username=i) for i in "abc"],teams=[],history=history,revision="old")})
        run(False,previous=previous)
        shutil.copyfile(exe,app)
        print(f"PASS v{previous} saved settings, replaced only EXE")
    run(True)
    stateFile=folder/'accounts/acc1/state.json'
    state=load(stateFile)
    state["territory"]["opponentHistory"]=dict(day=today,order=["322"],byId={"322":dict(nickname="巡检对手",locations=["开心小镇 · 市集"])})
    save(stateFile,state)
    assert pointer.read_text('utf8')==str(folder) and list(home.iterdir())==[pointer]
    # Keep the EXE name and directory stable and refresh an obsolete runtime in place.
    (runtime/'local.mjs').write_text('obsolete','utf8')
    shutil.copyfile(exe,app)
    run(True,patrolled=True)
    assert (runtime/'local.mjs').read_bytes()==(root/'local.mjs').read_bytes()
    assert len(list(runtime.rglob('node.exe')))==1
    print("PASS in-place EXE replacement, runtime reuse and original profile")
    (folder/'users.json').rename(folder/'users.bak')
    assert cli("--init-stdin",data=password.encode())==1
    assert not (folder/'users.json').exists()
    folder.rename(d/'unavailable')
    assert cli("--init-stdin",data=password.encode())==1
    assert not folder.exists() and not (home/'qpet-api-bot-data').exists()
    print("PASS missing profile and missing users never initialize over saved data")
