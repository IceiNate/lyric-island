# lyric-island

A **dynamic island for Windows** that sits at the top of your screen and shows what is playing — with **synced lyrics** — no matter which player you use.

![lyric-island](docs/screenshot.png)

Most "dynamic island" clones are welded to one player, read its private database, or only work while that player is focused. This one talks to the **Windows system media session** (SMTC), so it follows whatever is currently playing: foobar2000, Spotify, PotPlayer, VLC, a browser tab, a Tauri or Electron player — anything that reports to Windows.

It began as the dynamic island of **NeriPlayer**, a local Windows music player, and shipped bundled with it. It no longer needs it — see [Relationship to NeriPlayer](#relationship-to-neriplayer) for what is left of that origin (all optional, all off by default).

## Features

- **Player-agnostic.** Metadata and playback state come from SMTC. No player database, no per-player plugin.
- **Synced lyrics from the internet.** Fetched on demand from Kugou and LRCLIB, then cached on disk. No API key, no account.
- **Word-by-word highlighting** when the lyric source provides word timing (via [lyric-kit](https://github.com/SPlayer-Dev/lyric-kit)).
- **Transport control in the island.** Hover to reveal ⏮ / ⏯ / ⏭ — they are sent to the system media session, so they work with any player too.
- **Click-through when idle.** The window ignores the mouse until you hover it; it never blocks the top edge of your screen.
- **Snaps to the top-centre** of the primary display on start. Drag it anywhere; it stays where you put it. An optional "dock" mode can pin it to a specific player window's title bar instead.
- **Local control API** on `127.0.0.1:17800` (HTTP + WebSocket) so scripts, Stream Decks or a second app can drive it.
- No telemetry, no accounts, no background network chatter beyond fetching lyrics.

## Requirements

| | |
|---|---|
| OS | Windows 10 1809+ or Windows 11 |
| Node.js | 20+ to build, 22+ to use the bundled control CLI |
| .NET | .NET Framework 4.x — only needed to build `win_rect.exe` (the optional dock helper) |

## Getting started

```powershell
git clone https://github.com/IceiNate/lyric-island.git
cd lyric-island
npm install
npm run build          # bundle the Vue renderer into dist/
npm run build:winrect  # optional: build the dock helper (needs csc.exe)
npm start              # launch the island
```

To hack on the renderer with hot reload, run `npm run build -- --watch` in one terminal and `npm start` in another (the app loads `dist/index.html` unless `ELECTRON_RENDERER_URL` is set).

## Configuration

Everything is configured through environment variables — there is no config file.

| Variable | Default | Meaning |
|---|---|---|
| `ISLAND_CONTROL_PORT` | `17800` | Port for the HTTP/WebSocket control server. |
| `ISLAND_APP_ID` | *(auto)* | Pin the island to one media app's AUMID. Empty = follow whichever session is active. |
| `ISLAND_APP_DENY` | a small built-in list | Semicolon/comma separated AUMIDs or exe names to ignore, e.g. video players that would otherwise hijack the island. |
| `ISLAND_PLAYER_EXE` | *(empty)* | Path to a player to expose as "Start player" in the right-click menu. Empty = menu item hidden. |
| `ISLAND_DOCK_EXE` | *(empty)* | Exe name of the window to dock to. Empty = dock feature disabled. |
| `ISLAND_DOCK_TOP_OFFSET` | `8` | Vertical offset of the pill inside the docked window's title bar. |
| `ISLAND_DOCK_MS` | `40` | Geometry polling interval while docked, in ms. |
| `ISLAND_CDP_PORT` | `9333` | Chrome DevTools port used by the optional player-window integration. |
| `ISLAND_INJECT_PLAYER` | *(unset)* | Set to `1` to enable the optional CDP title-bar switch for a WebView2 player. |
| `ISLAND_FOLLOW_PLAYER` | *(unset)* | Set to `1` to bind the island's lifetime to the player's. |
| `ISLAND_NO_AUTOLAUNCH` | *(unset)* | Set to `1` to stop the island from launching the player itself. |
| `ISLAND_POLLER_CMD` | *(unset)* | Override the command used to poll SMTC (useful for debugging the PowerShell helper). |

## Control API

`GET http://127.0.0.1:17800/` returns the current state:

```json
{"type":"state","enabled":true,"docked":false,"dockedFound":false,
 "mode":"snapped","playing":true,"visible":true}
```

The same port accepts WebSocket commands:

| Message | Effect |
|---|---|
| `{"type":"toggle"}` | Toggle the island on/off |
| `{"type":"set","enabled":true}` | Show or hide explicitly |
| `{"type":"dock","docked":true}` | Enable/disable docking to the target window |
| `{"type":"recenter"}` | Re-snap to the top centre |
| `{"type":"media","action":"toggle"}` | `play` / `pause` / `toggle` / `next` / `previous` |
| `{"type":"state"}` | Just report state |

A small CLI is included:

```powershell
node tools/island-ctl.js state      # also: on, off, toggle, dockon, dockoff, recenter
```

## How it works

```
┌──────────────────────────────────────────────┐
│ Electron main process (electron/main.js)     │
│  · frameless, transparent, always-on-top     │
│  · snaps to workArea.y, tracks hover         │
│  · control server :17800 (HTTP + WS)         │
│  · spawns helpers, watches the media session │
└───────────────┬──────────────────────────────┘
                │ IPC
┌───────────────▼──────────────────────────────┐
│ Vue 3 renderer (src/App.vue)                 │
│  · cover, title, lyric line, hover controls  │
│  · lyric-kit for word-by-word timing         │
└──────────────────────────────────────────────┘
                │
   ┌────────────┴─────────────┐
   │                          │
smtc_poller.ps1          lyrics_online.js
(SMTC → JSON)            (Kugou + LRCLIB → LRC,
                          disk-cached)
```

| Path | Role |
|---|---|
| `electron/main.js` | Window lifecycle, snapping, docking, control server, IPC, helper spawning |
| `electron/preload.js` | Narrow `window.api` bridge (now-playing, config, media control) |
| `electron/smtc_poller.ps1` | Reads the active SMTC session and prints one JSON line per tick |
| `electron/np_control.ps1` | Sends play/pause/next/previous to the active session |
| `electron/lyrics_online.js` | Lyric resolution: Kugou → LRCLIB, normalisation, caching |
| `src/App.vue` | The island UI |
| `tools/` | Debug helpers (`island-ctl`, `cdp-eval`, `cdp-shot`, `cdp-probe`) |

## Troubleshooting

**The island shows the wrong app (or a video player).**
Add that app's AUMID to `ISLAND_APP_DENY`, or pin the right one with `ISLAND_APP_ID`. You can see the AUMID in `island.log` on every track change.

**No lyrics for a track.**
Both sources are keyed on title + artist + duration. Instrumental tracks, very new releases and badly tagged local files often miss. The island falls back to showing title/artist, and misses are cached for a day.

**Nothing appears at all.**
Check `island.log` next to the app. If the poller prints `no-session`, Windows sees no media session — start playback first, then restart the island.

**The helper `.ps1` files break after I edit them.**
Windows PowerShell 5.1 decodes BOM-less files as the system ANSI codepage. Keep the helpers ASCII-only, or save them as UTF-8 **with** BOM. A stray byte can silently swallow the next line.

## Relationship to NeriPlayer

lyric-island started life as the dynamic island of **NeriPlayer**, a local Windows music player, and was shipped inside it: one shortcut, one lifecycle, the island starting the player and injecting a toggle into its title bar.

That coupling is gone. Metadata comes from the system media session, lyrics are fetched independently, and the island runs on its own with no player installed. What survives is a set of optional hooks, all disabled unless you configure them:

| Hook | Env | What it does |
|---|---|---|
| Dock to a window | `ISLAND_DOCK_EXE` | Pins the pill under a host window's title bar instead of the screen edge |
| Title-bar toggle | `ISLAND_INJECT_PLAYER=1`, `ISLAND_CDP_PORT` | Injects a small on/off switch into a Chromium/WebView2 host over the DevTools protocol (`electron/bridge.js`, `electron/page-switch.js`) |
| "Start player" menu item | `ISLAND_PLAYER_EXE` | Adds a right-click entry that launches your player |
| Shared lifecycle | `ISLAND_FOLLOW_PLAYER=1` | Ties the island's lifetime to the host player's |

These are generic: any host window you can name by exe, and any Chromium host that exposes a CDP port, will do. NeriPlayer itself is not published — it is the player this was originally written for, and the reason the hooks exist.

## Credits

- [lyric-kit](https://github.com/SPlayer-Dev/lyric-kit) — lyric parsing and karaoke rendering (AGPL-3.0).
- [SPlayer / SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer) — the dynamic-island geometry and hover behaviour this was modelled on (AGPL-3.0).
- Kugou and LRCLIB for their public lyric endpoints.

See [NOTICE](NOTICE) for details.

## License

[AGPL-3.0-or-later](LICENSE). Because this project depends on AGPL-3.0 code, any modified version you distribute — or run as a network service — must also be AGPL-3.0.
