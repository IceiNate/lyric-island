# Build a portable, self-contained Windows package of lyric-island.
# Output: dist-pkg\lyric-island-<version>-win-x64-portable.zip
#
# ASCII-only on purpose: Windows PowerShell 5.1 decodes BOM-less files as the
# system ANSI codepage and can then fail to parse non-ASCII strings.
param(
  [string]$OutDir = 'dist-pkg'
)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = $pkg.version

$dist = Join-Path $root 'dist'
$runtime = Join-Path $root 'node_modules\electron\dist'
if (-not (Test-Path (Join-Path $dist 'index.html'))) { throw 'renderer not built: run `npm run build` first' }
if (-not (Test-Path (Join-Path $runtime 'electron.exe'))) { throw "electron runtime missing: $runtime (run npm install)" }

$out = Join-Path $root $OutDir
$stage = Join-Path $out 'lyric-island'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force $stage | Out-Null

Write-Output 'copying electron runtime...'
Copy-Item (Join-Path $runtime '*') $stage -Recurse -Force

$app = Join-Path $stage 'resources\app'
New-Item -ItemType Directory -Force $app | Out-Null

Write-Output 'copying app...'
Copy-Item $dist (Join-Path $app 'dist') -Recurse -Force
Copy-Item (Join-Path $root 'electron') (Join-Path $app 'electron') -Recurse -Force
Copy-Item (Join-Path $root 'package.json') (Join-Path $app 'package.json') -Force
foreach ($f in @('LICENSE', 'NOTICE', 'README.md')) {
  $src = Join-Path $root $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $app $f) -Force }
}

# The optional dock helper is built locally; ship it when present.
$helper = Join-Path $app 'electron\win_rect.exe'
if (-not (Test-Path $helper)) {
  Remove-Item (Join-Path $app 'electron\win_rect.cs') -ErrorAction SilentlyContinue
}

$cmd = @"
@echo off
rem lyric-island portable launcher
start "" "%~dp0electron.exe"
"@
Set-Content -Path (Join-Path $stage 'lyric-island.cmd') -Value $cmd -Encoding ASCII

$txt = @"
lyric-island $version - portable build (Windows x64)

Run lyric-island.cmd to start the island. It reads the Windows system media
session, so it works with whatever player is currently playing.

Config is via environment variables; see README.md.
Right-click the island for the menu. Logs: %APPDATA%\lyric-island\island.log

Licensed under AGPL-3.0-or-later. See LICENSE / NOTICE.
"@
Set-Content -Path (Join-Path $stage 'README.txt') -Value $txt -Encoding ASCII

$zip = Join-Path $out ("lyric-island-$version-win-x64-portable.zip")
if (Test-Path $zip) { Remove-Item $zip -Force }
Write-Output "zipping -> $zip"
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
  $stage,
  $zip,
  [System.IO.Compression.CompressionLevel]::Optimal,
  $true
)

$size = (Get-Item $zip).Length / 1MB
Write-Output ("done: {0} ({1:N1} MB)" -f $zip, $size)
