#!/usr/bin/env node
/**
 * 灵动岛控制口 CLI。
 *
 *   node island-ctl.js state            读状态（HTTP GET，不建 WS）
 *   node island-ctl.js on|off           显式开关岛
 *   node island-ctl.js toggle           翻转
 *   node island-ctl.js dockon|dockoff   贴靠开关
 *   node island-ctl.js recenter         重新居中
 *
 * 控制口默认 127.0.0.1:17800，可用 ISLAND_CONTROL_PORT 覆盖。
 * 用 Node 内置 WebSocket（Node >= 22），不依赖 ws 包。
 *
 * 真源在 tools\island-ctl.js，由 deploy.ps1 同步到
 * 运行副本根目录；不要只改运行副本。
 */

const PORT = Number(process.env.ISLAND_CONTROL_PORT || 17800);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

const COMMANDS = {
  on: { type: "set", enabled: true },
  off: { type: "set", enabled: false },
  toggle: { type: "toggle" },
  dockon: { type: "dock", docked: true },
  dockoff: { type: "dock", docked: false },
  recenter: { type: "recenter" },
};

function pretty(obj) {
  return JSON.stringify(obj);
}

async function readState() {
  const res = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(5000) });
  return res.json();
}

/**
 * 发一条指令。
 *
 * 两个坑，都在这里挡掉：
 *
 * 1. 控制口在连接建立时会**先推一次当前状态**，所以不能把收到的第一条消息
 *    当成指令结果——统一发完静置后再用 HTTP 读真实状态。
 * 2. `off`/`on` 会让岛窗口关闭或重建，服务端顺带断掉这条 WS。断连发生在
 *    命令**已经生效之后**，因此 error/close 不能无条件 reject，否则命令成功
 *    也报 "unreachable"（2026-12-09 的误报就是这么来的）。
 */
function sendCommand(payload) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    let sent = false;
    let settled = false;
    let timer = null;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      fn(value);
    };
    const ok = () => settle(resolve);
    const fail = (err) => settle(reject, err);

    timer = setTimeout(() => {
      fail(new Error(sent ? `no response from ${WS_URL}` : `timeout connecting ${WS_URL}`));
    }, 5000);

    ws.addEventListener("open", () => {
      sent = true;
      ws.send(JSON.stringify(payload));
      // 指令已发出，稍等让服务端处理完再收工。
      setTimeout(ok, 300);
    });

    ws.addEventListener("error", () => {
      if (sent) {
        setTimeout(ok, 300);
        return;
      }
      fail(new Error(`cannot connect control port ${PORT}`));
    });

    ws.addEventListener("close", () => {
      if (sent) ok();
    });
  });
}

const cmd = String(process.argv[2] || "state").toLowerCase();

try {
  if (cmd === "state") {
    console.log(pretty(await readState()));
  } else if (COMMANDS[cmd]) {
    await sendCommand(COMMANDS[cmd]);
    console.log(pretty(await readState()));
  } else {
    console.error(`unknown command: ${cmd}`);
    console.error(`usage: node island-ctl.js <${["state", ...Object.keys(COMMANDS)].join("|")}>`);
    process.exitCode = 2;
  }
} catch (err) {
  console.error(`island control failed: ${err && err.message}`);
  process.exitCode = 1;
}
