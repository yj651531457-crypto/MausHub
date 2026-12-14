$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

$supVbs = Join-Path $repoRoot 'scripts\run-supervisor-hidden.vbs'
$trayVbs = Join-Path $repoRoot 'scripts\run-tray-hidden.vbs'
$backupScript = Join-Path $repoRoot 'scripts\backup-daily.ps1'

$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

$supAction = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//nologo `"$supVbs`""
$supTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
Register-ScheduledTask -TaskName 'MausHubSupervisor' -Action $supAction -Trigger $supTrigger -Principal $principal -Settings $settings -Force | Out-Null

$trayAction = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//nologo `"$trayVbs`""
$trayTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
Register-ScheduledTask -TaskName 'MausHubTray' -Action $trayAction -Trigger $trayTrigger -Principal $principal -Settings $settings -Force | Out-Null

$bkAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$backupScript`""
$bkTrigger = New-ScheduledTaskTrigger -Daily -At '04:00'
Register-ScheduledTask -TaskName 'MausHubDailyBackup' -Action $bkAction -Trigger $bkTrigger -Principal $principal -Settings $settings -Force | Out-Null

Write-Host 'Registered scheduled tasks: MausHubSupervisor, MausHubTray, MausHubDailyBackup'
