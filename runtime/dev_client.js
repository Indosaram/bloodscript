(() => {
  if (typeof window === "undefined" || window.__BLS_DEV_CLIENT_INSTALLED__) {
    return;
  }
  window.__BLS_DEV_CLIENT_INSTALLED__ = true;

  const OVERLAY_ID = "__bls-dev-overlay";
  const SSE_URL = "/__bls_dev";

  let eventSource = null;
  let reconnectTimer = null;
  let reconnectDelay = 250;
  let overlayHost = null;

  function ensureOverlay() {
    if (overlayHost && overlayHost.isConnected) {
      return overlayHost.shadowRoot;
    }

    const host = document.createElement("div");
    host.id = OVERLAY_ID;
    host.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;pointer-events:auto;";
    const shadow = host.attachShadow({ mode: "open" });

    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          position: fixed;
          inset: 0;
          z-index: 2147483647;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        }
        .backdrop {
          position: fixed;
          inset: 0;
          background: rgba(10, 12, 18, 0.88);
          backdrop-filter: blur(4px);
          display: flex;
          align-items: flex-start;
          justify-content: center;
          padding: 32px 20px;
          overflow: auto;
          box-sizing: border-box;
        }
        .panel {
          width: 100%;
          max-width: 860px;
          background: #141720;
          color: #f3f4f6;
          border: 1px solid #3f2027;
          border-top: 4px solid #ef4444;
          border-radius: 10px;
          box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6);
          overflow: hidden;
        }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 14px 18px;
          background: #1b1f2b;
          border-bottom: 1px solid #2a2f3d;
        }
        .title {
          font-size: 14px;
          font-weight: 700;
          color: #fca5a5;
          letter-spacing: 0.02em;
        }
        .dismiss {
          appearance: none;
          background: #272c3a;
          color: #e5e7eb;
          border: 1px solid #3b4254;
          border-radius: 6px;
          padding: 5px 10px;
          font: inherit;
          font-size: 12px;
          cursor: pointer;
        }
        .dismiss:hover {
          background: #343b4e;
        }
        .list {
          list-style: none;
          margin: 0;
          padding: 16px 18px;
          display: grid;
          gap: 12px;
        }
        .item {
          background: #10131a;
          border: 1px solid #2b2228;
          border-left: 3px solid #ef4444;
          border-radius: 6px;
          padding: 12px 14px;
        }
        .meta {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          align-items: center;
          margin-bottom: 8px;
          font-size: 12px;
        }
        .code {
          background: #3f2027;
          color: #fca5a5;
          padding: 2px 6px;
          border-radius: 4px;
          font-weight: 700;
        }
        .loc {
          color: #93c5fd;
          word-break: break-all;
        }
        .msg {
          margin: 0;
          white-space: pre-wrap;
          word-break: break-word;
          font-size: 13px;
          line-height: 1.5;
          color: #f9fafb;
        }
      </style>
      <div class="backdrop" role="dialog" aria-modal="true" aria-label="BloodScript Error Overlay">
        <div class="panel">
          <div class="header">
            <span class="title"></span>
            <button type="button" class="dismiss" title="Dismiss (Esc)">Dismiss (Esc)</button>
          </div>
          <ul class="list"></ul>
        </div>
      </div>
    `;

    shadow.querySelector(".dismiss").addEventListener("click", dismissOverlay);

    const mountTarget = document.body || document.documentElement;
    mountTarget.appendChild(host);
    overlayHost = host;
    return shadow;
  }

  function dismissOverlay() {
    if (overlayHost) {
      overlayHost.remove();
      overlayHost = null;
    }
  }

  function showOverlay(diagnostics, heading = "BloodScript Compile Error") {
    const list = Array.isArray(diagnostics) ? diagnostics : [diagnostics];
    if (list.length === 0) return;

    const shadow = ensureOverlay();
    shadow.querySelector(".title").textContent = heading;

    const ul = shadow.querySelector(".list");
    ul.textContent = "";

    for (const d of list) {
      const li = document.createElement("li");
      li.className = "item";

      const meta = document.createElement("div");
      meta.className = "meta";

      if (d?.code) {
        const codeEl = document.createElement("span");
        codeEl.className = "code";
        codeEl.textContent = String(d.code);
        meta.appendChild(codeEl);
      }

      const file = d?.file || "";
      const line = d?.line;
      const col = d?.col ?? d?.column;
      const locParts = [];
      if (file) locParts.push(String(file));
      if (line !== undefined && line !== null && line !== 0) {
        locParts.push(String(line));
        if (col !== undefined && col !== null && col !== 0) {
          locParts.push(String(col));
        }
      }
      if (locParts.length > 0) {
        const locEl = document.createElement("span");
        locEl.className = "loc";
        locEl.textContent = locParts.join(":");
        meta.appendChild(locEl);
      }

      if (meta.childNodes.length > 0) {
        li.appendChild(meta);
      }

      const msgEl = document.createElement("pre");
      msgEl.className = "msg";
      msgEl.textContent = String(d?.message ?? d ?? "Unknown error");
      li.appendChild(msgEl);

      ul.appendChild(li);
    }
  }

  function hotSwapCss(payload) {
    const token = String(payload?.version ?? Date.now());
    const changedFiles = Array.isArray(payload?.files)
      ? payload.files.map((f) => String(f).split("/").pop())
      : [];

    const links = Array.from(
      document.querySelectorAll('link[rel="stylesheet"]')
    );
    if (links.length === 0) return;

    const matching =
      changedFiles.length > 0
        ? links.filter((link) => {
            const href = link.getAttribute("href") || "";
            return changedFiles.some((name) => href.includes(name));
          })
        : links;

    const targets = matching.length > 0 ? matching : links;

    for (const oldLink of targets) {
      const href = oldLink.getAttribute("href");
      if (!href) continue;

      let nextHref;
      try {
        const url = new URL(href, window.location.href);
        url.searchParams.set("t", token);
        nextHref = url.toString();
      } catch {
        const sep = href.includes("?") ? "&" : "?";
        nextHref = `${href}${sep}t=${encodeURIComponent(token)}`;
      }

      const nextLink = oldLink.cloneNode(true);
      nextLink.href = nextHref;

      const cleanup = () => {
        if (oldLink.isConnected) oldLink.remove();
      };
      nextLink.addEventListener("load", cleanup, { once: true });
      nextLink.addEventListener("error", cleanup, { once: true });

      oldLink.insertAdjacentElement("afterend", nextLink);
    }
  }

  function parseEventData(ev) {
    if (!ev?.data) return {};
    try {
      return JSON.parse(ev.data);
    } catch {
      return {};
    }
  }

  function connect() {
    if (eventSource) {
      try {
        eventSource.close();
      } catch {
        // ignore
      }
      eventSource = null;
    }

    const es = new EventSource(SSE_URL);
    eventSource = es;

    es.addEventListener("open", () => {
      reconnectDelay = 250;
    });

    es.addEventListener("css", (ev) => {
      hotSwapCss(parseEventData(ev));
    });

    es.addEventListener("reload", () => {
      window.location.reload();
    });

    es.addEventListener("error", (ev) => {
      if (ev && typeof ev.data === "string" && ev.data.length > 0) {
        const payload = parseEventData(ev);
        showOverlay(
          payload.diagnostics || [{ message: "Build failed" }],
          "BloodScript Compile Error"
        );
        return;
      }

      // Connection-level EventSource error: reconnect with capped exponential backoff
      if (es.readyState === EventSource.CLOSED) {
        scheduleReconnect();
      }
    });

    es.addEventListener("ok", () => {
      dismissOverlay();
    });
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null) return;
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, 4000);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && overlayHost) {
      dismissOverlay();
    }
  });

  window.addEventListener("error", (ev) => {
    const err = ev.error;
    showOverlay(
      [
        {
          file: ev.filename || "",
          line: ev.lineno || 0,
          col: ev.colno || 0,
          code: err?.name || "RuntimeError",
          message: err?.stack || ev.message || "Uncaught error",
        },
      ],
      "Uncaught Runtime Error"
    );
  });

  window.addEventListener("unhandledrejection", (ev) => {
    const reason = ev.reason;
    const isErr = reason instanceof Error;
    showOverlay(
      [
        {
          file: "",
          line: 0,
          col: 0,
          code: isErr ? reason.name : "UnhandledRejection",
          message: isErr
            ? reason.stack || reason.message
            : typeof reason === "string"
              ? reason
              : JSON.stringify(reason, null, 2),
        },
      ],
      "Unhandled Promise Rejection"
    );
  });

  connect();
})();
