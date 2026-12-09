// 探查 播放器 主窗口 DOM + 标题栏样式，为注入灵动岛开关定尺寸。
// 用法：node cdp-probe.js
const PORT = Number(process.env.ISLAND_CDP_PORT || 9333);

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  if (!res.ok) throw new Error(`json/list -> ${res.status}`);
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
      this.ws.addEventListener("error", () => reject(new Error("cdp ws error")), { once: true });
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
      throw new Error(
        `${r.exceptionDetails.text} :: ${(r.exceptionDetails.exception && r.exceptionDetails.exception.description) || ""}`,
      );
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

const PROBE = `(() => {
  const cs = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      rect: [r.x, r.y, r.width, r.height].map((n) => Math.round(n)),
      w: s.width, h: s.height, padding: s.padding, margin: s.margin,
      radius: s.borderRadius, color: s.color, bg: s.backgroundColor,
      display: s.display, alignItems: s.alignItems, justifyContent: s.justifyContent,
      gap: s.gap, font: s.fontFamily, fontSize: s.fontSize, opacity: s.opacity,
      border: s.border, transition: s.transition,
    };
  };
  const root = document.documentElement;
  const rcs = getComputedStyle(root);
  const bar = document.querySelector('.title-bar');
  const out = {
    title: document.title,
    url: location.href,
    theme: {
      cls: root.className,
      primary: rcs.getPropertyValue('--md-primary').trim(),
      surface: rcs.getPropertyValue('--md-surface').trim(),
      surfaceContainer: rcs.getPropertyValue('--md-surface-container').trim(),
      onSurface: rcs.getPropertyValue('--md-on-surface').trim(),
      onSurfaceVariant: rcs.getPropertyValue('--md-on-surface-variant').trim(),
      outline: rcs.getPropertyValue('--md-outline').trim(),
      outlineVariant: rcs.getPropertyValue('--md-outline-variant').trim(),
    },
    styles: {
      titlebar: cs('.title-bar'),
      leftSlot: cs('.tb-left-slot'),
      rightSlot: cs('.tb-right-slot'),
      rightStack: cs('.tb-right-stack'),
      ctrl: cs('.tb-ctrl'),
      controls: cs('.tb-controls'),
      action: cs('.header-action'),
      icon: cs('.material-symbols-rounded'),
    },
    barChildren: bar ? [...bar.children].map((el) => ({ cls: typeof el.className === 'string' ? el.className : String(el.className), tag: el.tagName, rect: [el.getBoundingClientRect().x, el.getBoundingClientRect().width].map((n) => Math.round(n)) })) : null,
  };
  return JSON.stringify(out, null, 1);
})()`;

const main = async () => {
  const targets = await listTargets();
  console.log("targets:", targets.map((t) => `${t.type} ${t.url}`).join(" | "));
  const page = pickPage(targets);
  if (!page) throw new Error("no page target");
  console.log("picked:", page.url);
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");
  const out = await cdp.eval(PROBE);
  console.log(typeof out === "string" ? out : JSON.stringify(out, null, 2));
  cdp.close();
};

main().catch((err) => {
  console.error("probe failed:", err && err.message);
  process.exitCode = 1;
});
