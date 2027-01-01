param([string]$Executable,[string]$Helper,[string]$TestDir)
$ErrorActionPreference='Stop'
$flags=[Reflection.BindingFlags]'NonPublic,Static'
$launcher=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes($Executable)).GetType('Launcher')
$apply=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes($Helper)).GetType('Apply')
$target=Join-Path $TestDir 'app.exe'
$stage=Join-Path $TestDir '.tiantai-abc.tmp'
$folder=Join-Path $TestDir 'tiantai-backups'
$data=Join-Path $TestDir 'qpet-api-bot-data'
$backup=Join-Path $folder 'old.exe.bak'
$zip=Join-Path $folder 'data.zip'
[IO.Directory]::CreateDirectory($folder) | Out-Null
[IO.Directory]::CreateDirectory((Join-Path $data 'accounts/a')) | Out-Null
[IO.File]::WriteAllText((Join-Path $data 'config.json'),'{}')
[IO.File]::WriteAllText((Join-Path $data 'accounts/a/state.json'),'{"held":1}')
[IO.File]::WriteAllText((Join-Path $data 'tiantai.lock'),'lock')
$launcher.GetMethod('Backup',$flags).Invoke($null,[string[]]@($data,$zip))
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive=[IO.Compression.ZipFile]::OpenRead($zip)
try {
    if ($null -eq $archive.GetEntry('qpet-api-bot-data/accounts/a/state.json') -or
        $null -ne $archive.GetEntry('qpet-api-bot-data/tiantai.lock')) {throw 'Wrong backup contents'}
} finally { $archive.Dispose() }
[IO.File]::WriteAllText($target,'old-version')
[IO.File]::Copy($Executable,$stage)
$info=[Diagnostics.FileVersionInfo]::GetVersionInfo($stage)
if ($info.ProductName -ne [Diagnostics.FileVersionInfo]::GetVersionInfo($Executable).ProductName) {throw 'Version check failed'}
function Get-ArtifactDigest([string]$file){
 $sha=[Security.Cryptography.SHA256]::Create()
 try {return [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($file))).Replace('-','').ToLowerInvariant()} finally {$sha.Dispose()}
}
$hash=Get-ArtifactDigest $stage
$expected=$launcher.GetMethod('Checksum',$flags).Invoke($null,[string[]]@(($hash+'  file.exe'),'file.exe'))
if ($hash -ne $expected) {throw 'Failed checksum parsing'}
$replace=$apply.GetMethod('Replace',$flags)
$rejected=$false
try {$replace.Invoke($null,[string[]]@($target,$stage,'invalid',$backup))} catch {$rejected=$true}
if (!$rejected -or [IO.File]::ReadAllText($target) -ne 'old-version') { throw 'Failed checksum guard' }
$replace.Invoke($null,[string[]]@($target,$stage,$hash,$backup))
if ([IO.File]::ReadAllText($backup) -ne 'old-version' -or (Get-ArtifactDigest $target) -ne $hash) {throw 'Failed replace'}
if ([IO.File]::ReadAllText((Join-Path $data 'accounts/a/state.json')) -ne '{"held":1}' -or
    [IO.File]::ReadAllText((Join-Path $data 'config.json')) -ne '{}') {throw 'Update modified existing data'}
Write-Output 'PASS update checksum guard, atomic swap, preserved data and both backups'
