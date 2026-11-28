# run.ps1 - offline unit test for the gesture parser (petgest.sh)
# Feeds synthetic getevent streams into petgest.sh and checks the detected swipe.
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads .ps1 as GBK and
# chokes on UTF-8 Chinese text (same trap as build.ps1).
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File run.ps1
#
# adb lookup order: $env:ADB -> PATH -> ..\..\tools\platform-tools\adb.exe

function Resolve-Adb {
    if ($env:ADB -and (Test-Path $env:ADB)) { return $env:ADB }
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $bundled = Join-Path $PSScriptRoot "..\..\tools\platform-tools\adb.exe"
    if (Test-Path $bundled) { return (Resolve-Path $bundled).Path }
    return $null
}

$adb = Resolve-Adb
if (-not $adb) {
    Write-Host "ERROR: adb not found. Put it on PATH or set `$env:ADB."
    exit 1
}
$root = $PSScriptRoot
$dev  = "/data/local/tmp/petdt"

& $adb shell "mkdir -p $dev" | Out-Null
& $adb push "$root\..\petgest.sh" "$dev/petgest.sh" | Out-Null

$cases = @(
    @{ f = '1_two_finger_up.txt';       want = 'SWIPE_UP'   },
    @{ f = '2_two_finger_down.txt';     want = 'SWIPE_DOWN' },
    @{ f = '3_single_finger_up.txt';    want = ''           },
    @{ f = '4_two_finger_sideways.txt'; want = ''           },
    @{ f = '5_two_taps.txt';            want = ''           },
    @{ f = '6_two_finger_nudge.txt';    want = ''           },
    @{ f = '7_staggered_fingers.txt';   want = 'SWIPE_UP'   },
    @{ f = '8_one_lifts_early.txt';     want = 'SWIPE_UP'   }
)

$fail = 0
foreach ($c in $cases) {
    & $adb push "$root\$($c.f)" "$dev/e.txt" | Out-Null
    $out = (& $adb shell "sh $dev/petgest.sh < $dev/e.txt" 2>&1) -join "`n"
    $got = $out.Trim()
    if ($got -eq $c.want) {
        "PASS  $($c.f.PadRight(26)) -> '$got'"
    } else {
        "FAIL  $($c.f.PadRight(26)) -> '$got'   (expected '$($c.want)')"
        $fail++
    }
}

"----"
if ($fail -eq 0) { "all $($cases.Count) cases passed" } else { "$fail case(s) failed" }
exit $fail
