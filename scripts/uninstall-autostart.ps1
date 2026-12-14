$ErrorActionPreference = 'Stop'
foreach ($name in @('MausHubSupervisor', 'MausHubTray', 'MausHubDailyBackup')) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
}
Write-Host 'Unregistered MausHub scheduled tasks.'
