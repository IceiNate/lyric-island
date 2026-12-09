// 通过 CDP 把 page-switch.js 注入 播放器 主窗口，并在页面重载后自动重挂。
// 用法：node bridge.js
const fs = require("node:fs");
const path = require("node:path");

const CDP_PORT = Number(process.env.ISLAND_CDP_PORT || 9333);
const CONTROL_PORT = Number(process.env.ISLAND_CONTROL_PORT || 17800);
const SOURCE = path.join(__dirname, "page-switch.js");

function log(...args) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`[${t}]`, ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  if (!res.ok) throw new Error(`json/list -> ${res.status}`);
  return res.json();
}

function pickPage(targets) {
  const pages = targets.filter((t) => t.type === "page");
  return (
    pages.find((t) => !/window=/.test(t.url || "") && /tauri\.localhost/.test(t.url || "")) ||
    pages.find((t) => !/window=/.test(t.url || "")) ||
    null
  );
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this.onClose = null;
  }

  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("cdp open timeout")), 10000);
      this.ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      this.ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("cdp ws error"));
        },
        { once: true },
      );
    });
    this.ws.addEventListener("message", (ev) => {
      let msg = null;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg) return;
      if (msg.id && this.pending.has(msg.id)) {
        const slot = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(JSON.stringify(msg.error)));
        else slot.resolve(msg.result);
        return;
      }
      if (msg.method) {
        const fn = this.handlers.get(msg.method);
        if (fn) fn(msg.params || {});
      }
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const [, slot] of this.pending) slot.reject(new Error("cdp closed"));
      this.pending.clear();
      if (this.onClose) this.onClose();
    });
  }

  on(method, fn) {
    this.handlers.set(method, fn);
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("cdp closed"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`timeout: ${method}`));
      }, 15000);
    });
  }

  async eval(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      allowUnsafeEvalBlockedByCSP: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`${d.text} :: ${(d.exception && d.exception.description) || ""}`);
    }
    return r.result ? r.result.value : undefined;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

let cdp = null;
let source = "";

async function inject(reason) {
  if (!cdp || cdp.closed) return;
  try {
    const out = await cdp.eval(source);
    if (out !== "installed:mounted") log(`inject (${reason}) ->`, out);
  } catch (err) {
    log(`inject (${reason}) failed:`, err && err.message);
    throw err;
  }
}

async function attach() {
  const targets = await listTargets();
  const page = pickPage(targets);
  if (!page) throw new Error("main window target not found");
  const conn = new Cdp(page.webSocketDebuggerUrl);
  await conn.open();
  await conn.send("Runtime.enable");
  await conn.send("Page.enable");
  conn.on("Page.loadEventFired", () => {
    setTimeout(() => inject("reload").catch(() => {}), 400);
  });
  conn.onClose = () => {
    log("cdp disconnected");
    cdp = null;
  };
  return conn;
}

async function main() {
  source = fs.readFileSync(SOURCE, "utf8");
  log("bridge starting, cdp port", CDP_PORT);

  // 长期等待 CDP：播放器 可能还没启动，或没带 --remote-debugging-port
  let waited = 0;
  while (!cdp) {
    try {
      cdp = await attach();
    } catch (err) {
      if (waited % 15 === 0) log("waiting for 播放器 cdp:", err && err.message);
      waited += 1;
      await sleep(2000);
    }
  }

  log("attached to", cdp.wsUrl);
  await inject("startup");

  // 心跳：连接断开就重连，顺带补挂（幂等）；岛进程没了就自杀，避免留孤儿
  let islandMisses = 0;
  setInterval(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${CONTROL_PORT}/`, {
        signal: AbortSignal.timeout(3000),
      });
      islandMisses = 0;
      if (res.ok) {
        /* 岛还活着 */
      }
    } catch {
      islandMisses += 1;
      if (islandMisses >= 6) {
        log("island unreachable, exiting");
        process.exit(0);
      }
    }

    try {
      if (!cdp || cdp.closed) {
        cdp = await attach();
        log("re-attached");
      }
      await inject("heartbeat");
    } catch (err) {
      log("heartbeat failed:", err && err.message);
      if (cdp) {
        cdp.close();
        cdp = null;
      }
    }
  }, 10000);
}

process.on("SIGINT", () => {
  log("bye");
  process.exit(0);
});

main().catch((err) => {
  log("fatal:", err && err.message);
  process.exit(1);
});
