$ErrorActionPreference = 'SilentlyContinue'
$repoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$controlUrl = if ($env:MAUSHUB_CONTROL_URL) { $env:MAUSHUB_CONTROL_URL.TrimEnd('/') } else { 'http://127.0.0.1:18890' }

function Test-ControlReady($url) {
  try {
    $r = Invoke-WebRequest -Uri "$url/api/health" -TimeoutSec 2 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Test-PortListening($port) {
  return [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

$serverListening = (Test-ControlReady $controlUrl) -or (Test-PortListening 18890)
$supListening = Test-PortListening 18891
$trayRunning = [bool](Get-Process -Name 'MausHubTray' -ErrorAction SilentlyContinue)

if (-not $serverListening -and -not $supListening) {
  $supVbs = Join-Path $repoRoot 'scripts\run-supervisor-hidden.vbs'
  if (Test-Path $supVbs) { Start-Process 'wscript.exe' -ArgumentList "//nologo `"$supVbs`"" -WindowStyle Hidden }
}
if (-not $trayRunning) {
  $trayVbs = Join-Path $repoRoot 'scripts\run-tray-hidden.vbs'
  if (Test-Path $trayVbs) { Start-Process 'wscript.exe' -ArgumentList "//nologo `"$trayVbs`"" -WindowStyle Hidden }
}
if (-not $serverListening) {
  for ($i = 0; $i -lt 16; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-ControlReady $controlUrl) { break }
  }
}

$token = $env:MAUSHUB_CONTROL_TOKEN
if (-not $token) {
  $dataDir = if ($env:MAUSHUB_DATA_DIR) { $env:MAUSHUB_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'MausHub' }
  $secretsPath = Join-Path $dataDir 'secrets.dpapi.json'
  if (Test-Path $secretsPath) {
    try {
      Add-Type -AssemblyName System.Security
      $json = Get-Content -Raw -Encoding UTF8 $secretsPath | ConvertFrom-Json
      if ($json.control_api_token) {
        $cipher = [Convert]::FromBase64String($json.control_api_token.Trim())
        $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
        $token = [System.Text.Encoding]::UTF8.GetString($plain).Trim()
      }
    } catch {}
  }
}

$targetUrl = if ($token) {
  "$controlUrl/auth/bootstrap?token=$([Uri]::EscapeDataString($token))"
} else {
  "$controlUrl/"
}

Start-Process $targetUrl
