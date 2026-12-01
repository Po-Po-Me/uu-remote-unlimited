<#
.SYNOPSIS
    Apply or restore the UU Remote entitlement patch set.

.DESCRIPTION
    Verifies the client build against the shipped manifest, keeps a byte-exact
    backup (GameViewer.exe.uu-original / GameViewerServer.exe.uu-original) and
    patches the shared paid-entitlement predicates so the client stops capping
    picture quality, frame rate, bitrate and input features.

    Nothing outside the client directory is touched: no registry writes, no
    services, no drivers, no hosts or firewall changes, no traffic redirection.

.PARAMETER InstallDir
    UU Remote install directory, e.g. "D:\Netease\GameViewer".
    Auto-detected from the registry and the default paths when omitted.

.PARAMETER Restore
    Restore the original binaries from the .uu-original backups.

.PARAMETER DryRun
    Report what would change and write nothing.

.PARAMETER Manifest
    Explicit manifest path. Defaults to the newest patches/uu-remote-*.json.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\patch.ps1
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\patch.ps1 -InstallDir "D:\Netease\GameViewer" -DryRun
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\patch.ps1 -Restore
#>
[CmdletBinding()]
param(
    [string]${InstallDir = "",
    [switch]${Restore,
    [switch]${DryRun,
    [string]${Manifest = ""
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

function Find-InstallDir {
    $keys = @(
        "HKLM:\SOFTWARE\WOW6432Node\Netease\GameViewer",
        "HKLM:\SOFTWARE\Netease\GameViewer",
        "HKCU:\SOFTWARE\Netease\GameViewer"
    )
    foreach ($key in $keys) {
        if (-not (Test-Path $key)) { continue }
        foreach ($prop in @("InstallPath", "InstallDir", "Path")) {
            $v = (Get-ItemProperty -Path $key -Name $prop -ErrorAction SilentlyContinue).$prop
            if ($v -and (Test-Path (Join-Path $v "GameViewer.exe"))) { return $v }
        }
    }
    $programFilesX86 = ${[Environment]::GetEnvironmentVariable('ProgramFiles(x86)')}
    $defaults = @(
        (Join-Path $env:ProgramFiles "Netease\GameViewer"),
        $(if ($programFilesX86) { Join-Path $programFilesX86 "Netease\GameViewer" }),
        "D:\Netease\GameViewer",
        "D:\Program Files\Netease\GameViewer"
    )
    foreach ($p in $defaults) {
        if ($p -and (Test-Path (Join-Path $p "GameViewer.exe"))) { return $p }
    }
    return ""
}

function Test-UuRunning {
    return [bool](Get-Process -Name GameViewer, GameViewerServer, GameViewerService -ErrorAction SilentlyContinue)
}

if (-not $InstallDir) { $InstallDir = Find-InstallDir }
if (-not $InstallDir) {
    Write-Host "Could not locate the UU Remote install directory automatically." -ForegroundColor Yellow
    $InstallDir = Read-Host "Enter the folder that contains GameViewer.exe"
}
$exePath = Join-Path $InstallDir "GameViewer.exe"
if (-not (Test-Path $exePath)) { throw "GameViewer.exe not found under $InstallDir" }

if (-not $Manifest) {
    $candidates = Get-ChildItem (Join-Path $repoRoot "patches") -Filter "uu-remote-*.json" -ErrorAction SilentlyContinue | Sort-Object Name
    if (-not $candidates) { throw "No patch manifest found in patches/." }
    $Manifest = $candidates[-1].FullName
}
if (-not (Test-Path $Manifest)) { throw "Manifest not found: $Manifest" }

$mode = if ($Restore) { "restore" } elseif ($DryRun) { "dry-run" } else { "apply" }
Write-Host ""
Write-Host "  install dir : $InstallDir"
Write-Host "  manifest    : $Manifest"
Write-Host "  mode        : $mode"
Write-Host ""

if (-not $Restore -and -not $DryRun -and (Test-UuRunning)) {
    Write-Host "UU Remote is running. Quit it completely (including the tray icon) and run again." -ForegroundColor Yellow
    throw "UU Remote is still running."
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "Node.js 18+ is required (https://nodejs.org). It only runs the local patch script." }

$applyArgs = @((Join-Path $repoRoot "scripts\apply.mjs"), "--dir", $InstallDir, "--manifest", $Manifest)
if ($Restore) { $applyArgs += "--restore" }
if ($DryRun) { $applyArgs += "--dry-run" }

& node @applyArgs
if ($LASTEXITCODE -ne 0) { throw "apply.mjs exited with code $LASTEXITCODE" }

if (-not $Restore -and -not $DryRun) {
    Write-Host ""
    Write-Host "Done. Start UU Remote and confirm:" -ForegroundColor Green
    Write-Host "  - Picture quality offers Original / True Colour / HDR with no membership prompt"
    Write-Host "  - Frame rate offers 90 / 120 / 144 fps and the value survives a reconnect"
    Write-Host "  - Custom bitrate goes above the free-tier ceiling"
    Write-Host "  - Keyboard, mouse, key mapping, gamepad and multi-screen stay selectable"
    Write-Host ""
    Write-Host "Restore at any time:  powershell -ExecutionPolicy Bypass -File .\scripts\patch.ps1 -Restore" -ForegroundColor DarkGray
}
