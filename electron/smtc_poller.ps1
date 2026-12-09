#requires -Version 5.1
# SMTC poller: writes the now-playing state of whichever media session is
# actually playing as NDJSON on stdout. Spawned by the Electron main process.
# Must run under Windows PowerShell 5.1 (.NET Core has no WindowsRuntime projection).
#
# Session selection:
#   ISLAND_APP_ID set   -> pin to that AUMID (old behaviour)
#   ISLAND_APP_ID unset -> auto: any session not in ISLAND_APP_DENY, preferring
#                          Playing, then Paused with a title. Sticky per app so
#                          it does not flap between players.
$ErrorActionPreference = "SilentlyContinue"
$ProgressPreference = "SilentlyContinue"

try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }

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
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null

$manager = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])

# Pinned app id. Empty string means "pick the best session automatically".
$pinnedApp = [string]$env:ISLAND_APP_ID

# Video players that also expose SMTC but should never drive the island.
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

function Test-Denied($appId) {
  if (-not $appId) { return $true }
  foreach ($d in $denyList) {
    if ($appId -eq $d) { return $true }
    if ($appId.EndsWith("\" + $d, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

# Sticky: keep showing the same app while it is alive, so two players cannot
# make the island flicker back and forth.
$stickyApp = ""
$lastJson = ""

while ($true) {
  try {
    $sessions = $manager.GetSessions()

    $session = $null
    if ($pinnedApp) {
      foreach ($s in $sessions) {
        if ($s.SourceAppUserModelId -eq $pinnedApp) { $session = $s; break }
      }
    } else {
      # 1) sticky session still alive?
      if ($stickyApp) {
        foreach ($s in $sessions) {
          if ($s.SourceAppUserModelId -eq $stickyApp) { $session = $s; break }
        }
      }
      # 2) otherwise rank the candidates
      if ($null -eq $session) {
        $best = $null
        $bestRank = -1
        foreach ($s in $sessions) {
          $appId = [string]$s.SourceAppUserModelId
          if (Test-Denied $appId) { continue }
          $info = $s.GetPlaybackInfo()
          $status = [string]$info.PlaybackStatus
          $rank = 0
          if ($status -eq "Playing") { $rank = 3 }
          elseif ($status -eq "Paused") { $rank = 2 }
          elseif ($status -eq "Stopped") { $rank = 1 }
          if ($rank -gt $bestRank) { $bestRank = $rank; $best = $s }
        }
        $session = $best
      }
      if ($null -ne $session) {
        $stickyApp = [string]$session.SourceAppUserModelId
      } else {
        $stickyApp = ""
      }
    }

    if ($null -ne $session) {
      $title = ""
      $artist = ""
      $album = ""
      try {
        $props = Await ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
        if ($null -ne $props) {
          $title = [string]$props.Title
          $artist = [string]$props.Artist
          $album = [string]$props.AlbumTitle
        }
      } catch { }

      $info = $session.GetPlaybackInfo()
      $timeline = $session.GetTimelineProperties()
      $status = [string]$info.PlaybackStatus

      $payload = [ordered]@{
        app    = [string]$session.SourceAppUserModelId
        status = $status
        title  = $title
        artist = $artist
        album  = $album
        pos    = [long]$timeline.Position.TotalMilliseconds
        end    = [long]$timeline.EndTime.TotalMilliseconds
        ts     = [long][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      }
    } else {
      $payload = [ordered]@{
        app = ""; status = "None"; title = ""; artist = ""; album = ""
        pos = 0; end = 0; ts = [long][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      }
    }

    $json = $payload | ConvertTo-Json -Compress
    if ($json -ne $lastJson) {
      [Console]::Out.WriteLine($json)
      [Console]::Out.Flush()
      $lastJson = $json
    }
  } catch {
    [Console]::Error.WriteLine("poll error: " + $_.Exception.Message)
  }
  Start-Sleep -Milliseconds 300
}
