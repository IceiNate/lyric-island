// 播放器 标题栏内的「灵动岛」开关（注入到主窗口页面执行）。
// 由 bridge.js 通过 CDP Runtime.evaluate 送进去，重复执行是幂等的。
(() => {
  const STYLE_ID = "island-switch-style";
  const BTN_CLASS = "island-switch";
  const WS_URL = "ws://127.0.0.1:17800";

  const CSS = `
  .tb-right-stack {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
  }
  .${BTN_CLASS} {
    position: relative;
    display: block;
    width: 34px;
    height: 18px;
    margin: 0 3px 0 0;
    padding: 0;
    border: 0;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--md-on-surface, #1e1d1f) 22%, transparent);
    cursor: pointer;
    -webkit-app-region: no-drag;
    flex: none;
    transition: background 0.18s cubic-bezier(0.2, 0, 0, 1), opacity 0.18s;
  }
  .${BTN_CLASS}::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
    transition: transform 0.18s cubic-bezier(0.2, 0, 0, 1), width 0.14s;
  }
  .${BTN_CLASS}[aria-checked="true"] {
    background: var(--md-primary, #a33d56);
  }
  .${BTN_CLASS}[aria-checked="true"]::after {
    transform: translateX(16px);
  }
  .${BTN_CLASS}:hover {
    filter: brightness(0.94);
  }
  .${BTN_CLASS}:disabled {
    opacity: 0.35;
    cursor: default;
    filter: none;
  }
  .${BTN_CLASS}:focus-visible {
    outline: 2px solid var(--md-primary, #a33d56);
    outline-offset: 2px;
  }
  `;

  const state = { enabled: true, connected: false };
  let socket = null;
  let retryTimer = null;
  let ensureTimer = null;

  function ensureStyle() {
    const existing = document.getElementById(STYLE_ID);
    if (existing) {
      if (existing.textContent !== CSS) existing.textContent = CSS;
      return;
    }
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  function button() {
    return document.querySelector("." + BTN_CLASS);
  }

  function apply() {
    const btn = button();
    if (!btn) return;
    btn.setAttribute("aria-checked", String(!!state.enabled));
    btn.disabled = !state.connected;
    btn.title = !state.connected
      ? "灵动岛未运行"
      : state.enabled
        ? "关闭灵动岛"
        : "开启灵动岛";
  }

  function send(payload) {
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, 2000);
  }

  function connect() {
    if (socket && (socket.readyState === 0 || socket.readyState === 1)) return;
    let ws = null;
    try {
      ws = new WebSocket(WS_URL);
    } catch {
      state.connected = false;
      apply();
      scheduleRetry();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      state.connected = true;
      apply();
    };
    ws.onmessage = (ev) => {
      let msg = null;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || msg.type !== "state") return;
      state.enabled = !!msg.enabled;
      state.connected = true;
      apply();
    };
    ws.onclose = () => {
      state.connected = false;
      socket = null;
      apply();
      scheduleRetry();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  }

  function onClick(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    state.enabled = !state.enabled;
    apply();
    if (!send({ type: "set", enabled: state.enabled })) {
      state.connected = false;
      apply();
      scheduleRetry();
    }
  }

  function mount() {
    const stack =
      document.querySelector(".tb-right-stack") ||
      document.querySelector(".tb-right-slot");
    if (!stack) return false;
    if (stack.querySelector("." + BTN_CLASS)) {
      apply();
      return true;
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = BTN_CLASS;
    btn.setAttribute("role", "switch");
    btn.setAttribute("aria-label", "灵动岛");
    btn.addEventListener("click", onClick);
    btn.addEventListener("mousedown", (ev) => ev.stopPropagation());
    stack.appendChild(btn);
    apply();
    return true;
  }

  function ensure() {
    ensureStyle();
    mount();
  }

  window.__islandSwitch = { ensure, state };

  if (!ensureTimer) {
    // 标题栏可能被 Vue 重新渲染，低频兜底重挂（幂等）
    ensureTimer = setInterval(ensure, 1500);
  }

  ensure();
  connect();
  return "installed:" + (button() ? "mounted" : "pending");
})();
