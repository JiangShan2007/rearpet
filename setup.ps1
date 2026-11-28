# setup.ps1 - one-shot installer for rearpet
# ASCII-only on purpose: Windows PowerShell 5.1 reads .ps1 as GBK.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 -WithServer
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 -SkipApk
#
# Does:
#   1. locate adb, check the phone is connected
#   2. install rearpet.apk (if present in this folder)
#   3. deploy the phone-side daemon (daemon/install.ps1)
#   4. optionally start the PC page server (needs Node.js)
#
# After this: double-tap the rear screen to wake it, then two-finger swipe UP.

param(
    [switch]$SkipApk,
    [switch]$WithServer,
    [string]$Serial = ""
)

$ErrorActionPreference = "Continue"
$root = $PSScriptRoot
function Say($m) { Write-Host $m }

Say "=== rearpet setup ==="
Say ""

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
    Say "[X] adb not found."
    Say "    Install platform-tools and put it on PATH:"
    Say "    https://developer.android.com/studio/releases/platform-tools"
    Say "    (or set `$env:ADB, or drop it at tools\platform-tools\adb.exe)"
    exit 1
}
Say ("adb    : " + $adb)

$adbArgv = @()
if ($Serial) { $adbArgv = @('-s', $Serial) }

# --- device check -----------------------------------------------------------
$devices = (& $adb @adbArgv devices 2>$null) | Select-String -Pattern '\sdevice$' | ForEach-Object { $_.Line.Trim() }
if ($devices.Count -eq 0) {
    Say "[X] No device. Enable USB debugging, plug in, and accept the RSA prompt."
    exit 1
}
if ($devices.Count -gt 1 -and -not $Serial) {
    Say "[X] Multiple devices. Re-run with -Serial <id>:"
    $devices | ForEach-Object { Say ("    " + $_) }
    exit 1
}
Say ("device : " + $devices[0])
Say ""

# --- install APK ------------------------------------------------------------
$apk = Join-Path $root "rearpet.apk"
if ($SkipApk) {
    Say "[1/3] APK install skipped (-SkipApk)"
} elseif (Test-Path $apk) {
    Say "[1/3] installing rearpet.apk ..."
    $r = (& $adb @adbArgv install -r $apk 2>&1) -join " "
    if ($r -match 'Success') {
        Say "      ok"
    } else {
        Say "      FAILED: $r"
        Say "      If it says INSTALL_FAILED_UPDATE_INCOMPATIBLE, uninstall first:"
        Say "        adb uninstall com.rearpet.pet"
    }
} else {
    Say "[1/3] rearpet.apk not found in this folder - skipping."
    Say "      Download it from the Releases page, put it next to setup.ps1,"
    Say "      and re-run. (Or build it: .\build.ps1)"
}

# --- deploy daemon ----------------------------------------------------------
Say ""
Say "[2/3] deploying phone-side daemon ..."
$install = Join-Path $root "daemon\install.ps1"
if (-not (Test-Path $install)) {
    Say "[X] daemon\install.ps1 missing. Is this the repo root?"
    exit 1
}
$iargs = @('-NoProfile','-ExecutionPolicy','Bypass','-File',$install)
if ($Serial) { $iargs += @('-Serial', $Serial) }
& powershell @iargs

# --- optional server --------------------------------------------------------
Say ""
if ($WithServer) {
    Say "[3/3] starting PC page server ..."
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) {
        Say "[X] Node.js not found. Install it from https://nodejs.org/"
        Say "    (Not required - the APK has a built-in offline copy of the page.)"
    } else {
        $env:REARPET_ADB = $adb
        Start-Process $node.Source -ArgumentList "server.js" `
            -WorkingDirectory (Join-Path $root "server") -WindowStyle Hidden
        Start-Sleep -Milliseconds 800
        Say "      http://127.0.0.1:8080/pet/index.html"
        Say "      (started hidden; kill with: Get-Process node | Stop-Process)"
    }
} else {
    Say "[3/3] PC page server skipped (add -WithServer to enable)."
    Say "      The APK ships with an offline copy, so this is optional."
}

Say ""
Say "=== done ==="
Say "Next: double-tap the REAR screen to wake it, then two-finger swipe UP."
Say "Logs: adb shell tail -f /data/local/tmp/petd.log"
