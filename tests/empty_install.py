"""Start from an empty data directory. Fake game sign-in and scheduler, real panel API."""
import json,os,sys,subprocess,tempfile,shutil,socket,secrets,time,http.client
from pathlib import Path
root=Path(__file__).resolve().parents[1]
node=os.environ.get("NODE_BINARY","node")
with tempfile.TemporaryDirectory() as temp:
    cwd=Path(temp)
    shutil.copytree(root/'backend',cwd,dirs_exist_ok=True)
    password=secrets.token_urlsafe()
    subprocess.run([node,"init-admin.mjs","users.json"],input=password.encode(),cwd=cwd,check=True)
    (cwd/"offline.mjs").write_text('import {Socket} from "node:net"; Socket.prototype.connect=()=>{throw Error("offline")};')
    (cwd/"src/account-login.js").rename(cwd/"src/account-login-original.js")
    (cwd/"src/account-login.js").write_text('''
import {generateKeyPairSync} from "node:crypto";
export {checkGameAccount,loginRole} from "./account-login-original.js";
const privateKeyJwk=generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey.export({format:"jwk"});
export async function loginAndBind(base,username){
  const gameUserId=username==="mock0"?11:username==="mock2"?12:undefined;
  const renewal=["mock1","mock2","mock3"].includes(username)?{password:"offline",expiresAt:"2020-01-01"}:{};
  return {username,gameUserId,token:"offline",privateKeyJwk,...renewal};
}
export function passwordLogin(base,username){
  if(username==="mock3")throw Error("offline");
  return {user:{id:username==="mock1"?11:99}};
}
export function registerSigningKey(){throw Error("offline");}
''')
    (cwd/"src/scheduler.js").write_text("export class Scheduler{add(){} async start(){} stop(){} getStatus(){return []}}")
    with socket.socket() as s:
        s.bind(("127.0.0.1",0))
        port=s.getsockname()[1]
    cfg=json.loads((cwd/'config.example.json').read_bytes())
    cfg['dashboard']['port']=port
    (cwd/'config.json').write_text(json.dumps(cfg))
    def req(path,body=None):
        global cookie
        c=http.client.HTTPConnection('127.0.0.1',port,timeout=5)
        c.request('POST' if body else 'GET',path,None if not body else json.dumps(body),{'Cookie':cookie,'Content-Type':'application/json'})
        r=c.getresponse()
        value=json.loads(r.read())
        assert r.status==200,(path,r.status,value.get('error'))
        if path=='/api/login':
            cookie=r.getheader('Set-Cookie').split(';')[0]
        c.close()
        return value
    for count in [0,21]:
        cookie=''
        proc=subprocess.Popen([node,'--import','./offline.mjs','src/index.js','--config','config.json'],cwd=cwd,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        try:
            for _ in range(100):
                if proc.poll()!=None:raise RuntimeError(proc.stderr.read().decode()[:600])
                try:
                    if req('/api/health')['pid']==proc.pid:break
                except OSError:time.sleep(.1)
            req('/api/login',dict(username='admin',password=password))
            assert req('/api/me')['managesAll']
            assert len(req('/api/accounts')['accounts'])==count
            if count==0:
                for n in range(21):
                    req('/api/accounts/add',dict(username='mock'+str(n),password='offline'))
                req('/api/tower?account=acc1',dict(action='configure',enabled=False,time='07:35'))
                req('/api/signin?account=acc1',dict(action='tournamentOn'))
            assert len(req('/api/accounts')['accounts'])==21
            signins=req('/api/signin')['rows']
            assert [s['id'] for s in signins if s['tournaments']['enabled']]==['acc1']
            assert all(not s['enabled'] and len(s['tournaments']['items'])==4 for s in signins)
            towers={row['id']:row for row in req('/api/tower')['rows']}
            assert len(towers)==21 and not any(row['enabled'] for row in towers.values())
            assert all('floor' not in row and not row['managed'] and not row['autoToken'] for row in towers.values())
            assert towers['acc1']['time']=='07:35'
            assert towers['acc2']['time']=='08:00'
            if count:
                # The old token must never override a duplicate or changed role on renewal.
                assert towers['acc1']['ready']
                assert not towers['acc2']['ready'], 'duplicate login was allowed to start'
                assert not towers['acc3']['ready'], 'mismatched role was allowed to start'
                assert towers['acc4']['ready'], 'ordinary network failure lost the original session'
        finally:
            proc.terminate()
            proc.wait(10)
    print("PASS empty accounts, admin setup, 21 mock accounts, restart and tower/tournament settings persistence")
