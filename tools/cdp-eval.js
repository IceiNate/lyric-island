// 在 播放器 主窗口里执行一段 JS 并打印结果（调试用）。
// 用法：node cdp-eval.js "<expression>"
const PORT = Number(process.env.ISLAND_CDP_PORT || 9333);
const expr = process.argv[2];
if (!expr) {
  console.error("usage: node cdp-eval.js \"<expression>\"");
  process.exit(1);
}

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

const main = async () => {
  const page = pickPage(await listTargets());
  if (!page) throw new Error("no page target");
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");
  const out = await cdp.eval(expr);
  console.log(typeof out === "string" ? out : JSON.stringify(out, null, 2));
  cdp.close();
};

main().catch((err) => {
  console.error("eval failed:", err && err.message);
  process.exitCode = 1;
});
