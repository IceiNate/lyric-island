"use strict";

const { contextBridge, ipcRenderer } = require("electron");

/** 订阅主进程推送的事件，返回解绑函数 */
function subscribe(channel, callback) {
  const handler = (_event, data) => callback(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const api = {
  config: {
    get: (keyPath) => ipcRenderer.invoke("config:get", keyPath),
  },
  dynamicIsland: {
    onConfigChange: (callback) => subscribe("dynamicIsland:configChange", callback),
    move: (x, y) => ipcRenderer.send("dynamicIsland:move", x, y),
    saveState: () => ipcRenderer.send("dynamicIsland:saveState"),
    resize: (width) => ipcRenderer.send("dynamicIsland:resize", width),
    setShape: (width) => ipcRenderer.send("dynamicIsland:setShape", width),
    setHeight: (height) => ipcRenderer.send("dynamicIsland:setHeight", height),
    getMode: () => ipcRenderer.invoke("dynamicIsland:getMode"),
    onModeChange: (callback) => subscribe("dynamicIsland:modeChange", callback),
    onCursorInside: (callback) => subscribe("dynamicIsland:cursorInside", callback),
  },
  nowPlaying: {
    requestSnapshot: () => ipcRenderer.invoke("nowPlaying:requestSnapshot"),
    onTrackChange: (callback) => subscribe("nowPlaying:track-change", callback),
    onLyricChange: (callback) => subscribe("nowPlaying:lyric-change", callback),
    onPositionSync: (callback) => subscribe("nowPlaying:position-sync", callback),
    onLyricOffsetChange: (callback) => subscribe("nowPlaying:lyric-offset-change", callback),
  },
  island: {
    getState: () => ipcRenderer.invoke("island:getState"),
    toggle: () => ipcRenderer.invoke("island:toggle"),
    setDock: (docked) => ipcRenderer.invoke("island:setDock", docked),
    contextMenu: () => ipcRenderer.send("island:contextMenu"),
    /** 播放控制：play | pause | toggle | next | previous */
    media: (action) => ipcRenderer.invoke("island:media", action),
  },
};

contextBridge.exposeInMainWorld("api", api);
