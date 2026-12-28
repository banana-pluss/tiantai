# Synthetic users with a local HTTPS gateway. No game connections.
import os,sys,subprocess,ssl,re,runpy
from pathlib import Path
from contextlib import contextmanager
root=Path(__file__).resolve().parents[1]
deploy=runpy.run_path(str(root/'deploy.py'))
node=os.environ.get("NODE_BINARY","node")
caddy=os.environ.get("CADDY_BINARY","caddy")
openssl=os.environ.get("OPENSSL_BINARY","openssl")
flags=getattr(subprocess,'CREATE_NO_WINDOW',0)
@contextmanager
def gateway():
 with socket.socket() as sk:
  sk.bind(('127.0.0.1',0));https=sk.getsockname()[1]
 localenv=dict(env,HOME=str(d),APPDATA=str(d),LOCALAPPDATA=str(d),XDG_CONFIG_HOME=str(d),XDG_DATA_HOME=str(d))
 def execute(cmd,data=None):
  p=subprocess.run(cmd,input=data,cwd=d,env=localenv,capture_output=True,timeout=35)
  assert not p.returncode,p.stderr.decode(errors='replace')[-900:]
  return p.stdout
 ip='192.0.2.1'
 cf=(root/'deploy/Caddyfile.in').read_text('utf8').replace('__IP__',ip).replace('__ROUTES__',deploy['routes']())
 execute([caddy,'validate','--config','-','--adapter','caddyfile'],cf.encode())
 print("PASS live Caddyfile validation",flush=True)
 execute([openssl,"req","-x509","-newkey","rsa:2048","-nodes","-days","1","-keyout","key.pem","-out","cert.pem","-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1"])
 cf=cf.replace(ip,"127.0.0.1").replace("https://127.0.0.1 {","https://127.0.0.1:"+str(https)+" {").replace("bind 0.0.0.0","bind 127.0.0.1").replace("127.0.0.1:18082","127.0.0.1:"+str(port))
 cf=re.sub(r'\ttls \{[\s\S]*?\n\t\}\n','\ttls cert.pem key.pem\n',cf).replace('/opt/qpet-api-bot/split/frontend','"'+(root/'frontend'/'dist').as_posix()+'"')
 (d/'Caddyfile').write_text(cf,'utf8')
 w=subprocess.Popen([caddy,'run','--config','Caddyfile','--adapter','caddyfile'],cwd=d,env=localenv,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=flags)
 try:
  ctx=ssl.create_default_context(cafile=str(d/'cert.pem'))
  def https_get(path):
   c=http.client.HTTPSConnection("127.0.0.1",https,timeout=3,context=ctx)
   c.request('GET',path)
   r=c.getresponse();data=r.read();c.close()
   return r.status,data
  for i in range(60):
   if w.poll()!=None:raise RuntimeError(w.stderr.read().decode(errors="replace")[-900:])
   try:
    if https_get("/api/health")[0]==200:break
   except OSError:time.sleep(.15)
  for name in ('index.html','style.css','app.js'):
   assert https_get('/' if name=='index.html' else '/'+name)==(200,(root/'frontend'/'dist'/name).read_bytes())
  for path in ('/backend/package.json','/bundle/data/users.json','/src/index.js','/deploy.py','/config.json'):
   assert https_get(path)[0]==404,path
  assert https_get('/api/me')[0]==401
  print("PASS HTTPS, static separation, API forwarding and path isolation",flush=True)
  yield 'https://127.0.0.1:'+str(https)
 finally:
  w.terminate();w.wait(10)
import tempfile,json,secrets,time,http.client,socket,contextlib,shutil
from playwright.sync_api import sync_playwright
from pathlib import Path
from types import SimpleNamespace
env={k:v for k,v in os.environ.items() if not k.upper().startswith("NODE_")}
def request(path,auth="",data=None):
 c=http.client.HTTPConnection('127.0.0.1',port,timeout=4)
 c.request('POST' if data is not None else 'GET',path,None if data is None else json.dumps(data),headers={"Cookie":auth,"Content-Type":"application/json"})
 r=c.getresponse();msg=r.read();c.close()
 return r.status,r.getheader('Set-Cookie','').split(';')[0],json.loads(msg)
def get(path,auth="",data=None,ok=200):
 status,cookie,r=request(path,auth,data)
 assert status==ok,(path,status,r.get('error',''))
 return r
def login(u):
 status,cookie,r=request('/api/login','',dict(username=u,password=password))
 assert status==200 and cookie
 return cookie
def localnode(args,payload=b""):
 return subprocess.run([node,*args],cwd=d,input=payload,env=env,capture_output=True,check=True,timeout=20)
with tempfile.TemporaryDirectory() as tmp:
 d=Path(tmp)
 shutil.copytree(root/'backend',d,dirs_exist_ok=True)
 (d/"offline.mjs").write_text('import {Socket} from "node:net";Socket.prototype.connect=()=>{throw Error("network disabled")};')
 password=secrets.token_urlsafe()
 localnode(['--input-type=module','-e','''import fs from "node:fs";
import {UserStore} from "./src/users.js";
import {mayManageAccount as can} from "./src/dashboard.js";
import assert from "node:assert/strict";
const a={id:'aa',username:'admin',role:'admin'}, g={id:'x',owner:'bb'};
assert(can(a,g));assert(!can({...a,role:'user'},g));assert(!can({...a,enabled:false},g));assert(!can({...a,username:'other'},g));assert(!can(null,g));
const s=new UserStore('users.json'),pwd=fs.readFileSync(0,'utf8');await s.init();
for(const username of ['admin','testA','testB','testC'])await s.create({username,password:pwd,role:username==="admin"?"admin":"user",maxAccounts:username==="admin"?5:12});'''],password.encode())
 users=json.loads((d/'users.json').read_text())['users']
 accts=[{'id':'acc'+str(n+2),'name':'模拟账号'+str(n+2),'owner':users[idx]['id'],'enabled':True} for n,idx in enumerate([0,1,2,2,0]+[3]*8)]
 original=[a.copy() for a in accts]
 fakeKey=json.loads(localnode(['-e','console.log(JSON.stringify(require("node:crypto").generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey.export({format:"jwk"})))']).stdout)
 (d/"src/scheduler.js").write_text('export class Scheduler{add(){} async start(){} stop(){} getStatus(){return []}}')
 with (d/"offline.mjs").open("a",encoding='utf8') as f:
  f.write('''
import {ApiClient} from "./src/api-client.js";
import fs from "node:fs";
const rename = fs.promises.rename;
fs.promises.rename = async (from,to) => {
 if (to.endsWith('users.json') && fs.existsSync('fail-write')) {
  fs.unlinkSync('fail-write');
  throw Error("test write failure");
 }
 return rename(from,to);
};
const now=Date.now;
Date.now=()=>Math.floor(now()/86400000)*86400000+now()%3600000;
ApiClient.prototype.request=async function(method,path,o){
 const token=this.signer.token;
 if(method==="GET"&&path==="/user/profile")return {data:{user:{id:Number(token.slice(3)),username:token,isPremium:token==="acc3"}}};
 if(method==="GET"&&path==="/qpet/furnace/shop")return {data:{level:100,isOpen:true,dailyLimit:1,dailyRemaining:1}};
 if(method==="GET"&&path==="/qpet/raid/bean-status")return {data:{level:100,lukeEntry:{isOpen:true,dailyLimit:1,dailyUsed:0,weeklyLimit:3,weeklyUsed:1}}};
 if(method==="GET"&&path==="/qpet/character")return {data:{stamina:35,max_stamina:300}};
 if(method==="GET"&&path==="/qpet/dungeon/status")return {data:{dungeons:[
   ...["bronze","silver","gold","platinum","diamond","master","legend"].map(key=>({key,unlocked:true,dailyRemaining:2,staminaCost:5})),
   {key:"abyss_dungeon",unlocked:true,dailyRemaining:5,staminaCost:10,ticketCount:29,ticketCost:10}
 ]}};
 if(!["/qpet/signin/status","/qpet/signin"].includes(path))throw Error("unrelated API");
 const mark=token+".ok";
 if (method==="POST"){
  if(path!=="/qpet/signin" || !/^qpet-signin:[0-9]+:[a-z0-9]+$/.test(o.body.clientRequestId))throw Error("wrong request");
  fs.appendFileSync(token+".post",o.body.clientRequestId+"\\n");
  if(token==="acc9"&&fs.readFileSync(token+".post","utf8").trim().split("\\n").length===1)throw Error("timeout");
  fs.writeFileSync(mark,"1");return {success:true};
 }
 if(path!=="/qpet/signin/status")throw Error("wrong status path");
 const signed=fs.existsSync(mark)||token==="acc5";
 const activity={name:"悟道熔炉十四日签到",id:"wudao",isActive:true,canSignin:true,hasSignedToday:signed,totalDays:14,totalSigned:signed?4:3};
 if(token==="acc7")activity.isActive=false;
 if(token==="acc8")delete activity.hasSignedToday;
 if(token==="acc10")throw Object.assign(Error("limit"),{status:429});
 return {success:true,data:{activity:token==="acc6"?null:activity}};
};''')
 # Cached progress for the fake Beijing day in offline.mjs. Raid accounts are personal.
 day=time.strftime('%Y-%m-%d',time.gmtime())
 roster=[dict(id='raid'+str(i),username='offline'+str(i),userId=100+i,name='test',displayName='test') for i in range(8)]
 (d/'furnace.json').write_text(json.dumps({users[0]['id']:dict(members=roster[:3],teams=[dict(name='test',members=['raid1','raid2'])],captain='raid0',history=[],revision='')}))
 (d/'luke-raid.json').write_text(json.dumps(dict(users={users[0]['id']:dict(members=roster,teamSizes=dict(light=4,dark=4),presets=[dict(id=str(i),name=str(i),rows=[]) for i in range(2)])})))
 for i,a in enumerate(accts):
  path=d/'accounts'/a['id']
  path.mkdir(parents=True)
  (path/'secrets.json').write_text(json.dumps(dict(username=a['id'],token=a['id'],privateKeyJwk=fakeKey)))
  state=dict(farm=dict(date=day,stats=dict(harvests=12+i,plants=8+i)),
             territory=dict(date=day,stats=dict(registers=i+3,attacks=i+1)))
  if i in (0,2,3):
   state['gangBoss']=dict(identity=a['id'],date=day,contribution={0:80,2:150,3:0}[i],limit=150)
  (path/'state.json').write_text(json.dumps(state))
 (d/'egress-options.json').write_text(json.dumps([{'label':'模拟节点','proxy':'socks5://127.0.0.1:23001'}]))
 for preview in (True,False):
  with socket.socket() as sock:
   sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
  cfg={'dashboard':{'host':'127.0.0.1','port':port,'cookieSecure':True},'previewOnly':preview,'accounts':accts,'apiBase':'https://mock.invalid','territory':{'maps':[]},'farm':{'enabled':True},'notification':{'enabled':False}}
  (d/'config.json').write_text(json.dumps(cfg))
  proc=subprocess.Popen([str(node),'--import','./offline.mjs','preview.mjs' if preview else 'src/index.js','--config','config.json'],cwd=d,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=flags)
  try:
   for i in range(100):
    if proc.poll()!=None:raise RuntimeError(proc.stderr.read().decode()[:650])
    try:
     if get('/api/health')['pid']==proc.pid:break
    except OSError:time.sleep(.1)
   get('/',ok=404);get('/app.js',ok=404)
   admin,A,B,C=[login(u['username']) for u in users]
   assert len(get('/api/gang-boss',admin)['rows'])==13
   assert len(get('/api/gang-boss',A)['rows'])==1
   assert all(not r['enabled'] and not r['useBooks'] for r in get('/api/gang-boss',admin)['rows'])
   get('/api/gang-boss?account=acc14',A,dict(action='configure',enabled=False,useBooks=True),403 if preview else 404)
   if not preview:
    get('/api/gang-boss',admin,dict(action='configure',enabled=False,useBooks=True),404)
   get('/api/me/theme','',{'theme':'night'},403 if preview else 401)
   assert get('/api/me',admin)['theme']=='classic'
   if preview:
    get('/api/me/theme',A,{'theme':'night'},403)
   else:
    get('/api/me/theme',A,{'theme':'garden','id':users[0]['id']})
    assert get('/api/me',admin)['theme']=='classic'
    assert get('/api/me',login(users[1]['username']))['theme']=='garden'
    get('/api/me/theme',A,{'theme':'classic'})
   get('/api/accounts',ok=401)
   for i,(session,count) in enumerate(zip((admin,A,B,C),(13,1,2,8))):
    expected=[a['id'] for a in accts if not i or a['owner']==users[i]['id']]
    rows=get('/api/accounts',session)['accounts']
    assert [a['id'] for a in rows]==expected and len(rows)==count
    status=get('/api/status',session)
    assert [a['id'] for a in status['accounts']]==expected
    if not preview:
     for key,members,teams in [('furnace',3,1),('lukeRaid',8,2)]:
      assert status[key]==dict(members=0 if i else members,teams=0 if i else teams,running=False,review=False)
     assert all(not a['signin']['signed'] for a in status['accounts'])
    assert get('/api/me',session)['accountCount']==count
    assert all(('ownerName' in a)==(i==0) for a in rows)
    for a in accts:
     for action in ('status','logs','logs/dates'):get('/api/'+action+'?account='+a['id'],session,ok=200 if a['id'] in expected else 404)
   assert get('/api/me',admin)['ownedCount']==2
   assert [u['accountCount'] for u in get('/api/admin/users',admin)['users']]==[2,1,2,8]
   if preview:
    get('/api/account/exit?account=acc3',admin,{'port':23001},403)
    get('/api/farm/control?account=acc14',admin,{'enabled':False},403)
    print("PASS preview 13/1/2/8, logs, read-only and admin identity checks",flush=True)
    continue
   print('PASS full panel 13/1/2/8, overview, status, individual logs and date filters',flush=True)
   get('/api/account/exit?account=acc3',B,{'port':23001},404)
   get('/api/account/exit',admin,{'port':23001},404)
   get('/api/account/exit?account=acc3',A,{'port':23002},400)
   get('/api/account/exit?account=acc3',A,{'port':'23001'},400)
   get('/api/account/exit?account=acc2',admin,{'port':23001})
   def route(account):
    return get('/api/status?account='+account,admin)['exitSummary']
   assert '23001' in route('acc2') and '直连' in route('acc6')
   get('/api/account/exit?account=acc6',admin,{'port':0})
   get('/api/me/network',admin,{'proxy':'socks5://127.0.0.1:23000','bindIp':''})
   assert '23001' in route('acc2') and '直连' in route('acc6')
   get('/api/account/exit?account=acc6',admin,{'port':None})
   assert '23000' in route('acc6')
   get('/api/me/network',admin,{'proxy':'','bindIp':''})
   assert '23001' in route('acc2') and '直连' in route('acc6')
   assert get('/api/status?account=acc2',admin)['localExit']==dict(label='模拟节点',port=23001)
   assert get('/api/status?account=acc6',admin)['localExit'] is None
   assert get('/api/account/exit?account=acc2',admin,{'port':None})['exit'] is None
   print("PASS per-account exits, permissions, allowlist, inheritance",flush=True)
   assert get('/api/me',admin)['maxAccounts'] is None
   assert get('/api/me',A)['maxAccounts']==12
   path='/api/admin/users/delete'
   get(path,admin,ok=403)
   def drop(idx,count):
    return dict(id=users[idx]['id'],confirm=users[idx]['username'],count=count)
   get(path,A,drop(2,2),403)
   get(path,admin,drop(0,2),400)
   get(path,admin,drop(2,3),400)
   get(path,admin,dict(drop(2,2),confirm='bad'),400)
   (d/'fail-write').touch()
   assert 'test write failure' in get(path,admin,drop(2,2),400)['error']
   assert get('/api/me',B)['ownedCount']==2
   assert json.loads((d/'config.json').read_text())['accounts']==original
   assert len(json.loads((d/'users.json').read_text())['users'])==4
   empty=get('/api/admin/users',admin,dict(username='empty',password=password))['user']
   assert get(path,admin,dict(id=empty['id'],confirm='empty',count=0))['count']==0
   print("PASS failed write rolled back users and ownership, empty user deleted",flush=True)
   get('/api/admin/users/update',admin,dict(id=users[3]['id'],role='admin'))
   get(path,C,drop(1,1),403)
   get('/api/admin/users/password',C,dict(id=users[0]['id'],password='testing1'),400)
   get('/api/admin/users/update',C,dict(id=users[0]['id'],enabled=False),400)
   get('/api/admin/users/update',admin,dict(id=users[0]['id'],role='user'),400)
   print('PASS protected admin, self-delete, wrong confirmation, stale counts, ordinary and secondary admin denies',flush=True)
   assert len(get('/api/signin',A)['rows'])==1
   assert len(get('/api/signin',admin)['rows'])==13
   def act(n,action='run',session=admin,ok=200):
    return get('/api/signin?account=acc'+str(n),session,{'action':action},ok).get('row')
   act(5,'run',A,404)
   act(3,'makeup',A,400)
   assert not act(2,'refresh')['signed'] and not (d/'acc2.post').exists()
   assert act(5)['signed'] and not (d/'acc5.post').exists()
   for n in (6,7,8,10):
    assert not act(n)['signed'] and not (d/f'acc{n}.post').exists()
   assert not act(9)['signed'] and act(9)['signed']
   lines=(d/'acc9.post').read_text().splitlines()
   assert len(lines)==2 and lines[0]==lines[1]
   assert act(4,'on',B)['enabled']
   for i in range(80):
    if (d/'acc4.ok').exists():break
    time.sleep(.1)
   assert (d/'acc4.ok').exists()
   time.sleep(.15)
   assert act(4)['signed'] and len((d/'acc4.post').read_text().splitlines())==1
   assert json.loads((d/'accounts/acc4/state.json').read_text())['activity']['enabled']
   print("PASS scheduler, persistence, missing/closed/already-signed, rate limit, lost reply/idempotency and owner checks",flush=True)
   with gateway() as url, sync_playwright() as w:
    browser=w.chromium.launch(executable_path=os.environ.get('CHROME_BINARY'),headless=True,args=['--disable-background-networking','--no-proxy-server'])
    pg=browser.new_page(ignore_https_errors=True,viewport={'width':1400,'height':900})
    errors=[]
    pg.on("pageerror",lambda ex:errors.append(str(ex)))
    pg.set_default_timeout(11000)
    try:
     def screenshot(name):
      if os.environ.get("QPET_SHOTS"):
       out=Path(os.environ["QPET_SHOTS"]);out.mkdir(exist_ok=True)
       pg.wait_for_timeout(400)
       pg.screenshot(path=str(out/(name+'.png')))
     pg.goto(url)
     pg.wait_for_selector('#authUser')
     assert pg.title()=='天台 · 账号管理'
     assert pg.locator('.welcome .brand').inner_text().strip()=='天台'
     pg.set_viewport_size({'width':390,'height':844})
     assert pg.locator('.mobile-brand').is_visible() and pg.locator('.mobile-brand').inner_text().strip()=='天台'
     pg.set_viewport_size({'width':1400,'height':900})
     screenshot('login')
     pg.fill('#authUser','admin');pg.fill('#authPass',password);pg.click('#authSubmit')
     pg.wait_for_selector('[data-tab=signin]')
     pg.wait_for_selector('[data-manage=acc3]')
     assert pg.locator('aside .brand').inner_text().strip()=='天台'
     cards=pg.locator('.account-card')
     assert cards.count()==12 and cards.nth(1).bounding_box()['x']>cards.first.bounding_box()['x']
     assert pg.locator('[data-raid]').count()==2
     assert '8 个账号 · 2 支队伍' in pg.locator('[data-raid=lukeRaid]').inner_text()
     assert pg.locator('[data-account=acc3] [data-feature]').count()==4
     assert '收获 12' in pg.locator('[data-account=acc2] [data-feature=farm]').inner_text()
     assert '攻打 1' in pg.locator('[data-account=acc2] [data-feature=territory]').inner_text()
     assert '已签到' in pg.locator('[data-account=acc4] [data-feature=signin]').inner_text()
     assert '未查询' in pg.locator('[data-account=acc3] [data-feature=boss]').inner_text()
     assert '已满' in pg.locator('[data-account=acc4] [data-feature=boss]').inner_text()
     assert '贡献 0 / 150' in pg.locator('[data-account=acc5] [data-feature=boss]').inner_text()
     screenshot('overview')
     pg.click('[aria-label="紧凑视图"]')
     pg.reload()
     pg.wait_for_selector('.account-card.compact')
     assert cards.nth(1).bounding_box()['y']>cards.first.bounding_box()['y']
     pg.click('[data-filter="issues"]')
     pg.fill('[aria-label="搜索账号"]','no-matching-account-999')
     pg.click('.game-list .empty button')
     assert cards.count()==12 and pg.locator('[data-filter="all"]').get_attribute('aria-pressed')=='true'
     pg.click('[aria-label="卡片视图"]')
     pg.click('.pager .btn-next')
     pg.wait_for_selector('[data-account=acc14]')
     assert cards.count()==1
     pg.click('.pager .btn-prev')
     pg.click('[data-account=acc3] [data-feature=boss]')
     pg.wait_for_selector('#bossRows [data-id=acc3]')
     assert pg.locator('#bossRows tr').count()==1
     pg.click('[data-tab=overview]')
     pg.wait_for_selector('[data-account=acc3]')
     for theme in ('garden','night','workbench','pixel','classic'):
      pg.click('.theme-trigger')
      pg.click('[data-choice='+theme+']')
      pg.wait_for_function("key=>(document.documentElement.dataset.theme||'classic')===key",arg=theme)
      assert get('/api/me',admin)['theme']==theme
      pg.wait_for_selector('.theme-choices',state='hidden')
      if theme=='night':
       pg.reload()
       pg.wait_for_selector('html.dark .ring')
      if theme=='workbench':
       pg.locator('.state-tabs button').nth(1).click()
       assert pg.locator('.account-card .status:not(.ready)').count()==0
       pg.get_by_text('重置',exact=True).click()
      if theme in ('workbench','pixel'):
       for width in (1360,1440,1831,1920):
        pg.set_viewport_size({'width':width,'height':900})
        assert pg.locator('nav').evaluate("n=>n.scrollWidth<=n.clientWidth+1 && n.getBoundingClientRect().right<document.querySelector('.sync').getBoundingClientRect().left"),(theme,width)
       pg.set_viewport_size({'width':1400,'height':900})
      screenshot('theme-'+theme)
      pg.set_viewport_size({'width':390,'height':844})
      assert pg.evaluate("document.documentElement.scrollWidth<=innerWidth"),theme
      screenshot('phone-'+theme)
      pg.set_viewport_size({'width':1400,'height':900})
     print('PASS theme selection, user isolation, reload, mobile layouts and default reset',flush=True)
     pg.click('[data-tab=boss]')
     pg.wait_for_selector('#bossRows tr')
     assert pg.locator('#bossRows tr').count()==13
     assert not pg.locator('#bossRows .el-switch.is-checked').count()
     assert not pg.locator('#bossRows .el-checkbox.is-checked').count()
     pg.locator('#bossRows .el-checkbox').first.click()
     pg.locator('.el-message-box:visible .el-button--primary').click()
     pg.wait_for_selector('#bossRows .el-checkbox.is-checked')
     assert get('/api/gang-boss',admin)['rows'][0]['useBooks']
     pg.reload()
     pg.wait_for_selector('#bossRows .el-checkbox.is-checked')
     pg.locator('#bossRows .el-checkbox').first.click()
     pg.wait_for_selector('#bossRows .el-checkbox.is-checked',state='hidden')
     screenshot('gang-boss')
     pg.click('[data-tab=dungeon]')
     pg.wait_for_selector('#addDungeon')
     def check_free_room():
      panel=pg.locator('.free-room')
      panel.get_by_text('创建组队房间',exact=True).click()
      panel.locator('input[maxlength="20"]').first.fill('周末组队')
      password=panel.locator('input[type=password]')
      assert password.input_value()
      password.fill('test-room')
      assert panel.get_by_role('button',name='建房并等待').is_disabled()
      panel.get_by_text('收起',exact=True).click()
     check_free_room()
     pg.get_by_text('自动分组',exact=True).click()
     pg.locator('.dungeon .resources').filter(has_text='体力 35 / 300 · 深渊票 29').first.wait_for()
     assert '可打 2 次' in pg.locator('.dungeon .quotas').first.inner_text()
     pg.locator('.dungeon .person').filter(has_text='acc3').locator('.premium').wait_for()
     for account in ['acc2','acc4','acc3']:
      pg.locator('.dungeon .person .el-checkbox').filter(has_text=account).click()
     pg.get_by_text('已选会员 1 人 · 可生成 1 队 · 剩余 0 人',exact=True).wait_for()
     pg.get_by_text('生成队伍（3）',exact=True).click()
     pg.wait_for_selector('.dungeon .team')
     assert '3 / 4' in pg.locator('.dungeon .team').inner_text()
     assert '剩余需 70 体力 · 缺 35' in pg.locator('.dungeon .budget').inner_text()
     pg.locator('.dungeon .potion').click()
     pg.get_by_label('游戏房间名',exact=True).fill('测试小分队')
     pg.locator('.dungeon .pair .el-select').last.click()
     pg.locator('.el-select-dropdown__item:visible').filter(has_text='勇者').first.click()
     with pg.expect_response(lambda r:'/api/dungeon' in r.url and r.request.method=='POST') as raid:
      pg.click('#saveDungeon')
     assert raid.value.ok and raid.value.json()['teams'][0]['difficulty']=='brave'
     assert raid.value.json()['teams'][0]['members']==['game:acc3','game:acc2','game:acc4']
     assert raid.value.json()['teams'][0]['autoPotion'] and raid.value.json()['teams'][0]['type']=='sequence'
     pg.reload()
     pg.wait_for_selector('.dungeon .team')
     assert '勇者' in pg.locator('.dungeon .team').inner_text()
     assert pg.get_by_label('游戏房间名',exact=True).input_value()=='测试小分队'
     assert get('/api/dungeon',A)['teams']==[]
     pg.set_viewport_size({'width':390,'height':844})
     assert pg.evaluate("document.documentElement.scrollWidth<=innerWidth"),'dungeon'
     screenshot('dungeon')
     # Drive the browser against a simulated game room, never a real lobby.
     room_view=get('/api/dungeon',admin)
     calls=[]
     def fake_room(route):
      if route.request.method=='POST':
       body=route.request.post_data_json
       calls.append(body)
       if body['action']=='open-room':
        room_view.update(active=True,party=dict(id='party1',name=body['roomName'],capacity=4,roomId='one',
         phase='waiting',revision='snapshot1',difficulty='normal',players=[
          dict(id='1',name='房主账号',managed=True,ready=True,host=True),
          dict(id='2',name='官网队友',managed=False,ready=False,host=False)]))
       elif body['action']=='begin-room':
        room_view['party']['phase']='running'
      route.fulfill(json=room_view)
     pg.route('**/api/dungeon',fake_room)
     panel=pg.locator('.free-room')
     panel.get_by_text('创建组队房间',exact=True).click()
     panel.locator('input[maxlength="20"]').first.fill('周末组队')
     panel.locator('input[type=password]').fill('test-room')
     panel.locator('.el-select').first.click()
     pg.locator('.el-select-dropdown__item:visible:not(.is-disabled)').first.click()
     pg.keyboard.press('Escape')
     panel.get_by_text('建房并等待',exact=True).click()
     panel.get_by_text('官网队友',exact=True).wait_for()
     panel.get_by_text('复制房名和密码',exact=True).wait_for()
     assert len(calls)==1 and calls[0]['password']=='test-room' and len(calls[0]['ids'])==1
     assert panel.get_by_role('button',name='开始攻打').is_disabled()
     assert pg.evaluate("document.documentElement.scrollWidth<=innerWidth"),'mobile waiting room'
     room_view['party']['players'][1]['ready']=True
     room_view['party']['revision']='snapshot2'
     panel.get_by_text('开始攻打',exact=True).click()
     pg.locator('.el-message-box').get_by_role('button',name='确认',exact=True).click()
     panel.get_by_text('自动挑战中',exact=True).wait_for()
     assert calls[-1]['rosterVersion']=='snapshot2' and 'password' not in calls[-1]
     pg.unroute('**/api/dungeon',fake_room)
     print('PASS mobile mixed room, guest readiness, manual start with refreshed roster',flush=True)
     pg.set_viewport_size({'width':1400,'height':900})
     print('PASS dungeon auto-group, three players, difficulty, persistence, isolation and mobile',flush=True)
     for page,endpoint in [('furnace','furnace'),('lukeRaid','luke-raid')]:
      pg.click('[data-tab='+page+']')
      if page=='furnace':
       check_free_room()
      else:
       assert pg.get_by_role('tab',name='自由组队').get_attribute('aria-selected')=='true'
       assert pg.locator('.lr-room input[type=password]').input_value()
       assert pg.get_by_role('button',name='建房并等待').is_disabled()
       pg.locator('.lr-reward .el-switch').click()
      pg.get_by_role('button',name='选择已登录账号').click()
      pg.locator('.picker .el-checkbox').filter(has_text='acc3').click()
      pg.locator('.picker .el-checkbox').filter(has_text='acc4').click()
      if page=='furnace':
       pg.locator('.picker .el-checkbox').filter(has_text='acc2').click()
      link_count=3 if page=='furnace' else 2
      with pg.expect_response(lambda r:'/api/'+endpoint in r.url and r.request.method=='POST' and r.request.post_data_json['action']=='link') as linked:
       pg.get_by_role('button',name=f'加入名单（{link_count}）').click()
      assert linked.value.ok
      roster_view=linked.value.json()
      if page=='lukeRaid':
       assert len(roster_view['members'])==8 and not any(m['linked'] for m in roster_view['members'])
       roster_view=roster_view['free']
      assert sum(m['linked'] for m in roster_view['members'])==link_count
      pg.locator('.picker').wait_for(state='hidden')
      pg.get_by_text('天台账号',exact=False).first.wait_for()
      isolated=get('/api/'+endpoint,A)
      assert isolated['members']==[]
      if page=='lukeRaid':assert not isolated['free']['members']
      if page=='furnace':
       panel=pg.locator('.furnace')
       panel.get_by_role('button',name='队伍管理').click()
       panel.locator('.bar .el-select').first.click()
       pg.locator('.el-select-dropdown__item:visible').filter(has_text='acc2').click()
       panel.get_by_role('button',name='按录入顺序分组').click()
       panel.get_by_text('固定打手（待保存）',exact=True).wait_for()
       assert '模拟账号2' in panel.locator('.metrics').inner_text()
       panel.locator('[title="交换队长和队员"]').click()
       with pg.expect_response(lambda r:'/api/furnace' in r.url and r.request.method=='POST' and r.request.post_data_json['action']=='save') as saved:
        panel.get_by_role('button',name='保存队伍').click()
       assert saved.value.ok
       ids={m['username']:m['id'] for m in roster_view['members'] if m['linked']}
       assert saved.value.json()['fighter']==ids['acc2']
       assert saved.value.json()['teams'][0]['members']==[ids['acc4'],ids['acc3']]
       pg.reload()
       panel.locator('.metrics').get_by_text('模拟账号2',exact=True).wait_for()
       panel.get_by_role('button',name='自动攻坚').click()
       panel.get_by_text('队长（竞拍） 模拟账号4 · 队员 模拟账号3 · 打手 模拟账号2',exact=True).wait_for()
       print('PASS furnace fighter and bidding captain order persisted after reload',flush=True)
     print('PASS logged-in multi-select in furnace and light/dark, isolated roster',flush=True)
     pg.get_by_role('tab',name='固定队伍').click()
     assert pg.locator('.lr-reward input').is_checked()
     assert pg.locator('.lr-player').count()==0
     pg.get_by_role('tab',name='自由组队').click()
     assert not pg.locator('.lr-reward input').is_checked()
     assert pg.locator('.lr-player').count()==2
     pg.get_by_role('tab',name='固定队伍').click()
     modes=pg.locator('.lr-difficulty')
     pg.get_by_role('button',name='创建困难房间并攻坚').wait_for()
     modes.get_by_text('简单',exact=True).click()
     pg.get_by_role('button',name='创建简单房间并攻坚').wait_for()
     with pg.expect_response(lambda r:'/api/luke-raid' in r.url and r.request.method=='POST'):
      pg.locator('.lr-head button').first.click()
     assert modes.locator('input[value=easy]').is_checked()
     modes.get_by_text('困难',exact=True).click()
     pg.get_by_role('button',name='创建困难房间并攻坚').wait_for()
     print('PASS Luke hard default, easy selection, refresh and switching back',flush=True)
     pg.click('[data-tab=overview]')
     pg.wait_for_selector('[data-manage=acc3]')
     pg.set_viewport_size({'width':390,'height':844})
     screenshot('phone')
     assert pg.evaluate("document.documentElement.scrollWidth<=innerWidth")
     pg.set_viewport_size({'width':1400,'height':900})
     pg.get_by_placeholder('搜索备注、账号或所属用户').fill('acc14')
     assert cards.count()==1
     pg.get_by_placeholder('搜索备注、账号或所属用户').fill('')
     pg.click('[data-tab=signin]')
     pg.wait_for_selector('#signRows [data-sign=run]')
     assert pg.locator('#signRows tr').count()==13
     pg.locator('.scope .el-select').click()
     pg.locator('.el-select-dropdown__item:visible').filter(has_text='acc3').first.click()
     pg.wait_for_selector('[data-sign=run][data-id=acc3]')
     assert pg.locator('#signRows tr').count()==1
     pg.click('[data-sign=run][data-id=acc3]')
     pg.wait_for_function("document.querySelector('#signRows').textContent.includes('4 / 14 天')")
     pg.click('[data-tab=farm]')
     pg.wait_for_selector('#farmSave')
     screenshot('farm')
     with pg.expect_response(lambda r:'/api/farm/control?account=acc3' in r.url) as save:
      pg.click('#farmSave')
     assert save.value.ok
     pg.click('#farmToggleBtn')
     pg.wait_for_selector('#farmToggleBtn:has-text("开启农场")')
     pg.click('[data-tab=territory]')
     pg.locator('.records .el-switch').click()
     settings=pg.locator('[aria-label="自身战斗配置"]')
     minutes=settings.get_by_role('spinbutton',name='刷新间隔（分钟）')
     settings.wait_for()
     assert minutes.is_disabled() and minutes.input_value()=='600'
     assert settings.get_by_role('button',name='立即刷新自身配置').is_disabled()
     settings.locator('input[type=checkbox]:enabled').wait_for(state='attached')
     settings.locator('.el-checkbox').click()
     minutes.fill('0')
     assert settings.get_by_role('button',name='保存间隔').is_disabled()
     minutes.fill('12')
     minutes.blur()
     settings.get_by_text('保存间隔').click()
     settings.get_by_text('保存间隔').wait_for(state='hidden')
     assert get('/api/duel/control?account=acc3',admin)['duel']['refreshMinutes']==12
     pg.reload()
     settings.wait_for()
     assert minutes.is_enabled() and minutes.input_value()=='12'
     settings.locator('.el-checkbox').click()
     settings.get_by_text('保存间隔').click()
     settings.get_by_text('保存间隔').wait_for(state='hidden')
     assert minutes.is_disabled() and minutes.input_value()=='600'
     pg.locator('.records .el-switch').click()
     settings.wait_for(state='hidden')
     with pg.expect_response(lambda r:'/api/territory/control?account=acc3' in r.url) as terr:
      pg.click('#terrSave')
     assert terr.value.ok
     pg.click('[data-tab=notify]')
     pg.wait_for_selector('#notifySave')
     pg.click('[data-tab=network]')
     pg.locator('.el-select').filter(has=pg.locator('#gameExit')).click()
     pg.locator('.el-select-dropdown__item:visible').filter(has_text='模拟节点').first.click()
     with pg.expect_response(lambda r:'/api/account/exit?' in r.url) as saved:
      pg.click('#saveGameExit')
     assert saved.value.ok
     pg.wait_for_selector('label b:text("模拟节点")')
     screenshot('account-network')
     with pg.expect_response(lambda r:'/api/admin/users/network' in r.url) as net:
      pg.get_by_text('保存用户默认出口',exact=True).click()
      pg.locator('.el-message-box:visible .el-button--primary').click()
     assert net.value.ok
     assert get('/api/status?account=acc3',A)['localExit']['port']==23001
     assert json.loads((d/'accounts/acc3/config.json').read_text())['localExit']['port']==23001
     get('/api/account/exit?account=acc3',A,{'port':None})
     pg.click('[data-tab=logs]')
     with pg.expect_download() as result:pg.get_by_text('导出',exact=True).click()
     assert result.value.suggested_filename.endswith('.txt')
     pg.click('#adminBtn')
     pg.wait_for_selector('[data-act=delete]')
     assert pg.locator('[data-act=delete]').count()==3
     assert pg.locator('[data-act=toggle]').count()==3
     assert pg.locator('[data-act=quota]').count()==2
     assert '2 / 不限' in pg.inner_text('#usersBody')
     screenshot('users')
     pg.get_by_text('创建用户',exact=True).first.click()
     pg.locator('.el-dialog .el-select').first.click()
     pg.locator('.el-select-dropdown__item:visible').filter(has_text='管理员').first.click()
     assert pg.is_visible('#unlimited') and not pg.is_visible('#newUserQuota')
     pg.locator('.el-dialog .el-select').first.click()
     pg.locator('.el-select-dropdown__item:visible').filter(has_text='普通用户').first.click()
     assert not pg.is_visible('#unlimited') and pg.is_visible('#newUserQuota')
     pg.locator('.el-dialog:visible .actions button').first.click()
     pg.click('[data-act=delete][data-id="'+users[2]['id']+'"]')
     pg.locator('.el-message-box:visible .el-button--primary').click()
     confirm=pg.locator('.el-message-box').filter(has_text='输入用户名 testB')
     confirm.locator('input:visible').fill('testB')
     confirm.locator('.el-button--primary').click()
     pg.wait_for_function("document.querySelector('#usersBody').rows.length===3")
     assert not errors,errors
     print("PASS Chrome all and single sign-in, progress, admin delete confirmation, row count",flush=True)
    finally:
     if sys.exc_info()[0]:screenshot("error")
     if errors:print(errors)
     browser.close()
   get('/api/me',B,ok=401)
   assert len(get('/api/accounts',admin)['accounts'])==13
   assert [u['accountCount'] for u in get('/api/admin/users',admin)['users']]==[4,1,8]
   assert json.loads((d/'config.json').read_text())['accounts']==[dict(a,owner=users[0]['id']) if a['owner']==users[2]['id'] else a for a in accts]
   assert not act(4,'off')['enabled']
   assert len(json.loads((d/'users.json').read_text())['users'])==3
   assert get(path,admin,drop(3,8))['count']==8
   get('/api/me',C,ok=401)
   assert get('/api/me',admin)['ownedCount']==12
   get('/api/admin/users/update',admin,dict(id=users[1]['id'],maxAccounts=1))
   assert '最多添加' in get('/api/accounts/add',A,dict(username='duplicate',password='x',role='admin'),400)['error']
   assert '已添加过' in get('/api/accounts/add',admin,dict(username='acc2',password='x'),400)['error']
   print("PASS transferred game accounts retained, session invalidation, persisted users, active admin removal",flush=True)
  finally:
   proc.terminate();proc.wait(timeout=8)
