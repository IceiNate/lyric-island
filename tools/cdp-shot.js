// 用 CDP 截取播放器主窗口局部（锁屏时也能用），并汇报开关状态。
// 用法：node tools/cdp-shot.js <输出png> [x,y,w,h,scale]
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const PORT = Number(process.env.ISLAND_CDP_PORT || 9333);

const out = process.argv[2] || path.join(os.tmpdir(), "island-shot.png");
const clipArg = (process.argv[3] || "980,0,300,56,3").split(",").map(Number);
const clip = { x: clipArg[0], y: clipArg[1], width: clipArg[2], height: clipArg[3], scale: clipArg[4] || 2 };

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  return res.json();
}

function pickPage(targets) {
  const pages = targets.filter((t) => t.type === "page");
  return (
    pages.find((t) => !/window=/.test(t.url || "") && /tauri\.localhost/.test(t.url || "")) ||
    pages.find((t) => !/window=/.test(t.url || "")) ||
    pages[0]
  );
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      let msg = null;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || !msg.id) return;
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      if (msg.error) slot.reject(new Error(JSON.stringify(msg.error)));
      else slot.resolve(msg.result);
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`timeout: ${method}`));
      }, 20000);
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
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

const STATUS = `(() => {
  const btn = document.querySelector('.island-switch');
  const stack = document.querySelector('.tb-right-stack');
  const r = btn ? btn.getBoundingClientRect() : null;
  return JSON.stringify({
    mounted: !!btn,
    checked: btn ? btn.getAttribute('aria-checked') : null,
    disabled: btn ? btn.disabled : null,
    title: btn ? btn.title : null,
    rect: r ? [r.x, r.y, r.width, r.height].map((n) => Math.round(n)) : null,
    stackChildren: stack ? stack.children.length : null,
    bridge: !!(window.__islandSwitch),
    socket: window.__islandSwitch ? window.__islandSwitch.state : null,
  });
})()`;

const main = async () => {
  const targets = await listTargets();
  const page = pickPage(targets);
  if (!page) throw new Error("no page target");
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  console.log("status:", await cdp.eval(STATUS));
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: false });
  fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
  console.log("saved:", out);
  cdp.close();
};

main().catch((err) => {
  console.error("shot failed:", err && err.message);
  process.exitCode = 1;
});
