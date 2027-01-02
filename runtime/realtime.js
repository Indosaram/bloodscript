import { onTaskError } from "./core.js";
import {
  Headers_from_native,
  Method_to_str,
  Response_stream,
  Response_text,
  Response_with_header,
} from "./http.js";
import { abortSignal } from "./services.js";
import { adopt } from "./ui.js";

const encoder = new TextEncoder();
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export const WS_UPGRADE_SYM = Symbol.for("bls.wsUpgrade");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_FRAGMENTS = 1024;
const MAX_PENDING_OPEN_EVENTS = 1024;
const MAX_PENDING_OPEN_BYTES = 4 * 1024 * 1024;
const MAX_CONTROL_PAYLOAD_BYTES = 125;
const WS_KEY_REGEX = /^[A-Za-z0-9+/]{22}==$/;

export function isAllowedWsOrigin(origin, expectedHost, allowedWsOrigins) {
  if (typeof origin !== "string") return false;
  const trimmed = origin.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.origin === "null") return false;

  if (allowedWsOrigins !== undefined && allowedWsOrigins !== null) {
    const normOrigin = parsed.origin.toLowerCase();
    const list =
      allowedWsOrigins instanceof Set
        ? allowedWsOrigins
        : Array.isArray(allowedWsOrigins)
          ? allowedWsOrigins
          : [];
    for (const entry of list) {
      if (typeof entry !== "string") continue;
      try {
        const u = new URL(entry.trim());
        if (
          (u.protocol === "http:" || u.protocol === "https:") &&
          u.origin !== "null" &&
          u.origin.toLowerCase() === normOrigin
        ) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  if (typeof expectedHost !== "string" || !expectedHost.trim()) return false;
  let normHost = expectedHost.trim().toLowerCase();
  try {
    normHost = new URL(`${parsed.protocol}//${normHost}`).host.toLowerCase();
  } catch {}
  return parsed.host.toLowerCase() === normHost;
}

let _nodeCryptoPromise = null;
function loadNodeCrypto() {
  if (!_nodeCryptoPromise) {
    const spec = ["node", "crypto"].join(":");
    _nodeCryptoPromise = import(spec);
  }
  return _nodeCryptoPromise;
}

// ============================================================================
// 1. Server-Sent Events (SSE)
// ============================================================================

export function formatSseEvent(payload) {
  if (typeof payload === "string") {
    const lines = payload.split(/\r\n|\r|\n/);
    let out = "";
    for (let i = 0; i < lines.length; i++) {
      out += `data: ${lines[i]}\n`;
    }
    return `${out}\n`;
  }

  let out = "";
  if (payload && typeof payload === "object") {
    if (payload.id !== undefined && payload.id !== null) {
      out += `id: ${String(payload.id).replace(/[\r\n\0]/g, "")}\n`;
    }
    if (payload.event !== undefined && payload.event !== null) {
      out += `event: ${String(payload.event).replace(/[\r\n\0]/g, "")}\n`;
    }
    if (typeof payload.retry === "number" && Number.isFinite(payload.retry)) {
      out += `retry: ${Math.max(0, Math.floor(payload.retry))}\n`;
    }
    if (payload.data !== undefined) {
      const raw =
        typeof payload.data === "string"
          ? payload.data
          : JSON.stringify(payload.data);
      const lines = raw.split(/\r\n|\r|\n/);
      for (let i = 0; i < lines.length; i++) {
        out += `data: ${lines[i]}\n`;
      }
    }
  }
  return `${out}\n`;
}

function unwrapOpt(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "object" && "tag" in v) {
    return v.tag === 1 ? v._0 : undefined;
  }
  return v;
}

function createSseStream(ctx, handler, options = {}, mode = "fn") {
  // Ergonomic overload: Sse_stream(handler, options)
  if (typeof ctx === "function") {
    options = handler || {};
    handler = ctx;
    ctx = null;
  }

  if (typeof handler !== "function") {
    throw new TypeError("Sse requires a handler function");
  }

  const { heartbeatMs = 15000, signal: externalSignal } = options;
  const rawSymSignal = ctx?.[abortSignal];
  const symSignal =
    typeof rawSymSignal === "function"
      ? rawSymSignal()
      : rawSymSignal && typeof rawSymSignal.addEventListener === "function"
        ? rawSymSignal
        : null;
  const ctxSignal = ctx?.signal ?? null;

  const streamAc = new AbortController();
  let streamController = null;
  let heartbeatTimer = null;
  let closed = false;

  const cleanupListeners = [];
  const closeHandlers = new Set();
  const closeWaiters = new Set();

  function teardown(reason) {
    if (closed) return;
    closed = true;

    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    for (let i = 0; i < cleanupListeners.length; i++) {
      const { sig, fn } = cleanupListeners[i];
      sig.removeEventListener("abort", fn);
    }
    cleanupListeners.length = 0;

    if (!streamAc.signal.aborted) {
      streamAc.abort(reason);
    }

    if (streamController) {
      try {
        streamController.close();
      } catch {
        // Controller already closed or errored
      }
      streamController = null;
    }

    if (closeHandlers.size > 0) {
      const list = [...closeHandlers];
      closeHandlers.clear();
      for (const entry of list) {
        try {
          invokeHandler0(entry.handler, entry.ctx);
        } catch {}
      }
    }

    if (closeWaiters.size > 0) {
      const waiters = [...closeWaiters];
      closeWaiters.clear();
      for (const resolve of waiters) {
        try {
          resolve();
        } catch {}
      }
    }
  }

  function linkSignal(sig) {
    if (!sig) return;
    if (sig.aborted) {
      teardown(sig.reason);
      return;
    }
    const onAbort = () => teardown(sig.reason);
    sig.addEventListener("abort", onAbort, { once: true });
    cleanupListeners.push({ sig, fn: onAbort });
  }

  function enqueueText(text) {
    if (closed || !streamController) return false;
    try {
      streamController.enqueue(encoder.encode(text));
      return true;
    } catch {
      teardown(new Error("SSE stream closed"));
      return false;
    }
  }

  const sse = {
    signal: streamAc.signal,
    send(payload) {
      return enqueueText(formatSseEvent(payload));
    },
    sendEvent(ev) {
      if (!ev || typeof ev !== "object") return enqueueText(formatSseEvent(String(ev ?? "")));
      const payload = {
        data: ev.data !== undefined ? ev.data : "",
        event: unwrapOpt(ev.event),
        id: unwrapOpt(ev.id),
        retry: unwrapOpt(ev.retry),
      };
      return enqueueText(formatSseEvent(payload));
    },
    comment(text = "") {
      const safe = String(text).replace(/[\r\n]/g, " ");
      return enqueueText(`: ${safe}\n\n`);
    },
    close() {
      teardown(new Error("SSE stream closed"));
    },
    isClosed() {
      return closed;
    },
    waitClosed() {
      if (closed) return Promise.resolve();
      return new Promise((resolve) => {
        closeWaiters.add(resolve);
      });
    },
    onClose(fn, handlerCtx) {
      if (typeof fn !== "function") return;
      if (closed) {
        queueMicrotask(() => {
          try {
            invokeHandler0(fn, handlerCtx);
          } catch {}
        });
        return;
      }
      closeHandlers.add({ handler: fn, ctx: handlerCtx });
    },
  };

  const readable = new ReadableStream({
    start(controller) {
      streamController = controller;

      linkSignal(ctxSignal);
      if (symSignal && symSignal !== ctxSignal) linkSignal(symSignal);
      linkSignal(externalSignal);

      if (closed) return;

      if (typeof heartbeatMs === "number" && heartbeatMs > 0 && Number.isFinite(heartbeatMs)) {
        heartbeatTimer = setInterval(() => {
          sse.comment("heartbeat");
        }, heartbeatMs);
        heartbeatTimer.unref?.();
      }

      const arg = mode === "sink"
        ? sse
        : Object.assign((a, b) => sse.send(b !== undefined ? b : a), sse);
      const handlerCtx = ctx
        ? Object.freeze({ ...ctx, signal: streamAc.signal, [abortSignal]: streamAc.signal })
        : ctx;
      Promise.resolve()
        .then(() => (handlerCtx && handler.length >= 2 ? handler(handlerCtx, arg) : handler(arg)))
        .then(() => {
          teardown();
        })
        .catch((err) => {
          if (!closed && typeof onTaskError === "function") {
            try {
              onTaskError(err);
            } catch {
              // Ignore error handler failure
            }
          }
          teardown(err);
        });
    },
    cancel(reason) {
      teardown(reason ?? new Error("SSE consumer cancelled"));
    },
  });

  const nativeHeaders = new globalThis.Headers();
  nativeHeaders.set("content-type", "text/event-stream; charset=utf-8");
  nativeHeaders.set("cache-control", "no-cache");
  nativeHeaders.set("x-accel-buffering", "no");
  const bsHeaders = Headers_from_native(nativeHeaders);

  const res = Response_stream(200, "text/event-stream; charset=utf-8", readable);
  if (res && typeof res === "object") {
    if (Object.isFrozen(res)) {
      return { ...res, headers: bsHeaders };
    }
    res.headers = bsHeaders;
  }
  return res;
}

export function Sse_stream(ctx, handler, options = {}) {
  return createSseStream(ctx, handler, options, "fn");
}

export function Sse_channel(ctx, handler, options = {}) {
  return createSseStream(ctx, handler, options, "sink");
}

export function SseSink_send(sink, data) {
  if (!sink || typeof sink.send !== "function") return false;
  return Boolean(sink.send(String(data)));
}

export function SseSink_send_event(sink, ev) {
  if (!sink || typeof sink.sendEvent !== "function") return false;
  return Boolean(sink.sendEvent(ev));
}

export function SseSink_comment(sink, text) {
  if (!sink || typeof sink.comment !== "function") return false;
  return Boolean(sink.comment(String(text)));
}

export function SseSink_close(sink) {
  if (!sink || typeof sink.close !== "function") return;
  sink.close();
}

export function SseSink_is_closed(sink) {
  if (!sink || typeof sink.isClosed !== "function") return true;
  return Boolean(sink.isClosed());
}

export function SseSink_wait_closed(sink) {
  if (!sink || typeof sink.waitClosed !== "function") return Promise.resolve();
  return sink.waitClosed();
}

export function SseSink_on_close(a, b, c) {
  const { ctx, ws: sink, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!sink || typeof handler !== "function") return;
  if (typeof sink.onClose === "function") {
    sink.onClose(handler, ctx);
  }
}

// ============================================================================
// 1b. Client EventSource (Browser / Polyfill)
// ============================================================================

export function EventSource_connect(url, withCredentials = false) {
  const ES = globalThis.EventSource;
  if (typeof ES !== "function") {
    throw new Error("EventSource is not available in this runtime");
  }

  const es = withCredentials ? new ES(url, { withCredentials: true }) : new ES(url);
  let closed = false;

  const openHandlers = new Set();
  const messageHandlers = new Set();
  const errorHandlers = new Set();
  const customEvents = new Map(); // eventName -> { listener, handlers: Set }

  const onOpen = (ev) => {
    for (const fn of openHandlers) fn(ev);
  };
  const onMessage = (ev) => {
    for (const fn of messageHandlers) fn(ev?.data !== undefined ? String(ev.data) : "", ev);
  };
  const onError = (ev) => {
    for (const fn of errorHandlers) fn(ev);
  };

  es.addEventListener("open", onOpen);
  es.addEventListener("message", onMessage);
  es.addEventListener("error", onError);

  function close() {
    if (closed) return;
    closed = true;
    es.removeEventListener("open", onOpen);
    es.removeEventListener("message", onMessage);
    es.removeEventListener("error", onError);
    for (const [name, entry] of customEvents) {
      try {
        es.removeEventListener(name, entry.listener);
      } catch {}
    }
    openHandlers.clear();
    messageHandlers.clear();
    errorHandlers.clear();
    customEvents.clear();
    try {
      es.close();
    } catch {}
  }

  if (typeof adopt === "function") {
    try {
      adopt(() => close());
    } catch {}
  }

  return {
    source: es,
    url: typeof url === "string" ? url : String(url),
    get readyState() {
      return es.readyState;
    },
    isOpen() {
      return !closed && (es.readyState === undefined || es.readyState === 1);
    },
    close,
    onOpen(fn) {
      openHandlers.add(fn);
      if (!closed && es.readyState === 1) {
        queueMicrotask(() => {
          if (!closed && es.readyState === 1 && openHandlers.has(fn)) fn();
        });
      }
      return () => openHandlers.delete(fn);
    },
    onMessage(fn) {
      messageHandlers.add(fn);
      return () => messageHandlers.delete(fn);
    },
    onEvent(eventName, fn) {
      const name = String(eventName);
      let entry = customEvents.get(name);
      if (!entry) {
        const handlers = new Set();
        const listener = (ev) => {
          const data = ev?.data !== undefined ? String(ev.data) : "";
          for (const h of handlers) h(data, ev);
        };
        entry = { listener, handlers };
        customEvents.set(name, entry);
        es.addEventListener(name, listener);
      }
      entry.handlers.add(fn);
      return () => entry.handlers.delete(fn);
    },
    onError(fn) {
      errorHandlers.add(fn);
      return () => errorHandlers.delete(fn);
    },
    [Symbol.dispose]() {
      close();
    },
  };
}

export function EventSource_is_open(es) {
  if (!es || typeof es.isOpen !== "function") return false;
  return Boolean(es.isOpen());
}

export function EventSource_close(es) {
  if (!es || typeof es.close !== "function") return;
  es.close();
}

export function EventSource_on_open(a, b, c) {
  const { ctx, ws: es, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!es || typeof handler !== "function") return;
  if (typeof es.onOpen === "function") {
    es.onOpen(() => {
      try {
        invokeHandler0(handler, ctx);
      } catch {}
    });
  }
}

export function EventSource_on_message(a, b, c) {
  const { ctx, ws: es, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!es || typeof handler !== "function") return;
  if (typeof es.onMessage === "function") {
    es.onMessage((data) => {
      try {
        invokeHandler1(handler, ctx, String(data));
      } catch {}
    });
  }
}

export function EventSource_on_event(a, b, c, d) {
  let ctx, es, eventName, handler;
  if (typeof c === "function" && d === undefined) {
    ctx = undefined;
    es = a;
    eventName = b;
    handler = c;
  } else {
    ctx = a;
    es = b;
    eventName = c;
    handler = d;
  }
  if (!es || typeof handler !== "function") return;
  if (typeof es.onEvent === "function") {
    es.onEvent(String(eventName), (data) => {
      try {
        invokeHandler1(handler, ctx, String(data));
      } catch {}
    });
  }
}

export function EventSource_on_error(a, b, c) {
  const { ctx, ws: es, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!es || typeof handler !== "function") return;
  if (typeof es.onError === "function") {
    es.onError((ev) => {
      try {
        invokeHandler1(handler, ctx, String(ev?.message || "EventSource error"));
      } catch {}
    });
  }
}

// ============================================================================
// 2. Client WebSocket (Browser / Node / Bun)
// ============================================================================

export function WebSocket_connect(url, protocols) {
  const WS = globalThis.WebSocket;
  if (typeof WS !== "function") {
    throw new Error("WebSocket is not available in this runtime");
  }

  const ws =
    protocols !== undefined && (!Array.isArray(protocols) || protocols.length > 0)
      ? new WS(url, protocols)
      : new WS(url);
  try {
    ws.binaryType = "arraybuffer";
  } catch {}
  let closed = false;

  const openHandlers = new Set();
  const messageHandlers = new Set();
  const bytesHandlers = new Set();
  const errorHandlers = new Set();
  const closeHandlers = new Set();

  const onOpen = (ev) => {
    for (const fn of openHandlers) fn(ev);
  };
  const onMessage = (ev) => {
    const data = ev.data;
    if (typeof data === "string") {
      for (const fn of messageHandlers) fn(data, ev);
      return;
    }
    if (bytesHandlers.size > 0) {
      if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        const u8 = normalizeBytes(data);
        for (const fn of bytesHandlers) fn(u8, ev);
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        data.arrayBuffer().then((buf) => {
          if (closed) return;
          const u8 = new Uint8Array(buf);
          for (const fn of bytesHandlers) fn(u8, ev);
        }).catch(() => {});
      }
    }
    for (const fn of messageHandlers) fn(data, ev);
  };
  const onError = (ev) => {
    for (const fn of errorHandlers) fn(ev);
  };
  const onClose = (ev) => {
    closed = true;
    for (const fn of closeHandlers) fn(ev);
  };

  ws.addEventListener("open", onOpen);
  ws.addEventListener("message", onMessage);
  ws.addEventListener("error", onError);
  ws.addEventListener("close", onClose);

  function close(code = 1000, reason = "") {
    if (closed) return;
    closed = true;
    ws.removeEventListener("open", onOpen);
    ws.removeEventListener("message", onMessage);
    ws.removeEventListener("error", onError);
    ws.removeEventListener("close", onClose);
    openHandlers.clear();
    messageHandlers.clear();
    bytesHandlers.clear();
    errorHandlers.clear();
    closeHandlers.clear();
    try {
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close(code, reason);
      }
    } catch {
      // Ignore close errors on already-closing sockets
    }
  }

  // Automatically close the socket when mounted inside a BloodScript view scope
  if (typeof adopt === "function") {
    try {
      adopt(() => close(1000, "scope disposed"));
    } catch {
      // Outside a view scope
    }
  }

  function isOpen() {
    return !closed && (ws.readyState === undefined || ws.readyState === 1);
  }

  return {
    socket: ws,
    url: typeof url === "string" ? url : String(url),
    get readyState() {
      return ws.readyState;
    },
    isOpen,
    send(data) {
      if (!isOpen()) return false;
      try {
        if (
          typeof data === "string" ||
          data instanceof ArrayBuffer ||
          ArrayBuffer.isView(data) ||
          (typeof Blob !== "undefined" && data instanceof Blob)
        ) {
          ws.send(data);
        } else {
          ws.send(JSON.stringify(data));
        }
        return true;
      } catch {
        return false;
      }
    },
    sendBytes(data) {
      if (!isOpen()) return false;
      try {
        ws.send(normalizeBytes(data));
        return true;
      } catch {
        return false;
      }
    },
    close,
    onOpen(fn) {
      openHandlers.add(fn);
      if (!closed && ws.readyState === 1) {
        queueMicrotask(() => {
          if (!closed && ws.readyState === 1 && openHandlers.has(fn)) fn();
        });
      }
      return () => openHandlers.delete(fn);
    },
    onMessage(fn) {
      messageHandlers.add(fn);
      return () => messageHandlers.delete(fn);
    },
    onBytes(fn) {
      bytesHandlers.add(fn);
      return () => bytesHandlers.delete(fn);
    },
    onError(fn) {
      errorHandlers.add(fn);
      return () => errorHandlers.delete(fn);
    },
    onClose(fn) {
      closeHandlers.add(fn);
      return () => closeHandlers.delete(fn);
    },
    [Symbol.dispose]() {
      close(1000, "disposed");
    },
  };
}

// ============================================================================
// 3. Production Bidirectional Server WebSocket (Node RFC 6455, Bun, Edge)
// ============================================================================

function unwrapHeaderValue(val) {
  if (val === undefined || val === null) return "";
  if (typeof val === "object" && "tag" in val) {
    return val.tag === 1 && val._0 !== undefined && val._0 !== null ? String(val._0) : "";
  }
  return Array.isArray(val) ? val.join(", ") : String(val);
}

function getHeader(headers, name) {
  if (!headers) return "";
  const lower = name.toLowerCase();
  if (typeof headers.get === "function") {
    const val = headers.get(name);
    const s = unwrapHeaderValue(val);
    if (s) return s;
    if (lower !== name) return unwrapHeaderValue(headers.get(lower));
    return "";
  }
  if (headers.inner && typeof headers.inner.get === "function") {
    return unwrapHeaderValue(headers.inner.get(name) ?? headers.inner.get(lower));
  }
  const direct = headers[lower] ?? headers[name];
  if (direct !== undefined) return unwrapHeaderValue(direct);
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      return unwrapHeaderValue(headers[key]);
    }
  }
  return "";
}

function headerHasToken(value, token) {
  if (!value) return false;
  const target = token.toLowerCase();
  return String(value)
    .split(",")
    .some((part) => part.trim().toLowerCase() === target);
}

function normalizeBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data && typeof data === "object") {
    if (data.bytes instanceof Uint8Array) return data.bytes;
    if (data.data instanceof Uint8Array) return data.data;
  }
  if (Array.isArray(data)) return Uint8Array.from(data);
  return new Uint8Array(0);
}

function invokeHandler0(handler, ctx) {
  if (typeof handler !== "function") return undefined;
  return handler.length >= 1 ? handler(ctx) : handler();
}

function invokeHandler1(handler, ctx, arg) {
  if (typeof handler !== "function") return undefined;
  return handler.length >= 2 ? handler(ctx, arg) : handler(arg);
}

function invokeHandler2(handler, ctx, a, b) {
  if (typeof handler !== "function") return undefined;
  return handler.length >= 3 ? handler(ctx, a, b) : handler(a, b);
}

function unpackSocketHandlerArgs(a, b, c) {
  if (typeof b === "function" && c === undefined) {
    return { ctx: undefined, ws: a, handler: b };
  }
  return { ctx: a, ws: b, handler: c };
}

function isValidReceiveCloseCode(code) {
  if (code >= 1000 && code <= 1003) return true;
  if (code >= 1007 && code <= 1011) return true;
  if (code >= 3000 && code <= 4999) return true;
  return false;
}

function sanitizeSendCloseCode(code) {
  const n = Number(code);
  if (!Number.isInteger(n)) return 1000;
  if (n === 1000 || (n >= 3000 && n <= 4999) || (n >= 1001 && n <= 1003) || (n >= 1007 && n <= 1011)) {
    return n;
  }
  return 1000;
}

function isValidWsKey(key) {
  if (!key || typeof key !== "string") return false;
  const trimmed = key.trim();
  if (!WS_KEY_REGEX.test(trimmed)) return false;
  try {
    if (typeof atob === "function") {
      return atob(trimmed).length === 16;
    }
    return Buffer.from(trimmed, "base64").length === 16;
  } catch {
    return false;
  }
}

function safeCallOnOpen(onOpen, ctx, ws) {
  if (typeof onOpen !== "function") return;
  ws._beginOpen?.();
  try {
    const res = invokeHandler1(onOpen, ctx, ws);
    if (res && typeof res.then === "function") {
      res.then(
        () => {
          ws._finishOpen?.(false);
        },
        (err) => {
          ws._finishOpen?.(true);
          if (typeof onTaskError === "function") {
            try {
              onTaskError(err);
            } catch {}
          }
          try {
            ws.close(1011, "Internal Server Error");
          } catch {}
        }
      );
    } else {
      ws._finishOpen?.(false);
    }
  } catch {
    ws._finishOpen?.(true);
    try {
      ws.close(1011, "Internal Server Error");
    } catch {}
  }
}

function getRequestMethodStr(req) {
  if (!req || req.method === undefined || req.method === null) return "GET";
  if (typeof req.method === "string") return req.method.toUpperCase();
  if (typeof req.method === "object" && "tag" in req.method) {
    return Method_to_str(req.method);
  }
  return String(req.method).toUpperCase();
}

function isValidUpgradeRequest(req) {
  if (!req) return false;
  if (getRequestMethodStr(req) !== "GET") return false;
  const headers = req.headers;
  const upgrade = getHeader(headers, "upgrade");
  if (!headerHasToken(upgrade, "websocket")) return false;
  if (typeof globalThis.WebSocketPair === "function") return true;
  const connection = getHeader(headers, "connection");
  const key = getHeader(headers, "sec-websocket-key").trim();
  return headerHasToken(connection, "upgrade") && key.length > 0;
}

function makeUpgradeRequiredResponse() {
  return Response_with_header(Response_text(426, "Upgrade Required"), "upgrade", "websocket");
}

function createWsHandle(transport, ctx) {
  const messageHandlers = [];
  const bytesHandlers = [];
  const closeHandlers = [];
  let closeEmitted = false;
  let openPending = false;
  let readyNotified = false;
  let flushScheduled = false;
  let readyCallbacks = [];
  let pendingEvents = [];
  let pendingBytes = 0;
  let pendingClose = null;

  function deliverMessage(text) {
    for (const entry of messageHandlers) {
      try {
        invokeHandler1(entry.handler, entry.ctx, text);
      } catch {}
    }
  }

  function deliverBytes(u8) {
    for (const entry of bytesHandlers) {
      try {
        invokeHandler1(entry.handler, entry.ctx, u8);
      } catch {}
    }
  }

  function deliverClose(code, reason) {
    if (closeEmitted) return;
    closeEmitted = true;
    const c = Number.isInteger(code) ? code : 1006;
    const r = reason == null ? "" : String(reason);
    for (const entry of closeHandlers) {
      try {
        invokeHandler2(entry.handler, entry.ctx, c, r);
      } catch {}
    }
  }

  function notifyReady() {
    if (readyNotified) return;
    readyNotified = true;
    const cbs = readyCallbacks;
    readyCallbacks = [];
    for (const cb of cbs) {
      try {
        cb();
      } catch {}
    }
  }

  function flushPending() {
    flushScheduled = false;
    if (pendingEvents.length > 0) {
      const events = pendingEvents;
      pendingEvents = [];
      pendingBytes = 0;
      const remaining = [];
      for (const ev of events) {
        if (ev.kind === "message") {
          if (messageHandlers.length > 0 || !openPending) {
            deliverMessage(ev.data);
          } else {
            remaining.push(ev);
            pendingBytes += ev.bytes;
          }
        } else if (ev.kind === "bytes") {
          if (bytesHandlers.length > 0 || !openPending) {
            deliverBytes(ev.data);
          } else {
            remaining.push(ev);
            pendingBytes += ev.bytes;
          }
        }
      }
      if (remaining.length > 0) {
        pendingEvents = remaining.concat(pendingEvents);
      }
    }
    if (
      pendingClose !== null &&
      pendingEvents.length === 0 &&
      (closeHandlers.length > 0 || !openPending)
    ) {
      const pc = pendingClose;
      pendingClose = null;
      deliverClose(pc.code, pc.reason);
    }
  }

  function scheduleFlushAndReady() {
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(() => {
        flushPending();
        notifyReady();
      });
    }
  }

  const handle = {
    __blsWs: true,
    _ctx: ctx,
    send(text) {
      if (!handle.is_open()) return false;
      return Boolean(transport.send(String(text)));
    },
    send_bytes(data) {
      if (!handle.is_open()) return false;
      return Boolean(transport.sendBytes(normalizeBytes(data)));
    },
    close(code = 1000, reason = "") {
      transport.close(sanitizeSendCloseCode(code), reason == null ? "" : String(reason));
    },
    is_open() {
      return Boolean(transport.isOpen());
    },
    on_message(handler, handlerCtx) {
      if (typeof handler === "function") {
        messageHandlers.push({ handler, ctx: handlerCtx !== undefined ? handlerCtx : ctx });
        if (openPending || pendingEvents.length > 0 || !readyNotified) {
          scheduleFlushAndReady();
        }
      }
    },
    on_bytes(handler, handlerCtx) {
      if (typeof handler === "function") {
        bytesHandlers.push({ handler, ctx: handlerCtx !== undefined ? handlerCtx : ctx });
        if (openPending || pendingEvents.length > 0 || !readyNotified) {
          scheduleFlushAndReady();
        }
      }
    },
    on_close(handler, handlerCtx) {
      if (typeof handler === "function") {
        closeHandlers.push({ handler, ctx: handlerCtx !== undefined ? handlerCtx : ctx });
        if (openPending || pendingClose !== null || !readyNotified) {
          scheduleFlushAndReady();
        }
      }
    },
    _beginOpen() {
      openPending = true;
    },
    _finishOpen(failed = false) {
      openPending = false;
      if (failed) {
        pendingEvents = [];
        pendingBytes = 0;
        pendingClose = null;
        notifyReady();
        return;
      }
      flushPending();
      notifyReady();
    },
    _onReady(cb) {
      if (!openPending || readyNotified) {
        cb();
      } else {
        readyCallbacks.push(cb);
      }
    },
    _emitMessage(text) {
      if (openPending && messageHandlers.length === 0) {
        const bytes = text.length * 2;
        if (
          pendingEvents.length >= MAX_PENDING_OPEN_EVENTS ||
          pendingBytes + bytes > MAX_PENDING_OPEN_BYTES
        ) {
          handle.close(1009, "Message too big");
          return;
        }
        pendingEvents.push({ kind: "message", data: text, bytes });
        pendingBytes += bytes;
        return;
      }
      if (pendingEvents.length > 0) flushPending();
      deliverMessage(text);
    },
    _emitBytes(u8) {
      if (openPending && bytesHandlers.length === 0) {
        const bytes = u8.byteLength;
        if (
          pendingEvents.length >= MAX_PENDING_OPEN_EVENTS ||
          pendingBytes + bytes > MAX_PENDING_OPEN_BYTES
        ) {
          handle.close(1009, "Message too big");
          return;
        }
        pendingEvents.push({ kind: "bytes", data: u8, bytes });
        pendingBytes += bytes;
        return;
      }
      if (pendingEvents.length > 0) flushPending();
      deliverBytes(u8);
    },
    _emitClose(code, reason) {
      if (closeEmitted) return;
      if ((openPending && closeHandlers.length === 0) || pendingEvents.length > 0) {
        if (pendingClose === null) {
          pendingClose = { code, reason };
        }
        return;
      }
      deliverClose(code, reason);
    },
  };

  return handle;
}

export function WebSocket_upgrade(ctx, req, onOpen, options = {}) {
  if (typeof req === "function") {
    options = onOpen && typeof onOpen === "object" ? onOpen : {};
    onOpen = req;
    req = ctx;
    ctx = undefined;
  }

  if (!isValidUpgradeRequest(req)) {
    return makeUpgradeRequiredResponse();
  }

  return {
    status: 101,
    headers: Headers_from_native(new globalThis.Headers()),
    body: { tag: 0 },
    [WS_UPGRADE_SYM]: {
      ctx,
      req,
      onOpen,
      options: options && typeof options === "object" ? options : {},
    },
  };
}

export function WsSocket_send(ws, text) {
  if (!ws || typeof ws.send !== "function") return false;
  return Boolean(ws.send(String(text)));
}

export function WsSocket_send_bytes(ws, data) {
  if (!ws || typeof ws.send_bytes !== "function") return false;
  return Boolean(ws.send_bytes(normalizeBytes(data)));
}

export function WsSocket_close(ws, code = 1000, reason = "") {
  if (!ws || typeof ws.close !== "function") return;
  ws.close(code, reason);
}

export function WsSocket_is_open(ws) {
  if (!ws || typeof ws.is_open !== "function") return false;
  return Boolean(ws.is_open());
}

export function WsSocket_on_message(a, b, c) {
  const { ctx, ws, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!ws || typeof handler !== "function") return;
  if (typeof ws.on_message === "function") {
    ws.on_message(handler, ctx);
  }
}

export function WsSocket_on_bytes(a, b, c) {
  const { ctx, ws, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!ws || typeof handler !== "function") return;
  if (typeof ws.on_bytes === "function") {
    ws.on_bytes(handler, ctx);
  }
}

export function WsSocket_on_close(a, b, c) {
  const { ctx, ws, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!ws || typeof handler !== "function") return;
  if (typeof ws.on_close === "function") {
    ws.on_close(handler, ctx);
  }
}

export function WebSocket_send(ws, text) {
  if (!ws || typeof ws.send !== "function") return false;
  return Boolean(ws.send(String(text)));
}

export function WebSocket_send_bytes(ws, data) {
  if (!ws) return false;
  if (typeof ws.sendBytes === "function") return Boolean(ws.sendBytes(data));
  if (typeof ws.send_bytes === "function") return Boolean(ws.send_bytes(data));
  return false;
}

export function WebSocket_is_open(ws) {
  if (!ws) return false;
  if (typeof ws.isOpen === "function") return Boolean(ws.isOpen());
  if (typeof ws.is_open === "function") return Boolean(ws.is_open());
  return ws.readyState === 1;
}

export function WebSocket_close(ws, code = 1000, reason = "") {
  if (!ws || typeof ws.close !== "function") return;
  ws.close(sanitizeSendCloseCode(code), reason == null ? "" : String(reason));
}

export function WebSocket_on_open(a, b, c) {
  const { ctx, ws, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!ws || typeof handler !== "function") return;
  if (typeof ws.onOpen === "function") {
    ws.onOpen(() => {
      try {
        invokeHandler0(handler, ctx);
      } catch {}
    });
  }
}

export function WebSocket_on_message(a, b, c) {
  const { ctx, ws, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!ws || typeof handler !== "function") return;
  if (typeof ws.onMessage === "function") {
    ws.onMessage((data) => {
      if (typeof data === "string") {
        try {
          invokeHandler1(handler, ctx, data);
        } catch {}
      }
    });
    return;
  }
  if (typeof ws.on_message === "function") {
    ws.on_message(handler, ctx);
  }
}

export function WebSocket_on_bytes(a, b, c) {
  const { ctx, ws, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!ws || typeof handler !== "function") return;
  if (typeof ws.onBytes === "function") {
    ws.onBytes((u8) => {
      try {
        invokeHandler1(handler, ctx, u8);
      } catch {}
    });
    return;
  }
  if (typeof ws.on_bytes === "function") {
    ws.on_bytes(handler, ctx);
  }
}

export function WebSocket_on_error(a, b, c) {
  const { ctx, ws, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!ws || typeof handler !== "function") return;
  if (typeof ws.onError === "function") {
    ws.onError((ev) => {
      try {
        invokeHandler1(handler, ctx, String(ev?.message || "WebSocket error"));
      } catch {}
    });
  }
}

export function WebSocket_on_close(a, b, c) {
  const { ctx, ws, handler } = unpackSocketHandlerArgs(a, b, c);
  if (!ws || typeof handler !== "function") return;
  if (typeof ws.onClose === "function") {
    ws.onClose((ev) => {
      try {
        invokeHandler2(handler, ctx, ev?.code ?? 1000, ev?.reason ?? "");
      } catch {}
    });
    return;
  }
  if (typeof ws.on_close === "function") {
    ws.on_close(handler, ctx);
  }
}

function encodeFrame(opcode, payloadBytes) {
  const payload = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(0);
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;

  const frame = new Uint8Array(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = len;
  } else if (len <= 0xffff) {
    frame[1] = 126;
    frame[2] = (len >>> 8) & 0xff;
    frame[3] = len & 0xff;
  } else {
    frame[1] = 127;
    const hi = Math.floor(len / 0x100000000);
    const lo = len >>> 0;
    frame[2] = (hi >>> 24) & 0xff;
    frame[3] = (hi >>> 16) & 0xff;
    frame[4] = (hi >>> 8) & 0xff;
    frame[5] = hi & 0xff;
    frame[6] = (lo >>> 24) & 0xff;
    frame[7] = (lo >>> 16) & 0xff;
    frame[8] = (lo >>> 8) & 0xff;
    frame[9] = lo & 0xff;
  }
  if (len > 0) frame.set(payload, headerLen);
  return frame;
}

function truncateUtf8Bytes(bytes, maxLen) {
  if (bytes.byteLength <= maxLen) return bytes;
  let end = maxLen;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end--;
  }
  return bytes.subarray(0, end);
}

function encodeCloseFrame(code, reason) {
  const safeCode = sanitizeSendCloseCode(code);
  let reasonBytes = reason ? encoder.encode(String(reason)) : new Uint8Array(0);
  if (reasonBytes.byteLength > MAX_CONTROL_PAYLOAD_BYTES - 2) {
    reasonBytes = truncateUtf8Bytes(reasonBytes, MAX_CONTROL_PAYLOAD_BYTES - 2);
  }
  const payload = new Uint8Array(2 + reasonBytes.byteLength);
  payload[0] = (safeCode >>> 8) & 0xff;
  payload[1] = safeCode & 0xff;
  if (reasonBytes.byteLength > 0) payload.set(reasonBytes, 2);
  return encodeFrame(0x8, payload);
}

function concatUint8Arrays(chunks, totalLength) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function uncorkSocket(socket) {
  if (!socket || typeof socket.uncork !== "function") return;
  let n = 0;
  while (socket.writableCorked > 0 && n++ < 16) socket.uncork();
}

function writeHttpReject(socket, status, text) {
  if (socket.destroyed || !socket.writable) return;
  uncorkSocket(socket);
  const body = `${text}\r\n`;
  socket.end(
    `HTTP/1.1 ${status} ${text}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${encoder.encode(body).byteLength}\r\n` +
      `Connection: close\r\n` +
      `\r\n` +
      body
  );
}

export async function acceptNodeWebSocket(nodeReq, socket, head, upgradeDesc, opts = {}) {
  if (socket.destroyed || !socket.writable) return null;
  // Bun may hand a reused keep-alive HTTP/1.1 socket to `upgrade` while still corked.
  uncorkSocket(socket);
  if ((nodeReq?.method || "GET").toUpperCase() !== "GET") {
    writeHttpReject(socket, 405, "Method Not Allowed");
    return null;
  }

  const headers = nodeReq?.headers || {};
  const rawOrigin = headers.origin ?? headers.Origin;
  if (rawOrigin !== undefined) {
    const originVal = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    const expectedHost = opts.expectedHost ?? getHeader(headers, "host");
    const allowedOrigins = opts.allowedWsOrigins ?? upgradeDesc?.options?.allowedWsOrigins;
    if (!isAllowedWsOrigin(originVal, expectedHost, allowedOrigins)) {
      writeHttpReject(socket, 403, "Forbidden");
      return null;
    }
  }

  const upgradeHeader = getHeader(headers, "upgrade");
  const connectionHeader = getHeader(headers, "connection");
  const version = getHeader(headers, "sec-websocket-version").trim();
  const key = getHeader(headers, "sec-websocket-key").trim();

  if (
    !headerHasToken(upgradeHeader, "websocket") ||
    !headerHasToken(connectionHeader, "upgrade") ||
    version !== "13" ||
    !isValidWsKey(key)
  ) {
    writeHttpReject(socket, 400, "Bad Request");
    return null;
  }

  socket.pause?.();
  const crypto = await loadNodeCrypto();
  const accept = crypto
    .createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");

  if (socket.destroyed || !socket.writable) return null;

  uncorkSocket(socket);
  socket.setNoDelay?.(true);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      "\r\n"
  );

  const maxMessageBytes =
    Number.isFinite(opts.maxMessageBytes) && opts.maxMessageBytes > 0
      ? opts.maxMessageBytes
      : Number.isFinite(upgradeDesc?.options?.maxMessageBytes) && upgradeDesc.options.maxMessageBytes > 0
        ? upgradeDesc.options.maxMessageBytes
        : DEFAULT_MAX_MESSAGE_BYTES;
  const maxFragments =
    Number.isFinite(opts.maxFragments) && opts.maxFragments > 0
      ? Math.trunc(opts.maxFragments)
      : Number.isFinite(upgradeDesc?.options?.maxFragments) && upgradeDesc.options.maxFragments > 0
        ? Math.trunc(upgradeDesc.options.maxFragments)
        : DEFAULT_MAX_FRAGMENTS;
  const maxBufferedBytes =
    Number.isFinite(opts.maxBufferedBytes) && opts.maxBufferedBytes > 0
      ? opts.maxBufferedBytes
      : 4 * 1024 * 1024;
  const maxRxBufferBytes = maxMessageBytes + 65536;

  const activeSockets = opts.activeSockets instanceof Set ? opts.activeSockets : null;

  let closed = false;
  let closeSent = false;
  let closeCode = 1006;
  let closeReason = "";
  let lastPongAt = Date.now();

  function writeRaw(frame) {
    if (closed || socket.destroyed || !socket.writable) return false;
    if ((socket.writableLength || 0) + frame.byteLength > maxBufferedBytes) {
      closed = true;
      closeSent = true;
      cleanup();
      if (!socket.destroyed) socket.destroy();
      wsHandle._emitClose(1008, "Backpressure limit exceeded");
      return false;
    }
    try {
      socket.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  function sendCloseAndEnd(code, reason) {
    if (!closeSent) {
      closeSent = true;
      closeCode = sanitizeSendCloseCode(code);
      closeReason = reason == null ? "" : String(reason);
      if (!socket.destroyed && socket.writable) {
        try {
          socket.write(encodeCloseFrame(closeCode, closeReason));
          socket.end();
        } catch {
          socket.destroy();
        }
      }
      if (!socket.destroyed) {
        const t = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, 2000);
        t.unref?.();
        socket.once("close", () => clearTimeout(t));
      }
    }
    closed = true;
    cleanup();
    wsHandle._emitClose(closeCode, closeReason);
  }

  function failProtocol(code, reason) {
    sendCloseAndEnd(code, reason);
    if (!socket.destroyed) {
      const timer = setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
      }, 200);
      timer.unref?.();
    }
  }

  const wsHandle = createWsHandle(
    {
      send(text) {
        if (closed || closeSent) return false;
        return writeRaw(encodeFrame(0x1, encoder.encode(text)));
      },
      sendBytes(u8) {
        if (closed || closeSent) return false;
        return writeRaw(encodeFrame(0x2, u8));
      },
      close(code = 1000, reason = "") {
        sendCloseAndEnd(code, reason);
      },
      isOpen() {
        return !closed && !closeSent && !socket.destroyed;
      },
    },
    upgradeDesc?.ctx
  );

  wsHandle._getLastPongAt = () => lastPongAt;
  if (activeSockets) activeSockets.add(wsHandle);

  let rxChunks = [];
  let rxHeadIdx = 0;
  let rxHeadOffset = 0;
  let rxTotalBytes = 0;
  let fragOpcode = null;
  let fragChunks = [];
  let fragTotalBytes = 0;
  let fragCount = 0;
  let listenersAttached = false;
  let dataListenerAttached = false;
  let dataActive = false;

  function dispatchDataMessage(opcode, bytes) {
    if (opcode === 0x1) {
      let text;
      try {
        text = utf8FatalDecoder.decode(bytes);
      } catch {
        failProtocol(1007, "Invalid UTF-8");
        return false;
      }
      wsHandle._emitMessage(text);
    } else if (opcode === 0x2) {
      wsHandle._emitBytes(bytes);
    }
    return true;
  }

  function appendRx(chunk) {
    const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (u8.byteLength === 0) return;
    rxChunks.push(u8);
    rxTotalBytes += u8.byteLength;
  }

  function compactRx() {
    if (rxTotalBytes === 0) {
      rxChunks.length = 0;
      rxHeadIdx = 0;
      rxHeadOffset = 0;
    } else if (rxHeadIdx > 32 && rxHeadIdx * 2 >= rxChunks.length) {
      rxChunks = rxChunks.slice(rxHeadIdx);
      rxHeadIdx = 0;
    }
  }

  function peekByte(pos) {
    let idx = rxHeadIdx;
    let off = rxHeadOffset;
    let rem = pos;
    while (idx < rxChunks.length) {
      const chunk = rxChunks[idx];
      const avail = chunk.byteLength - off;
      if (rem < avail) return chunk[off + rem];
      rem -= avail;
      idx++;
      off = 0;
    }
    return 0;
  }

  function skipBytes(n) {
    let rem = n;
    rxTotalBytes -= n;
    while (rem > 0 && rxHeadIdx < rxChunks.length) {
      const chunk = rxChunks[rxHeadIdx];
      const avail = chunk.byteLength - rxHeadOffset;
      if (rem < avail) {
        rxHeadOffset += rem;
        rem = 0;
      } else {
        rem -= avail;
        rxHeadIdx++;
        rxHeadOffset = 0;
      }
    }
    compactRx();
  }

  function readUnmaskedPayload(len, mask0, mask1, mask2, mask3) {
    const payload = new Uint8Array(len);
    let written = 0;
    rxTotalBytes -= len;
    while (written < len && rxHeadIdx < rxChunks.length) {
      const chunk = rxChunks[rxHeadIdx];
      const avail = chunk.byteLength - rxHeadOffset;
      const take = Math.min(avail, len - written);
      for (let i = 0; i < take; i++) {
        const m = (written + i) & 3;
        const mk = m === 0 ? mask0 : m === 1 ? mask1 : m === 2 ? mask2 : mask3;
        payload[written + i] = chunk[rxHeadOffset + i] ^ mk;
      }
      written += take;
      if (take < avail) {
        rxHeadOffset += take;
      } else {
        rxHeadIdx++;
        rxHeadOffset = 0;
      }
    }
    compactRx();
    return payload;
  }

  function processFrames() {
    while (!closed && rxTotalBytes >= 2) {
      const b0 = peekByte(0);
      const b1 = peekByte(1);
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;

      if (rsv !== 0) {
        failProtocol(1002, "Reserved bits set");
        return;
      }
      if (!masked) {
        failProtocol(1002, "Client frames must be masked");
        return;
      }

      const isControl = (opcode & 0x8) !== 0;
      if (isControl) {
        if (!fin) {
          failProtocol(1002, "Control frames must not be fragmented");
          return;
        }
        if (payloadLen > MAX_CONTROL_PAYLOAD_BYTES) {
          failProtocol(1002, "Control frame payload too large");
          return;
        }
        if (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xa) {
          failProtocol(1002, "Unknown control opcode");
          return;
        }
      } else if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) {
        failProtocol(1002, "Unknown data opcode");
        return;
      }

      let offset = 2;
      if (payloadLen === 126) {
        if (rxTotalBytes < offset + 2) return;
        payloadLen = (peekByte(offset) << 8) | peekByte(offset + 1);
        offset += 2;
      } else if (payloadLen === 127) {
        if (rxTotalBytes < offset + 8) return;
        const b2 = peekByte(offset);
        if ((b2 & 0x80) !== 0) {
          failProtocol(1002, "Invalid 64-bit payload length");
          return;
        }
        const hi =
          b2 * 0x1000000 +
          ((peekByte(offset + 1) << 16) | (peekByte(offset + 2) << 8) | peekByte(offset + 3));
        const lo =
          peekByte(offset + 4) * 0x1000000 +
          ((peekByte(offset + 5) << 16) | (peekByte(offset + 6) << 8) | peekByte(offset + 7));
        if (hi > 0x1fffff) {
          failProtocol(1009, "Message too big");
          return;
        }
        payloadLen = hi * 0x100000000 + lo;
        offset += 8;
      }

      if (payloadLen > maxMessageBytes) {
        failProtocol(1009, "Message too big");
        return;
      }

      const frameTotalLen = offset + 4 + payloadLen;
      if (rxTotalBytes < frameTotalLen) return;

      const mask0 = peekByte(offset);
      const mask1 = peekByte(offset + 1);
      const mask2 = peekByte(offset + 2);
      const mask3 = peekByte(offset + 3);

      skipBytes(offset + 4);
      const payload =
        payloadLen > 0
          ? readUnmaskedPayload(payloadLen, mask0, mask1, mask2, mask3)
          : new Uint8Array(0);

      if (isControl) {
        if (opcode === 0x9) {
          if (!closed && !closeSent) writeRaw(encodeFrame(0xa, payload));
        } else if (opcode === 0xa) {
          lastPongAt = Date.now();
        } else if (opcode === 0x8) {
          if (payload.byteLength === 1) {
            failProtocol(1002, "Invalid close frame length");
            return;
          }
          let peerCode = 1005;
          let peerReason = "";
          if (payload.byteLength >= 2) {
            peerCode = (payload[0] << 8) | payload[1];
            if (!isValidReceiveCloseCode(peerCode)) {
              failProtocol(1002, "Invalid close code");
              return;
            }
            if (payload.byteLength > 2) {
              try {
                peerReason = utf8FatalDecoder.decode(payload.subarray(2));
              } catch {
                failProtocol(1007, "Invalid UTF-8 in close reason");
                return;
              }
            }
          }
          closeCode = peerCode === 1005 ? 1000 : peerCode;
          closeReason = peerReason;
          if (!closeSent) {
            closeSent = true;
            if (!socket.destroyed && socket.writable) {
              try {
                socket.write(encodeCloseFrame(closeCode, closeReason));
                socket.end();
              } catch {
                socket.destroy();
              }
            }
          }
          closed = true;
          cleanup();
          wsHandle._emitClose(closeCode, closeReason);
          return;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (fragOpcode === null) {
          failProtocol(1002, "Unexpected continuation frame");
          return;
        }
        fragCount++;
        if (fragCount > maxFragments) {
          failProtocol(1009, "Too many fragments");
          return;
        }
        if (fragTotalBytes + payload.byteLength > maxMessageBytes) {
          failProtocol(1009, "Message too big");
          return;
        }
        if (payload.byteLength > 0) fragChunks.push(payload);
        fragTotalBytes += payload.byteLength;
        if (fin) {
          const complete =
            fragChunks.length === 0 ? new Uint8Array(0) : concatUint8Arrays(fragChunks, fragTotalBytes);
          const op = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          fragTotalBytes = 0;
          fragCount = 0;
          if (!dispatchDataMessage(op, complete)) return;
        }
      } else {
        if (fragOpcode !== null) {
          failProtocol(1002, "Expected continuation frame");
          return;
        }
        if (fin) {
          if (!dispatchDataMessage(opcode, payload)) return;
        } else {
          fragOpcode = opcode;
          fragChunks = payload.byteLength > 0 ? [payload] : [];
          fragTotalBytes = payload.byteLength;
          fragCount = 1;
        }
      }
    }
  }

  function onData(chunk) {
    if (closed) return;
    appendRx(chunk);
    processFrames();
    if (!closed && rxTotalBytes > maxRxBufferBytes) {
      failProtocol(1009, "Message too big");
    }
  }

  function onEnd() {
    if (closed) return;
    closed = true;
    cleanup();
    if (!socket.destroyed) {
      try {
        if (socket.writable) socket.end();
        else socket.destroy();
      } catch {
        socket.destroy();
      }
    }
    wsHandle._emitClose(closeCode, closeReason);
  }

  function onClose() {
    if (closed) return;
    closed = true;
    cleanup();
    wsHandle._emitClose(closeCode, closeReason);
  }

  function onError() {
    if (closed) return;
    closed = true;
    cleanup();
    if (!socket.destroyed) socket.destroy();
    wsHandle._emitClose(closeCode, closeReason);
  }

  function cleanup() {
    if (activeSockets) activeSockets.delete(wsHandle);
    if (dataListenerAttached) {
      dataListenerAttached = false;
      socket.off?.("data", onData) ?? socket.removeListener?.("data", onData);
    }
    if (listenersAttached) {
      listenersAttached = false;
      socket.off?.("end", onEnd) ?? socket.removeListener?.("end", onEnd);
      socket.off?.("close", onClose) ?? socket.removeListener?.("close", onClose);
      socket.off?.("error", onError) ?? socket.removeListener?.("error", onError);
    }
  }

  let pendingHead = head;
  const activateDataFlow = () => {
    if (dataActive) return;
    dataActive = true;
    if (closed || socket.destroyed) {
      cleanup();
      return;
    }
    if (!dataListenerAttached) {
      dataListenerAttached = true;
      socket.on("data", onData);
    }
    if (pendingHead && pendingHead.byteLength > 0) {
      const h = pendingHead;
      pendingHead = null;
      appendRx(h);
      processFrames();
      if (!closed && rxTotalBytes > maxRxBufferBytes) {
        failProtocol(1009, "Message too big");
      }
    }
    if (!closed && !socket.destroyed) socket.resume?.();
  };

  if (!closed && !socket.destroyed) {
    listenersAttached = true;
    socket.on("end", onEnd);
    socket.on("close", onClose);
    socket.on("error", onError);
  }

  safeCallOnOpen(upgradeDesc?.onOpen, upgradeDesc?.ctx, wsHandle);

  if (!closed && !socket.destroyed) {
    wsHandle._onReady(activateDataFlow);
  } else {
    cleanup();
  }

  return wsHandle;
}

export function createWsHandleFromWebSocket(rawWs, ctx) {
  let open = true;
  const handle = createWsHandle(
    {
      send(text) {
        if (!open) return false;
        try {
          const rc = rawWs.send(text);
          return rc === undefined ? true : rc !== 0;
        } catch {
          return false;
        }
      },
      sendBytes(u8) {
        if (!open) return false;
        try {
          const rc = rawWs.send(u8);
          return rc === undefined ? true : rc !== 0;
        } catch {
          return false;
        }
      },
      close(code = 1000, reason = "") {
        if (!open) return;
        open = false;
        try {
          rawWs.close(code, reason);
        } catch {}
      },
      isOpen() {
        if (!open) return false;
        if (typeof rawWs.readyState === "number") return rawWs.readyState === 1;
        return true;
      },
    },
    ctx
  );
  handle._markClosed = () => {
    open = false;
  };
  return handle;
}

export function createBunWsHandlers(opts = {}) {
  const activeSockets = opts.activeSockets instanceof Set ? opts.activeSockets : null;

  return {
    open(bunWs) {
      const upgradeDesc = bunWs.data?.upgradeDesc;
      if (!upgradeDesc) return;
      const wsHandle = createWsHandleFromWebSocket(bunWs, upgradeDesc.ctx);
      bunWs.data.wsHandle = wsHandle;
      if (activeSockets) activeSockets.add(wsHandle);
      safeCallOnOpen(upgradeDesc.onOpen, upgradeDesc.ctx, wsHandle);
    },
    message(bunWs, msg) {
      const wsHandle = bunWs.data?.wsHandle;
      if (!wsHandle) return;
      if (typeof msg === "string") {
        wsHandle._emitMessage(msg);
      } else {
        wsHandle._emitBytes(normalizeBytes(msg));
      }
    },
    close(bunWs, code, reason) {
      const wsHandle = bunWs.data?.wsHandle;
      if (!wsHandle) return;
      wsHandle._markClosed?.();
      if (activeSockets) activeSockets.delete(wsHandle);
      wsHandle._emitClose(code, reason);
    },
  };
}

export function acceptWebSocketPair(upgradeDesc) {
  const Pair = globalThis.WebSocketPair;
  if (typeof Pair !== "function") {
    return new globalThis.Response("Upgrade Required", {
      status: 426,
      headers: { upgrade: "websocket" },
    });
  }

  const pair = new Pair();
  const values = Object.values(pair);
  const client = values[0];
  const server = values[1];
  server.accept();

  const wsHandle = createWsHandleFromWebSocket(server, upgradeDesc?.ctx);

  if (typeof server.addEventListener === "function") {
    server.addEventListener("message", (evt) => {
      if (typeof evt.data === "string") {
        wsHandle._emitMessage(evt.data);
      } else if (evt.data != null) {
        wsHandle._emitBytes(normalizeBytes(evt.data));
      }
    });
    server.addEventListener("close", (evt) => {
      wsHandle._markClosed?.();
      wsHandle._emitClose(evt?.code ?? 1000, evt?.reason ?? "");
    });
    server.addEventListener("error", () => {
      wsHandle._markClosed?.();
      wsHandle._emitClose(1006, "");
    });
  }

  safeCallOnOpen(upgradeDesc?.onOpen, upgradeDesc?.ctx, wsHandle);

  try {
    return new globalThis.Response(null, { status: 101, webSocket: client });
  } catch {
    return { status: 101, webSocket: client, headers: new globalThis.Headers() };
  }
}
