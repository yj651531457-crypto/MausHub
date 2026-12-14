$ErrorActionPreference = 'Stop'

$dataDir = if ($env:MAUSHUB_DATA_DIR) { $env:MAUSHUB_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'MausHub' }
$cfgFile = Join-Path $dataDir 'backup-config.json'

$cfg = if (Test-Path $cfgFile) {
  Get-Content -Raw -Encoding UTF8 $cfgFile | ConvertFrom-Json
} else {
  [PSCustomObject]@{
    backupRoot = (Join-Path $dataDir 'backups')
    keepCount = 3
    extraSqliteDbs = @()
    extraDirs = @()
    mirrorDir = $null
  }
}

$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$dest = Join-Path $cfg.backupRoot "daily-$ts"
New-Item -ItemType Directory -Force -Path $dest | Out-Null

function Backup-SqliteFile($srcDb, $dstDb) {
  if (-not (Test-Path $srcDb)) { return }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dstDb) | Out-Null
  $escaped = $dstDb.Replace("'", "''")
  & node -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1], { readOnly: true }); db.exec('PRAGMA busy_timeout=5000;'); db.exec(""VACUUM INTO '"" + process.argv[2].replace(/'/g, ""''"") + ""'""); db.close();" $srcDb $dstDb
  if ($LASTEXITCODE -ne 0) { throw "SQLite online backup failed for $srcDb" }

  $keyHex = if ($env:MAUSHUB_BACKUP_KEY_HEX) { $env:MAUSHUB_BACKUP_KEY_HEX } elseif ($cfg.encryptKeyHex) { $cfg.encryptKeyHex } else { $null }
  if ($keyHex) {
    $encDb = "$dstDb.enc"
    & node -e "const fs=require('fs'),crypto=require('crypto'); const key=Buffer.from(process.argv[3].trim(),'hex'); const iv=crypto.randomBytes(12); const c=crypto.createCipheriv('aes-256-gcm',key,iv); const enc=Buffer.concat([c.update(fs.readFileSync(process.argv[1])),c.final()]); fs.writeFileSync(process.argv[2],Buffer.concat([Buffer.from('MHENC1','ascii'),iv,c.getAuthTag(),enc]));" $dstDb $encDb $keyHex
    if ($LASTEXITCODE -ne 0) { throw "AES-256-GCM encryption failed for $dstDb" }
    Remove-Item -Force $dstDb
  }
}

Backup-SqliteFile (Join-Path $dataDir 'maushub.db') (Join-Path $dest 'maushub\maushub.db')
foreach ($item in ($cfg.extraSqliteDbs | Where-Object { $_ })) {
  Backup-SqliteFile $item.src (Join-Path $dest $item.rel)
}

foreach ($dirSpec in ($cfg.extraDirs | Where-Object { $_ })) {
  if (Test-Path $dirSpec.src) {
    $target = Join-Path $dest $dirSpec.rel
    $args = @($dirSpec.src, $target, '/E', '/XJ', '/COPY:DAT', '/R:1', '/W:1', '/NP', '/NFL', '/NDL')
    if ($dirSpec.excludeDirs) { $args += @('/XD') + $dirSpec.excludeDirs }
    if ($dirSpec.excludeFiles) { $args += @('/XF') + $dirSpec.excludeFiles }
    & robocopy @args | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy failed for $($dirSpec.src)" }
  }
}

$keep = if ($cfg.keepCount) { [int]$cfg.keepCount } else { 3 }
Get-ChildItem $cfg.backupRoot -Directory -Filter 'daily-*' -ErrorAction SilentlyContinue |
  Sort-Object Name -Descending |
  Select-Object -Skip $keep |
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

if ($cfg.mirrorDir) {
  $mirrorParent = Split-Path -Parent $cfg.mirrorDir
  if (Test-Path $mirrorParent) {
    New-Item -ItemType Directory -Force -Path $cfg.mirrorDir | Out-Null
    & robocopy $dest $cfg.mirrorDir '/MIR' '/XJ' '/COPY:DAT' '/R:1' '/W:1' '/NP' '/NFL' '/NDL' '/MT:4' | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "mirror robocopy failed" }
  }
}

Write-Host "MAUSHUB_BACKUP_OK=$dest"
