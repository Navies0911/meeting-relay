<#
.SYNOPSIS
    Builds meeting-relay-win-helper.exe (Windows 10/11 native audio & detection helper).
.DESCRIPTION
    Auto-discovers Visual Studio 2022 / Build Tools (vcvars64.bat) when cl.exe is
    not on PATH. Works locally (e.g. F:\DevTools\VS2022BuildTools) and on GitHub
    Actions windows-latest runners.

    Outputs:
      - native/win-helper/build/Release/meeting-relay-win-helper.exe
      - native/win-helper/dist/meeting-relay-win-helper.exe (distribution copy)
#>
[CmdletBinding()]
param(
    [ValidateSet("Release", "Debug")]
    [string]$Config = "Release",
    [switch]$Clean
)

$ErrorActionPreference = "Stop"

# Ensure English MSVC diagnostic prefix so Ninja suppresses /showIncludes noise on non-English Windows.
if (-not $env:VSLANG) {
    $env:VSLANG = "1033"
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BuildDir  = Join-Path $ScriptDir "build"
$DistDir   = Join-Path $ScriptDir "dist"

function Find-VcVars64 {
    $candidates = @()

    # 1. Try vswhere.exe (finds both full Visual Studio and Build Tools via -products *)
    $vswherePaths = @(
        (Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"),
        (Join-Path $env:ProgramFiles "Microsoft Visual Studio\Installer\vswhere.exe")
    )
    foreach ($vswhere in $vswherePaths) {
        if ($vswhere -and (Test-Path $vswhere)) {
            try {
                $installPaths = & $vswhere -all -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
                if (-not $installPaths) {
                    $installPaths = & $vswhere -all -products * -property installationPath 2>$null
                }
                foreach ($p in $installPaths) {
                    if ($p) {
                        $vc = Join-Path $p "VC\Auxiliary\Build\vcvars64.bat"
                        if (Test-Path $vc) { $candidates += $vc }
                    }
                }
            } catch {
                # Ignore and fall through to static candidates
            }
        }
    }

    # 2. Well-known fallback paths (local dev machines & CI runners)
    $knownRoots = @(
        "F:\DevTools\VS2022BuildTools",
        "C:\Program Files\Microsoft Visual Studio\2022\Enterprise",
        "C:\Program Files\Microsoft Visual Studio\2022\Professional",
        "C:\Program Files\Microsoft Visual Studio\2022\Community",
        "C:\Program Files\Microsoft Visual Studio\2022\BuildTools",
        "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools"
    )
    foreach ($root in $knownRoots) {
        $vc = Join-Path $root "VC\Auxiliary\Build\vcvars64.bat"
        if (Test-Path $vc) { $candidates += $vc }
    }

    return ($candidates | Select-Object -Unique | Select-Object -First 1)
}

function Import-VcVars64 {
    param([string]$VcVarsPath)
    Write-Host "[win-helper] Importing MSVC x64 environment from: $VcVarsPath"
    $envLines = cmd.exe /c "`"$VcVarsPath`" >nul && set"
    if ($LASTEXITCODE -ne 0) {
        throw "vcvars64.bat failed with exit code $LASTEXITCODE"
    }
    foreach ($line in $envLines) {
        if ($line -match '^([^=]+)=(.*)$') {
            [System.Environment]::SetEnvironmentVariable($matches[1], $matches[2], "Process")
        }
    }
}

if ($Clean -and (Test-Path $BuildDir)) {
    Write-Host "[win-helper] Cleaning $BuildDir"
    Remove-Item -Recurse -Force $BuildDir
}

# Ensure cmake is available
$cmakeCmd = Get-Command cmake -ErrorAction SilentlyContinue
if (-not $cmakeCmd) {
    throw "cmake was not found on PATH. Install CMake 3.20+ and retry."
}

$ninjaCmd = Get-Command ninja -ErrorAction SilentlyContinue
$clCmd    = Get-Command cl.exe -ErrorAction SilentlyContinue

if (-not $clCmd) {
    $vcvars = Find-VcVars64
    if ($vcvars) {
        Import-VcVars64 -VcVarsPath $vcvars
        $clCmd = Get-Command cl.exe -ErrorAction SilentlyContinue
    }
}

# Pick generator: prefer Ninja when both ninja and cl.exe are ready; else fall back to VS 17 2022
$useNinja = ($null -ne $ninjaCmd) -and ($null -ne $clCmd)

if (-not (Test-Path $BuildDir)) {
    New-Item -ItemType Directory -Path $BuildDir | Out-Null
}

# If switching generators on an existing build dir, clear CMakeCache.txt safely
$cacheFile = Join-Path $BuildDir "CMakeCache.txt"
if (Test-Path $cacheFile) {
    $cacheText = Get-Content -Raw $cacheFile
    $isCachedNinja = $cacheText -match 'CMAKE_GENERATOR:INTERNAL=Ninja'
    if (($useNinja -and -not $isCachedNinja) -or (-not $useNinja -and $isCachedNinja)) {
        Write-Host "[win-helper] Generator changed; cleaning $BuildDir"
        Remove-Item -Recurse -Force $BuildDir
        New-Item -ItemType Directory -Path $BuildDir | Out-Null
    }
}

if ($useNinja) {
    Write-Host "[win-helper] Configuring with Ninja ($Config)..."
    & cmake -S $ScriptDir -B $BuildDir -G Ninja "-DCMAKE_BUILD_TYPE=$Config"
    if ($LASTEXITCODE -ne 0) { throw "CMake configure failed ($LASTEXITCODE)" }

    Write-Host "[win-helper] Building ($Config)..."
    & cmake --build $BuildDir
    if ($LASTEXITCODE -ne 0) { throw "CMake build failed ($LASTEXITCODE)" }
} else {
    Write-Host "[win-helper] Configuring with Visual Studio 17 2022 x64 ($Config)..."
    & cmake -S $ScriptDir -B $BuildDir -G "Visual Studio 17 2022" -A x64
    if ($LASTEXITCODE -ne 0) { throw "CMake configure failed ($LASTEXITCODE)" }

    Write-Host "[win-helper] Building ($Config)..."
    & cmake --build $BuildDir --config $Config
    if ($LASTEXITCODE -ne 0) { throw "CMake build failed ($LASTEXITCODE)" }
}

$exeOut = Join-Path (Join-Path $BuildDir $Config) "meeting-relay-win-helper.exe"
if (-not (Test-Path $exeOut)) {
    throw "Expected output binary not found at $exeOut"
}

if (-not (Test-Path $DistDir)) {
    New-Item -ItemType Directory -Path $DistDir | Out-Null
}
$distExe = Join-Path $DistDir "meeting-relay-win-helper.exe"
Copy-Item -Path $exeOut -Destination $distExe -Force

$sizeKB = [math]::Round((Get-Item $exeOut).Length / 1024, 1)
Write-Host "[win-helper] Build succeeded ($sizeKB KB):"
Write-Host "  Primary: $exeOut"
Write-Host "  Dist:    $distExe"
