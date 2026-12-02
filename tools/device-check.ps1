# device-check.ps1 - on-device acceptance for rearpet (ASCII only: PS 5.1 reads .ps1 as GBK)
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\device-check.ps1
#   ... -Seconds 40        how long to watch the nudge log (default 40)
#   ... -SkipBridgeTest    do not kill/restart the bridge
#
# Checks, in order:
#   0. one device, rear display id, adb reverse
#   1. pet task actually on the rear display AND the screen is awake
#   2. native nudge keeps ticking (nudge #N acked=... every 10s, streak stays 0)
#   3. the page renders each state (screenshots via /set, then restored)
#   4. bridge killed -> page must keep playing (not frozen); bridge back -> reconnects
#
# Everything it changes on the phone is restored (state -> working/whatever DSH pushes).
# Requires the bridge on 8080 and the plugin installed (dsh-plugin/rearpet-dsh-bridge).

param(
    [int]$Seconds = 40,
    [switch]$SkipBridgeTest,
    [string]$Serial = ""
)

$ErrorActionPreference = "Continue"
$root = Split-Path $PSScriptRoot -Parent
$adb = $env:ADB
if (-not $adb -or -not (Test-Path $adb)) { $adb = Join-Path $root "tools\platform-tools\adb.exe" }
if (-not (Test-Path $adb)) { Write-Host "ERROR: adb not found (set `$env:ADB)"; exit 1 }

$serialArg = @()
if ($Serial) { $serialArg = @("-s", $Serial) }
function A { param([string[]]$argv) & $adb @serialArg @argv }

$tmp = Join-Path $root ".tmp"
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

$fails = 0

# Only kill what is actually our bridge: node.exe running server.js.
function Test-IsOurBridge {
    param([int]$ProcessId)
    try {
        $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $ProcessId) -ErrorAction Stop
        if (-not $p) { return $false }
        if ($p.Name -notmatch '^node(\.exe)?$') { return $false }
        return ($p.CommandLine -match 'server\.js')
    } catch { return $false }
}
function Ok($m)   { Write-Host ("PASS  " + $m) }
function Bad($m)  { Write-Host ("FAIL  " + $m); $script:fails++ }
function Info($m) { Write-Host ("      " + $m) }

# --- 0. device + rear display ------------------------------------------------
$devs = @(A @("devices") | Select-String -Pattern "\sdevice$")
if ($devs.Count -eq 0) { Write-Host "ERROR: no device"; exit 1 }
$devNames = (($devs | ForEach-Object { $_.Line.Trim() }) -join ", ")
Info ("device: " + $devNames)

$dispRaw = (A @("shell", "dumpsys SurfaceFlinger --display-id")) -join "`n"
$rearIds = [regex]::Matches($dispRaw, "Display (4630946457447247\d+)") | ForEach-Object { $_.Groups[1].Value }
$rear = $rearIds | Select-Object -Last 1
if (-not $rear) { Write-Host "ERROR: cannot find rear display id"; exit 1 }
Info ("rear display id: " + $rear)

$rev = (A @("reverse", "--list")) -join "`n"
if ($rev -match "8080") { Ok "adb reverse 8080 present" } else { Bad "adb reverse 8080 missing (run: adb reverse tcp:8080 tcp:8080)" }

# --- 1. pet on screen -------------------------------------------------------
& $adb @serialArg logcat -c | Out-Null

Write-Host ""
Write-Host "[1/4] put the pet on the rear display"
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root "daemon\install.ps1") 2>&1 |
    Select-String -Pattern "place|alive|pet task" | ForEach-Object { Info $_.Line.Trim() }
Start-Sleep -Seconds 4

$stack = (A @("shell", "am stack list | grep -i rearpet")) -join "`n"
$visible = $stack -match "visible=true"
if ($visible) { Ok "pet task on screen (visible=true)" } else { Bad "pet task not visible: $stack" }

$shot = Join-Path $tmp "dev-awake.png"
A @("shell", "screencap -d $rear -p /sdcard/awake.png") | Out-Null
A @("pull", "/sdcard/awake.png", $shot) | Out-Null
$size = 0
if (Test-Path $shot) { $size = (Get-Item $shot).Length }
if ($size -gt 8000) { Ok ("rear screen has content (" + [math]::Round($size/1KB) + " KB png)") }
else { Bad "rear screen looks blank/off ($size bytes) - double-tap the rear screen to wake it" }

# --- 2. nudge cadence -------------------------------------------------------
Write-Host ""
Write-Host ("[2/4] watch native nudge for " + $Seconds + "s")
$lc = Join-Path $tmp "device-check-logcat.txt"
if (Test-Path $lc) { Remove-Item $lc -Force }
$p = Start-Process -FilePath $adb -ArgumentList (@($serialArg) + @("logcat", "-s", "rearpet")) -RedirectStandardOutput $lc -NoNewWindow -PassThru
Start-Sleep -Seconds $Seconds
try { Stop-Process -Id $p.Id -Force } catch {}

$lines = @()
if (Test-Path $lc) { $lines = Get-Content $lc }
$nudges = $lines | Where-Object { $_ -match "nudge #(\d+)" }
if ($nudges.Count -eq 0) {
    Bad "no nudge lines in $Seconds s (nudge only runs while the pet page is shown)"
} else {
    $nudges | ForEach-Object { Info ($_.Substring([Math]::Max(0, $_.Length - 150))) }
    $maxN = 0
    foreach ($n in $nudges) { $m = [regex]::Match($n, "nudge #(\d+)"); if ($m.Success) { $maxN = [Math]::Max($maxN, [int]$m.Groups[1].Value) } }
    $expected = [math]::Floor($Seconds / 10)
    if ($maxN -ge $expected) { Ok ("nudge kept ticking up to #" + $maxN + " (expected >= #" + $expected + ")") }
    else { Bad ("nudge stalled at #" + $maxN + ", expected >= #" + $expected) }

    $lastStreak = 0
    foreach ($n in $nudges) { $m = [regex]::Match($n, "streak=(\d+)"); if ($m.Success) { $lastStreak = [int]$m.Groups[1].Value } }
    if ($lastStreak -le 2) { Ok ("webview callbacks healthy (last streak=" + $lastStreak + ")") }
    else { Bad ("webview callbacks dropped (last streak=" + $lastStreak + ")") }

    $breakers = $lines | Where-Object { $_ -match "broke free|poll was stuck" }
    if ($breakers) { Info ("breaker fired: " + $breakers.Count + " time(s) - that is the self-heal working") }
}

# --- 3. rendering of each state --------------------------------------------
Write-Host ""
Write-Host "[3/4] screenshot each state on the real rear screen"
function Set-State([string]$s) {
    try { Invoke-WebRequest ("http://127.0.0.1:8080/set?state=" + $s) -UseBasicParsing -TimeoutSec 3 | Out-Null } catch {}
}
foreach ($st in @("working", "waiting", "asking", "done", "error")) {
    Set-State $st
    Start-Sleep -Milliseconds 2800
    $f = Join-Path $tmp ("dev-state-" + $st + ".png")
    A @("shell", "screencap -d $rear -p /sdcard/s.png") | Out-Null
    A @("pull", "/sdcard/s.png", $f) | Out-Null
    $sz = 0
    if (Test-Path $f) { $sz = (Get-Item $f).Length }
    if ($sz -gt 8000) { Ok ("state " + $st + " rendered -> " + $f) } else { Bad ("state " + $st + " screenshot blank") }
}
Set-State "working"

# --- 4. bridge down / up ----------------------------------------------------
if (-not $SkipBridgeTest) {
    Write-Host ""
    Write-Host "[4/4] kill the bridge, the pet must keep playing (not freeze)"
    $node = (Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue).OwningProcess |
        Select-Object -First 1
    if (-not $node) {
        Bad "no process listening on 8080"
    } elseif (-not (Test-IsOurBridge $node)) {
        # 8080 might be held by an unrelated program. This used to call
        # Stop-Process unconditionally, i.e. the acceptance script could kill
        # something the user cares about.
        Bad ("port 8080 is held by pid " + $node + ", which is not our bridge - skipped the kill test")
    } else {
        Info ("bridge pid " + $node + " -> stopping")
        Stop-Process -Id $node -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 12

        $a = Join-Path $tmp "dev-down-1.png"
        A @("shell", "screencap -d $rear -p /sdcard/d1.png") | Out-Null
        A @("pull", "/sdcard/d1.png", $a) | Out-Null
        Start-Sleep -Seconds 3
        $b = Join-Path $tmp "dev-down-2.png"
        A @("shell", "screencap -d $rear -p /sdcard/d2.png") | Out-Null
        A @("pull", "/sdcard/d2.png", $b) | Out-Null

        if ((Test-Path $a) -and (Test-Path $b)) {
            $ha = (Get-FileHash $a -Algorithm MD5).Hash
            $hb = (Get-FileHash $b -Algorithm MD5).Hash
            if ($ha -ne $hb) { Ok "page still animating with the bridge down (frames differ)" }
            else { Bad "two frames identical 3s apart - page may be frozen" }
        } else { Bad "could not capture the rear screen while the bridge was down" }

        $rearpet = @()
        if (Test-Path $lc) { $rearpet = Get-Content $lc }
        Info "restarting bridge"
        Start-Process -FilePath "node" -ArgumentList @("server.js") -WorkingDirectory (Join-Path $root "server") -WindowStyle Hidden | Out-Null
        Start-Sleep -Seconds 6
        try {
            $st = (Invoke-WebRequest "http://127.0.0.1:8080/status" -UseBasicParsing -TimeoutSec 4).Content
            Ok ("bridge back: " + $st.Substring(0, [Math]::Min(90, $st.Length)))
        } catch { Bad "bridge did not come back" }
    }
}

Write-Host ""
if ($fails -eq 0) { Write-Host "RESULT: PASS" } else { Write-Host ("RESULT: FAIL (" + $fails + " checks)") }
exit $(if ($fails -eq 0) { 0 } else { 1 })
