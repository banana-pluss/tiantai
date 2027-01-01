using System;
using System.IO;
using System.Windows.Forms;

internal static partial class Launcher {
    const string FolderName="qpet-api-bot-data";
    static bool existingProfile;
    static string Home {
        get {
            string root=Environment.GetEnvironmentVariable("TIANTAI_WINDOWS_HOME");
            return String.IsNullOrEmpty(root)
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Tiantai")
                : Path.GetFullPath(root);
        }
    }
    static string LastDirectory { get { return Path.Combine(Home,"data-directory.txt"); } }

    static string PickDirectory() {
        using(var picker=new FolderBrowserDialog()) {
            picker.Description="选择原来的 qpet-api-bot-data 文件夹，包含 config.json 和面板用户文件。请先退出旧版。";
            picker.ShowNewFolderButton=false;
            if(picker.ShowDialog()!=DialogResult.OK) return null;
            return Existing(picker.SelectedPath);
        }
    }
    static string Existing(string folder) {
        if(String.IsNullOrWhiteSpace(folder) || !Path.IsPathRooted(folder) ||
           !String.Equals(Path.GetFileName(folder),FolderName,StringComparison.OrdinalIgnoreCase) ||
           !File.Exists(Path.Combine(folder,"config.json")))
            throw new IOException("找不到原来的数据目录或 config.json，请检查路径或恢复备份。\n"+folder);
        existingProfile=true;
        return Path.GetFullPath(folder);
    }
    static string SelectDirectory(bool stop) {
        string adjacent=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,FolderName);
        string standard=Path.Combine(Home,FolderName);
        string saved=null;
        try { saved=File.ReadAllText(LastDirectory,Utf8).Trim(); }
        catch(FileNotFoundException) {}
        catch(DirectoryNotFoundException) {}

        // Keep independent legacy installations in place, including their lock and relative paths.
        if(File.Exists(Path.Combine(adjacent,"users.json")) || Directory.Exists(Path.Combine(adjacent,"accounts")))
            return Existing(adjacent);
        if(saved!=null) {
            try { return Existing(saved); }
            catch(IOException e) {
                if(quiet) throw;
                if(MessageBox.Show(e.Message+"\n要重新选择原数据目录吗？",Title,MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning)!=DialogResult.Yes) return null;
                return PickDirectory();
            }
        }
        if(File.Exists(Path.Combine(standard,"users.json")) || Directory.Exists(Path.Combine(standard,"accounts")))
            return Existing(standard);
        if(stop) return null;
        if(!quiet) {
            var choice=MessageBox.Show("是否已有旧版本地数据？\n\n选“是”找到原来的 qpet-api-bot-data 文件夹，沿用已有设置。\n选“否”在本机用户目录创建新配置。\n"+standard,
                Title,MessageBoxButtons.YesNoCancel,MessageBoxIcon.Question);
            if(choice==DialogResult.Cancel) return null;
            if(choice==DialogResult.Yes) return PickDirectory();
        }
        return standard;
    }
    static void RememberDirectory() {
        Directory.CreateDirectory(Home);
        if(File.Exists(LastDirectory) && File.ReadAllText(LastDirectory,Utf8)==Data) return;
        string temp=LastDirectory+"."+Guid.NewGuid().ToString("N")+".tmp";
        try {
            File.WriteAllText(temp,Data,Utf8);
            if(File.Exists(LastDirectory)) File.Replace(temp,LastDirectory,null);
            else File.Move(temp,LastDirectory);
        } finally { if(File.Exists(temp)) File.Delete(temp); }
    }
}
