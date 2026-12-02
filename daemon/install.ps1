# install.ps1 - deploy / restart the rear-screen pet daemon on the phone
# ASCII-only on purpose: Windows PowerShell 5.1 reads .ps1 as GBK.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Stop
#
# Steps:
#   0. locate adb, make sure exactly one phone is connected
#   1. push petgest.sh + petd.sh to /data/local/tmp
#   2. kill every old petd (plus its getevent/logcat children)
#   3. place the pet on display 1 via am display move-stack
#   4. start the daemon detached and verify it is alive
#
# adb lookup order: $env:ADB -> PATH -> ..\tools\platform-tools\adb.exe

param(
    [switch]$Stop,
    [string]$Serial = ""
)

$root = Split-Path $PSScriptRoot -Parent
$tmp  = "/data/local/tmp"

function Say($m) { Write-Host $m }

# --- locate adb -------------------------------------------------------------
function Resolve-Adb {
    if ($env:ADB -and (Test-Path $env:ADB)) { return $env:ADB }
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $bundled = Join-Path $root "tools\platform-tools\adb.exe"
    if (Test-Path $bundled) { return $bundled }
    return $null
}

$adb = Resolve-Adb
if (-not $adb) {
    Say "ERROR: adb not found."
    Say "  Install Android platform-tools and put adb on PATH,"
    Say "  or set `$env:ADB, or place it at tools\platform-tools\adb.exe"
    Say "  https://developer.android.com/studio/releases/platform-tools"
    exit 1
}
Say ("adb : " + $adb)

$adbArgv = @()
if ($Serial) { $adbArgv = @('-s', $Serial) }

# --- 0. device check --------------------------------------------------------
$devices = (& $adb @adbArgv devices 2>$null) | Select-String -Pattern '\sdevice$' | ForEach-Object { $_.Line.Trim() }
if ($devices.Count -eq 0) {
    Say "ERROR: no device in 'adb devices'."
    Say "  Enable USB debugging on the phone, plug it in, accept the RSA prompt."
    exit 1
}
if ($devices.Count -gt 1 -and -not $Serial) {
    Say "ERROR: more than one device connected. Re-run with -Serial <id>:"
    $devices | ForEach-Object { Say ("  " + $_) }
    exit 1
}
Say ("device : " + $devices[0])

if ($Stop) {
    & $adb @adbArgv shell "sh $tmp/petd.sh --kill" | Out-Null
    Say "petd stopped"
    exit 0
}

# --- 0b. is the app installed? ---------------------------------------------
$pkg = (& $adb @adbArgv shell "pm list packages com.rearpet.pet" 2>$null)
if (-not ($pkg -match 'com\.rearpet\.pet')) {
    Say "WARN: com.rearpet.pet is not installed. The daemon will start,"
    Say "      but 'am start' will fail until you install rearpet.apk."
}

# --- 0c. reverse tunnel lets the page come from the PC ----------------------
& $adb @adbArgv reverse tcp:8080 tcp:8080 | Out-Null

# --- 1. push ---------------------------------------------------------------
& $adb @adbArgv push "$PSScriptRoot\petgest.sh" "$tmp/petgest.sh" | Out-Null
& $adb @adbArgv push "$PSScriptRoot\petd.sh"    "$tmp/petd.sh"    | Out-Null
& $adb @adbArgv shell "chmod 755 $tmp/petgest.sh $tmp/petd.sh" | Out-Null
Say "[1/4] pushed petgest.sh + petd.sh"

# --- 2. kill old daemons ---------------------------------------------------
& $adb @adbArgv shell "sh $tmp/petd.sh --kill" | Out-Null
& $adb @adbArgv shell "rm -f $tmp/petwd.sh $tmp/petwd.log" | Out-Null
Say "[2/4] old daemons removed"

# --- 3. put the pet on display 1 ------------------------------------------
$placed = (& $adb @adbArgv shell "sh $tmp/petd.sh --place" 2>$null) -join " "
Say ("[3/4] place -> " + $placed.Trim())

# --- 4. start daemon detached ---------------------------------------------
& $adb @adbArgv shell "nohup sh $tmp/petd.sh >/dev/null 2>&1 &" | Out-Null
Start-Sleep -Milliseconds 1500
Say "[4/4] daemon launch requested"

# --- verify ----------------------------------------------------------------
# NOTE: single-quoted PowerShell strings keep $(...) for the device shell.
$alive = (& $adb @adbArgv shell 'p=$(cat /data/local/tmp/petd.pid 2>/dev/null); if [ -n "$p" ] && kill -0 $p 2>/dev/null; then echo YES; else echo NO; fi' 2>$null)
Say ""
Say ("daemon alive : " + $alive)
Say ("mode file    : " + (& $adb @adbArgv shell "cat $tmp/pet.mode" 2>$null))
Say ("touch probe  : " + (& $adb @adbArgv shell "sh $tmp/petd.sh --probe" 2>$null))
Say ("pet task     : " + (& $adb @adbArgv shell "am stack list" 2>$null | Select-String 'com.rearpet.pet' | Select-Object -First 1 | ForEach-Object { $_.Line.Trim() }))
Say ""
Say "--- petd.log (tail) ---"
& $adb @adbArgv shell "tail -8 $tmp/petd.log" 2>$null

# A successful deploy means the user wants the pet running. Clear the
# "paused on purpose" flag so autorecover.ps1 may resume watching.
# NOTE: this comment must stay ASCII. PS 5.1 decodes .ps1 as GBK, and a UTF-8
# Chinese comment here ate the line break and swallowed the rm command below.
#
# Also VERIFY the rm: on external storage the delete can silently fail (FUSE
# ownership), and a leftover flag does not break anything visible -- it just
# makes the watchdog skip every tick forever, which is very hard to notice.
# Seen for real: paused was still there after a deploy, watchdog sat idle.
$pausedPath = "/storage/emulated/0/Android/data/com.rearpet.pet/files/paused"
& $adb @adbArgv shell "rm -f $pausedPath" 2>$null | Out-Null
$stillPaused = & $adb @adbArgv shell "ls $pausedPath 2>/dev/null" 2>$null
if ("$stillPaused" -match 'paused') {
    # second attempt, and say so loudly instead of pretending it worked
    & $adb @adbArgv shell "rm -f $pausedPath" 2>$null | Out-Null
    $stillPaused = & $adb @adbArgv shell "ls $pausedPath 2>/dev/null" 2>$null
}

# RACE: the old petd writes that flag from its own kill handler, and that write
# can land AFTER the rm above (we watched it happen: rm reported clean, then the
# flag was back a few seconds later). So do the delete once more at the very end,
# after the old processes are certainly gone, and give the handler a moment.
Start-Sleep -Milliseconds 800
& $adb @adbArgv shell "rm -f $pausedPath" 2>$null | Out-Null
Start-Sleep -Milliseconds 300
$stillPaused = & $adb @adbArgv shell "ls $pausedPath 2>/dev/null" 2>$null
Say ""
if ("$stillPaused" -match 'paused') {
    Say "WARNING: could not clear the paused flag at $pausedPath"
    Say "         autorecover.ps1 will keep skipping. Remove it by hand, or"
    Say "         run: adb shell rm -f $pausedPath"
} else {
    Say "(autorecover: paused flag cleared - the watchdog may resume)"
}
