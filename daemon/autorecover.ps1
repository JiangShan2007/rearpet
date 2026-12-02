# autorecover.ps1 - keep the rear-screen pet alive across phone reboots
# ASCII-only on purpose: Windows PowerShell 5.1 reads .ps1 as GBK.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File autorecover.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File autorecover.ps1 -IntervalSec 10
#
# Why this lives on the PC and not on the phone:
#   Without root or Shizuku, nothing on the phone can run 'am display
#   move-stack'. That shell access only exists over adb. So the thing that
#   restores the daemon after a reboot has to be on the PC side.
#
# What it watches:
#   1. /proc/sys/kernel/random/boot_id - a UUID that changes on every phone
#      boot. That is the "the phone just rebooted" signal.
#   2. The daemon pid from /data/local/tmp/petd.pid.
#
# What it will NOT do:
#   Resurrect a daemon you stopped on purpose. '--kill' drops a 'paused' flag
#   into the app's private dir (survives reboot); while that flag exists this
#   script stays out of the way. install.ps1 clears it.
#
# Stop it with:  Get-Process powershell | Stop-Process   (or kill the window)

param(
    [int]$IntervalSec = 5,
    [int]$CooldownSec = 30,
    [string]$Serial = ""
)

$root     = Split-Path $PSScriptRoot -Parent
$logFile  = Join-Path $PSScriptRoot "autorecover.log"
$stateF   = Join-Path $PSScriptRoot "autorecover.state"
$paused   = "/storage/emulated/0/Android/data/com.rearpet.pet/files/paused"

function Log($m) {
    $line = "$(Get-Date -Format 'MM-dd HH:mm:ss') $m"
    try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch { }
}

function Resolve-Adb {
    if ($env:ADB -and (Test-Path $env:ADB)) { return $env:ADB }
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $b = Join-Path $root "tools\platform-tools\adb.exe"
    if (Test-Path $b) { return $b }
    return $null
}

# --- bridge (server.js) supervision -----------------------------------------
# Nothing used to supervise the PC side: after a reboot, or if node crashed, the
# pet just showed "offline" and looked stuck while everything else was fine.
# Keep it simple and idempotent: probe the port, start it if it is not listening.
$bridgeScript = Join-Path $root "server\server.js"
$bridgeLog    = Join-Path $PSScriptRoot "bridge.log"

function Test-BridgeUp {
    try {
        $c = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction Stop
        return [bool]$c
    } catch {
        return $false
    }
}

function Start-Bridge {
    if (-not (Test-Path $bridgeScript)) { Log "bridge script missing: $bridgeScript"; return $false }
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node) { Log "node not on PATH, cannot start bridge"; return $false }
    try {
        Start-Process -FilePath $node -ArgumentList "server.js" `
            -WorkingDirectory (Join-Path $root "server") -WindowStyle Hidden | Out-Null
        Start-Sleep -Seconds 2
        if (Test-BridgeUp) { Log "bridge started (node $node)"; return $true }
        Log "bridge start attempted but port 8080 still closed"
    } catch {
        Log "bridge start failed: $($_.Exception.Message)"
    }
    return $false
}

# single instance guard
$lock = Join-Path $PSScriptRoot "autorecover.lock"
if (Test-Path $lock) {
    $oldPid = (Get-Content $lock -Raw -ErrorAction SilentlyContinue)
    if ($oldPid -and (Get-Process -Id ([int]$oldPid) -ErrorAction SilentlyContinue)) {
        Log "another instance already running (pid=$oldPid), exit"
        exit 0
    }
}
Set-Content -Path $lock -Value $PID -NoNewline

$adb = Resolve-Adb
if (-not $adb) {
    Log "ERROR: adb not found (set `$env:ADB or put it on PATH)"
    Remove-Item $lock -ErrorAction SilentlyContinue
    exit 1
}

$adbArgv = @()
if ($Serial) { $adbArgv = @('-s', $Serial) }

Log "started pid=$PID adb=$adb interval=${IntervalSec}s"

$lastDeploy = [datetime]::MinValue
$lastBoot   = ""
$offlineLogged = $false
$ticks = 0

try {
    while ($true) {
        try {
            # 0. bridge first: without it the phone page is dead no matter what
            # the phone side looks like, and "pet looks stuck" is exactly how it
            # shows up to the user.
            if (-not (Test-BridgeUp)) { Start-Bridge | Out-Null }

            # 1. is a device attached?
            $dev = (& $adb @adbArgv devices 2>$null) | Select-String -Pattern '\sdevice$'
            if (-not $dev) {
                if (-not $offlineLogged) { Log "no device attached, waiting"; $offlineLogged = $true }
                Start-Sleep -Seconds $IntervalSec
                continue
            }
            $offlineLogged = $false
            $ticks++
            # Heartbeat every 12 ticks (~1 min at 5s) so "is the watchdog even
            # alive?" never has to be answered by guesswork again.
            if ($ticks % 12 -eq 1) { Log "tick $ticks (device ok)" }

            # 2. the reverse tunnel dies with every USB replug, and nothing on the
            # phone can put it back. Without it the page cannot reach the bridge:
            # the pet just sits there, which reads as "it is not connected to
            # DSH". This runs BEFORE the paused check on purpose - restoring a
            # localhost tunnel is harmless even when the pet is paused, and a
            # stale paused flag must not be able to kill connectivity silently.
            $rev = (& $adb @adbArgv reverse --list 2>$null) -join "`n"
            if ($rev -notmatch '8080') {
                & $adb @adbArgv reverse tcp:8080 tcp:8080 | Out-Null
                Log "reverse tunnel was missing (usb replug?) - re-added"
            }

            # 3. did the user pause it on purpose?
            $p = (& $adb @adbArgv shell "ls $paused 2>/dev/null" 2>$null)
            if ("$p" -match 'paused') {
                # Say so once a minute instead of sitting there mute: a leftover
                # flag used to disable the whole watchdog with zero evidence.
                if ($ticks % 12 -eq 1) {
                    Log "paused flag present - not deploying (redeploy or remove the flag to resume)"
                }
                Start-Sleep -Seconds $IntervalSec
                continue
            }

            # 4. boot_id - detect a phone reboot
            $boot = (& $adb @adbArgv shell 'cat /proc/sys/kernel/random/boot_id' 2>$null)
            $boot = "$boot".Trim()
            $rebooted = ($boot -and $boot -ne $lastBoot -and $lastBoot -ne "")

            # 4. is the daemon alive?
            $alive = (& $adb @adbArgv shell 'p=$(cat /data/local/tmp/petd.pid 2>/dev/null); if [ -n "$p" ] && kill -0 $p 2>/dev/null; then echo YES; else echo NO; fi' 2>$null)
            $daemonDead = ("$alive" -notmatch 'YES')

            if ($rebooted) { Log "phone rebooted (boot_id $lastBoot -> $boot)" }

            $needDeploy = $false
            if ($rebooted) { $needDeploy = $true }
            # Do NOT gate this on a "first run" flag. The common case is: PC
            # reboots, phone also rebooted while it was off, watchdog starts
            # fresh with no memory of the previous boot_id. If we skipped the
            # first tick we would never restore anything until the user touched
            # the phone. Deploying on a dead daemon at startup is exactly right.
            elseif ($daemonDead) { $needDeploy = $true }

            if ($needDeploy) {
                if (((Get-Date) - $lastDeploy).TotalSeconds -lt $CooldownSec) {
                    Start-Sleep -Seconds $IntervalSec
                    continue
                }
                if ($daemonDead) { Log "daemon not running, deploying" }
                else            { Log "deploying after reboot" }

                # NOTE: do not use '*>> $logFile' here. PowerShell 5.1's
                # redirection writes UTF-16LE while Log() writes UTF-8, and the
                # two interleave into unreadable text. Capture and route through
                # Log() so the whole file stays one encoding.
                $deployArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'install.ps1'))
                if ($Serial) { $deployArgs += @('-Serial', $Serial) }   # multi-device: install.ps1 exits 1 without it
                $deployOut = & powershell @deployArgs 2>&1
                foreach ($ln in $deployOut) {
                    $s = "$ln".TrimEnd()
                    if ($s) { Log ("  | " + $s) }
                }
                $lastDeploy = Get-Date

                Start-Sleep -Seconds 3
                $alive2 = (& $adb @adbArgv shell 'p=$(cat /data/local/tmp/petd.pid 2>/dev/null); if [ -n "$p" ] && kill -0 $p 2>/dev/null; then echo YES; else echo NO; fi' 2>$null)
                if ("$alive2" -match 'YES') { Log "deploy OK" } else { Log "deploy FAILED (daemon still not alive)" }
            }

            if ($boot) { $lastBoot = $boot }
        } catch {
            Log "loop error: $($_.Exception.Message)"
        }
        Start-Sleep -Seconds $IntervalSec
    }
} finally {
    Remove-Item $lock -ErrorAction SilentlyContinue
    Log "stopped"
}
