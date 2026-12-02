$ErrorActionPreference = "Continue"

# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads scripts as ANSI
# (GBK here), so UTF-8 Chinese comments get mangled and can break the parser.
#
# Build rearpet.apk from source.
#
# Toolchain resolution (first hit wins):
#   Android SDK : $env:ANDROID_HOME  -> $env:ANDROID_SDK_ROOT -> .\sdk
#   JDK         : $env:JAVA_HOME     -> .\toolchain\jdk
#   build-tools : newest version found under <sdk>\build-tools
#   platform    : newest android-NN under <sdk>\platforms
#
# So on the original dev box (bundled sdk/ + toolchain/) it just works, and on
# a machine with Android Studio installed it picks up the usual env vars.

$root = $PSScriptRoot
$app  = Join-Path $root "app"

function Resolve-Sdk {
    foreach ($p in @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, (Join-Path $root "sdk"))) {
        if ($p -and (Test-Path (Join-Path $p "build-tools"))) { return $p }
    }
    return $null
}

function Resolve-Jdk {
    foreach ($p in @($env:JAVA_HOME, (Join-Path $root "toolchain\jdk"))) {
        if ($p -and (Test-Path (Join-Path $p "bin\javac.exe"))) { return $p }
    }
    return $null
}

$sdk = Resolve-Sdk
if (-not $sdk) {
    Write-Host "ERROR: Android SDK not found."
    Write-Host "  Set ANDROID_HOME, or place the SDK at .\sdk"
    exit 1
}

$javaHome = Resolve-Jdk
if (-not $javaHome) {
    Write-Host "ERROR: JDK not found."
    Write-Host "  Set JAVA_HOME, or place a JDK at .\toolchain\jdk"
    exit 1
}

# newest build-tools / platform
$btDir = Get-ChildItem (Join-Path $sdk "build-tools") -Directory |
    Sort-Object { [version]($_.Name -replace '[^0-9.]','') } -Descending |
    Select-Object -First 1
if (-not $btDir) { Write-Host "ERROR: no build-tools in $sdk"; exit 1 }

$platDir = Get-ChildItem (Join-Path $sdk "platforms") -Directory -Filter "android-*" |
    Sort-Object { [int]($_.Name -replace '[^0-9]','') } -Descending |
    Select-Object -First 1
if (-not $platDir) { Write-Host "ERROR: no platforms/android-* in $sdk"; exit 1 }

$bt = $btDir.FullName
$androidJar = Join-Path $platDir.FullName "android.jar"
$javaBin = Join-Path $javaHome "bin"
$env:JAVA_HOME = $javaHome
$env:Path = "$javaBin;$env:Path"

$minSdk = 30
$targetSdk = [int]($platDir.Name -replace '[^0-9]','')

Write-Host ("SDK    : {0}" -f $sdk)
Write-Host ("JDK    : {0}" -f $javaHome)
Write-Host ("tools  : {0}" -f $btDir.Name)
Write-Host ("android: {0}" -f $platDir.Name)
Write-Host ""

$out = Join-Path $app "build"
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $out "classes") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $out "dex")     | Out-Null

Write-Host "[1/6] aapt2 link"
& (Join-Path $bt "aapt2.exe") link `
    -o (Join-Path $out "base.apk") `
    --manifest (Join-Path $app "AndroidManifest.xml") `
    -I $androidJar `
    --min-sdk-version $minSdk `
    --target-sdk-version $targetSdk
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

Write-Host "[2/6] javac"
$srcs = @(Get-ChildItem -Path (Join-Path $app "src") -Recurse -Filter *.java | ForEach-Object { $_.FullName })
$javacArgv = @('-source','8','-target','8','-encoding','UTF-8','-nowarn',
               '-classpath', $androidJar, '-d', (Join-Path $out "classes"))
$javacArgv += $srcs
& (Join-Path $javaBin "javac.exe") @javacArgv
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

Write-Host "[3/6] d8"
$classes = @(Get-ChildItem -Path (Join-Path $out "classes") -Recurse -Filter *.class | ForEach-Object { $_.FullName })
$d8Argv = @('--lib', $androidJar, '--min-api', "$minSdk", '--output', (Join-Path $out "dex"))
$d8Argv += $classes
& (Join-Path $bt "d8.bat") @d8Argv
if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

Write-Host "[4/6] pack dex + assets"
& (Join-Path $javaBin "jar.exe") uf (Join-Path $out "base.apk") -C (Join-Path $out "dex") classes.dex
if ($LASTEXITCODE -ne 0) { throw "jar failed" }

# Assets must be added with forward-slash names by zipfile.
# aapt2 -A on Windows writes backslash names ("pet\index.html"), which makes
# both file:///android_asset and AssetManager.open() fail with not-found.
& python (Join-Path $root "tools\pack_assets.py") (Join-Path $out "base.apk") (Join-Path $root "server\pet")
if ($LASTEXITCODE -ne 0) { throw "pack_assets failed" }

Write-Host "[5/6] zipalign"
& (Join-Path $bt "zipalign.exe") -p -f 4 (Join-Path $out "base.apk") (Join-Path $out "aligned.apk")
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

Write-Host "[6/6] sign"
$ks = Join-Path $root "debug.keystore"
if (-not (Test-Path $ks)) {
    Write-Host "      generating debug keystore"
    & (Join-Path $javaBin "keytool.exe") -genkeypair -keystore $ks -alias rearpet `
        -keyalg RSA -keysize 2048 -validity 10000 `
        -storepass android -keypass android -dname "CN=rearpet, OU=dev, O=rearpet, C=CN" | Out-Null
}
$apk = Join-Path $root "rearpet.apk"
& (Join-Path $bt "apksigner.bat") sign --ks $ks --ks-pass pass:android --key-pass pass:android `
    --out $apk (Join-Path $out "aligned.apk")
if ($LASTEXITCODE -ne 0) { throw "apksigner failed" }
& (Join-Path $bt "apksigner.bat") verify $apk | Out-Null
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed" }

Write-Host ""
Write-Host ("OK  ->  {0}  ({1} KB)" -f $apk, [math]::Round((Get-Item $apk).Length/1KB,1))
