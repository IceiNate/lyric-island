#requires -Version 5.1
# Sends a transport command to the media session that is actually playing,
# through SMTC, without touching any UI.
#
# Usage: np_control.ps1 [appId] [action]
#   appId  empty -> auto-select (same rules as smtc_poller.ps1)
#   action play | pause | toggle | next | previous
$ErrorActionPreference = "SilentlyContinue"
$ProgressPreference = "SilentlyContinue"

Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq "AsTask" -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq "IAsyncOperation``1"
  })[0]

function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}

[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Control.GlobalSystemMediaTransportControlsSession, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null

# "-" or "auto" means "pick the best session". An empty string cannot be used
# because powershell.exe -File drops empty arguments.
$appId = if ($args.Count -ge 1) { [string]$args[0] } else { "-" }
if ($appId -eq "auto") { $appId = "-" }
$action = if ($args.Count -ge 2 -and $args[1]) { [string]$args[1] } else { "toggle" }

$denyList = @()
if ($env:ISLAND_APP_DENY) {
  $denyList = @($env:ISLAND_APP_DENY -split "[;,]" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
} else {
  $denyList = @(
    "PotPlayerMini.exe", "PotPlayerMini64.exe",
    "vlc.exe", "mpv.exe",
    "mpc-hc.exe", "mpc-hc64.exe",
    "wmplayer.exe", "Music.UI.exe"
  )
}

function Test-Denied($id) {
  if (-not $id) { return $true }
  foreach ($d in $denyList) {
    if ($id -eq $d) { return $true }
    if ($id.EndsWith("\" + $d, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

$manager = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$sessions = $manager.GetSessions()

$session = $null
if ($appId -and $appId -ne "-") {
  foreach ($s in $sessions) {
    if ($s.SourceAppUserModelId -eq $appId) { $session = $s; break }
  }
} else {
  $bestRank = -1
  foreach ($s in $sessions) {
    $id = [string]$s.SourceAppUserModelId
    if (Test-Denied $id) { continue }
    $status = [string]$s.GetPlaybackInfo().PlaybackStatus
    $rank = 0
    if ($status -eq "Playing") { $rank = 3 }
    elseif ($status -eq "Paused") { $rank = 2 }
    elseif ($status -eq "Stopped") { $rank = 1 }
    if ($rank -gt $bestRank) { $bestRank = $rank; $session = $s }
  }
}

if ($null -eq $session) {
  Write-Output "NO_SESSION app=$appId"
  exit 1
}

switch ($action) {
  "play"     { $ok = Await ($session.TryPlayAsync())           ([bool]) }
  "pause"    { $ok = Await ($session.TryPauseAsync())          ([bool]) }
  "toggle"   { $ok = Await ($session.TryTogglePlayPauseAsync()) ([bool]) }
  "next"     { $ok = Await ($session.TrySkipNextAsync())       ([bool]) }
  "previous" { $ok = Await ($session.TrySkipPreviousAsync())   ([bool]) }
  default    { Write-Output "UNKNOWN_ACTION $action"; exit 2 }
}

Start-Sleep -Milliseconds 250
$info = $session.GetPlaybackInfo()
Write-Output ("OK action={0} ok={1} status={2}" -f $action, $ok, $info.PlaybackStatus)
