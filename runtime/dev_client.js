// Browser dev client served as /@bls/client.js: listens for build events, applies hot updates, and shows errors.

const OVERLAY_ID = "bls-dev-overlay";
export const OVERLAY_CSS = `
:host{all:initial;position:fixed;inset:0;z-index:2147483647}
.back{position:fixed;inset:0;z-index:2147483647;background:rgba(15,17,21,.78);display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif}
.panel{width:min(920px,100%);max-height:90vh;display:flex;flex-direction:column;background:#16181d;color:#f3f4f6;border:1px solid #ef4444;border-radius:10px;overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,.6)}
.head{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;background:#231418;border-bottom:1px solid #3f1d24}
.title{font-size:14px;font-weight:600;color:#fca5a5}
.close{flex:0 0 auto;background:#3f1d24;color:#fee2e2;border:1px solid #7f1d1d;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer}
.close:hover{background:#522029}
.list{flex:1 1 auto;overflow-y:auto;overflow-x:hidden;padding:14px 16px;display:flex;flex-direction:column;gap:12px}
.item{background:#1d2027;border:1px solid #2e333f;border-radius:8px;padding:12px 14px;min-width:0}
.meta{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#cbd5e1}
.code{background:#3f1d24;color:#fca5a5;padding:1px 6px;border-radius:4px;font-weight:600}
.loc{overflow-wrap:anywhere;word-break:break-word}
.msg{font-size:13px;line-height:1.5;color:#f9fafb;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.frame{margin:8px 0 0;padding:10px 12px;background:#0d0f13;border-radius:6px;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.5;color:#e5e7eb}
`;

function normalizeError(err) {
  if (err == null) return { file: "", line: 0, column: 0, code: "", message: "Unknown error", frame: "" };
  if (typeof err === "string") return { file: "", line: 0, column: 0, code: "", message: err, frame: "" };
  if (err instanceof Error) {
    return {
      file: "",
      line: 0,
      column: 0,
      code: err.name && err.name !== "Error" ? err.name : "",
      message: err.message || String(err),
      frame: err.stack || "",
    };
  }
  const message = err.message != null ? String(err.message) : String(err);
  return {
    file: err.file != null ? String(err.file) : "",
    line: Number(err.line) || 0,
    column: Number(err.column) || 0,
    code: err.code != null ? String(err.code) : "",
    message,
    frame: err.frame != null ? String(err.frame) : (err.stack != null ? String(err.stack) : ""),
  };
}

function formatLocation(e) {
  if (!e.file) return "";
  if (e.line > 0 && e.column > 0) return `${e.file}:${e.line}:${e.column}`;
  if (e.line > 0) return `${e.file}:${e.line}`;
  return e.file;
}

function resolveWsUrl(raw, loc) {
  if (/^wss?:\/\//i.test(raw)) return raw;
  if (loc && loc.host) {
    const proto = loc.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${loc.host}${raw.startsWith("/") ? raw : "/" + raw}`;
  }
  return raw;
}

export function startDevClient(opts = {}) {
  const wsUrl = opts.wsUrl ?? "/@bls/ws";
  const hotUrl = opts.hotUrl ?? "/runtime/hot.js";
  const overlayCssUrl = opts.overlayCssUrl === undefined ? "/@bls/overlay.css" : opts.overlayCssUrl;
  const WebSocketCtor = opts.WebSocket === undefined ? globalThis.WebSocket : opts.WebSocket;
  const importModule = opts.importModule ?? ((url) => import(url));
  const reload = opts.reload ?? (() => globalThis.location.reload());
  const win = opts.window ?? globalThis.window;
  const doc = opts.document ?? globalThis.document;
  const schedule = opts.setTimeout ?? globalThis.setTimeout;
  const unschedule = opts.clearTimeout ?? globalThis.clearTimeout;
  const initialDelay = opts.initialDelay ?? 100;
  const maxDelay = opts.maxDelay ?? 2000;

  let closed = false;
  let reloading = false;
  let unloading = false;
  // The build the page was made from, so that a save before the WebSocket opens is noticed.
  let lastBuild = opts.build ?? null;
  let delay = initialDelay;
  let socket = null;
  let timer = null;
  let hot = null;
  let host = null;
  let overlayKind = null;
  let runtimeErrors = [];
  let queue = [];
  let processing = false;

  const inactive = () => closed || reloading || unloading;

  function triggerReload() {
    if (inactive()) return;
    reloading = true;
    cleanupConnection();
    reload();
  }

  function cleanupConnection() {
    if (timer !== null) {
      unschedule(timer);
      timer = null;
    }
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try { socket.close(); } catch {}
      socket = null;
    }
  }

  function clearOverlay() {
    runtimeErrors = [];
    overlayKind = null;
    if (host) {
      host.remove();
      host = null;
    }
  }

  function renderOverlay(title, items) {
    if (!doc) return;
    const parent = doc.body || doc.documentElement;
    if (!parent) return;
    if (host) host.remove();

    const el = doc.createElement("div");
    el.id = OVERLAY_ID;
    const shadow = el.attachShadow({ mode: "open" });

    if (overlayCssUrl) {
      const link = doc.createElement("link");
      link.rel = "stylesheet";
      link.href = overlayCssUrl;
      shadow.appendChild(link);
    } else {
      const style = doc.createElement("style");
      style.textContent = OVERLAY_CSS;
      shadow.appendChild(style);
    }

    const back = doc.createElement("div");
    back.className = "back";

    const panel = doc.createElement("div");
    panel.className = "panel";

    const head = doc.createElement("div");
    head.className = "head";

    const heading = doc.createElement("span");
    heading.className = "title";
    heading.textContent = items.length > 1 ? `${title} (${items.length})` : title;
    head.appendChild(heading);

    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "close";
    btn.textContent = "Close (Esc)";
    btn.addEventListener("click", clearOverlay);
    head.appendChild(btn);

    const list = doc.createElement("div");
    list.className = "list";
    const frag = doc.createDocumentFragment ? doc.createDocumentFragment() : list;

    for (const raw of items) {
      const e = normalizeError(raw);
      const card = doc.createElement("article");
      card.className = "item";

      const loc = formatLocation(e);
      if (e.code || loc) {
        const meta = doc.createElement("div");
        meta.className = "meta";
        if (e.code) {
          const code = doc.createElement("span");
          code.className = "code";
          code.textContent = e.code;
          meta.appendChild(code);
        }
        if (loc) {
          const locEl = doc.createElement("span");
          locEl.className = "loc";
          locEl.textContent = loc;
          meta.appendChild(locEl);
        }
        card.appendChild(meta);
      }

      const msg = doc.createElement("div");
      msg.className = "msg";
      msg.textContent = e.message;
      card.appendChild(msg);

      if (e.frame) {
        const pre = doc.createElement("pre");
        pre.className = "frame";
        pre.textContent = e.frame;
        card.appendChild(pre);
      }

      frag.appendChild(card);
    }

    if (frag !== list) list.appendChild(frag);
    panel.appendChild(head);
    panel.appendChild(list);
    back.appendChild(panel);
    shadow.appendChild(back);
    parent.appendChild(el);
    host = el;
  }

  function showCompileErrors(errors) {
    const items = Array.isArray(errors) && errors.length ? errors : [{ message: "Build failed" }];
    runtimeErrors = [];
    overlayKind = "compile";
    renderOverlay("Compile error", items);
  }

  function showRuntimeErrors(errors) {
    const items = Array.isArray(errors) && errors.length ? errors : [{ message: "Runtime error" }];
    if (overlayKind === "runtime") runtimeErrors = runtimeErrors.concat(items);
    else runtimeErrors = items.slice();
    overlayKind = "runtime";
    renderOverlay("Runtime error", runtimeErrors);
  }

  async function applyUpdate(modules) {
    const list = Array.isArray(modules) ? modules : [];
    if (!hot) {
      const [, loadedHot] = await Promise.all([
        Promise.all(list.map((url) => importModule(url))),
        importModule(hotUrl),
      ]);
      if (inactive()) return;
      hot = loadedHot;
    } else {
      await Promise.all(list.map((url) => importModule(url)));
      if (inactive()) return;
    }
    if (!hot || typeof hot.apply !== "function") throw new Error("hot.apply is not available");
    const result = await hot.apply();
    if (inactive()) return;
    const errs = Array.isArray(result) ? result : (result && Array.isArray(result.errors) ? result.errors : null);
    if (errs && errs.length) {
      runtimeErrors = [];
      showRuntimeErrors(errs.map((e) => e?.error ?? e));
      return;
    }
    if (result === false || (result && result.ok === false)) {
      throw new Error("hot.apply failed");
    }
    clearOverlay();
  }

  async function drain() {
    if (processing) return;
    processing = true;
    try {
      while (queue.length && !inactive()) {
        const msg = queue.shift();
        if (msg.type === "update") {
          try {
            await applyUpdate(msg.modules);
          } catch (err) {
            triggerReload();
            return;
          }
        } else if (msg.type === "error") {
          showCompileErrors(msg.errors);
        } else if (msg.type === "ok") {
          clearOverlay();
        }
      }
    } finally {
      processing = false;
    }
  }

  function handleMessage(raw) {
    if (inactive()) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "hello") {
      delay = initialDelay;
      if (typeof msg.build === "number") {
        if (lastBuild === null) lastBuild = msg.build;
        else if (msg.build !== lastBuild) {
          triggerReload();
          return;
        }
      }
      return;
    }

    if (msg.type === "reload") {
      triggerReload();
      return;
    }

    if (typeof msg.build === "number") lastBuild = msg.build;

    if (msg.type === "update" || msg.type === "error" || msg.type === "ok") {
      queue.push(msg);
      drain();
    }
  }

  function scheduleReconnect() {
    if (inactive() || timer !== null) return;
    const wait = delay;
    delay = Math.min(delay * 2, maxDelay);
    timer = schedule(() => {
      timer = null;
      if (!inactive()) connect();
    }, wait);
  }

  function connect() {
    if (inactive() || !WebSocketCtor) return;
    const url = resolveWsUrl(wsUrl, win?.location ?? globalThis.location);
    const ws = new WebSocketCtor(url);
    socket = ws;
    ws.onopen = () => {
      if (ws !== socket) return;
      delay = initialDelay;
    };
    ws.onmessage = (e) => {
      if (ws !== socket) return;
      handleMessage(e.data);
    };
    const onDisconnect = () => {
      if (ws !== socket) return;
      cleanupConnection();
      scheduleReconnect();
    };
    ws.onerror = onDisconnect;
    ws.onclose = onDisconnect;
  }

  const onKeyDown = (e) => {
    if (e && e.key === "Escape" && host) clearOverlay();
  };

  const onWindowError = (e) => {
    if (inactive()) return;
    const err = e && e.error;
    if (err instanceof Error) {
      showRuntimeErrors([{
        file: e.filename || "",
        line: e.lineno || 0,
        column: e.colno || 0,
        code: err.name && err.name !== "Error" ? err.name : "",
        message: err.message || String(err),
        frame: err.stack || "",
      }]);
    } else {
      showRuntimeErrors([{
        file: (e && e.filename) || "",
        line: (e && e.lineno) || 0,
        column: (e && e.colno) || 0,
        code: "",
        message: (e && e.message) || String(err ?? "Runtime error"),
        frame: "",
      }]);
    }
  };

  const onUnhandledRejection = (e) => {
    if (inactive()) return;
    showRuntimeErrors([e ? e.reason : "Unhandled promise rejection"]);
  };

  // Close cleanly on navigation/unload so browsers that tear down WebSockets on
  // beforeunload (e.g. Firefox) do not schedule a reconnect that can abort the
  // in-flight navigation if a new build arrives before the next page commits.
  const onUnload = () => {
    if (closed) return;
    unloading = true;
    cleanupConnection();
  };

  const onPageShow = (e) => {
    if (closed || reloading) return;
    if (e && e.persisted && unloading) {
      unloading = false;
      delay = initialDelay;
      connect();
    }
  };

  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("keydown", onKeyDown);
    win.addEventListener("error", onWindowError);
    win.addEventListener("unhandledrejection", onUnhandledRejection);
    win.addEventListener("beforeunload", onUnload);
    win.addEventListener("pagehide", onUnload);
    win.addEventListener("pageshow", onPageShow);
  }

  connect();

  return {
    close() {
      if (closed) return;
      closed = true;
      queue = [];
      cleanupConnection();
      clearOverlay();
      if (win && typeof win.removeEventListener === "function") {
        win.removeEventListener("keydown", onKeyDown);
        win.removeEventListener("error", onWindowError);
        win.removeEventListener("unhandledrejection", onUnhandledRejection);
        win.removeEventListener("beforeunload", onUnload);
        win.removeEventListener("pagehide", onUnload);
        win.removeEventListener("pageshow", onPageShow);
      }
    },
    clearOverlay,
    showCompileErrors,
    showRuntimeErrors,
    get overlay() { return host; },
    get lastBuild() { return lastBuild; },
  };
}

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  typeof WebSocket !== "undefined" &&
  typeof location !== "undefined" &&
  (location.protocol === "http:" || location.protocol === "https:") &&
  !window.__blsDevClientManual
) {
  const build = new URL(import.meta.url).searchParams.get("build");
  startDevClient(build === null ? {} : { build: Number(build) });
}
