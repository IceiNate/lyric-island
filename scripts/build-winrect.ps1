# Build the native window-geometry helper (electron/win_rect.exe).
# Only needed for the optional "dock to a player window" feature.
# ASCII-only on purpose: Windows PowerShell 5.1 decodes BOM-less files as the
# system ANSI codepage on zh-CN and can fail to parse non-ASCII strings.
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$cs   = Join-Path $root 'electron\win_rect.cs'
$exe  = Join-Path $root 'electron\win_rect.exe'

if (-not (Test-Path $cs)) { throw "missing $cs" }

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found (need .NET Framework 4.x): $csc" }

& $csc /target:exe /out:$exe /nologo /optimize+ $cs
if ($LASTEXITCODE -ne 0) { throw "csc failed (exit $LASTEXITCODE)" }
Write-Output "built $exe"
