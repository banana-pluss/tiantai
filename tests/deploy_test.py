"""Simulated systemd and Linux ownership. Real deployment files in an isolated directory."""
from pathlib import Path
from unittest.mock import patch
import os,runpy,tempfile,shutil
base=Path(__file__).resolve().parents[1]
m=runpy.run_path(str(base/'deploy.py'))['migrate'].__globals__
with tempfile.TemporaryDirectory() as tmp:
    t=Path(tmp).resolve()
    root=t/'input'
    app=t/'opt'
    unit=t/'system'
    app.mkdir()
    unit.mkdir()
    for part in ('frontend','backend','deploy'):
        shutil.copytree(base/part,root/part,ignore=shutil.ignore_patterns('node_modules'))
    for item in ('node','caddy','bundle','src'):
        (app/item).mkdir()
    (app/'src/index.js').write_text('server-side custom change')
    (app/'bundle/accts').write_text('synthetic')
    ip='192.0.2.1'
    old=(base/'deploy/Caddyfile.in').read_text('utf8').replace('__IP__',ip).replace('__ROUTES__','\treverse_proxy 127.0.0.1:18082 {\n\t\theader_up -Authorization\n\t\theader_up -Proxy-Authorization\n\t}')
    (app/'Caddyfile').write_text(old)
    live,pre,web=m['LIVE'],m['PRE'],m['WEB']
    for name in (live,pre,web):
        (unit/name).write_text(str(app/'bundle'))
    state={live:'active',pre:'inactive',web:'active'}
    calls=[]
    def ctl(op,name=None):
        calls.append((op,name))
        if op=='stop':state[name]='inactive'
        if op in ('restart','start'):state[name]='active'
    def check_service(name,split=True):
        assert state[name]=='active'
        assert split==bool(m['current_release']())
        for u in (live,pre):
            assert m['drop_path'](u).exists()==split
    fail=False
    def check_web(cf,target,wait=15):
        assert cf==(app/'Caddyfile').read_text()
        if fail and target:raise m['Problem']("induced fault")
    def snapshot(folder):
        assert state[live]=='inactive'
        assert (folder/'Caddyfile').read_text()==old
    def safe(path):
        assert path.exists() and path.resolve()==path and t in path.parents
    m.update(APP=app,UNIT=unit,ROOT=root,run=lambda *a,**kw:'',ctl=ctl,safe=safe,
             prop=lambda u,k: state[u],backend_ok=check_service,web_ok=check_web,snapshot=snapshot)
    # Windows directory links cannot replace one another with os.replace.
    original=m['link']
    def link(app,target):
        p=app/'split'
        if os.name=='nt' and p.is_symlink():p.unlink()
        original(app,target)
    m['link']=link
    apply=m['migrate']
    fail=True
    try:apply('install')
    except m['Problem'] as e:assert str(e)=='induced fault'
    else:raise AssertionError('failure expected')
    assert not m['current_release']() and (app/'Caddyfile').read_text()==old
    assert state[live]=='active'
    fail=False
    apply('panel')
    apply('status')
    a=m['current_release']()
    assert (a/'frontend/index.html').is_file()
    assert (a/'backend/src/index.js').is_file()
    apply('install')
    apply('rollback')
    assert not (app/'split').exists()
    assert (app/'Caddyfile').read_text()==old
    state.update({pre:'active',live:'inactive'})
    apply('install')
    a=m['current_release']()
    calls.clear()
    (root/'frontend/dist/app.js').write_text('new frontend')
    (root/'backend/src/index.js').write_text('new backend')
    apply('panel')
    b=m['current_release']()
    assert not calls and b!=a
    assert (b/'backend/src/index.js').read_bytes()==(a/'backend/src/index.js').read_bytes()
    assert (b/'frontend/app.js').read_text()=='new frontend'
    apply('rollback')
    assert m['current_release']()==a and not calls
    apply('backend')
    c=m['current_release']()
    assert (c/'backend/src/index.js').read_text()=='new backend'
    assert (c/'frontend/app.js').read_bytes()==(a/'frontend/app.js').read_bytes()
    assert calls==[('stop',pre),('start',pre)]
    assert (app/'bundle/accts').read_text()=='synthetic'
    assert (app/'src/index.js').read_text()=='server-side custom change'
    assert state=={live:'inactive',pre:'active',web:'active'}
    print("PASS upgrade, failed switch, rollback, replay, independent releases and preserved data")
