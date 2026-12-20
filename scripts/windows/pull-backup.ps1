<#
.SYNOPSIS
  Copies the newest BetterNotes backup from the Raspberry Pi to this PC and checks it arrived intact.

.DESCRIPTION
  Fetches backups/latest.tar.gz and backups/latest.sha256 from the Pi over SSH (scp), saves the
  backup as betternotes-YYYYMMDD-HHMMSS.tar.gz in the backup folder, verifies its SHA-256 checksum,
  keeps the newest 30 and writes pull-backup.log in the same folder.
  Runs without questions: it uses the SSH key that setup-backup.ps1 created.

  Run it by hand:
    powershell -ExecutionPolicy Bypass -File .\pull-backup.ps1

  Exit codes: 0 = OK (new backup saved, or the newest one was already here)
              1 = couldn't reach the Pi or copy the file
              2 = the copied file was damaged (checksum didn't match), nothing saved
              3 = saved, but the newest backup on the Pi is more than 2 days old
                  (the Pi's nightly backup isn't running; see docs/PI-QUICKSTART.md)
#>
param(
  [string]$PiHost = 'host',                 # Tailscale (MagicDNS) name of the Pi
  [string]$FallbackHost = '192.168.1.75',   # tried when $PiHost doesn't answer (at home, without Tailscale)
  [string]$User = 'thispartyislame',        # your username on the Pi
  [string]$RemoteDir = 'BetterNotes/backups',
  [string]$Dest = (Join-Path $HOME 'BetterNotes-backups'),
  [int]$Keep = 30,
  [string]$KeyFile = (Join-Path $HOME '.ssh\betternotes_backup_ed25519')
)

$ErrorActionPreference = 'Stop'
if ($Keep -lt 1) { $Keep = 1 }

New-Item -ItemType Directory -Force -Path $Dest | Out-Null
$LogFile = Join-Path $Dest 'pull-backup.log'
$Incoming = Join-Path $Dest '.incoming'

function Write-Log([string]$Message) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  Add-Content -Path $LogFile -Value $line
}

function Stop-WithCode([int]$Code, [string]$Message) {
  Write-Log $Message
  if (Test-Path $Incoming) { Remove-Item -Recurse -Force $Incoming -ErrorAction SilentlyContinue }
  exit $Code
}

# Runs scp and returns @{ Code = <exit code>; Text = <its messages> } without throwing.
function Invoke-Scp([string]$RemoteHost, [string]$RemoteFile, [string]$LocalFile) {
  $scpArgs = @(
    '-q', '-i', $KeyFile,
    '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=accept-new',
    ('{0}@{1}:{2}/{3}' -f $User, $RemoteHost, $RemoteDir, $RemoteFile),
    $LocalFile
  )
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $text = (& scp.exe @scpArgs 2>&1 | ForEach-Object { "$_" }) -join ' '
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $old
  }
  return @{ Code = $code; Text = $text }
}

# Keep the log short: last 500 lines.
if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 100KB)) {
  $tail = Get-Content $LogFile -Tail 500
  Set-Content -Path $LogFile -Value $tail
}

if (-not (Get-Command scp.exe -ErrorAction SilentlyContinue)) {
  Stop-WithCode 1 'FAILED: scp.exe not found. Turn on "OpenSSH Client" in Settings > Apps > Optional features.'
}
if (-not (Test-Path $KeyFile)) {
  Stop-WithCode 1 "FAILED: SSH key $KeyFile not found. Run setup-backup.ps1 first."
}

if (Test-Path $Incoming) { Remove-Item -Recurse -Force $Incoming }
New-Item -ItemType Directory -Force -Path $Incoming | Out-Null
$shaFile = Join-Path $Incoming 'latest.sha256'

# 1. Get the checksum file. It also names the backup, e.g. betternotes-20261220-030000.tar.gz.
$hosts = @(@($PiHost, $FallbackHost) | Where-Object { $_ } | Select-Object -Unique)
$usedHost = $null
$errors = @()
foreach ($h in $hosts) {
  $r = Invoke-Scp $h 'latest.sha256' $shaFile
  if ($r.Code -eq 0 -and (Test-Path $shaFile)) { $usedHost = $h; break }
  $errors += ('{0}: {1}' -f $h, $r.Text)
}
if (-not $usedHost) {
  Stop-WithCode 1 ('FAILED: could not reach the Pi or find its backup. Is the Pi on? ' + ($errors -join ' | '))
}

$shaLine = (Get-Content $shaFile | Select-Object -First 1)
if ($shaLine -notmatch '^([0-9a-fA-F]{64})\s+\*?(betternotes-(\d{8})-(\d{6})\.tar\.gz)\s*$') {
  Stop-WithCode 1 "FAILED: latest.sha256 on the Pi looks wrong: '$shaLine'"
}
$expected = $Matches[1].ToLower()
$name = $Matches[2]
$backupTime = [datetime]::ParseExact($Matches[3] + $Matches[4], 'yyyyMMddHHmmss', $null)
$target = Join-Path $Dest $name

# 2. Already have it? (The Pi makes one backup a night; this task may run more often.)
if ((Test-Path $target) -and ((Get-FileHash -Algorithm SHA256 $target).Hash.ToLower() -eq $expected)) {
  Write-Log "OK: already have $name (from $usedHost)."
} else {
  # 3. Copy the backup and check it. One retry, in case the Pi was writing a new backup just then.
  $partial = Join-Path $Incoming 'latest.tar.gz'
  $ok = $false
  for ($try = 1; $try -le 2 -and -not $ok; $try++) {
    if ($try -eq 2) {
      Start-Sleep -Seconds 30
      $r = Invoke-Scp $usedHost 'latest.sha256' $shaFile
      if ($r.Code -eq 0 -and ((Get-Content $shaFile | Select-Object -First 1) -match '^([0-9a-fA-F]{64})\s+\*?(betternotes-(\d{8})-(\d{6})\.tar\.gz)\s*$')) {
        $expected = $Matches[1].ToLower(); $name = $Matches[2]
        $backupTime = [datetime]::ParseExact($Matches[3] + $Matches[4], 'yyyyMMddHHmmss', $null)
        $target = Join-Path $Dest $name
      }
    }
    $r = Invoke-Scp $usedHost 'latest.tar.gz' $partial
    if ($r.Code -ne 0) {
      Stop-WithCode 1 ('FAILED: copying the backup from {0} failed: {1}' -f $usedHost, $r.Text)
    }
    $actual = (Get-FileHash -Algorithm SHA256 $partial).Hash.ToLower()
    $ok = ($actual -eq $expected)
  }
  if (-not $ok) {
    Stop-WithCode 2 "FAILED: $name arrived damaged (checksum didn't match). Nothing was saved; it will try again next time."
  }
  Move-Item -Force $partial $target
  $sizeKb = [math]::Ceiling((Get-Item $target).Length / 1KB)
  Write-Log ("OK: saved $name ($sizeKb KB, checksum verified) from $usedHost.")
}
Remove-Item -Recurse -Force $Incoming -ErrorAction SilentlyContinue

# 4. Keep the newest $Keep backups (names sort by date).
$all = @(Get-ChildItem -Path $Dest -Filter 'betternotes-*.tar.gz' -File | Sort-Object Name -Descending)
if ($all.Count -gt $Keep) {
  $all | Select-Object -Skip $Keep | ForEach-Object {
    Remove-Item -Force $_.FullName
    Write-Log ('Removed old backup {0}.' -f $_.Name)
  }
}

# 5. Warn if the Pi's newest backup is old (its nightly backup stopped).
$age = (Get-Date) - $backupTime
if ($age.TotalDays -gt 2) {
  Write-Log ('WARNING: the newest backup on the Pi is {0} days old. On the Pi run: cd ~/BetterNotes; ./scripts/install-backup-cron.sh' -f [math]::Floor($age.TotalDays))
  exit 3
}
exit 0
