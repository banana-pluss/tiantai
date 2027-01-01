using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Windows.Forms;

// Invoked only after graceful shutdown and a verified data backup.
internal static class Apply {
    internal static void Replace(string target,string stage,string expected,string backup) {
        var folder=Path.GetDirectoryName(target);
        if(!Path.IsPathRooted(target) || Path.GetDirectoryName(stage)!=folder ||
            !Path.GetFileName(stage).StartsWith(".tiantai-",StringComparison.Ordinal) ||
            Path.GetExtension(stage)!=".tmp" || Path.GetExtension(target).ToLowerInvariant()!=".exe" ||
            Path.GetDirectoryName(backup)!=Path.Combine(folder,"tiantai-backups") ||
            !backup.EndsWith(".exe.bak",StringComparison.Ordinal) || File.Exists(backup))
            throw new IOException("更新路径异常");
        Verify(stage,expected);
        File.Replace(stage,target,backup);
        try { Verify(target,expected); }
        catch { File.Replace(backup,target,null);throw; }
    }
    static void Verify(string path,string expected) {
        using(var input=File.OpenRead(path))
        using(var sha=SHA256.Create()) {
            if(BitConverter.ToString(sha.ComputeHash(input)).Replace("-","").ToLowerInvariant()!=expected)
                throw new InvalidDataException("更新文件校验失败");
        }
    }
    [STAThread]
    static int Main(string[] args) {
        if(args.Length!=5) return 2;
        try {
            try {
                using(var parent=Process.GetProcessById(int.Parse(args[0]))) {
                    if(!parent.WaitForExit(60000)) throw new IOException("旧程序仍在运行");
                }
            } catch(ArgumentException) {}
            Replace(args[1],args[2],args[3],args[4]);
            try { using(var p=Process.Start(new ProcessStartInfo(args[1]){UseShellExecute=false})) {} }
            catch {
                File.Replace(args[4],args[1],null);
                throw;
            }
            return 0;
        } catch(Exception e) {
            MessageBox.Show("更新未完成，请检查旧程序及 tiantai-backups 备份。\n"+e.Message,"天台本地版");
            return 1;
        }
    }
}
