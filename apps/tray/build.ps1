$ErrorActionPreference = 'Stop'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
  throw "csc.exe not found at $csc"
}

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$distDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$outExe = Join-Path $distDir 'MausHubTray.exe'

$sources = @(
  (Join-Path $root 'src\Program.cs'),
  (Join-Path $root 'src\MausHubApiClient.cs'),
  (Join-Path $root 'src\TrayApplicationContext.cs')
)

& $csc /nologo /target:winexe /optimize+ "/out:$outExe" `
  /reference:System.Windows.Forms.dll `
  /reference:System.Drawing.dll `
  /reference:System.Net.Http.dll `
  /reference:System.Security.dll `
  /reference:System.Web.Extensions.dll `
  @sources

if ($LASTEXITCODE -ne 0) {
  throw "MausHubTray.exe build failed ($LASTEXITCODE)"
}
Write-Host "Built $outExe"
