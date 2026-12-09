"use strict";

/**
 * 灵动岛主进程
 *
 * 窗口逻辑（尺寸/吸附/形状/光标轮询/拖拽）是从 SPlayer-Next
 * electron/main/window/dynamicIsland.ts 原样移植的，
 * 只把数据源换成了 播放器（SMTC + 播放器 的 sqlite 缓存）。
 */

const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");
const { resolveLyrics } = require("./lyrics_online");

const IS_DEV = !!process.env.ELECTRON_RENDERER_URL;
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
const APP_ROOT = path.join(__dirname, "..");
const ISLAND_LOG = path.join(APP_ROOT, "island.log");

function log(text) {
  try {
    fs.appendFileSync(ISLAND_LOG, `[${new Date().toISOString()}] ${text}\n`);
  } catch {
    /* 日志失败不影响主流程 */
  }
}

// ─────────────────────────────────────────────────────────────
// 配置（替代 SPlayer 的 store）
// ─────────────────────────────────────────────────────────────

/** 与 SPlayer shared/defaults/settings.ts 的 dynamicIsland 默认值一致 */
const dynamicIslandConfig = {
  scale: 1,
  fontWeight: 500,
  fontFamily: "",
  wordByWord: true,
  transition: "bounce",
  playedColor: "rgba(255, 255, 255, 1)",
  unplayedColor: "rgba(255, 255, 255, 0.5)",
  backgroundColor: "rgba(0, 0, 0, 1)",
  alwaysOnTop: true,
  snapCentered: true,
  notchFusion: false,
  nonOcclusive: false,
  doubleLine: false,
  showTranslation: false,
  useCSSDrag: false,
};

/** 窗口状态持久化（替代 store.get("windowStates.dynamicIsland")） */
const stateFile = () => path.join(app.getPath("userData"), "island-state.json");

let windowState = { mode: "snapped", x: null, y: null, visible: false };

function loadWindowState() {
  try {
    const raw = fs.readFileSync(stateFile(), "utf8");
    const parsed = JSON.parse(raw);
    // 岛的定位由启动逻辑统一定格在屏幕顶端居中：
    // 不恢复历史浮动坐标、不恢复贴靠状态，避免下次打开落到播放器窗口上。
    windowState = { mode: "snapped", x: null, y: null, visible: !!parsed.visible };
    // 「每次打开自动出现在屏幕最顶端」= 启动即显示，不沿用上次的关闭状态
    islandEnabled = true;
    dockEnabled = false;
  } catch {
    /* 首次启动没有状态文件 */
  }
}

function persistWindowState() {
  try {
    const payload = { ...windowState, enabled: islandEnabled, docked: dockEnabled };
    fs.writeFileSync(stateFile(), JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    log(`persistWindowState failed: ${err && err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────
// nowPlaying 服务（沿用 SPlayer 的对外契约）
// ─────────────────────────────────────────────────────────────

const np = {
  track: null,
  lyric: [],
  source: null,
  position: 0,
  positionAt: 0,
  playing: false,
  state: "idle",
  speed: 1,
  lyricOffsetMs: 0,
};

/** 岛窗口订阅者（只有岛窗口，直接发过去） */
function sendToIsland(channel, data) {
  const win = getDynamicIslandWindow();
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function npSnapshot() {
  return {
    track: np.track,
    lyric: np.lyric,
    source: np.source,
    position: np.position,
    playing: np.playing,
    state: np.state,
    speed: np.speed,
    lyricOffsetMs: np.lyricOffsetMs,
    sendTimestamp: np.positionAt || Date.now(),
  };
}

function npUpdate(track, lyric, source) {
  const changed = (np.track && np.track.id ? np.track.id : null) !== (track && track.id ? track.id : null);
  np.track = track;
  np.lyric = lyric || [];
  np.source = source || null;
  if (changed) {
    np.position = 0;
    np.positionAt = Date.now();
    sendToIsland("nowPlaying:track-change", { track });
  }
  sendToIsland("nowPlaying:lyric-change", npSnapshot());
}

function npPosition(positionMs, playing) {
  np.position = Math.max(0, Math.round(positionMs));
  np.positionAt = Date.now();
  np.playing = playing;
  if (playing) np.state = "playing";
  sendToIsland("nowPlaying:position-sync", {
    position: np.position,
    playing,
    state: np.state,
    speed: np.speed,
    sendTimestamp: np.positionAt,
  });
}

function npPlayState(state) {
  np.state = state;
  np.playing = state === "playing";
  sendToIsland("nowPlaying:position-sync", {
    position: np.position,
    playing: np.playing,
    state,
    speed: np.speed,
    sendTimestamp: Date.now(),
  });
}

// ─────────────────────────────────────────────────────────────
// 灵动岛窗口（移植自 electron/main/window/dynamicIsland.ts）
// ─────────────────────────────────────────────────────────────

let dynamicIslandWindow = null;

/** 用户实测刘海物理宽度，按显示器 scaleFactor 换算成 Electron DIP */
const NOTCH_PHYSICAL_WIDTH = 358;
/** 用户实测刘海物理高度 */
const NOTCH_PHYSICAL_HEIGHT = 58;
/** 2x 屏下真实刘海主体逻辑宽度 */
const RETINA_NOTCH_BODY_WIDTH = 181;
/** 两侧顶线圆弧对接外扩宽度 */
const NOTCH_SIDE_OVERHANG = 5;
/** 2x 屏下窗口最小逻辑宽度 */
const RETINA_NOTCH_WIDTH = RETINA_NOTCH_BODY_WIDTH + NOTCH_SIDE_OVERHANG * 2;
/** 2x 屏下真实刘海逻辑高度 */
const RETINA_NOTCH_HEIGHT = 29;
/** 软件黑色区域贴住屏幕顶边 */
const NOTCH_TOP_OFFSET = 0;
/** 顶部额外填充 */
const NOTCH_TOP_FILL = 3;
/** 高度安全边界 */
const MIN_HEIGHT = 14;
const MAX_HEIGHT = 200;
/** 宽度上限 */
const MAX_WIDTH = 620;
/** 宽度相对屏幕上限 */
const MAX_WIDTH_RATIO = 0.55;
/** 吸附判定阈值 */
const SNAP_THRESHOLD = 8;
/** 初始宽度 */
const INITIAL_WIDTH = 200;
/** 光标位置轮询间隔 */
const CURSOR_POLL_MS = 150;
/** 灵动岛基准高度 */
const DYNAMIC_ISLAND_BASE_HEIGHT = 40;

/** 控制通道端口（注入到 播放器 主界面的开关直连这里） */
const CONTROL_PORT = Number(process.env.ISLAND_CONTROL_PORT || 17800);
/** 贴靠目标进程 exe 文件名（空 = 不启用贴靠） */
const DOCK_EXE = process.env.ISLAND_DOCK_EXE || "";

/** 播放器可执行文件（托盘菜单「启动播放器」用；空 = 不启用） */
const PLAYER_EXE = process.env.ISLAND_PLAYER_EXE || "";
/** 岛顶边相对目标窗口顶边的偏移（标题栏 56px 里居中 40px 药丸） */
const DOCK_TOP_OFFSET = Number(process.env.ISLAND_DOCK_TOP_OFFSET || 8);
/** 窗口几何轮询间隔 */
const DOCK_TRACK_MS = Number(process.env.ISLAND_DOCK_MS || 40);
/** 跟踪进程异常退出后的重试间隔 */
const DOCK_RETRY_MS = 2000;
/** WebSocket 握手 magic */
const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const WIN_RECT_EXE = path.join(__dirname, "win_rect.exe");
const WIN_RECT_SRC = path.join(__dirname, "win_rect.cs");

/** 权威尺寸缓存：所有 setBounds 写宽高都用它，绝不从 getBounds 读尺寸回写 */
const cachedSize = { width: INITIAL_WIDTH, height: 40 };
let activeShapeWidth = null;
let lastBroadcastMode = null;
let cursorPollTimer = null;
let lastCursorInside = false;
let quitting = false;

/** 灵动岛总开关（false 时窗口关闭、轮询停止，但进程常驻以便从 播放器 里再打开） */
// 岛是播放器的一部分，不是独立开关：启动即显示，默认停在屏幕顶端居中
let islandEnabled = true;
/**
 * 是否贴靠 播放器 标题栏。默认关闭：岛固定停在**屏幕**最顶端居中，
 * 不再吸附到播放器窗口顶部（那是"播放器里的顶端"，不是用户要的）。
 * 右键菜单仍可手动开启贴靠。
 */
let dockEnabled = false;
/** 目标窗口几何（物理像素） */
const dockInfo = { found: false, hwnd: 0, x: 0, y: 0, w: 0, h: 0, min: false, vis: false, fg: false };
let dockTracker = null;
let dockRetryTimer = null;
let dockPosSignature = "";
let dockStateSignature = "";
let dockMousePassthrough = null;
/** 控制通道 */
let controlServer = null;
let controlRetryTimer = null;
const wsClients = new Set();

const isNotchFusionEnabled = () => isMac && dynamicIslandConfig.notchFusion;

const clampHeight = (h) => Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(h)));

const getNotchMetrics = (display) => {
  const scaleFactor = Math.max(1, display.scaleFactor || 1);
  if (Math.abs(scaleFactor - 2) < 0.25) {
    return { width: RETINA_NOTCH_WIDTH, height: RETINA_NOTCH_HEIGHT, topOffset: NOTCH_TOP_OFFSET };
  }
  return {
    width: Math.round(NOTCH_PHYSICAL_WIDTH / scaleFactor) + NOTCH_SIDE_OVERHANG * 2,
    height: Math.round(NOTCH_PHYSICAL_HEIGHT / scaleFactor),
    topOffset: NOTCH_TOP_OFFSET,
  };
};

const getWidthLimits = (display) => {
  if (!isNotchFusionEnabled()) return { min: 1, max: display.workArea.width };
  const notch = getNotchMetrics(display);
  const max = Math.max(notch.width, Math.min(MAX_WIDTH, Math.floor(display.bounds.width * MAX_WIDTH_RATIO)));
  return { min: notch.width, max };
};

const clampWidth = (width, display) => {
  const limits = getWidthLimits(display);
  return Math.min(limits.max, Math.max(limits.min, Math.round(width)));
};

const getCurrentDisplay = () => {
  if (dynamicIslandWindow && !dynamicIslandWindow.isDestroyed()) {
    const bounds = dynamicIslandWindow.getBounds();
    return screen.getDisplayNearestPoint({
      x: bounds.x + Math.round(bounds.width / 2),
      y: bounds.y + Math.round(bounds.height / 2),
    });
  }
  if (windowState.x !== null && windowState.y !== null) {
    return screen.getDisplayNearestPoint({
      x: windowState.x,
      y: windowState.y + Math.round(cachedSize.height / 2),
    });
  }
  return screen.getPrimaryDisplay();
};

const computeSnappedPos = (display = getCurrentDisplay()) => {
  if (!isNotchFusionEnabled()) {
    const wa = display.workArea;
    if (dynamicIslandConfig.snapCentered || windowState.x === null) {
      return { x: wa.x + Math.round((wa.width - cachedSize.width) / 2), y: wa.y };
    }
    const leftFromCenter = windowState.x - Math.round(cachedSize.width / 2);
    return {
      x: Math.max(wa.x, Math.min(wa.x + wa.width - cachedSize.width, leftFromCenter)),
      y: wa.y,
    };
  }
  const bounds = display.bounds;
  const centerX = bounds.x + Math.round(bounds.width / 2);
  const leftFromCenter = centerX - Math.round(cachedSize.width / 2);
  const x = Math.max(bounds.x, Math.min(bounds.x + bounds.width - cachedSize.width, leftFromCenter));
  return { x, y: bounds.y + NOTCH_TOP_OFFSET };
};

const isCursorInsideBounds = () => {
  if (!dynamicIslandWindow || dynamicIslandWindow.isDestroyed()) return false;
  const cursor = screen.getCursorScreenPoint();
  const b = dynamicIslandWindow.getBounds();
  const shapeWidth =
    activeShapeWidth === null ? b.width : Math.min(b.width, Math.max(1, activeShapeWidth));
  const shapeLeft = b.x + Math.round((b.width - shapeWidth) / 2);
  return (
    cursor.x >= shapeLeft &&
    cursor.x < shapeLeft + shapeWidth &&
    cursor.y >= b.y &&
    cursor.y < b.y + b.height
  );
};

const startCursorPolling = () => {
  if (cursorPollTimer) return;
  lastCursorInside = isCursorInsideBounds();
  dynamicIslandWindow?.webContents.send("dynamicIsland:cursorInside", lastCursorInside);
  cursorPollTimer = setInterval(() => {
    if (!dynamicIslandWindow || dynamicIslandWindow.isDestroyed()) {
      stopCursorPolling();
      return;
    }
    const inside = isCursorInsideBounds();
    if (inside !== lastCursorInside) {
      lastCursorInside = inside;
      dynamicIslandWindow.webContents.send("dynamicIsland:cursorInside", inside);
    }
  }, CURSOR_POLL_MS);
};

const stopCursorPolling = () => {
  if (cursorPollTimer) {
    clearInterval(cursorPollTimer);
    cursorPollTimer = null;
  }
  if (lastCursorInside) {
    lastCursorInside = false;
    dynamicIslandWindow?.webContents.send("dynamicIsland:cursorInside", false);
  }
};

const updateDynamicIslandShape = () => {
  const win = getDynamicIslandWindow();
  if (!win || isMac) return;
  if (activeShapeWidth === null) {
    win.setShape([]);
    return;
  }
  const shapeWidth = Math.min(cachedSize.width, Math.max(1, Math.round(activeShapeWidth)));
  win.setShape([
    {
      x: Math.round((cachedSize.width - shapeWidth) / 2),
      y: 0,
      width: shapeWidth,
      height: cachedSize.height,
    },
  ]);
};

const broadcastMode = (mode) => {
  if (mode === lastBroadcastMode) return;
  lastBroadcastMode = mode;
  getDynamicIslandWindow()?.webContents.send("dynamicIsland:modeChange", mode);
};

/** 渲染端上报目标宽度后立即 resize */
function applyDynamicIslandWidth(width) {
  const win = getDynamicIslandWindow();
  if (!win || !Number.isFinite(width)) return;
  const bounds = win.getBounds();
  const display = screen.getDisplayNearestPoint({
    x: bounds.x + Math.round(bounds.width / 2),
    y: bounds.y + Math.round(bounds.height / 2),
  });
  const newWidth = clampWidth(width, display);
  const oldWidth = cachedSize.width;
  cachedSize.width = newWidth;
  if (applyDockedPosition()) {
    updateDynamicIslandShape();
    return;
  }
  if (windowState.mode === "snapped") {
    const pos = computeSnappedPos(display);
    win.setBounds({ x: pos.x, y: pos.y, width: newWidth, height: cachedSize.height });
  } else {
    const centerX = bounds.x + Math.round(oldWidth / 2);
    const newX = centerX - Math.round(newWidth / 2);
    win.setBounds({ x: newX, y: bounds.y, width: newWidth, height: cachedSize.height });
  }
  updateDynamicIslandShape();
}

/** 渲染端上报最终高度（基准高度 × 缩放 × 行数） */
function applyDynamicIslandHeight(height) {
  const win = getDynamicIslandWindow();
  if (!win || !Number.isFinite(height)) return;
  const h = clampHeight(height);
  cachedSize.height = h;
  if (applyDockedPosition(true)) {
    updateDynamicIslandShape();
    return;
  }
  if (windowState.mode === "snapped") {
    const pos = computeSnappedPos();
    win.setBounds({ x: pos.x, y: pos.y, width: cachedSize.width, height: h });
  } else {
    const bounds = win.getBounds();
    win.setBounds({ x: bounds.x, y: bounds.y, width: cachedSize.width, height: h });
  }
  updateDynamicIslandShape();
}

/** 裁切透明宿主的有效区域 */
function applyDynamicIslandShape(width) {
  activeShapeWidth = width;
  updateDynamicIslandShape();
}

/** 拖拽移动 */
function moveDynamicIslandWindow(x, y) {
  const win = getDynamicIslandWindow();
  if (!win || !Number.isFinite(x) || !Number.isFinite(y)) return;
  // 贴靠状态下拖动 = 解除贴靠，改为自由浮动
  if (dockEnabled && dockInfo.found) setDockEnabled(false, { silentPosition: true });
  const tx = Math.round(x);
  let ty = Math.round(y);
  const display = screen.getDisplayNearestPoint({
    x: tx + Math.round(cachedSize.width / 2),
    y: ty + Math.round(cachedSize.height / 2),
  });
  const wa = display.workArea;
  const snapY = isNotchFusionEnabled() ? display.bounds.y + NOTCH_TOP_OFFSET : wa.y;
  ty = Math.max(snapY, Math.min(wa.y + wa.height - cachedSize.height, ty));
  win.setBounds({ x: tx, y: ty, width: cachedSize.width, height: cachedSize.height });
  broadcastMode(ty <= snapY ? "snapped" : "floating");
}

/** 拖拽结束判定吸附并持久化 */
function saveDynamicIslandState() {
  const win = getDynamicIslandWindow();
  if (!win) return;
  if (dockEnabled && dockInfo.found) return;
  const b = win.getBounds();
  const display = screen.getDisplayNearestPoint({
    x: b.x + Math.round(b.width / 2),
    y: b.y + Math.round(b.height / 2),
  });
  const wa = display.workArea;
  const snapY = isNotchFusionEnabled() ? display.bounds.y + NOTCH_TOP_OFFSET : wa.y;
  if (b.y - snapY <= SNAP_THRESHOLD) {
    if (isNotchFusionEnabled() || dynamicIslandConfig.snapCentered) {
      const pos = computeSnappedPos(display);
      win.setBounds({ x: pos.x, y: pos.y, width: cachedSize.width, height: cachedSize.height });
      windowState = { ...windowState, mode: "snapped", x: null, y: null };
    } else {
      const clampedLeftX = Math.max(wa.x, Math.min(wa.x + wa.width - cachedSize.width, b.x));
      const centerX = clampedLeftX + Math.round(cachedSize.width / 2);
      win.setBounds({
        x: clampedLeftX,
        y: wa.y,
        width: cachedSize.width,
        height: cachedSize.height,
      });
      windowState = { ...windowState, mode: "snapped", x: centerX, y: wa.y };
    }
    broadcastMode("snapped");
  } else {
    windowState = { ...windowState, mode: "floating", x: b.x, y: b.y };
    broadcastMode("floating");
  }
  persistWindowState();
}

function createDynamicIslandWindow() {
  if (dynamicIslandWindow && !dynamicIslandWindow.isDestroyed()) {
    dynamicIslandWindow.show();
    return dynamicIslandWindow;
  }

  const fusionEnabled = isNotchFusionEnabled();
  const initialDisplay = fusionEnabled ? screen.getPrimaryDisplay() : getCurrentDisplay();
  const floatingPos =
    !fusionEnabled && windowState.mode === "floating" && windowState.x !== null && windowState.y !== null
      ? { x: windowState.x, y: windowState.y }
      : null;
  const initialNotch = getNotchMetrics(initialDisplay);

  cachedSize.width = clampWidth(INITIAL_WIDTH, initialDisplay);
  cachedSize.height = clampHeight(
    (floatingPos ? 0 : fusionEnabled ? initialNotch.height + NOTCH_TOP_FILL : 0) +
      DYNAMIC_ISLAND_BASE_HEIGHT * dynamicIslandConfig.scale,
  );

  let initialPos;
  if (floatingPos) {
    const display = screen.getDisplayNearestPoint({
      x: floatingPos.x + Math.round(cachedSize.width / 2),
      y: floatingPos.y + Math.round(cachedSize.height / 2),
    });
    const wa = display.workArea;
    initialPos = {
      x: Math.max(wa.x, Math.min(wa.x + wa.width - cachedSize.width, floatingPos.x)),
      y: Math.max(wa.y, Math.min(wa.y + wa.height - cachedSize.height, floatingPos.y)),
    };
  } else {
    if (fusionEnabled) {
      windowState = { ...windowState, mode: "snapped", x: null, y: null };
    } else if (dynamicIslandConfig.snapCentered && windowState.mode !== "snapped") {
      windowState = { ...windowState, mode: "snapped", x: null, y: null };
    }
    initialPos = computeSnappedPos(initialDisplay);
  }

  dynamicIslandWindow = new BrowserWindow({
    width: cachedSize.width,
    height: cachedSize.height,
    minWidth: 1,
    minHeight: 1,
    x: initialPos.x,
    y: initialPos.y,
    title: "Neri Island",
    // 岛是播放器的一部分：WS_EX_TOOLWINDOW，不进任务栏也不进 Alt+Tab
    type: "toolbar",
    show: false,
    autoHideMenuBar: true,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    roundedCorners: false,
    alwaysOnTop: dynamicIslandConfig.alwaysOnTop,
    skipTaskbar: true,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: false,
      webgl: false,
      spellcheck: false,
      enableWebSQL: false,
      backgroundThrottling: false,
      zoomMode: "isolated",
      v8CacheOptions: "code",
      disableDialogs: true,
      zoomFactor: 1.0,
    },
  });

  if (IS_DEV && process.env.ELECTRON_RENDERER_URL) {
    dynamicIslandWindow.loadURL(`${process.env.ELECTRON_RENDERER_URL}/index.html`);
  } else {
    dynamicIslandWindow.loadFile(path.join(APP_ROOT, "dist", "index.html"));
  }

  dynamicIslandWindow.webContents.on("did-finish-load", () => {
    if (!dynamicIslandWindow) return;
    dynamicIslandWindow.webContents.setZoomFactor(1.0);
    lastBroadcastMode = null;
    broadcastMode(windowState.mode === "floating" ? "floating" : "snapped");
    log(`renderer loaded, window ${cachedSize.width}x${cachedSize.height}`);
  });

  dynamicIslandWindow.webContents.on("console-message", (_e, level, message) => {
    if (level >= 2) log(`renderer console(${level}): ${message}`);
  });

  dynamicIslandWindow.once("ready-to-show", () => {
    if (!dynamicIslandWindow) return;
    dynamicIslandWindow.show();
    dynamicIslandWindow.setAlwaysOnTop(dynamicIslandConfig.alwaysOnTop, "screen-saver");
    if (dynamicIslandConfig.nonOcclusive) {
      dynamicIslandWindow.setIgnoreMouseEvents(true, { forward: true });
      startCursorPolling();
    }
    log(`window ready, bounds ${JSON.stringify(dynamicIslandWindow.getBounds())}`);
  });

  windowState = { ...windowState, visible: true };
  persistWindowState();

  dynamicIslandWindow.once("show", () => {
    if (dockEnabled) applyDockedPosition(true);
  });

  dynamicIslandWindow.on("closed", () => {
    stopCursorPolling();
    activeShapeWidth = null;
    dynamicIslandWindow = null;
    lastBroadcastMode = null;
    dockFocusable = null;
    if (!quitting) {
      windowState = { ...windowState, visible: false };
      persistWindowState();
    }
  });

  return dynamicIslandWindow;
}

function closeDynamicIslandWindow() {
  if (dynamicIslandWindow && !dynamicIslandWindow.isDestroyed()) dynamicIslandWindow.close();
}

function getDynamicIslandWindow() {
  if (dynamicIslandWindow && !dynamicIslandWindow.isDestroyed()) return dynamicIslandWindow;
  return null;
}

// ─────────────────────────────────────────────────────────────
// 贴靠 播放器 标题栏
// ─────────────────────────────────────────────────────────────

/** 物理像素 → DIP */
function toDipPoint(x, y) {
  try {
    if (typeof screen.screenToDipPoint === "function") {
      const p = screen.screenToDipPoint({ x, y });
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return p;
    }
  } catch {
    /* 旧版本 Electron 没有这个 API */
  }
  const display = screen.getDisplayNearestPoint({ x, y });
  const scale = Math.max(1, (display && display.scaleFactor) || 1);
  return { x: x / scale, y: y / scale };
}

/** 目标窗口在 DIP 坐标下的矩形 */
function dockRectDip() {
  const tl = toDipPoint(dockInfo.x, dockInfo.y);
  const br = toDipPoint(dockInfo.x + dockInfo.w, dockInfo.y + dockInfo.h);
  return {
    x: tl.x,
    y: tl.y,
    w: Math.max(1, br.x - tl.x),
    h: Math.max(1, br.y - tl.y),
  };
}

/**
 * 贴靠定位。返回 true 表示已经接管这次的窗口位置。
 * @param {boolean} force 尺寸变化时强制重写 bounds
 */
let dockFocusable = null;

// 贴靠时让岛不抢前台：否则点一下岛，dockInfo.fg 立刻变 false，
// 马上落进「目标不在前台 -> 鼠标穿透」分支，开关只能点一次。
function setDockFocusable(win, focusable) {
  if (dockFocusable === focusable) return;
  dockFocusable = focusable;
  try {
    win.setFocusable(focusable);
  } catch (err) {
    log(`setFocusable failed: ${err && err.message}`);
  }
}

function applyDockedPosition(force = false) {
  const win = getDynamicIslandWindow();
  if (!win) return false;
  if (!dockEnabled || !dockInfo.found) {
    setDockFocusable(win, true);
    return false;
  }

  // 目标最小化/不可见时把岛一并藏起来，避免留下一块悬空药丸
  if (dockInfo.min || !dockInfo.vis) {
    if (win.isVisible()) win.hide();
    return true;
  }

  const rect = dockRectDip();
  const width = cachedSize.width;
  const height = cachedSize.height;
  const x = Math.round(rect.x + (rect.w - width) / 2);
  const y = Math.round(rect.y + DOCK_TOP_OFFSET);

  const b = win.getBounds();
  if (force || b.x !== x || b.y !== y || b.width !== width || b.height !== height) {
    win.setBounds({ x, y, width, height });
  }
  if (!win.isVisible()) win.showInactive();
  win.setAlwaysOnTop(dynamicIslandConfig.alwaysOnTop, "screen-saver");
  setDockFocusable(win, false);

  // 目标不在前台时让点击穿透，岛上悬浮不抢别家窗口的鼠标
  const passthrough = !dockInfo.fg && !dynamicIslandConfig.nonOcclusive;
  if (dockMousePassthrough !== passthrough) {
    dockMousePassthrough = passthrough;
    try {
      if (passthrough) win.setIgnoreMouseEvents(true, { forward: true });
      else win.setIgnoreMouseEvents(false);
    } catch (err) {
      log(`mouse passthrough failed: ${err && err.message}`);
    }
  }
  return true;
}

function ensureWinRectHelper() {
  if (!isWin) return false;
  if (fs.existsSync(WIN_RECT_EXE)) return true;
  if (!fs.existsSync(WIN_RECT_SRC)) return false;
  const windir = process.env.WINDIR || "C:\\Windows";
  const candidates = [
    path.join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  const csc = candidates.find((p) => fs.existsSync(p));
  if (!csc) {
    log("dock tracker: csc.exe not found");
    return false;
  }
  try {
    execFileSync(
      csc,
      ["/target:exe", `/out:${WIN_RECT_EXE}`, "/nologo", "/optimize+", WIN_RECT_SRC],
      { windowsHide: true, stdio: "ignore" },
    );
    log("dock tracker: win_rect.exe compiled");
  } catch (err) {
    log(`dock tracker compile failed: ${err && err.message}`);
  }
  return fs.existsSync(WIN_RECT_EXE);
}

/** 启动前同步取一次窗口几何，避免首帧闪到屏幕顶部 */
function primeDockInfo() {
  if (!isWin || !dockEnabled) return;
  if (!ensureWinRectHelper()) return;
  try {
    const out = execFileSync(WIN_RECT_EXE, [DOCK_EXE, "--once"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 3000,
    });
    const line = String(out || "").trim().split("\n").pop();
    if (line) handleDockLine(line, { silent: true });
  } catch (err) {
    log(`dock prime failed: ${err && err.message}`);
  }
}

function startDockTracker() {
  if (!isWin || dockTracker || quitting || !dockEnabled) return;
  if (!ensureWinRectHelper()) {
    log("dock tracker unavailable");
    return;
  }
  try {
    dockTracker = spawn(WIN_RECT_EXE, [DOCK_EXE, String(DOCK_TRACK_MS)], { windowsHide: true });
  } catch (err) {
    log(`dock tracker spawn failed: ${err && err.message}`);
    dockTracker = null;
    return;
  }

  dockTracker.stdout.setEncoding("utf8");
  let buffer = "";
  dockTracker.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) handleDockLine(line);
    }
  });

  dockTracker.on("error", (err) => log(`dock tracker error: ${err && err.message}`));

  dockTracker.on("close", (code) => {
    dockTracker = null;
    if (quitting || !dockEnabled) return;
    log(`dock tracker exited code=${code}`);
    clearTimeout(dockRetryTimer);
    dockRetryTimer = setTimeout(startDockTracker, DOCK_RETRY_MS);
  });
}

function stopDockTracker() {
  clearTimeout(dockRetryTimer);
  dockRetryTimer = null;
  if (dockTracker) {
    const p = dockTracker;
    dockTracker = null;
    try {
      p.kill();
    } catch {
      /* ignore */
    }
  }
  dockInfo.found = false;
  dockInfo.hwnd = 0;
  dockPosSignature = "";
  dockStateSignature = "";
}

function handleDockLine(line, opts = {}) {
  let data;
  try {
    data = JSON.parse(line);
  } catch {
    return;
  }

  if (!data.found) {
    dockInfo.found = false;
    dockInfo.hwnd = 0;
  } else {
    dockInfo.found = true;
    dockInfo.hwnd = Number(data.hwnd) || 0;
    dockInfo.x = Number(data.x) || 0;
    dockInfo.y = Number(data.y) || 0;
    dockInfo.w = Number(data.w) || 0;
    dockInfo.h = Number(data.h) || 0;
    dockInfo.min = !!data.min;
    dockInfo.vis = !!data.vis;
    dockInfo.fg = !!data.fg;
  }

  const posSig = `${dockInfo.x},${dockInfo.y},${dockInfo.w},${dockInfo.h}`;
  const stateSig = `${dockInfo.found}|${dockInfo.min}|${dockInfo.vis}|${dockInfo.fg}`;
  const posChanged = posSig !== dockPosSignature;
  const stateChanged = stateSig !== dockStateSignature;
  dockPosSignature = posSig;
  dockStateSignature = stateSig;

  if (!posChanged && !stateChanged) return;
  applyDockedPosition(stateChanged && dockInfo.found);
  if (stateChanged && !opts.silent) broadcastIslandState();
}

// ─────────────────────────────────────────────────────────────
// 岛开关 + 控制通道（播放器 主界面里的开关直连这里）
// ─────────────────────────────────────────────────────────────

function islandStatePayload() {
  const win = getDynamicIslandWindow();
  return {
    type: "state",
    enabled: islandEnabled,
    docked: dockEnabled,
    dockedFound: dockInfo.found,
    mode: windowState.mode === "floating" ? "floating" : "snapped",
    playing: !!np.playing,
    visible: !!(win && win.isVisible()),
  };
}

function setIslandEnabled(next) {
  const value = !!next;
  if (islandEnabled === value) return;
  islandEnabled = value;
  persistWindowState();
  if (value) {
    createDynamicIslandWindow();
    startPoller();
  } else {
    closeDynamicIslandWindow();
    stopPoller();
  }
  refreshTrayMenu();
  broadcastIslandState();
}

function setDockEnabled(next, opts = {}) {
  const value = !!next;
  if (dockEnabled === value) return;
  dockEnabled = value;
  persistWindowState();
  if (value) {
    primeDockInfo();
    startDockTracker();
    applyDockedPosition(true);
  } else {
    stopDockTracker();
    dockMousePassthrough = null;
    const win = getDynamicIslandWindow();
    if (win && !win.isDestroyed()) {
      win.setIgnoreMouseEvents(false);
      if (!opts.silentPosition) {
        windowState = { ...windowState, mode: "snapped", x: null, y: null };
        persistWindowState();
        const pos = computeSnappedPos();
        win.setBounds({ x: pos.x, y: pos.y, width: cachedSize.width, height: cachedSize.height });
        updateDynamicIslandShape();
        broadcastMode("snapped");
      }
      if (!win.isVisible()) win.showInactive();
    }
  }
  refreshTrayMenu();
  broadcastIslandState();
}

function wsEncode(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x81;
  return Buffer.concat([header, payload]);
}

function wsDecodeFrame(buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let len = buffer[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buffer.length < 4) return null;
    len = buffer.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buffer.length < 10) return null;
    len = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buffer.length < offset + maskLen + len) return null;
  const start = offset + maskLen;
  const payload = Buffer.from(buffer.slice(start, start + len));
  if (masked) {
    const mask = buffer.slice(offset, offset + 4);
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
  }
  return { opcode, payload, consumed: start + len };
}

function wsSend(socket, text) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try {
    socket.write(wsEncode(text));
  } catch {
    /* 对端已断开 */
  }
}

function broadcastIslandState() {
  if (!wsClients.size) return;
  const payload = JSON.stringify(islandStatePayload());
  for (const socket of wsClients) wsSend(socket, payload);
}

function handleIslandControl(text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== "object") return null;
  switch (msg.type) {
    case "toggle":
      setIslandEnabled(!islandEnabled);
      break;
    case "set":
      setIslandEnabled(!!msg.enabled);
      break;
    case "dock":
      setDockEnabled(!!msg.docked);
      break;
    case "recenter":
      recenter();
      break;
    case "media":
      if (MEDIA_ACTIONS.has(msg.action)) runMediaControl(msg.action);
      break;
    case "state":
      break;
    default:
      return null;
  }
  return islandStatePayload();
}

function startControlServer() {
  if (controlServer || !isWin) return;
  try {
    controlServer = http.createServer((req, res) => {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(islandStatePayload()));
    });
  } catch (err) {
    log(`control server create failed: ${err && err.message}`);
    controlServer = null;
    return;
  }

  controlServer.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(key + WS_MAGIC)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    try {
      socket.setNoDelay(true);
    } catch {
      /* ignore */
    }
    wsClients.add(socket);
    wsSend(socket, JSON.stringify(islandStatePayload()));

    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let frame;
      while ((frame = wsDecodeFrame(pending))) {
        pending = pending.slice(frame.consumed);
        if (frame.opcode === 0x8) {
          try {
            socket.end();
          } catch {
            /* ignore */
          }
          return;
        }
        if (frame.opcode === 0x1) {
          const reply = handleIslandControl(frame.payload.toString("utf8"));
          if (reply) wsSend(socket, JSON.stringify(reply));
        }
      }
      if (pending.length > 1 << 20) socket.destroy();
    });

    const drop = () => wsClients.delete(socket);
    socket.on("close", drop);
    socket.on("end", drop);
    socket.on("error", drop);
  });

  controlServer.on("error", (err) => {
    log(`control server error: ${err && err.message}`);
    controlServer = null;
    clearTimeout(controlRetryTimer);
    controlRetryTimer = setTimeout(startControlServer, DOCK_RETRY_MS);
  });

  controlServer.listen(CONTROL_PORT, "127.0.0.1", () => {
    log(`control server listening on 127.0.0.1:${CONTROL_PORT}`);
  });
}

function stopControlServer() {
  clearTimeout(controlRetryTimer);
  controlRetryTimer = null;
  for (const socket of wsClients) {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  }
  wsClients.clear();
  if (controlServer) {
    const srv = controlServer;
    controlServer = null;
    try {
      srv.close();
    } catch {
      /* ignore */
    }
  }
}

// ─────────────────────────────────────────────────────────────
// SMTC 轮询 + 播放器 曲目/歌词解析
// ─────────────────────────────────────────────────────────────

let poller = null;
let currentTrackKey = "";
let lyricRequestId = 0;

const POLLER_SCRIPT = path.join(__dirname, "smtc_poller.ps1");
const NP_CONTROL_SCRIPT = path.join(__dirname, "np_control.ps1");

/** 当前在播会话的 AUMID（由 poller 上报），岛内控制按钮打给它 */
let currentApp = "";

function startPoller() {
  if (poller) return;
  // 调试钩子：设置 ISLAND_POLLER_CMD 指向替代脚本即可注入假数据，不改代码、不动播放器
  const script = process.env.ISLAND_POLLER_CMD || POLLER_SCRIPT;
  poller = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
    { windowsHide: true },
  );

  let buffer = "";
  poller.stdout.setEncoding("utf8");
  poller.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) handlePollerLine(line);
    }
  });

  poller.stderr.setEncoding("utf8");
  poller.stderr.on("data", (chunk) => {
    const text = String(chunk).trim();
    if (text) log(`poller stderr: ${text.slice(0, 400)}`);
  });

  poller.on("close", (code) => {
    log(`poller exited code=${code}`);
    poller = null;
    if (!quitting) setTimeout(startPoller, 2000);
  });
}

function stopPoller() {
  if (!poller) return;
  const p = poller;
  poller = null;
  try {
    p.kill();
  } catch {
    /* ignore */
  }
}

function handlePollerLine(line) {
  let data;
  try {
    data = JSON.parse(line);
  } catch {
    log(`poller bad line: ${line.slice(0, 200)}`);
    return;
  }

  const hasSession = data.status && data.status !== "None";
  const title = (data.title || "").trim();
  const artist = (data.artist || "").trim();
  currentApp = hasSession ? data.app || "" : "";

  if (!hasSession || !title) {
    if (currentTrackKey) {
      currentTrackKey = "";
      npUpdate(null, [], null);
      npPlayState("idle");
    }
    return;
  }

  const key = `${title}\u0001${artist}`;
  if (key !== currentTrackKey) {
    currentTrackKey = key;
    log(`track changed: ${title} - ${artist} [${data.status}]`);
    resolveTrackAndLyric(title, artist, data);
  }

  const posMs = Number(data.pos) || 0;
  npPosition(posMs, data.status === "Playing");
}

async function resolveTrackAndLyric(title, artist, pollerData) {
  const requestId = ++lyricRequestId;
  const durationMs = Number(pollerData && pollerData.end) || 0;
  const track = buildTrackFromPoller(title, artist, pollerData);

  // 曲目先上岛，歌词解析完再补一次 —— 解析要联网，不能让岛空着等
  npUpdate(track, [], null);

  let result = null;
  try {
    result = await resolveLyrics({
      title,
      artist,
      durationMs,
      cacheDir: path.join(app.getPath("userData"), "lyrics-cache"),
      log,
    });
  } catch (err) {
    log(`lyrics resolve failed: ${err && err.message}`);
  }

  // 解析期间可能已经切歌，迟到的结果直接丢掉
  if (requestId !== lyricRequestId) return;

  if (!result || !result.ok || !result.lines.length) {
    log(`lyrics miss for ${title} - ${artist} (${(result && result.reason) || "empty"})`);
    npUpdate(track, [], null);
    return;
  }

  log(`lyrics ok source=${result.source} lines=${result.lines.length} matched=${result.matched || "-"}`);
  npUpdate(track, result.lines, { source: "online", platform: result.source, wordTimed: false });
}

function buildTrackFromPoller(title, artist, pollerData) {
  return {
    id: `smtc:${title}|${artist}`,
    title,
    artists: artist ? [{ id: "smtc-artist", name: artist }] : [],
    album: pollerData && pollerData.album ? { id: "smtc-album", name: pollerData.album } : null,
    cover: "",
    duration: Number(pollerData && pollerData.end) || 0,
  };
}

// ─────────────────────────────────────────────────────────────
// 播放控制：走 SMTC，不需要播放器配合，也不需要 CDP 注入
// ─────────────────────────────────────────────────────────────

const MEDIA_ACTIONS = new Set(["play", "pause", "toggle", "next", "previous"]);

function runMediaControl(action) {
  return new Promise((resolve) => {
    if (!isWin || !fs.existsSync(NP_CONTROL_SCRIPT)) {
      resolve({ ok: false, error: "unsupported" });
      return;
    }
    // 注意：powershell.exe -File 会丢掉空参数，所以用 "-" 表示「自动选会话」
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        NP_CONTROL_SCRIPT,
        currentApp || "-",
        action,
      ],
      { windowsHide: true },
    );
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", (err) => resolve({ ok: false, error: err && err.message }));
    child.on("close", () => {
      const text = out.trim();
      log(`media ${action} app=${currentApp || "-"} -> ${text || "no-output"}`);
      resolve({ ok: /^OK\b/.test(text), detail: text });
    });
  });
}

// ─────────────────────────────────────────────────────────────
// IPC
// ─────────────────────────────────────────────────────────────

function registerIpc() {
  ipcMain.handle("nowPlaying:requestSnapshot", () => npSnapshot());

  ipcMain.handle("config:get", (_event, keyPath) => {
    if (keyPath === "dynamicIsland") return dynamicIslandConfig;
    return undefined;
  });

  ipcMain.handle("dynamicIsland:getMode", () =>
    windowState.mode === "floating" ? "floating" : "snapped",
  );

  ipcMain.on("dynamicIsland:resize", (_event, width) => applyDynamicIslandWidth(width));
  ipcMain.on("dynamicIsland:setShape", (_event, width) => applyDynamicIslandShape(width));
  ipcMain.on("dynamicIsland:setHeight", (_event, height) => applyDynamicIslandHeight(height));
  ipcMain.on("dynamicIsland:move", (_event, x, y) => moveDynamicIslandWindow(x, y));
  ipcMain.on("dynamicIsland:saveState", () => saveDynamicIslandState());

  // 岛自身的开关（渲染端 hover 时露出的电源按钮 + 右键菜单）
  ipcMain.handle("island:getState", () => islandStatePayload());
  ipcMain.handle("island:toggle", () => {
    setIslandEnabled(!islandEnabled);
    return islandStatePayload();
  });
  ipcMain.handle("island:setDock", (_event, docked) => {
    setDockEnabled(!!docked);
    return islandStatePayload();
  });
  ipcMain.on("island:contextMenu", () => showIslandContextMenu());

  // 岛内播放控制（hover 时露出的 ⏮ ⏯ ⏭）
  ipcMain.handle("island:media", async (_event, action) => {
    if (!MEDIA_ACTIONS.has(action)) return { ok: false, error: "bad-action" };
    return runMediaControl(action);
  });
}

// ─────────────────────────────────────────────────────────────
// 播放器 主界面开关：CDP 注入的桥接进程
// ─────────────────────────────────────────────────────────────

let bridgeChild = null;
let bridgeTimer = null;

function ensureBridgeProcess() {
  if (!isWin) return;
  // 岛与播放器已解耦：默认不再往播放器标题栏里注入开关。
  // 只有显式 ISLAND_INJECT_PLAYER=1 时才启动旧的桥接进程。
  if (process.env.ISLAND_INJECT_PLAYER !== "1") return;
  if (bridgeChild && bridgeChild.exitCode === null && !bridgeChild.killed) return;
  const script = path.join(__dirname, "bridge.js");
  if (!fs.existsSync(script)) return;
  try {
    bridgeChild = spawn(process.execPath, [script], {
      cwd: __dirname,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        ISLAND_CDP_PORT: process.env.ISLAND_CDP_PORT || "9333",
      },
      stdio: "ignore",
      windowsHide: true,
    });
    log(`bridge spawned pid ${bridgeChild.pid}`);
    bridgeChild.on("exit", (code) => {
      log(`bridge exited: ${code}`);
      bridgeChild = null;
    });
    bridgeChild.on("error", (err) => log(`bridge error: ${err && err.message}`));
  } catch (err) {
    log(`bridge spawn failed: ${err && err.message}`);
  }
}

function stopBridgeProcess() {
  clearInterval(bridgeTimer);
  bridgeTimer = null;
  if (!bridgeChild) return;
  try {
    bridgeChild.kill();
  } catch {
    /* ignore */
  }
  bridgeChild = null;
}

// ─────────────────────────────────────────────────────────────
// 托盘 + 生命周期
// ─────────────────────────────────────────────────────────────

let tray = null;

/** 贴靠目标是否正在运行（托盘菜单用） */
function isDockTargetRunning() {
  if (!DOCK_EXE) return false;
  try {
    const out = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${DOCK_EXE}`, "/NH"], {
      windowsHide: true,
      encoding: "utf8",
    });
    return String(out || "").toLowerCase().includes(DOCK_EXE.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 拉起 播放器（打包后的单一入口：岛启动时若播放器不在，由岛负责拉起）。
 * 一定要带上调试端口变量：没有它标题栏开关就注入不进去。
 * detached + stdio:ignore 等同于 explorer 启动，不继承本进程的句柄。
 */
function launchPlayer() {
  try {
    if (!PLAYER_EXE) {
      log("player launch skipped: ISLAND_PLAYER_EXE not set");
      return;
    }
    if (isDockTargetRunning()) {
      log("player already running, skip launch");
      return;
    }
    if (!fs.existsSync(PLAYER_EXE)) {
      log(`player exe missing: ${PLAYER_EXE}`);
      return;
    }
    const child = spawn(PLAYER_EXE, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      env: {
        ...process.env,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
          process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS || "--remote-debugging-port=9333",
      },
    });
    child.unref();
    log("player launched (island entry)");
  } catch (err) {
    log(`player launch failed: ${err && err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────
// 生命周期绑定：岛不是独立小应用，它跟着 播放器 一起生灭
// ─────────────────────────────────────────────────────────────

const PLAYER_POLL_MS = 2000;
const PLAYER_GONE_LIMIT = 3; // 连续 3 次（≈6s）看不到播放器 → 岛退出
const PLAYER_NEVER_LIMIT = 15; // 启动后 30s 仍拉不起播放器 → 岛退出

let playerWatchTimer = null;
let playerSeen = false;
let playerGoneTicks = 0;
let playerBootTicks = 0;

function quitApp(killPlayer) {
  if (quitting) return;
  quitting = true;
  stopPlayerWatch();
  persistWindowState();
  if (killPlayer) {
    try {
      spawn("taskkill", ["/IM", DOCK_EXE, "/F"], { stdio: "ignore", windowsHide: true });
    } catch (err) {
      log(`taskkill player failed: ${err && err.message}`);
    }
  }
  app.quit();
}

function startPlayerWatch() {
  if (!isWin || playerWatchTimer) return;
  playerWatchTimer = setInterval(() => {
    if (quitting) return;
    if (isDockTargetRunning()) {
      if (!playerSeen) log("player detected, lifecycle bound");
      playerSeen = true;
      playerGoneTicks = 0;
      return;
    }
    if (!playerSeen) {
      playerBootTicks += 1;
      if (playerBootTicks >= PLAYER_NEVER_LIMIT) {
        log("player never came up, island exits");
        quitApp(false);
      }
      return;
    }
    playerGoneTicks += 1;
    if (playerGoneTicks >= PLAYER_GONE_LIMIT) {
      log("player exited, island follows");
      quitApp(false);
    }
  }, PLAYER_POLL_MS);
}

function stopPlayerWatch() {
  if (playerWatchTimer) {
    clearInterval(playerWatchTimer);
    playerWatchTimer = null;
  }
}

function trayMenuTemplate() {
  const items = [
    {
      label: "显示灵动岛",
      type: "checkbox",
      checked: islandEnabled,
      click: () => setIslandEnabled(!islandEnabled),
    },
  ];
  if (DOCK_EXE) {
    items.push({
      label: "贴靠播放器窗口",
      type: "checkbox",
      checked: dockEnabled,
      click: () => setDockEnabled(!dockEnabled),
    });
  }
  items.push(
    { type: "separator" },
    {
      label: "重新居中",
      click: () => {
        if (!islandEnabled) setIslandEnabled(true);
        else recenter();
      },
    },
    { type: "separator" },
  );
  if (PLAYER_EXE) {
    items.push({
      label: "启动播放器",
      click: () => launchPlayer(),
    });
  }
  items.push({
    label: "退出灵动岛",
    click: () => quitApp(false),
  });
  return items;
}

/** 托盘图标已移除（岛与播放器是同一个应用，不再有第二个托盘身份）。
 *  菜单模板仍由岛自身的右键菜单使用，这里保留空实现以兼容既有调用点。 */
function refreshTrayMenu() {
  if (!tray) return;
  try {
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate()));
  } catch (err) {
    log(`tray menu failed: ${err && err.message}`);
  }
}

function showIslandContextMenu() {
  const win = getDynamicIslandWindow();
  if (!win) return;
  try {
    Menu.buildFromTemplate(trayMenuTemplate()).popup({ window: win });
  } catch (err) {
    log(`island menu failed: ${err && err.message}`);
  }
}

function recenter() {
  if (!islandEnabled) {
    setIslandEnabled(true);
    return;
  }
  if (dockEnabled && dockInfo.found) {
    setDockEnabled(false);
    return;
  }
  const win = getDynamicIslandWindow();
  if (!win) return;
  windowState = { ...windowState, mode: "snapped", x: null, y: null };
  persistWindowState();
  win.setIgnoreMouseEvents(false);
  const pos = computeSnappedPos();
  win.setBounds({ x: pos.x, y: pos.y, width: cachedSize.width, height: cachedSize.height });
  updateDynamicIslandShape();
  broadcastMode("snapped");
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (getDynamicIslandWindow()) createDynamicIslandWindow();
  });

  app.whenReady().then(() => {
    log(`app ready, electron ${process.versions.electron}`);
    loadWindowState();
    registerIpc();
    primeDockInfo();
    startControlServer();
    if (islandEnabled) {
      createDynamicIslandWindow();
      startPoller();
    } else {
      log("island disabled at startup, staying resident");
    }
    startDockTracker();
    // 岛与播放器解耦：默认不拉起播放器、也不跟随播放器退出。
    // 需要旧的「一套生命周期」行为时设 ISLAND_FOLLOW_PLAYER=1。
    if (process.env.ISLAND_FOLLOW_PLAYER === "1") {
      if (isWin && !process.env.ISLAND_NO_AUTOLAUNCH) {
        setTimeout(() => {
          if (!quitting && !isDockTargetRunning()) launchPlayer();
        }, 1200);
      }
      startPlayerWatch();
    }
    // 旧功能：往播放器标题栏注入岛开关。独立运行不需要，默认关闭。
    if (process.env.ISLAND_INJECT_PLAYER === "1") {
      ensureBridgeProcess();
      bridgeTimer = setInterval(ensureBridgeProcess, 30000);
    }
  });

  app.on("before-quit", () => {
    quitting = true;
    stopPlayerWatch();
    persistWindowState();
    stopPoller();
    stopDockTracker();
    stopControlServer();
    stopBridgeProcess();
  });

  app.on("window-all-closed", () => {
    if (isMac) return;
    // 岛被关掉时进程常驻，右键菜单 / 控制口才能把它再打开
    if (islandEnabled) app.quit();
  });

  app.on("activate", () => {
    if (!islandEnabled) return;
    if (BrowserWindow.getAllWindows().length === 0) createDynamicIslandWindow();
  });
}

process.on("uncaughtException", (err) => {
  log(`uncaughtException: ${err && err.stack ? err.stack : err}`);
});
process.on("unhandledRejection", (err) => {
  log(`unhandledRejection: ${err && err.stack ? err.stack : err}`);
});
