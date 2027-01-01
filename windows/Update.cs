using System;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Diagnostics;
using System.Threading.Tasks;
using System.Windows.Forms;

internal static partial class Launcher {
    static Version offered;
    static Task<string[]> preparing;
    static string[] staged;

    static void FetchAsset(Version version,string name,Stream output,long maxBytes) {
        Uri url=new Uri(Releases+"/download/windows-v"+version+"/"+name);
        for(int i=0;i<4;i++) {
            if(url.Scheme!="https" || !url.IsDefaultPort || url.UserInfo.Length>0 ||
                (url.Host!="github.com" && url.Host!="release-assets.githubusercontent.com" && url.Host!="objects.githubusercontent.com"))
                throw new InvalidDataException("发布资源地址异常");
            var req=(HttpWebRequest)WebRequest.Create(url);
            req.UserAgent="Tiantai-Windows/"+Current;
            req.AllowAutoRedirect=false;
            req.Timeout=req.ReadWriteTimeout=45000;
            using(var res=(HttpWebResponse)req.GetResponse()) {
                if((int)res.StatusCode>=300 && (int)res.StatusCode<400 && res.Headers["Location"]!=null) {
                    url=new Uri(url,res.Headers["Location"]);
                    continue;
                }
                if(res.StatusCode!=HttpStatusCode.OK || res.ContentLength>maxBytes) throw new InvalidDataException("发布资源无效");
                using(var stream=res.GetResponseStream()) {
                    var buffer=new byte[65536];
                    int count;
                    while((count=stream.Read(buffer,0,buffer.Length))>0) {
                        if(output.Length+count>maxBytes) throw new InvalidDataException("发布资源过大");
                        output.Write(buffer,0,count);
                    }
                }
                return;
            }
        }
        throw new InvalidDataException("发布资源重定向次数过多");
    }

    static string Checksum(string manifest,string name) {
        foreach(string line in manifest.Split('\n')) {
            var parts=line.Trim().Split(new[]{' ','\t'},StringSplitOptions.RemoveEmptyEntries);
            if(parts.Length==2 && parts[1]==name && parts[0].Length==64 &&
                System.Text.RegularExpressions.Regex.IsMatch(parts[0],"^[a-fA-F0-9]+$")) return parts[0].ToLowerInvariant();
        }
        throw new InvalidDataException("未找到对应文件的校验值");
    }
    static string[] Prepare(Version version) {
        if(version<=Current) throw new InvalidOperationException();
        string name="Tiantai-"+version+"-windows-x64.exe", expected;
        using(var manifest=new MemoryStream()) {
            FetchAsset(version,"SHA256SUMS.txt",manifest,65536);
            expected=Checksum(Utf8.GetString(manifest.ToArray()),name);
        }
        string stage=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,".tiantai-"+Guid.NewGuid().ToString("N")+".tmp");
        using(var file=new FileStream(stage,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None)) {
            try {
                FetchAsset(version,name,file,160L*1024*1024);
                file.Position=0;
                if(Hash(file)!=expected) throw new InvalidDataException("下载文件校验失败");
            } catch { file.Close();File.Delete(stage);throw; }
        }
        try {
            var info=FileVersionInfo.GetVersionInfo(stage);
            if(info.ProductName!="天台本地版" || new Version(info.FileMajorPart,info.FileMinorPart,info.FileBuildPart)!=version)
                throw new InvalidDataException("版本标识不匹配");
            return new[]{stage,expected};
        } catch { File.Delete(stage);throw; }
    }
    static void BeginUpdate(ToolStripItem check,ToolStripItem download) {
        if(preparing!=null || checking!=null || offered==null || offered<=Current) return;
        if(MessageBox.Show("更新到 v"+offered+"？请先结束正在进行的战斗。\n下载并校验成功后将停止任务，备份数据和旧程序，再替换程序并重新启动。\n数据备份含登录信息，请妥善保管。\n"+DataBackupDir,
            Title,MessageBoxButtons.YesNo,MessageBoxIcon.Question)!=DialogResult.Yes) return;
        check.Enabled=download.Enabled=false;
        download.Text="正在下载并校验…";
        preparing=Task.Run(new Func<string[]>(()=>Prepare(offered)));
    }
    static void PollUpdate(ToolStripItem check,ToolStripItem download) {
        if(preparing==null || !preparing.IsCompleted) return;
        var task=preparing;
        preparing=null;
        try { staged=task.GetAwaiter().GetResult(); }
        catch(Exception e) {
            Log("Update download failed: "+e.GetType().Name);
            check.Enabled=download.Enabled=true;
            download.Text="重试更新 v"+offered;
            MessageBox.Show("下载或校验失败，当前版本继续运行。可在托盘菜单打开 GitHub 发布页。",Title);
            return;
        }
        Application.Exit();
    }
    static void AddFolder(ZipArchive archive,string dir,string prefix) {
        if((File.GetAttributes(dir)&FileAttributes.ReparsePoint)!=0) throw new IOException("数据目录含链接，无法安全自动备份");
        foreach(var path in Directory.EnumerateFileSystemEntries(dir)) {
            var attrs=File.GetAttributes(path);
            if((attrs&FileAttributes.ReparsePoint)!=0) throw new IOException("数据目录含链接，无法安全自动备份");
            var name=Path.GetFileName(path);
            if((attrs&FileAttributes.Directory)!=0) AddFolder(archive,path,prefix+name+"/");
            else if(prefix!="qpet-api-bot-data/" || name!="tiantai.lock") {
                using(var input=File.OpenRead(path))
                using(var output=archive.CreateEntry(prefix+name,CompressionLevel.Fastest).Open()) input.CopyTo(output);
            }
        }
    }
    static void Backup(string source,string target) {
        using(var file=new FileStream(target,FileMode.CreateNew,FileAccess.Write,FileShare.None))
        using(var zip=new ZipArchive(file,ZipArchiveMode.Create)) AddFolder(zip,source,"qpet-api-bot-data/");
        using(var file=File.OpenRead(target))
        using(var zip=new ZipArchive(file,ZipArchiveMode.Read)) {
            if(zip.GetEntry("qpet-api-bot-data/config.json")==null) throw new InvalidDataException("数据备份不完整");
            foreach(var item in zip.Entries) using(var input=item.Open()) input.CopyTo(Stream.Null);
        }
    }
    static string DataBackupDir { get { return Path.Combine(Path.GetDirectoryName(Data),"tiantai-backups"); } }
    static void Install() {
        string backupDir=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"tiantai-backups");
        Directory.CreateDirectory(backupDir);
        if((File.GetAttributes(backupDir)&FileAttributes.ReparsePoint)!=0) throw new IOException("备份目录不能是链接");
        Directory.CreateDirectory(DataBackupDir);
        if((File.GetAttributes(DataBackupDir)&FileAttributes.ReparsePoint)!=0) throw new IOException("数据备份目录不能是链接");
        string name="v"+Current+"-"+DateTime.Now.ToString("yyyyMMdd-HHmmss-fff");
        string prefix=Path.Combine(backupDir,name);
        Backup(Data,Path.Combine(DataBackupDir,name+".zip"));
        var info=new ProcessStartInfo(Path.Combine(Runtime,"Apply.exe")) {UseShellExecute=false,CreateNoWindow=true};
        info.Arguments=Process.GetCurrentProcess().Id+" \""+Application.ExecutablePath+"\" \""+staged[0]+"\" "+staged[1]+" \""+prefix+".exe.bak\"";
        using(var child=Process.Start(info)) {}
    }
}
