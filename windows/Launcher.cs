using System;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Net;
using System.Net.Sockets;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Diagnostics;
using System.Drawing;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("天台")]
[assembly: AssemblyProduct("天台本地版")]
[assembly: AssemblyDescription("天台 · 本地账号管理和任务面板")]
[assembly: AssemblyVersion("1.0.23.0")]

internal static partial class Launcher {
    const string Title = "天台本地版";
    static readonly string Home = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Data = Path.Combine(Home, FolderName);
    static readonly string Config = Path.Combine(Data, "config.json");
    static readonly string Runtime = Path.Combine(Home, "tiantai-runtime");
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
    static readonly object Gate = new object();
    static readonly ManualResetEvent Ready = new ManualResetEvent(false);
    static Process server;
    static NotifyIcon tray;
    static string address;
    static bool quiet;
    static string Hash(Stream input) {
        using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }
    static void Log(string message) {
        try {
            lock (Gate) File.AppendAllText(Path.Combine(Data, "launcher.log"),
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + message + Environment.NewLine, Utf8);
        } catch {}
    }
    static void Failure(string text) {
        Log(text);
        if (!quiet) MessageBox.Show(text + "\n\n数据目录\n" + Data, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }
    static void Open(string target) {
        try { Process.Start(new ProcessStartInfo(target) {UseShellExecute=true}); }
        catch (Exception e) { Failure("无法打开 " + target + "\n" + e.Message); }
    }
    static void Unpack() {
        EnsureLocalFolder(Runtime);
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("tiantai.zip"))
        using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
        using (var reader = new StreamReader(archive.GetEntry("manifest.txt").Open(), Utf8)) {
            string line;
            while ((line=reader.ReadLine()) != null) {
                string expected = line.Substring(0,64), name = line.Substring(65);
                string file = Path.GetFullPath(Path.Combine(Runtime, name));
                if (!file.StartsWith(Runtime + "\\", StringComparison.OrdinalIgnoreCase)) throw new IOException("组件路径错误");
                if (File.Exists(file)) {
                    using (var existing = File.OpenRead(file)) if (Hash(existing)==expected) continue;
                }
                EnsureLocalFolder(Path.GetDirectoryName(file));
                string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
                try {
                    using (var src=archive.GetEntry(name).Open())
                    using (var dst=File.Create(temp)) {
                        src.CopyTo(dst);
                        dst.Position=0;
                        if (Hash(dst)!=expected) throw new IOException("程序组件校验失败 " + name);
                    }
                    if (File.Exists(file)) File.Replace(temp,file,null);
                    else File.Move(temp,file);
                } finally { if (File.Exists(temp)) File.Delete(temp); }
            }
        }
    }
    static ProcessStartInfo Command(string mode) {
        var info = new ProcessStartInfo(Path.Combine(Runtime,"node.exe"),
            "\"" + Path.Combine(Runtime,"local.mjs") + "\" " + mode + " \"" + Config + "\"");
        info.WorkingDirectory = Runtime;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardInput = info.RedirectStandardError = info.RedirectStandardOutput = true;
        info.StandardOutputEncoding = info.StandardErrorEncoding = Utf8;
        info.EnvironmentVariables.Remove("NODE_OPTIONS");
        info.EnvironmentVariables.Remove("NODE_PATH");
        info.EnvironmentVariables["TIANTAI_WINDOWS_VERSION"]=Current.ToString();
        return info;
    }
    static string Setup(string mode, string pass) {
        using (var p=Process.Start(Command(mode))) {
            if (pass!=null) {
                byte[] bytes = Utf8.GetBytes(pass);
                p.StandardInput.BaseStream.Write(bytes,0,bytes.Length);
                Array.Clear(bytes,0,bytes.Length);
            }
            p.StandardInput.Close();
            var output = p.StandardOutput.ReadToEndAsync();
            var error = p.StandardError.ReadToEndAsync();
            if (!p.WaitForExit(30000)) { p.Kill(); throw new Exception("初始化超时"); }
            if (p.ExitCode!=0) throw new Exception(error.Result.Trim());
            return output.Result.Trim();
        }
    }
    static bool FirstRun() {
        using (var f = new Form()) {
            f.Text=Title+"  ·  首次启动";
            f.Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            f.StartPosition=FormStartPosition.CenterScreen;
            f.FormBorderStyle=FormBorderStyle.FixedDialog;
            f.MaximizeBox=f.MinimizeBox=false;
            f.Font=new Font("Microsoft YaHei UI",10F);
            f.AutoScaleMode=AutoScaleMode.Dpi;
            f.AutoScaleDimensions=new SizeF(96,96);
            f.ClientSize=new Size(434,286);
            f.BackColor=Color.White;
            var title=new Label {Text="设置本机管理员密码",Font=new Font(f.Font.FontFamily,15,FontStyle.Bold),Left=24,Top=21,Width=385,Height=34};
            var sub=new Label {Text="面板用户名为 admin，密码长度为 8 至 128 位。",ForeColor=Color.DimGray,Left=25,Top=61,Width=390,Height=26};
            var label1=new Label {Text="设置密码",Left=25,Top=107,Width=85};
            var label2=new Label {Text="确认密码",Left=25,Top=151,Width=85};
            var first=new TextBox {Left=119,Top=104,Width=285,UseSystemPasswordChar=true,MaxLength=128,TabIndex=0};
            var again=new TextBox {Left=119,Top=148,Width=285,UseSystemPasswordChar=true,MaxLength=128,TabIndex=1};
            var warning=new Label {Top=184,Left=25,Width=389,Height=26,ForeColor=Color.Firebrick};
            var ok=new Button {Text="创建并启动",Left=271,Top=222,Width=133,Height=39,TabIndex=2,FlatStyle=FlatStyle.Flat,BackColor=Color.FromArgb(103,86,220),ForeColor=Color.White};
            var cancel=new Button {Text="退出",Left=168,Top=222,Width=90,Height=39,TabIndex=3,DialogResult=DialogResult.Cancel};
            ok.Click+=delegate {
                if (first.Text.Length<8) {warning.Text="密码至少需要 8 位。"; return;}
                if (first.Text!=again.Text) {warning.Text="两次输入的密码不一致。"; return;}
                try { Setup("init",first.Text); f.DialogResult=DialogResult.OK; }
                catch(Exception e) { Failure(e.Message); }
            };
            f.Controls.AddRange(new Control[]{title,sub,label1,label2,first,again,warning,ok,cancel});
            f.AcceptButton=ok; f.CancelButton=cancel;
            f.Shown+=delegate {first.Focus();};
            return f.ShowDialog()==DialogResult.OK;
        }
    }
    static void StartBackend() {
        server = new Process {StartInfo=Command("start"),EnableRaisingEvents=true};
        server.OutputDataReceived+=delegate(object sender,DataReceivedEventArgs e) {
            if (e.Data=="TIANTAI_LOCAL_READY") Ready.Set();
        };
        server.ErrorDataReceived+=delegate(object sender,DataReceivedEventArgs e) {
            if (!String.IsNullOrWhiteSpace(e.Data)) Log(e.Data);
        };
        server.Exited+=delegate { Ready.Set(); };
        server.Start();
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();
        if (!Ready.WaitOne(90000) || server.HasExited) throw new Exception("服务未能启动，请检查 launcher.log 和 logs\\qpet.log。");
        Log("Ready " + address + "  " + Build.Id);
    }
    static void Shutdown() {
        if (tray!=null) { tray.Visible=false; tray.Dispose(); }
        if (server==null) return;
        bool clean=false;
        try {
            if (!server.HasExited) {
                server.StandardInput.Close();
                if (!server.WaitForExit(30000)) { Log("Shutdown timeout"); server.Kill(); server.WaitForExit(3000); }
                else clean=server.ExitCode==0;
            }
            Log("Stopped " + server.ExitCode);
        } catch (Exception e) { Log(e.Message); }
        server.Dispose();
        if(staged!=null) {
            if(!clean) throw new IOException("服务未正常停止，已取消更新，旧版本已保留。");
            Install();
        }
    }
    const string Releases = "https://github.com/banana-pluss/tiantai/releases";
    static readonly Version Current = new Version(Assembly.GetExecutingAssembly().GetName().Version.ToString(3));
    [DataContract]
    sealed class Release {
        [DataMember(Name="tag_name")] public string Tag { get; set; }
        [DataMember(Name="draft")] public bool Draft { get; set; }
        [DataMember(Name="prerelease")] public bool Preview { get; set; }
    }
    static Version ParseTag(string tag) {
        const string prefix="windows-v";
        Version v;
        if (tag!=null && tag.StartsWith(prefix,StringComparison.Ordinal) &&
            Version.TryParse(tag.Substring(prefix.Length),out v) && v.Build>=0 && v.Revision<0 &&
            tag==prefix+v.ToString(3)) return v;
        return null;
    }
    static Version LatestWindows(Stream json) {
        var serializer = new DataContractJsonSerializer(typeof(Release[]));
        var releases = (Release[])serializer.ReadObject(json);
        Version latest = null;
        foreach (var r in releases) {
            if (r == null || r.Preview || r.Draft) continue;
            var v=ParseTag(r.Tag);
            if (v!=null && (latest==null || v>latest)) latest=v;
        }
        if (latest == null) throw new InvalidDataException("Windows release unavailable");
        return latest;
    }
    static Version FetchVersion() {
        ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
        // The public release redirect needs no API quota. Never follow or launch a returned URL.
        try {
            var head=(HttpWebRequest)WebRequest.Create(Releases+"/latest");
            head.Method="HEAD";
            head.UserAgent="Tiantai-Windows/"+Current;
            head.Timeout=6000;
            head.AllowAutoRedirect=false;
            using (var response=(HttpWebResponse)head.GetResponse()) {
                string location=response.Headers["Location"] ?? "";
                const string root=Releases+"/tag/";
                if (response.StatusCode==HttpStatusCode.Found && location.StartsWith(root,StringComparison.Ordinal)) {
                    var v=ParseTag(location.Substring(root.Length));
                    if (v!=null) return v;
                }
            }
        } catch(WebException) {}
        // A server release can be newer than the last Windows release.
        var req=(HttpWebRequest)WebRequest.Create("https://api.github.com/repos/banana-pluss/tiantai/releases?per_page=20");
        req.UserAgent="Tiantai-Windows/"+Current;
        req.Accept="application/vnd.github+json";
        req.Timeout=req.ReadWriteTimeout=8000;
        req.AllowAutoRedirect=false;
        using (var response=(HttpWebResponse)req.GetResponse())
        using (var stream=response.GetResponseStream())
        using (var data=new MemoryStream()) {
            if (response.StatusCode!=HttpStatusCode.OK) throw new WebException();
            var buffer=new byte[8192];
            int count;
            while ((count=stream.Read(buffer,0,buffer.Length))>0) {
                if (data.Length+count>2097152) throw new InvalidDataException();
                data.Write(buffer,0,count);
            }
            data.Position=0;
            return LatestWindows(data);
        }
    }
    static System.Threading.Tasks.Task<Version> checking;
    static bool manualCheck;
    static void CheckUpdates(ToolStripItem check,bool manual) {
        if (checking!=null) return;
        manualCheck=manual;
        check.Text="正在检查更新…";
        check.Enabled=false;
        checking=System.Threading.Tasks.Task.Run(new Func<Version>(FetchVersion));
    }
    static void UpdateMenu(ToolStripItem check,ToolStripItem download) {
        if (checking==null || !checking.IsCompleted) return;
        var task=checking;
        checking=null;
        check.Enabled=true;
        Version latest;
        try { latest=task.GetAwaiter().GetResult(); }
        catch (Exception e) {
            Log("Update check failed: "+e.GetType().Name);
            check.Text="检查更新（上次未成功）";
            if (manualCheck) MessageBox.Show("无法获取 GitHub 发布信息，请稍后重试。",Title);
            return;
        }
        check.Text="检查更新";
        offered=latest;
        download.Visible=latest>Current;
        if (latest>Current) {
            download.Text="一键更新到 v"+latest;
            if (manualCheck) {
                BeginUpdate(check,download);
            } else tray.ShowBalloonTip(7000,Title,"发现新版 v"+latest+"。点击查看发布页，升级前请备份数据。",ToolTipIcon.Info);
        } else if (manualCheck) MessageBox.Show("当前 v"+Current+"，未发现更新版本。",Title);
    }
    static void MainLoop(EventWaitHandle open, EventWaitHandle stop) {
        var menu=new ContextMenuStrip();
        menu.Items.Add("天台 v"+Current+"  ·  " + Build.Revision).Enabled=false;
        var download=menu.Items.Add("一键更新");
        download.Visible=false;
        var check=menu.Items.Add("检查更新");
        check.Click+=delegate{ CheckUpdates(check,true); };
        download.Click+=delegate{ BeginUpdate(check,download); };
        menu.Items.Add("打开 GitHub 发布页",null,delegate{ Open(Releases); });
        menu.Items.Add("打开面板",null,delegate{ Open(address); });
        menu.Items.Add("复制面板地址",null,delegate{ try {Clipboard.SetText(address);}catch{} });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("打开数据目录",null,delegate{Open(Data);});
        menu.Items.Add("查看运行日志",null,delegate{
            var file=Path.Combine(Data,"logs","qpet.log");
            if(File.Exists(file)) Open(file);
            else MessageBox.Show("尚无运行日志，请在面板的运行日志中查看。",Title);
        });
        menu.Items.Add("查看启动日志",null,delegate{Open(Path.Combine(Data,"launcher.log"));});
        menu.Items.Add("查看组件许可",null,delegate{Open(Runtime);});
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("保存并退出",null,delegate{Application.Exit();});
        tray=new NotifyIcon {Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath),Text=Title+" · "+address,ContextMenuStrip=menu,Visible=true};
        tray.DoubleClick+=delegate{ Open(address); };
        tray.BalloonTipClicked+=delegate{ Open(Releases); };
        using (var poll=new System.Windows.Forms.Timer {Interval=350}) {
            poll.Tick+=delegate {
                if(stop.WaitOne(0)){ Application.Exit(); return; }
                if(server.HasExited) {poll.Stop(); Failure("后台服务意外停止，请查看启动日志。"); Application.Exit(); return;}
                if(open.WaitOne(0)) Open(address);
                UpdateMenu(check,download);
                PollUpdate(check,download);
            };
            poll.Start();
            if(!quiet) { Open(address); CheckUpdates(check,false); }
            Application.Run();
        }
    }
    [STAThread]
    static int Main(string[] args) {
        bool init=Array.IndexOf(args,"--init-stdin")>=0;
        bool stop=Array.IndexOf(args,"--stop")>=0;
        quiet=Array.IndexOf(args,"--no-browser")>=0 || init || stop;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        string key;
        using(var id=new MemoryStream(Utf8.GetBytes(Data.ToUpperInvariant()))) key=@"Local\Tiantai-"+Hash(id).Substring(0,24);
        bool first;
        using (var mutex=new Mutex(true,key,out first))
        using (var show=new EventWaitHandle(false,EventResetMode.AutoReset,key+"-show"))
        using (var quit=new EventWaitHandle(false,EventResetMode.AutoReset,key+"-quit")) {
            if (!first) {
                if(stop) quit.Set();
                else if (!quiet) show.Set();
                return init?1:0;
            }
            if (stop) return 0;
            try {
                if(!Directory.Exists(Data) && File.Exists(ProfileMarker))
                    throw new IOException("原数据目录缺失，请把完整的 qpet-api-bot-data 恢复到程序旁再启动。");
                EnsureLocalFolder(Data);
                using (var dataLock=new FileStream(Path.Combine(Data,"tiantai.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None)) {
                    try {
                        Log("Launching " + Build.Id);
                        // Keep the installation lock while verifying and refreshing the shared runtime.
                        Unpack();
                        bool known=File.Exists(ProfileMarker) || File.Exists(Path.Combine(Data,"users.json")) ||
                            Directory.Exists(Path.Combine(Data,"accounts"));
                        string[] result=Setup(known?"check-existing":"check",null).Split('|');
                        int port=int.Parse(result[0]);
                        address="http://127.0.0.1:"+port+"/";
                        if(init) {
                            using(var sr=new StreamReader(Console.OpenStandardInput(),Utf8)) Setup("init",sr.ReadToEnd().TrimEnd('\r','\n'));
                            MarkInitialized();
                            return 0;
                        }
                        var probe=new TcpListener(IPAddress.Loopback,port);
                        try {probe.ExclusiveAddressUse=true; probe.Start();}
                        catch(SocketException) { throw new Exception("本机端口 "+port+" 已被占用。请先退出旧程序，或修改 config.json 中的 dashboard.port。"); }
                        finally {probe.Stop();}
                        if(result[1]=="new") {
                            if(quiet) throw new Exception("请双击天台.exe 设置管理员密码。");
                            if(!FirstRun()) return 0;
                        }
                        StartBackend();
                        MarkInitialized();
                        MainLoop(show,quit);
                        return 0;
                    } finally { Shutdown(); }
                }
            } catch(UnauthorizedAccessException) {
                Failure("无法写入程序目录，请将天台.exe 和数据目录放在有写入权限的文件夹内。");
                return 1;
            } catch(Exception e) { Failure(e.Message); return 1; }
            finally {mutex.ReleaseMutex();}
        }
    }
}
