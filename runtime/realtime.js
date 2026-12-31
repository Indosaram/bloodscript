import { onTaskError } from "./core.js";
import { Headers_from_native, Response_stream } from "./http.js";
import { abortSignal } from "./services.js";
import { adopt } from "./ui.js";

const encoder = new TextEncoder();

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

export function Sse_stream(ctx, handler, options = {}) {
  // Ergonomic overload: Sse_stream(handler, options)
  if (typeof ctx === "function") {
    options = handler || {};
    handler = ctx;
    ctx = null;
  }

  if (typeof handler !== "function") {
    throw new TypeError("Sse_stream requires a handler function");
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
    comment(text = "") {
      const safe = String(text).replace(/[\r\n]/g, " ");
      return enqueueText(`: ${safe}\n\n`);
    },
    close() {
      teardown(new Error("SSE stream closed"));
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

      const sendFn = Object.assign((a, b) => sse.send(b !== undefined ? b : a), sse);
      const handlerCtx = ctx
        ? Object.freeze({ ...ctx, signal: streamAc.signal, [abortSignal]: streamAc.signal })
        : ctx;
      Promise.resolve()
        .then(() => (handlerCtx && handler.length >= 2 ? handler(handlerCtx, sendFn) : handler(sendFn)))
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

export function WebSocket_connect(url, protocols) {
  const WS = globalThis.WebSocket;
  if (typeof WS !== "function") {
    throw new Error("WebSocket is not available in this runtime");
  }

  const ws = protocols !== undefined ? new WS(url, protocols) : new WS(url);
  let closed = false;

  const openHandlers = new Set();
  const messageHandlers = new Set();
  const errorHandlers = new Set();
  const closeHandlers = new Set();

  const onOpen = (ev) => {
    for (const fn of openHandlers) fn(ev);
  };
  const onMessage = (ev) => {
    for (const fn of messageHandlers) fn(ev.data, ev);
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

  return {
    socket: ws,
    url: typeof url === "string" ? url : String(url),
    get readyState() {
      return ws.readyState;
    },
    send(data) {
      if (closed) return false;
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
    },
    close,
    onOpen(fn) {
      openHandlers.add(fn);
      return () => openHandlers.delete(fn);
    },
    onMessage(fn) {
      messageHandlers.add(fn);
      return () => messageHandlers.delete(fn);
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
