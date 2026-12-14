$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktop 'MausHub 管理后台.lnk'
$vbsPath = Join-Path $repoRoot 'scripts\open-dashboard.vbs'
$ombExe = Join-Path $env:LOCALAPPDATA 'Programs\openmausbot\OpenMausBot.exe'

$wsh = New-Object -ComObject WScript.Shell
$sc = $wsh.CreateShortcut($shortcutPath)
$sc.TargetPath = 'wscript.exe'
$sc.Arguments = "//nologo `"$vbsPath`""
$sc.WorkingDirectory = $repoRoot
$sc.Description = '打开 MausHub 管理后台（如后台未启动将自动拉起）'
if (Test-Path $ombExe) {
  $sc.IconLocation = "$ombExe,0"
}
$sc.Save()

Write-Host "Created desktop shortcut: $shortcutPath"
