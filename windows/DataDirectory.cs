using System;
using System.IO;

internal static partial class Launcher {
    const string FolderName="qpet-api-bot-data";
    static string ProfileMarker { get { return Path.Combine(Runtime,"profile-initialized"); } }

    static void EnsureLocalFolder(string path) {
        Directory.CreateDirectory(path);
        RejectLink(path);
    }
    static void RejectLink(string path) {
        if((File.GetAttributes(path)&FileAttributes.ReparsePoint)!=0)
            throw new IOException("数据或组件路径含链接，请使用普通文件夹。\n"+path);
    }
    static void MarkInitialized() {
        if(!File.Exists(ProfileMarker)) File.WriteAllText(ProfileMarker,"1",Utf8);
    }
}
