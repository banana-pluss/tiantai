"""Build the portable Windows app from a clean local checkout. Requires Python, npm and .NET Framework 4.8."""
from pathlib import Path
import zipfile, subprocess, hashlib, os, shutil, json, sys
root = Path(__file__).resolve().parent
repo = root.parent
out = root / 'dist'
out.mkdir(exist_ok=True)
def git(*args):
    return subprocess.check_output(['git', *args], cwd=repo).decode('utf-8').strip()
if git('status','--porcelain'):
    sys.exit('Build from a clean checkout.')
revision = git('rev-parse','HEAD')
node = Path(shutil.which('node.exe'))
version = subprocess.check_output([node,'-v']).decode().strip()
if version != 'v24.22.1':
    sys.exit('Update NODE-LICENSE.txt and pinned Node version before changing the runtime.')
if '--web-built' not in sys.argv:
    subprocess.run([shutil.which('npm.cmd'), 'ci', '--ignore-scripts','--no-audit','--no-fund'], cwd=repo/'frontend', check=True)
    subprocess.run([shutil.which('npm.cmd'), 'run','build'],cwd=repo/'frontend', check=True)
csc = Path(os.environ['WINDIR'])/'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
subprocess.run([str(csc),'/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001',
    '/r:System.Windows.Forms.dll','/out:Apply.exe','Apply.cs'],cwd=root,check=True)
archive = root/'payload.zip'
with zipfile.ZipFile(archive,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=7) as packed:
    manifest = []
    def put(name,src):
        data = src.read_bytes()
        packed.writestr(name, data)
        manifest.append(hashlib.sha256(data).hexdigest()+' '+name)
    put('node.exe',node)
    put('Apply.exe',root/'Apply.exe')
    put('NODE-LICENSE.txt',root/'NODE-LICENSE.txt')
    put('THIRD-PARTY.txt',repo/'frontend/THIRD-PARTY.txt')
    put('config.example.json',repo/'backend/config.example.json')
    put('package.json',repo/'backend/package.json')
    put('local.mjs',root/'local.mjs')
    for file in git('ls-files','backend/src').splitlines():
        if file.endswith('.js'): put(file[8:],repo/file)
    for file in ('index.html','app.js','style.css'):
        put('web/'+file,repo/'frontend/dist'/file)
    packed.writestr('manifest.txt','\n'.join(manifest))
build = revision[:7]+'-'+hashlib.sha256(archive.read_bytes()).hexdigest()[:12]
(root/'Build.cs').write_text('internal static class Build { public const string Id="'+build+'"; public const string Revision="'+revision[:7]+'"; }\n')
target = out/'天台.exe'
subprocess.run([str(csc),'/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001',
    '/r:System.Runtime.Serialization.dll','/r:System.IO.Compression.dll','/r:System.Drawing.dll','/r:System.Windows.Forms.dll',
    '/win32icon:app.ico','/resource:payload.zip,tiantai.zip','/out:'+str(target),'Launcher.cs','DataDirectory.cs','Update.cs','Build.cs'],cwd=root,check=True)
print('Built',target,build,target.stat().st_size,hashlib.sha256(target.read_bytes()).hexdigest())
