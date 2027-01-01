param([Parameter(Mandatory=$true)][string]$Executable,[switch]$OnlineCheck)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
$asm=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $Executable).Path))
$flags=[Reflection.BindingFlags]'NonPublic,Static'
$launcher=$asm.GetType('Launcher')
$version=$launcher.GetField('Current',$flags).GetValue($null)
$latest=$launcher.GetMethod('LatestWindows',$flags)
$stream=[IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes('[{"tag_name":"windows-v1.0.9"},{"tag_name":"windows-v1.0.10"},{"tag_name":"windows-v9.0.0","draft":true},{"tag_name":"windows-v2.0.0","prerelease":true},{"tag_name":"windows-v3.0.0-beta"},{"tag_name":"v9.9.9"}]'))
$result=$latest.Invoke($null,@($stream))
if($result.ToString() -ne '1.0.10'){throw 'Release filtering failed'}
foreach ($tag in @('windows-v1.2','windows-v1.2.3.4','windows-v01.2.3','windows-v1.2.3/','https://example.invalid','windows-v2.0.1-rc')){
    if ($null -ne $launcher.GetMethod('ParseTag',$flags).Invoke($null,@($tag))) {throw "Accepted $tag"}
}
Write-Output "PASS portable version $version and release filtering"
$fetch=$launcher.GetMethod('FetchVersion',$flags)
if($OnlineCheck){
    $online=$fetch.Invoke($null,@())
    Write-Output "PASS public release detected $online"
}
$proxy=[Net.WebRequest]::DefaultWebProxy
try{
    [Net.WebRequest]::DefaultWebProxy=[Net.WebProxy]::new('http://127.0.0.1:1')
    $item=[System.Windows.Forms.ToolStripMenuItem]::new()
    $link=[System.Windows.Forms.ToolStripMenuItem]::new()
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $launcher.GetMethod('CheckUpdates',$flags).Invoke($null,@($item,$false))
    if ($item.Enabled -or $watch.ElapsedMilliseconds -gt 1000){throw 'Startup blocked'}
    while(!$item.Enabled -and $watch.Elapsed.TotalSeconds -lt 20){
        Start-Sleep -Milliseconds 100
        $launcher.GetMethod('UpdateMenu',$flags).Invoke($null,@($item,$link))
    }
    if (!$item.Enabled){throw 'Update check failed to return control'}
    Write-Output 'PASS offline check is nonblocking and allows retry'
}finally{[Net.WebRequest]::DefaultWebProxy=$proxy}
