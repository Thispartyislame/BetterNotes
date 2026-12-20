<#
.SYNOPSIS
  One-time setup on your Windows PC: copy BetterNotes backups from the Pi every day.

.DESCRIPTION
  1. Creates an SSH key for backups (no passphrase), if there isn't one yet.
  2. Adds it to the Pi (asks for your Pi password once).
  3. Creates a daily task in Windows Task Scheduler ("BetterNotes backup", 12:00) that runs
     pull-backup.ps1. If the PC is off or asleep at 12:00, it runs soon after you next log in.
     It runs as you, only while you're logged in, and doesn't store your password.
  4. Fetches the first backup right away.
  No administrator rights needed. Safe to run again (e.g. after moving the scripts).

  Keep setup-backup.ps1 and pull-backup.ps1 together in one folder, then run:
    powershell -ExecutionPolicy Bypass -File .\setup-backup.ps1

  Turn it off again:
    powershell -ExecutionPolicy Bypass -File .\setup-backup.ps1 -Remove
#>
param(
  [string]$PiHost = 'host',                 # Tailscale (MagicDNS) name of the Pi
  [string]$FallbackHost = '192.168.1.75',   # the Pi's address at home
  [string]$User = 'thispartyislame',        # your username on the Pi
  [string]$Time = '12:00',                  # when the daily copy runs
  [string]$Dest = (Join-Path $HOME 'BetterNotes-backups'),
  [string]$TaskName = 'BetterNotes backup',
  [string]$KeyFile = (Join-Path $HOME '.ssh\betternotes_backup_ed25519'),
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'

function Say([string]$Text) { Write-Host $Text }
function Fail([string]$Text) { Write-Host ''; Write-Host "Stopped: $Text" -ForegroundColor Red; exit 1 }

# Runs a native program; returns its exit code. Its messages go to the screen.
# With -Quiet its messages are hidden (used for "does the key work yet?" checks).
function Run-Native([string]$Exe, [string[]]$ArgList, [switch]$Quiet) {
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($Quiet) { & $Exe @ArgList 2>&1 | Out-Null } else { & $Exe @ArgList | Out-Host }
    return $LASTEXITCODE
  } finally { $ErrorActionPreference = $old }
}

if ($Remove) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Say "Removed the task '$TaskName'. Backups already on this PC in $Dest were kept."
  } else {
    Say "There is no task called '$TaskName'. Nothing to do."
  }
  exit 0
}

$pull = Join-Path $PSScriptRoot 'pull-backup.ps1'
if (-not (Test-Path $pull)) { Fail "pull-backup.ps1 must be in the same folder as this script ($PSScriptRoot)." }
foreach ($c in 'ssh.exe', 'scp.exe', 'ssh-keygen.exe') {
  if (-not (Get-Command $c -ErrorAction SilentlyContinue)) {
    Fail "$c is missing. Open Settings > Apps > Optional features, add 'OpenSSH Client', then run this again."
  }
}

# ---- 1. SSH key ------------------------------------------------------------------------------
Say '[1/4] SSH key for backups'
$sshDir = Split-Path $KeyFile
New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
if (Test-Path $KeyFile) {
  Say "      Already there: $KeyFile"
} else {
  # An empty passphrase so the daily task can run unattended. Windows PowerShell 5.1 drops a
  # plain empty argument, so it needs '""' there; PowerShell 7.3+ passes '' correctly.
  if ($PSVersionTable.PSVersion -ge [version]'7.3') { $empty = '' } else { $empty = '""' }
  $code = Run-Native 'ssh-keygen.exe' @('-q', '-t', 'ed25519', '-N', $empty, '-C', 'betternotes-backup', '-f', $KeyFile)
  if ($code -ne 0 -or -not (Test-Path $KeyFile)) { Fail 'ssh-keygen could not create the key.' }
  Say "      Created $KeyFile"
}
$pubKey = (Get-Content "$KeyFile.pub" | Select-Object -First 1).Trim()

# ---- 2. Put the key on the Pi ---------------------------------------------------------------
Say ''
Say "[2/4] Adding the key to the Pi ($User@$PiHost)"
$keyArgs = @('-i', $KeyFile, '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=accept-new')
$target = $null
$hosts = @(@($PiHost, $FallbackHost) | Where-Object { $_ } | Select-Object -Unique)
foreach ($h in $hosts) {
  $code = Run-Native 'ssh.exe' ($keyArgs + @('-o', 'BatchMode=yes', "$User@$h", 'true')) -Quiet
  if ($code -eq 0) { $target = $h; Say "      The Pi already accepts this key (via $h)."; break }
}
if (-not $target) {
  Say '      Type your Pi password when asked (the one you use for ssh). Nothing shows while you type.'
  # 'restrict' = this key can't forward ports or open a terminal; copying files still works.
  # The remote command avoids double quotes, which Windows PowerShell 5.1 mangles.
  $remote = 'umask 077; mkdir -p .ssh && touch .ssh/authorized_keys && chmod 700 .ssh && chmod 600 .ssh/authorized_keys' +
            ' && tr -d ''\015'' | grep -v ''^$'' > .ssh/bn-key.tmp' +
            ' && sed -i -e ''$a\'' .ssh/authorized_keys' +
            ' && { grep -qxFf .ssh/bn-key.tmp .ssh/authorized_keys || cat .ssh/bn-key.tmp >> .ssh/authorized_keys; }' +
            ' ; rm -f .ssh/bn-key.tmp'
  foreach ($h in $hosts) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
      ('restrict ' + $pubKey) | & ssh.exe -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new "$User@$h" $remote | Out-Host
      $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old }
    if ($code -eq 0) {
      $code = Run-Native 'ssh.exe' ($keyArgs + @('-o', 'BatchMode=yes', "$User@$h", 'true')) -Quiet
      if ($code -eq 0) { $target = $h; break }
    }
    Say "      That didn't work via $h."
  }
  if (-not $target) {
    Fail "couldn't add the key to the Pi. Check the Pi is on, that 'ssh $User@$PiHost' works, and try again."
  }
  Say "      Done. The PC can now copy backups from the Pi without a password (via $target)."
}

# ---- 3. Daily task -------------------------------------------------------------------------
Say ''
Say "[3/4] Creating the daily task '$TaskName' at $Time"
$taskArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -PiHost "{1}" -FallbackHost "{2}" -User "{3}" -Dest "{4}" -KeyFile "{5}"' -f $pull, $PiHost, $FallbackHost, $User, $Dest, $KeyFile
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $taskArgs -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -Daily -At ([datetime]::ParseExact($Time, 'HH:mm', $null))
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
try {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
    -Principal $principal -Description 'Copies the newest BetterNotes backup from the Raspberry Pi (pull-backup.ps1).' -Force | Out-Null
} catch {
  Fail ("Windows didn't let me create the task: " + $_.Exception.Message)
}
Say "      Done. It runs every day at $Time, or soon after you log in if the PC was off then."

# ---- 4. First copy -------------------------------------------------------------------------
Say ''
Say '[4/4] Copying the newest backup now'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $pull -PiHost $PiHost -FallbackHost $FallbackHost -User $User -Dest $Dest -KeyFile $KeyFile
$code = $LASTEXITCODE
Say ''
if ($code -eq 0) {
  Say "All set. Backups are saved in $Dest (the newest 30 are kept)."
  Say 'You can close this window.'
} elseif ($code -eq 3) {
  Say "Set up, but the Pi's newest backup is old. On the Pi run:  cd ~/BetterNotes; ./scripts/install-backup-cron.sh"
} else {
  Say "The task is set up, but this first copy failed (see above). If the Pi has no backup yet, on the Pi run:"
  Say '  cd ~/BetterNotes; ./scripts/install-backup-cron.sh'
  Say 'then run this setup again.'
  exit $code
}
