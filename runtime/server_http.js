import { Fail, None, Trap, onTaskError } from "./core.js";
import { BsMap } from "./collections.js";
import { abortSignal } from "./services.js";
import {
  BsHeaders,
  Headers_from_native,
  Headers_get,
  Headers_new,
  Method_from_str,
  Method_to_str,
  Response_bytes,
  Response_empty,
  Response_stream,
  Response_text,
  headersToNode,
  headersToWeb,
} from "./http.js";
import { Path_resolve_within, Url_parse, createLogService } from "./stdlib.js";
import {
  WS_UPGRADE_SYM,
  acceptNodeWebSocket,
  acceptWebSocketPair,
  createBunWsHandlers,
  isAllowedWsOrigin,
} from "./realtime.js";

const Some = (v) => ({ tag: 1, _0: v });
const BODY_EMPTY = Object.freeze({ tag: 0 });
const STREAMING_RES = Symbol("bls.streamingResponse");
const BODY_TOO_LARGE_SYM = Symbol.for("bls.bodyTooLarge");

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_AGE_IMMUTABLE = 31_536_000;
const SMALL_STATIC_FILE_BYTES = 64 * 1024;

const MIME_TYPES = Object.freeze(Object.assign(Object.create(null), {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
}));

const FINGERPRINT_RE = /[.-](?=[a-f0-9]*[0-9])[a-f0-9]{8,}\.(?!html?$)[a-z0-9]+$/i;
const IPV6_HOST_RE = /^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/;
const REGNAME_HOST_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?(?::\d{1,5})?$/;

function isValidHostHeader(host) {
  if (typeof host !== "string" || host.length === 0 || host.length > 255) return false;
  if (!IPV6_HOST_RE.test(host) && !REGNAME_HOST_RE.test(host)) return false;
  const colonIdx = host.lastIndexOf(":");
  if (colonIdx !== -1 && (host[0] !== "[" || host.indexOf("]") < colonIdx)) {
    const portNum = Number(host.slice(colonIdx + 1));
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  }
  return true;
}

// Lazy Node module loaders (zero top-level node:* imports for WinterCG/Workers/Deno portability)
const nodeMod = (m) => ["node", m].join(":");
let _nodeHttpPromise = null;
let _nodeFsPromisesPromise = null;
let _nodeFsPromise = null;
let _nodePathPromise = null;

function loadNodeHttp() {
  return (_nodeHttpPromise ??= import(nodeMod("http")));
}

function loadNodeFsPromises() {
  return (_nodeFsPromisesPromise ??= import(nodeMod("fs/promises")));
}

function loadNodeFs() {
  return (_nodeFsPromise ??= import(nodeMod("fs")));
}

function loadNodePath() {
  return (_nodePathPromise ??= import(nodeMod("path")));
}

class PayloadTooLargeError extends Error {
  constructor(maxBodyBytes) {
    super(`Request body exceeds maximum allowed size of ${maxBodyBytes} bytes`);
    this.name = "PayloadTooLargeError";
    this.status = 413;
    this.maxBodyBytes = maxBodyBytes;
  }
}

function isPayloadTooLarge(err, bodyState = null) {
  if (!err || typeof err !== "object") return false;
  if (
    err instanceof PayloadTooLargeError ||
    err.status === 413 ||
    err.name === "PayloadTooLargeError" ||
    err[BODY_TOO_LARGE_SYM] === true
  ) {
    return true;
  }
  if (err instanceof Fail && err.value && typeof err.value === "object") {
    if (err.value[BODY_TOO_LARGE_SYM] === true) {
      return true;
    }
    if (
      bodyState &&
      (bodyState.tooLarge || bodyState.cancelled) &&
      err.value.tag === 0 &&
      typeof err.value._0 === "bigint" &&
      err.value._0 >= 0n
    ) {
      return true;
    }
  }
  return false;
}

function toUrlStruct(rawUrl) {
  if (rawUrl && typeof rawUrl === "object" && typeof rawUrl.pathname === "string") {
    return rawUrl;
  }
  const parsed = Url_parse(String(rawUrl ?? "http://localhost/"));
  if (parsed && parsed.tag === 0 && parsed._0) {
    return parsed._0;
  }
  return {
    protocol: "",
    host: "",
    hostname: "",
    port: "",
    pathname: "/",
    search: "",
    hash: "",
    query: new BsMap(),
  };
}

function isFail(v) {
  if (v === null || typeof v !== "object") return false;
  if (typeof globalThis.Response === "function" && v instanceof globalThis.Response) return false;
  if (typeof Fail === "function") {
    try {
      if (v instanceof Fail) return true;
    } catch {
      // Fail may be a factory function rather than a class
    }
  }
  return (
    v._tag === "Fail" ||
    v.tag === "Fail" ||
    v.$tag === "Fail" ||
    v.__bs_fail === true ||
    v.ok === false
  );
}

function isTrap(v) {
  if (v === null || typeof v !== "object") return false;
  if (typeof Trap === "function") {
    try {
      if (v instanceof Trap) return true;
    } catch {
      // Trap may be a factory function
    }
  }
  return v._tag === "Trap" || v.tag === "Trap" || v.$tag === "Trap";
}

function makeBsHeaders(entries) {
  const native = new globalThis.Headers();
  if (entries) {
    if (entries instanceof globalThis.Headers) {
      return Headers_from_native(entries);
    }
    if (Array.isArray(entries)) {
      for (let i = 0; i < entries.length; i++) {
        native.append(entries[i][0], String(entries[i][1]));
      }
    } else {
      for (const [k, v] of Object.entries(entries)) {
        if (v === undefined || v === null) continue;
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) native.append(k, String(v[i]));
        } else {
          native.set(k, String(v));
        }
      }
    }
  }
  return Headers_from_native(native);
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (headers instanceof globalThis.Headers) {
    return headers.get(name);
  }
  const val = Headers_get(headers, name);
  if (val === undefined || val === null || val === None) return null;
  if (typeof val === "string") return val;
  if (typeof val === "object") {
    if (val.tag === 0) return null;
    if (val.tag === 1) return val._0 ?? null;
    if (val.tag === "Some" || val._tag === "Some") return val.value ?? null;
  }
  return String(val);
}

function attachHeaders(res, bsHeaders) {
  if (!bsHeaders) return res;
  if (res && typeof res === "object") {
    if (Object.isFrozen(res)) {
      return { ...res, headers: bsHeaders };
    }
    res.headers = bsHeaders;
  }
  return res;
}

function makeEmptyResponse(status, entries) {
  const bsHeaders = entries ? makeBsHeaders(entries) : Headers_new();
  const res = Response_empty(status, bsHeaders);
  return attachHeaders(res, bsHeaders);
}

function makeTextResponse(status, text, entries) {
  const bsHeaders = entries ? makeBsHeaders(entries) : makeBsHeaders([["content-type", "text/plain; charset=utf-8"]]);
  let res = Response_text(status, text, bsHeaders);
  if (!res || typeof res.status !== "number") {
    res = Response_text(text, status, bsHeaders);
  }
  return attachHeaders(res, bsHeaders);
}

function makeBytesResponse(status, bytes, entries) {
  const bsHeaders = entries ? makeBsHeaders(entries) : Headers_new();
  const res = Response_bytes(status, "application/octet-stream", bytes);
  return attachHeaders(res, bsHeaders);
}

function makeStreamResponse(status, stream, entries) {
  const bsHeaders = entries ? makeBsHeaders(entries) : Headers_new();
  const res = Response_stream(status, "application/octet-stream", stream);
  return attachHeaders(res, bsHeaders);
}

function normalizeIp(ip) {
  if (!ip || typeof ip !== "string") return null;
  const trimmed = ip.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function isLoopbackIp(ip) {
  const norm = normalizeIp(ip);
  if (!norm) return false;
  return norm === "127.0.0.1" || norm === "::1" || norm.startsWith("127.");
}

function shouldTrustProxy(trustProxy, peerIp) {
  if (trustProxy === "all" || trustProxy === true) return true;
  if (trustProxy === "loopback") return isLoopbackIp(peerIp);
  return false;
}

function trustedForwardedValue(headerVal, trustedHops = 1) {
  if (!headerVal) return null;
  const parts = headerVal
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const hops = Number.isInteger(trustedHops) && trustedHops > 0 ? trustedHops : 1;
  return parts[Math.max(0, parts.length - hops)] || null;
}

function applyProxyHeaders(rawUrl, headers, trustProxy, peerIp, trustedHops = 1) {
  const normPeer = normalizeIp(peerIp);
  if (!shouldTrustProxy(trustProxy, normPeer)) {
    return {
      url: rawUrl,
      client_ip: normPeer ? Some(normPeer) : None,
    };
  }

  const fwdProto = trustedForwardedValue(getHeader(headers, "x-forwarded-proto"), trustedHops);
  const fwdHost = trustedForwardedValue(getHeader(headers, "x-forwarded-host"), trustedHops);
  const fwdFor = trustedForwardedValue(getHeader(headers, "x-forwarded-for"), trustedHops);

  let resolvedUrl = rawUrl;
  if (fwdProto || fwdHost) {
    try {
      const parsed = new URL(rawUrl);
      if (fwdProto) {
        const lowerProto = fwdProto.toLowerCase();
        if (lowerProto === "http" || lowerProto === "https") {
          parsed.protocol = `${lowerProto}:`;
        }
      }
      if (fwdHost && isValidHostHeader(fwdHost)) {
        parsed.port = "";
        parsed.host = fwdHost;
      }
      resolvedUrl = parsed.href;
    } catch {
      // Keep original URL if unparseable
    }
  }

  const clientIp = normalizeIp(fwdFor) ?? normPeer;
  return {
    url: resolvedUrl,
    client_ip: clientIp ? Some(clientIp) : None,
  };
}

function toWebHeadersPreservingCookies(headers) {
  if (!headers) return new globalThis.Headers();
  if (headers instanceof globalThis.Headers) {
    return headers;
  }
  if (headers instanceof BsHeaders || typeof headersToWeb === "function") {
    const converted = headersToWeb(headers);
    if (converted instanceof globalThis.Headers) {
      return converted;
    }
    const out = new globalThis.Headers();
    if (Array.isArray(converted)) {
      for (let i = 0; i < converted.length; i++) {
        out.append(converted[i][0], String(converted[i][1]));
      }
      return out;
    }
    if (converted && typeof converted === "object") {
      for (const [k, v] of Object.entries(converted)) {
        if (v === undefined || v === null) continue;
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) out.append(k, String(v[i]));
        } else {
          out.append(k, String(v));
        }
      }
      return out;
    }
  }
  const out = new globalThis.Headers();
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) {
      out.append(headers[i][0], String(headers[i][1]));
    }
  } else if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) out.append(k, String(v[i]));
      } else {
        out.set(k, String(v));
      }
    }
  }
  return out;
}

function toNodeHeadersPreservingCookies(headers) {
  if (!headers) return Object.create(null);
  if (headers instanceof globalThis.Headers) {
    const out = Object.create(null);
    const cookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    for (const [k, v] of headers.entries()) {
      if (k.toLowerCase() === "set-cookie") continue;
      out[k] = v;
    }
    if (cookies.length > 0) {
      out["set-cookie"] = cookies;
    }
    return out;
  }
  const nodeHeaders = headersToNode(headers);
  if (nodeHeaders && typeof nodeHeaders === "object") {
    return nodeHeaders;
  }
  return Object.create(null);
}

function extractBody(bsBody) {
  if (bsBody === undefined || bsBody === null || bsBody === None) {
    return { kind: "Empty", value: null };
  }
  if (typeof bsBody === "string") {
    return { kind: "Text", value: bsBody };
  }
  if (bsBody instanceof Uint8Array || ArrayBuffer.isView(bsBody)) {
    return { kind: "Bytes", value: bsBody };
  }
  if (bsBody instanceof ReadableStream) {
    return { kind: "Stream", value: bsBody };
  }
  if (typeof bsBody === "object") {
    const tag = bsBody.tag ?? bsBody._tag ?? bsBody.$tag;
    if (tag === 0 || tag === "Empty") return { kind: "Empty", value: null };
    if (tag === 1 || tag === "Text") return { kind: "Text", value: String(bsBody._0 ?? bsBody.value ?? bsBody.text ?? bsBody.data ?? "") };
    if (tag === 2 || tag === "Bytes") return { kind: "Bytes", value: bsBody._0 ?? bsBody.value ?? bsBody.bytes ?? bsBody.data ?? new Uint8Array(0) };
    if (tag === 3 || tag === "Stream") return { kind: "Stream", value: bsBody._0 ?? bsBody.value ?? bsBody.stream ?? bsBody.data };
    if (typeof bsBody[Symbol.asyncIterator] === "function") {
      return { kind: "AsyncIterable", value: bsBody };
    }
  }
  return { kind: "Text", value: String(bsBody) };
}

function asyncIterableToReadableStream(iterable) {
  let iterator = null;
  return new ReadableStream({
    async start() {
      iterator = iterable[Symbol.asyncIterator]();
    },
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) {
        controller.close();
        return;
      }
      if (typeof value === "string") {
        controller.enqueue(new TextEncoder().encode(value));
      } else {
        controller.enqueue(value);
      }
    },
    async cancel() {
      if (iterator && typeof iterator.return === "function") {
        await iterator.return();
      }
    },
  });
}

function isStreamingResponse(res) {
  if (!res) return false;
  if (res instanceof globalThis.Response) {
    return res.body !== null && res.status !== 204 && res.status !== 205 && res.status !== 304;
  }
  const { kind } = extractBody(res?.body);
  return kind === "Stream" || kind === "AsyncIterable";
}

function bsResponseToWebResponse(bsRes) {
  if (bsRes instanceof globalThis.Response) {
    if (bsRes.body && bsRes.status !== 204 && bsRes.status !== 205 && bsRes.status !== 304) {
      bsRes[STREAMING_RES] = true;
    }
    return bsRes;
  }
  const status = typeof bsRes?.status === "number" ? bsRes.status : 200;
  const webHeaders = toWebHeadersPreservingCookies(bsRes?.headers);
  const { kind, value } = extractBody(bsRes?.body);

  // Status codes that must not have a body per Fetch spec
  if (status === 204 || status === 205 || status === 304 || kind === "Empty") {
    return new globalThis.Response(null, { status, headers: webHeaders });
  }
  if (kind === "Text" || kind === "Bytes") {
    return new globalThis.Response(value, { status, headers: webHeaders });
  }
  if (kind === "Stream") {
    const out = new globalThis.Response(value, { status, headers: webHeaders });
    out[STREAMING_RES] = true;
    return out;
  }
  if (kind === "AsyncIterable") {
    const out = new globalThis.Response(asyncIterableToReadableStream(value), {
      status,
      headers: webHeaders,
    });
    out[STREAMING_RES] = true;
    return out;
  }
  return new globalThis.Response(null, { status, headers: webHeaders });
}

function createLimitedWebBodyStream(sourceStream, maxBodyBytes, bodyState = null) {
  if (!sourceStream) return sourceStream;
  let received = 0;
  const reader = sourceStream.getReader();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      const len = value?.byteLength ?? value?.length ?? 0;
      received += len;
      if (maxBodyBytes > 0 && received > maxBodyBytes) {
        if (bodyState) bodyState.tooLarge = true;
        const err = new PayloadTooLargeError(maxBodyBytes);
        controller.error(err);
        try {
          await reader.cancel(err);
        } catch {
          // Ignore cancel error
        }
        return;
      }
      controller.enqueue(value);
    },
    async cancel(reason) {
      if (bodyState) bodyState.cancelled = true;
      try {
        await reader.cancel(reason);
      } catch {
        // Ignore cancel error
      }
    },
  });
}

function combineSignals(signals) {
  const valid = signals.filter(Boolean);
  if (valid.length === 0) return { signal: undefined, cleanup() {} };
  if (valid.length === 1) return { signal: valid[0], cleanup() {} };

  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any(valid), cleanup() {} };
  }

  const ac = new AbortController();
  const listeners = [];
  const onAbort = (ev) => {
    ac.abort(ev?.target?.reason);
    cleanup();
  };
  const cleanup = () => {
    for (let i = 0; i < listeners.length; i++) {
      listeners[i].removeEventListener("abort", onAbort);
    }
    listeners.length = 0;
  };
  for (let i = 0; i < valid.length; i++) {
    const s = valid[i];
    if (s.aborted) {
      ac.abort(s.reason);
      cleanup();
      break;
    }
    s.addEventListener("abort", onAbort, { once: true });
    listeners.push(s);
  }
  return { signal: ac.signal, cleanup };
}

function reportBackgroundError(err, onError) {
  if (typeof onTaskError === "function") {
    try {
      onTaskError(err);
      return;
    } catch {
      // Fall through
    }
  }
  if (typeof onError === "function") {
    try {
      onError(err);
      return;
    } catch {
      // Fall through
    }
  }
}

function createSetupCache(setup, services) {
  let initialized = false;
  let state = undefined;
  let pending = null;

  async function ensureState(env, log) {
    if (initialized) return state;
    if (typeof setup !== "function") {
      initialized = true;
      return state;
    }
    if (!pending) {
      pending = Promise.resolve()
        .then(() => setup({ env: env ?? {}, services: { log, ...services }, log }))
        .then((result) => {
          state = result;
          initialized = true;
          return state;
        })
        .catch((err) => {
          pending = null;
          throw err;
        });
    }
    return pending;
  }

  return {
    ensureState,
    isInitialized: () => initialized,
    getState: () => state,
  };
}

function createWaitUntilTracker(onError) {
  const tasks = new Set();

  function track(promiseOrThenable) {
    const p = Promise.resolve(promiseOrThenable).catch((err) => {
      reportBackgroundError(err, onError);
    });
    tasks.add(p);
    p.finally(() => {
      tasks.delete(p);
    });
    return p;
  }

  return {
    tasks,
    track,
  };
}

export function createFetchHandler(options = {}) {
  const {
    setup,
    fetch: userFetch,
    shutdown,
    alwaysShutdown = false,
    services = {},
    trustProxy = options.trust_proxy ?? "none",
    trustedHops = options.trusted_hops ?? 1,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    allowedWsOrigins = options.allowed_ws_origins,
    onError,
  } = options;

  if (typeof userFetch !== "function") {
    throw new TypeError("createFetchHandler requires a `fetch` handler function");
  }

  const log = services.log ?? createLogService();
  const setupCache = createSetupCache(setup, services);
  const tracker = createWaitUntilTracker(onError);

  async function handleWebRequest(webReq, env = {}, execCtx = undefined) {
    // Upfront Content-Length check for zero-allocation 413 rejection
    if (maxBodyBytes > 0) {
      const contentLengthHeader = webReq.headers.get("content-length");
      if (contentLengthHeader !== null) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
          return new globalThis.Response("Payload Too Large", {
            status: 413,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
      }
    }

    // Zero-clone lazy header wrapper
    const bsHeaders = Headers_from_native(webReq.headers);
    const peerIp = execCtx?.remoteAddress ?? null;
    const { url: resolvedUrl, client_ip } = applyProxyHeaders(
      webReq.url,
      bsHeaders,
      trustProxy,
      peerIp,
      trustedHops,
    );

    const bodyState = { tooLarge: false, cancelled: false };
    const bsBody =
      webReq.body === null || webReq.body === undefined
        ? BODY_EMPTY
        : {
            tag: 3,
            _0: createLimitedWebBodyStream(webReq.body, maxBodyBytes, bodyState),
          };

    const req = {
      method: Method_from_str(webReq.method || "GET"),
      url: toUrlStruct(resolvedUrl),
      headers: bsHeaders,
      body: bsBody,
      client_ip,
    };

    const waitUntil = (promise) => {
      if (execCtx && typeof execCtx.waitUntil === "function") {
        execCtx.waitUntil(
          Promise.resolve(promise).catch((err) => reportBackgroundError(err, onError))
        );
        return;
      }
      tracker.track(promise);
    };

    const spawn = (fnOrPromise) => {
      const p = typeof fnOrPromise === "function" ? Promise.resolve().then(fnOrPromise) : fnOrPromise;
      waitUntil(p);
      return p;
    };

    let ctx = null;
    try {
      const state = await setupCache.ensureState(env, log);
      const reqSignal = execCtx?.signal ?? webReq.signal;
      ctx = {
        state,
        env,
        services: { log, ...services },
        log,
        signal: reqSignal,
        [abortSignal]: reqSignal,
        waitUntil,
        spawn,
      };

      const result = await userFetch(req, ctx);
      if (isFail(result) || isTrap(result)) {
        throw result;
      }
      if (result && result[WS_UPGRADE_SYM]) {
        const originHeader = webReq.headers.get("origin");
        if (originHeader !== null) {
          let targetHost = req.url?.host || "";
          if (!targetHost) {
            try {
              targetHost = new URL(resolvedUrl).host;
            } catch {}
          }
          const effectiveAllowed = result[WS_UPGRADE_SYM]?.options?.allowedWsOrigins ?? allowedWsOrigins;
          if (!isAllowedWsOrigin(originHeader, targetHost, effectiveAllowed)) {
            return new globalThis.Response("Forbidden", {
              status: 403,
              headers: { "content-type": "text/plain; charset=utf-8" },
            });
          }
        }
        if (typeof execCtx?.onWsUpgrade === "function") {
          return execCtx.onWsUpgrade(result[WS_UPGRADE_SYM]);
        }
        if (typeof globalThis.WebSocketPair === "function") {
          return acceptWebSocketPair(result[WS_UPGRADE_SYM]);
        }
        return new globalThis.Response("Upgrade Required", {
          status: 426,
          headers: { upgrade: "websocket" },
        });
      }
      return bsResponseToWebResponse(result);
    } catch (err) {
      if (isPayloadTooLarge(err, bodyState)) {
        return new globalThis.Response("Payload Too Large", {
          status: 413,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (typeof onError === "function") {
        try {
          const handled = await onError(err, req, ctx);
          if (handled !== undefined && handled !== null) {
            return bsResponseToWebResponse(handled);
          }
        } catch {
          // Fall through to plain 500
        }
      }
      return new globalThis.Response("Internal Server Error", {
        status: 500,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
  }

  handleWebRequest.shutdown = async () => {
    await Promise.allSettled([...tracker.tasks]);
    if (
      typeof shutdown === "function" &&
      (alwaysShutdown || typeof setup !== "function" || setupCache.isInitialized())
    ) {
      await shutdown(setupCache.isInitialized() ? setupCache.getState() : undefined);
    }
  };
  handleWebRequest._internal = { setupCache, tracker };

  return handleWebRequest;
}

export async function serveBun(options = {}) {
  if (typeof globalThis.Bun === "undefined" || typeof globalThis.Bun.serve !== "function") {
    throw new Error("serveBun() can only be called in the Bun runtime");
  }

  const {
    fetch: userFetch,
    setup,
    shutdown,
    alwaysShutdown = false,
    port = 3000,
    hostname = "0.0.0.0",
    websocket,
    drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
    trustProxy = options.trust_proxy ?? "none",
    trustedHops = options.trusted_hops ?? 1,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    allowedWsOrigins = options.allowed_ws_origins,
    services = {},
    onError,
    signals = true,
    ...bunExtra
  } = options;

  const fetchHandler = createFetchHandler({
    setup,
    fetch: userFetch,
    shutdown,
    alwaysShutdown,
    services,
    trustProxy,
    trustedHops,
    maxBodyBytes,
    allowedWsOrigins,
    onError,
  });

  const { setupCache, tracker } = fetchHandler._internal;
  const inFlight = new Set();
  const activeRequestControllers = new Set();
  const activeStreamControllers = new Set();
  const activeWsSockets = new Set();
  const defaultWsHandlers = createBunWsHandlers({ activeSockets: activeWsSockets });
  const mergedWebsocket = websocket
    ? {
        ...defaultWsHandlers,
        ...websocket,
        open(ws) {
          if (ws.data?.upgradeDesc) defaultWsHandlers.open(ws);
          else websocket.open?.(ws);
        },
        message(ws, msg) {
          if (ws.data?.upgradeDesc) defaultWsHandlers.message(ws, msg);
          else websocket.message?.(ws, msg);
        },
        close(ws, code, reason) {
          if (ws.data?.upgradeDesc) defaultWsHandlers.close(ws, code, reason);
          else websocket.close?.(ws, code, reason);
        },
      }
    : defaultWsHandlers;
  let closing = false;
  let closePromise = null;

  const server = globalThis.Bun.serve({
    ...bunExtra,
    port,
    hostname,
    maxRequestBodySize: maxBodyBytes,
    websocket: mergedWebsocket,
    fetch(webReq, bunServer) {
      if (closing) {
        return new globalThis.Response("Service Unavailable", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8", connection: "close" },
        });
      }

      const reqAc = new AbortController();
      activeRequestControllers.add(reqAc);

      const { signal, cleanup } = combineSignals([webReq.signal, reqAc.signal]);
      const peer = typeof bunServer.requestIP === "function" ? bunServer.requestIP(webReq) : null;
      const execCtx = {
        remoteAddress: peer?.address ?? null,
        signal,
        waitUntil: (p) => tracker.track(p),
        onWsUpgrade(upgradeDesc) {
          const originHeader = webReq.headers.get("origin");
          if (originHeader !== null) {
            let targetHost = "";
            try {
              targetHost = new URL(webReq.url).host;
            } catch {}
            const effectiveAllowed = upgradeDesc?.options?.allowedWsOrigins ?? allowedWsOrigins;
            if (!isAllowedWsOrigin(originHeader, targetHost, effectiveAllowed)) {
              return new globalThis.Response("Forbidden", {
                status: 403,
                headers: { "content-type": "text/plain; charset=utf-8" },
              });
            }
          }
          const ok = bunServer.upgrade(webReq, { data: { upgradeDesc, wsHandle: null } });
          if (!ok) {
            return new globalThis.Response("Upgrade Required", {
              status: 426,
              headers: { upgrade: "websocket" },
            });
          }
          return undefined;
        },
      };

      let handoffToStream = false;

      const p = Promise.resolve(fetchHandler(webReq, globalThis.process?.env ?? {}, execCtx))
        .then((res) => {
          if (res === undefined) return undefined;
          if (res && res[STREAMING_RES] && res.body && typeof res.body.getReader === "function") {
            handoffToStream = true;
            activeRequestControllers.delete(reqAc);
            activeStreamControllers.add(reqAc);
            if (closing && !reqAc.signal.aborted) {
              reqAc.abort(new Error("Server shutting down"));
            }

            let resolveStreamDone;
            const streamDone = new Promise((resolve) => {
              resolveStreamDone = resolve;
            });
            inFlight.add(streamDone);

            let finished = false;
            const finishStream = () => {
              if (finished) return;
              finished = true;
              cleanup();
              activeStreamControllers.delete(reqAc);
              inFlight.delete(streamDone);
              resolveStreamDone();
            };

            const reader = res.body.getReader();
            const wrappedBody = new ReadableStream({
              async pull(controller) {
                try {
                  const { value, done } = await reader.read();
                  if (done) {
                    controller.close();
                    finishStream();
                    return;
                  }
                  controller.enqueue(value);
                } catch (err) {
                  controller.error(err);
                  finishStream();
                }
              },
              async cancel(reason) {
                if (!reqAc.signal.aborted) {
                  reqAc.abort(reason ?? new Error("Client disconnected"));
                }
                try {
                  await reader.cancel(reason);
                } catch {
                  // ignore
                }
                finishStream();
              },
            });

            return new globalThis.Response(wrappedBody, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers,
            });
          }
          return res;
        })
        .finally(() => {
          inFlight.delete(p);
          if (!handoffToStream) {
            cleanup();
            activeRequestControllers.delete(reqAc);
          }
        });
      inFlight.add(p);
      return p;
    },
  });

  const onSignal = () => {
    void close();
  };

  if (signals && typeof globalThis.process?.on === "function") {
    globalThis.process.on("SIGINT", onSignal);
    globalThis.process.on("SIGTERM", onSignal);
  }

  async function close() {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      if (signals && typeof globalThis.process?.off === "function") {
        globalThis.process.off("SIGINT", onSignal);
        globalThis.process.off("SIGTERM", onSignal);
      }

      // Stop accepting new connections
      server.stop(false);

      // Abort active SSE / streaming connections so they close promptly;
      // let regular in-flight requests finish gracefully during drainTimeoutMs.
      for (const ac of activeStreamControllers) {
        if (!ac.signal.aborted) ac.abort(new Error("Server shutting down"));
      }
      for (const ws of [...activeWsSockets]) {
        ws.close(1001, "Server shutting down");
      }
      activeWsSockets.clear();

      // Drain in-flight requests and background tasks up to drainTimeoutMs
      let timer = null;
      let timedOut = false;
      const drainAll = Promise.allSettled([...inFlight, ...tracker.tasks]);
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, drainTimeoutMs);
        timer.unref?.();
      });
      await Promise.race([drainAll, timeout]);
      if (timer !== null) clearTimeout(timer);

      if (timedOut) {
        for (const ac of activeRequestControllers) {
          if (!ac.signal.aborted) ac.abort(new Error("Shutdown drain timeout"));
        }
        for (const ac of activeStreamControllers) {
          if (!ac.signal.aborted) ac.abort(new Error("Shutdown drain timeout"));
        }
      }

      // Force-close any stragglers after drain/timeout
      server.stop(true);

      if (
        typeof shutdown === "function" &&
        (alwaysShutdown || typeof setup !== "function" || setupCache.isInitialized())
      ) {
        await shutdown(setupCache.isInitialized() ? setupCache.getState() : undefined);
      }
    })();
    return closePromise;
  }

  return {
    server,
    port: server.port,
    hostname: server.hostname,
    close,
  };
}

function nodeRawHeadersToWebHeaders(rawHeaders) {
  const h = new globalThis.Headers();
  if (!Array.isArray(rawHeaders)) return h;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const k = rawHeaders[i];
    const v = rawHeaders[i + 1];
    if (!k || k.charCodeAt(0) === 58) continue; // skip HTTP/2 pseudo-headers
    h.append(k, v ?? "");
  }
  return h;
}

function createNodeRequestBodyStream(nodeReq, maxBodyBytes, bodyState = null) {
  let received = 0;
  let settled = false;

  return new ReadableStream({
    start(controller) {
      nodeReq.on("data", (chunk) => {
        if (settled) return;
        const u8 =
          chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        received += u8.byteLength;
        if (maxBodyBytes > 0 && received > maxBodyBytes) {
          settled = true;
          if (bodyState) bodyState.tooLarge = true;
          const err = new PayloadTooLargeError(maxBodyBytes);
          nodeReq.pause();
          controller.error(err);
          return;
        }
        controller.enqueue(u8);
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          nodeReq.pause();
        }
      });

      nodeReq.on("end", () => {
        if (settled) return;
        settled = true;
        controller.close();
      });

      nodeReq.on("error", (err) => {
        if (settled) return;
        settled = true;
        controller.error(err);
      });
    },
    pull() {
      if (!settled) nodeReq.resume();
    },
    cancel() {
      settled = true;
      if (bodyState) bodyState.cancelled = true;
      nodeReq.pause();
    },
  });
}

async function pipeReadableStreamToNode(readableStream, nodeRes, signal) {
  const reader = readableStream.getReader();

  const onAbort = () => {
    reader.cancel(signal.reason).catch(() => {});
  };

  if (signal) {
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (true) {
      if (nodeRes.destroyed || nodeRes.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (value === undefined || value === null) continue;

      const chunk = typeof value === "string" ? value : value;
      const ok = nodeRes.write(chunk);
      if (!ok && !nodeRes.destroyed && !nodeRes.writableEnded) {
        await new Promise((resolve) => {
          const doneWait = () => {
            nodeRes.off("drain", doneWait);
            nodeRes.off("close", doneWait);
            nodeRes.off("error", doneWait);
            resolve();
          };
          nodeRes.once("drain", doneWait);
          nodeRes.once("close", doneWait);
          nodeRes.once("error", doneWait);
        });
      }
    }
  } catch (err) {
    if (!signal?.aborted && !nodeRes.destroyed) {
      throw err;
    }
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    reader.releaseLock();
    if (!nodeRes.destroyed && !nodeRes.writableEnded) {
      nodeRes.end();
    }
  }
}

async function writeResponseToNode(res, nodeRes, signal) {
  if (nodeRes.destroyed || nodeRes.writableEnded) return;

  if (res instanceof globalThis.Response) {
    const nodeHeaders = toNodeHeadersPreservingCookies(res.headers);
    nodeRes.writeHead(res.status, nodeHeaders);
    if (res.status === 204 || res.status === 205 || res.status === 304 || !res.body) {
      nodeRes.end();
      return;
    }
    if (typeof nodeRes.flushHeaders === "function") {
      nodeRes.flushHeaders();
    }
    await pipeReadableStreamToNode(res.body, nodeRes, signal);
    return;
  }

  const status = typeof res?.status === "number" ? res.status : 200;
  const nodeHeaders = toNodeHeadersPreservingCookies(res?.headers);
  const { kind, value } = extractBody(res?.body);

  nodeRes.writeHead(status, nodeHeaders);

  if (status === 204 || status === 205 || status === 304 || kind === "Empty") {
    nodeRes.end();
    return;
  }

  if (kind === "Text") {
    nodeRes.end(value);
    return;
  }

  if (kind === "Bytes") {
    nodeRes.end(value);
    return;
  }

  if (kind === "Stream") {
    if (typeof nodeRes.flushHeaders === "function") {
      nodeRes.flushHeaders();
    }
    await pipeReadableStreamToNode(value, nodeRes, signal);
    return;
  }

  if (kind === "AsyncIterable") {
    if (typeof nodeRes.flushHeaders === "function") {
      nodeRes.flushHeaders();
    }
    await pipeReadableStreamToNode(asyncIterableToReadableStream(value), nodeRes, signal);
    return;
  }

  nodeRes.end();
}

export async function serveNode(options = {}) {
  const {
    fetch: userFetch,
    setup,
    shutdown,
    alwaysShutdown = false,
    port = 3000,
    hostname = "127.0.0.1",
    trustProxy = options.trust_proxy ?? "none",
    trustedHops = options.trusted_hops ?? 1,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
    headersTimeout = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
    requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    allowedWsOrigins = options.allowed_ws_origins,
    services = {},
    onError,
    signals = true,
  } = options;

  if (typeof userFetch !== "function") {
    throw new TypeError("serveNode requires a `fetch` handler function");
  }

  const http = await loadNodeHttp();
  const log = services.log ?? createLogService();
  const setupCache = createSetupCache(setup, services);
  const tracker = createWaitUntilTracker(onError);

  const inFlight = new Set();
  const activeRequestControllers = new Set();
  const activeStreamControllers = new Set();
  const activeWsSockets = new Set();
  let closing = false;
  let closePromise = null;

  const server = http.createServer((nodeReq, nodeRes) => {
    nodeReq.on("error", () => {});
    nodeRes.on("error", () => {});
    const reqController = new AbortController();
    activeRequestControllers.add(reqController);

    // Abort on premature client disconnect (before response finishes)
    const onDisconnect = () => {
      if (!nodeRes.writableEnded && !reqController.signal.aborted) {
        reqController.abort(new Error("Client disconnected"));
      }
    };
    nodeRes.on("close", onDisconnect);
    nodeReq.on("aborted", onDisconnect);

    const handleTask = (async () => {
      let req = null;
      let ctx = null;
      const bodyState = { tooLarge: false, cancelled: false };
      try {
        if (closing) {
          nodeRes.writeHead(503, {
            "content-type": "text/plain; charset=utf-8",
            connection: "close",
          });
          nodeRes.end("Service Unavailable");
          return;
        }

        // Strict Host header validation to prevent path confusion / URL spoofing
        const rawHostHeader = nodeReq.headers.host;
        if (rawHostHeader !== undefined && !isValidHostHeader(rawHostHeader)) {
          nodeRes.writeHead(400, {
            "content-type": "text/plain; charset=utf-8",
            connection: "close",
          });
          nodeRes.end("Bad Request");
          return;
        }

        // Fast-path Content-Length enforcement (pause + close without infinite drain)
        if (maxBodyBytes > 0 && nodeReq.headers["content-length"] !== undefined) {
          const cl = Number(nodeReq.headers["content-length"]);
          if (Number.isFinite(cl) && cl > maxBodyBytes) {
            nodeReq.pause();
            nodeRes.writeHead(413, {
              "content-type": "text/plain; charset=utf-8",
              connection: "close",
            });
            nodeRes.end("Payload Too Large", () => {
              try {
                nodeReq.destroy();
              } catch {
                // ignore
              }
            });
            return;
          }
        }

        const methodStr = (nodeReq.method || "GET").toUpperCase();
        const hostHeader = rawHostHeader || `${hostname}:${actualPort}`;
        const reqPath = nodeReq.url || "/";
        if (reqPath !== "*" && !reqPath.startsWith("/")) {
          nodeRes.writeHead(400, {
            "content-type": "text/plain; charset=utf-8",
            connection: "close",
          });
          nodeRes.end("Bad Request");
          return;
        }

        let webHeaders;
        try {
          webHeaders = nodeRawHeadersToWebHeaders(nodeReq.rawHeaders);
        } catch {
          nodeRes.writeHead(400, {
            "content-type": "text/plain; charset=utf-8",
            connection: "close",
          });
          nodeRes.end("Bad Request");
          return;
        }

        const rawUrl = `http://${hostHeader}${reqPath === "*" ? "/" : reqPath}`;
        const bsHeaders = Headers_from_native(webHeaders);
        const peerIp = nodeReq.socket?.remoteAddress ?? null;
        const { url: resolvedUrl, client_ip } = applyProxyHeaders(
          rawUrl,
          bsHeaders,
          trustProxy,
          peerIp,
          trustedHops,
        );

        const hasBody =
          methodStr !== "GET" &&
          methodStr !== "HEAD" &&
          (nodeReq.headers["transfer-encoding"] !== undefined ||
            (nodeReq.headers["content-length"] !== undefined &&
              Number(nodeReq.headers["content-length"]) > 0) ||
            nodeReq.headers["content-length"] === undefined);

        const bsBody = hasBody
          ? { tag: 3, _0: createNodeRequestBodyStream(nodeReq, maxBodyBytes, bodyState) }
          : BODY_EMPTY;

        req = {
          method: Method_from_str(methodStr),
          url: toUrlStruct(resolvedUrl),
          headers: bsHeaders,
          body: bsBody,
          client_ip,
        };

        const waitUntil = (promise) => {
          tracker.track(promise);
        };
        const spawn = (fnOrPromise) => {
          const p = typeof fnOrPromise === "function" ? Promise.resolve().then(fnOrPromise) : fnOrPromise;
          tracker.track(p);
          return p;
        };

        const state = await setupCache.ensureState(globalThis.process?.env ?? {}, log);
        ctx = {
          state,
          env: globalThis.process?.env ?? {},
          services: { log, ...services },
          log,
          signal: reqController.signal,
          [abortSignal]: reqController.signal,
          waitUntil,
          spawn,
        };

        const result = await userFetch(req, ctx);
        if (isFail(result) || isTrap(result)) {
          throw result;
        }
        if (isStreamingResponse(result)) {
          activeRequestControllers.delete(reqController);
          activeStreamControllers.add(reqController);
          if (closing && !reqController.signal.aborted) {
            reqController.abort(new Error("Server shutting down"));
          }
        }
        await writeResponseToNode(result, nodeRes, reqController.signal);
      } catch (err) {
        if (nodeRes.headersSent || nodeRes.destroyed) {
          if (!nodeRes.destroyed && !nodeRes.writableEnded) {
            nodeRes.end();
          }
          return;
        }
        if (isPayloadTooLarge(err, bodyState)) {
          nodeReq.pause();
          nodeRes.writeHead(413, {
            "content-type": "text/plain; charset=utf-8",
            connection: "close",
          });
          nodeRes.end("Payload Too Large", () => {
            try {
              nodeReq.destroy();
            } catch {
              // ignore
            }
          });
          return;
        }
        if (typeof onError === "function") {
          try {
            const handled = await onError(err, req, ctx);
            if (handled !== undefined && handled !== null) {
              await writeResponseToNode(handled, nodeRes, reqController.signal);
              return;
            }
          } catch {
            // Fall through to 500
          }
        }
        nodeRes.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        nodeRes.end("Internal Server Error");
      }
    })().finally(() => {
      nodeRes.off("close", onDisconnect);
      nodeReq.off("aborted", onDisconnect);
      activeRequestControllers.delete(reqController);
      activeStreamControllers.delete(reqController);
      inFlight.delete(handleTask);
    });

    inFlight.add(handleTask);
  });

  if (typeof requestTimeout === "number" && Number.isFinite(requestTimeout) && requestTimeout >= 0) {
    server.requestTimeout = requestTimeout;
  }
  if (typeof headersTimeout === "number" && Number.isFinite(headersTimeout) && headersTimeout >= 0) {
    const effectiveHeadersTimeout =
      options.headersTimeout === undefined &&
      options.headersTimeoutMs === undefined &&
      typeof server.requestTimeout === "number" &&
      server.requestTimeout > 0
        ? Math.min(headersTimeout, server.requestTimeout)
        : headersTimeout;
    server.headersTimeout = effectiveHeadersTimeout;
  }

  server.on("upgrade", (nodeReq, socket, head) => {
    nodeReq.on("error", () => {});
    socket.on("error", () => {});
    if (typeof socket.uncork === "function") {
      let n = 0;
      while (socket.writableCorked > 0 && n++ < 16) socket.uncork();
    }
    const upgradeTask = (async () => {
      if (closing) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        return;
      }
      if ((nodeReq.method || "").toUpperCase() !== "GET") {
        socket.end("HTTP/1.1 405 Method Not Allowed\r\nAllow: GET\r\nConnection: close\r\n\r\n");
        return;
      }
      const ac = new AbortController();
      const onPreClose = () => ac.abort(new Error("Client disconnected"));
      socket.once("close", onPreClose);
      try {
        const rawHostHeader = nodeReq.headers.host;
        if (rawHostHeader !== undefined && !isValidHostHeader(rawHostHeader)) {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          return;
        }
        const hostHeader = rawHostHeader || `${hostname}:${actualPort}`;
        const reqPath = nodeReq.url || "/";
        if (reqPath !== "*" && !reqPath.startsWith("/")) {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          return;
        }
        let webHeaders;
        try {
          webHeaders = nodeRawHeadersToWebHeaders(nodeReq.rawHeaders);
        } catch {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          return;
        }
        const rawUrl = `http://${hostHeader}${reqPath === "*" ? "/" : reqPath}`;
        const bsHeaders = Headers_from_native(webHeaders);
        const peerIp = nodeReq.socket?.remoteAddress ?? null;
        const { url: resolvedUrl, client_ip } = applyProxyHeaders(
          rawUrl,
          bsHeaders,
          trustProxy,
          peerIp,
          trustedHops,
        );
        let resolvedHost = hostHeader;
        try {
          resolvedHost = new URL(resolvedUrl).host || hostHeader;
        } catch {}
        const rawOriginHeader = nodeReq.headers.origin;
        if (rawOriginHeader !== undefined) {
          const originVal = Array.isArray(rawOriginHeader) ? rawOriginHeader[0] : rawOriginHeader;
          if (!isAllowedWsOrigin(originVal, resolvedHost, allowedWsOrigins)) {
            socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            return;
          }
        }
        const req = {
          method: Method_from_str("GET"),
          url: toUrlStruct(resolvedUrl),
          headers: bsHeaders,
          body: BODY_EMPTY,
          client_ip,
        };
        const state = await setupCache.ensureState(globalThis.process?.env ?? {}, log);
        const ctx = {
          state,
          env: globalThis.process?.env ?? {},
          services: { log, ...services },
          log,
          signal: ac.signal,
          [abortSignal]: ac.signal,
          waitUntil: (p) => tracker.track(p),
          spawn: (fnOrP) => {
            const p = typeof fnOrP === "function" ? Promise.resolve().then(fnOrP) : fnOrP;
            tracker.track(p);
            return p;
          },
        };
        const result = await userFetch(req, ctx);
        socket.off("close", onPreClose);
        if (socket.destroyed || !socket.writable) {
          result?.body?._0?.cancel?.().catch?.(() => {});
          result?.body?.cancel?.().catch?.(() => {});
          return;
        }
        if (closing) {
          result?.body?._0?.cancel?.().catch?.(() => {});
          result?.body?.cancel?.().catch?.(() => {});
          socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
          return;
        }
        if (result && result[WS_UPGRADE_SYM]) {
          await acceptNodeWebSocket(nodeReq, socket, head, result[WS_UPGRADE_SYM], {
            activeSockets: activeWsSockets,
            expectedHost: resolvedHost,
            allowedWsOrigins: result[WS_UPGRADE_SYM]?.options?.allowedWsOrigins ?? allowedWsOrigins,
          });
          return;
        }
        result?.body?._0?.cancel?.().catch?.(() => {});
        result?.body?.cancel?.().catch?.(() => {});
        const status =
          Number.isInteger(result?.status) && result.status >= 100 && result.status <= 599
            ? result.status
            : 404;
        const reason =
          status === 404 ? "Not Found" : status === 403 ? "Forbidden" : status === 426 ? "Upgrade Required" : "Rejected";
        if (!socket.destroyed && socket.writable) {
          socket.end(
            `HTTP/1.1 ${status} ${reason}\r\n` +
              (status === 426 ? "Upgrade: websocket\r\n" : "") +
              "Content-Length: 0\r\n" +
              "Connection: close\r\n\r\n"
          );
        }
      } catch {
        if (!socket.destroyed) socket.destroy();
      } finally {
        socket.off("close", onPreClose);
      }
    })().finally(() => {
      inFlight.delete(upgradeTask);
    });
    inFlight.add(upgradeTask);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  const onSignal = () => {
    void close();
  };

  if (signals && typeof globalThis.process?.on === "function") {
    globalThis.process.on("SIGINT", onSignal);
    globalThis.process.on("SIGTERM", onSignal);
  }

  async function close() {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      if (signals && typeof globalThis.process?.off === "function") {
        globalThis.process.off("SIGINT", onSignal);
        globalThis.process.off("SIGTERM", onSignal);
      }

      // Stop accepting new connections
      const serverClosed = new Promise((resolve) => {
        server.close(() => resolve());
      });
      server.closeIdleConnections?.();

      // Abort active SSE / streaming responses so they close cleanly;
      // allow normal in-flight requests to finish within drainTimeoutMs.
      for (const ac of activeStreamControllers) {
        if (!ac.signal.aborted) {
          ac.abort(new Error("Server shutting down"));
        }
      }
      for (const ws of [...activeWsSockets]) {
        ws.close(1001, "Server shutting down");
      }
      activeWsSockets.clear();

      // Drain in-flight requests and tracked background tasks up to drainTimeoutMs
      let timer = null;
      let timedOut = false;
      const drainAll = Promise.allSettled([...inFlight, ...tracker.tasks]);
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, drainTimeoutMs);
        timer.unref?.();
      });

      await Promise.race([drainAll, timeout]);
      if (timer !== null) clearTimeout(timer);

      if (timedOut) {
        for (const ac of activeRequestControllers) {
          if (!ac.signal.aborted) {
            ac.abort(new Error("Shutdown drain timeout"));
          }
        }
        for (const ac of activeStreamControllers) {
          if (!ac.signal.aborted) {
            ac.abort(new Error("Shutdown drain timeout"));
          }
        }
        server.closeAllConnections?.();
      } else {
        server.closeIdleConnections?.();
      }

      await serverClosed;

      if (
        typeof shutdown === "function" &&
        (alwaysShutdown || typeof setup !== "function" || setupCache.isInitialized())
      ) {
        await shutdown(setupCache.isInitialized() ? setupCache.getState() : undefined);
      }
    })();
    return closePromise;
  }

  return {
    server,
    port: actualPort,
    hostname,
    close,
  };
}

function hasRawTraversal(rawUrl) {
  let pathPart;
  if (rawUrl && typeof rawUrl === "object") {
    pathPart = String(rawUrl.pathname ?? rawUrl.path ?? "");
  } else {
    const str = String(rawUrl ?? "");
    pathPart = str;
    const schemeIdx = str.indexOf("://");
    if (schemeIdx !== -1) {
      const slashIdx = str.indexOf("/", schemeIdx + 3);
      pathPart = slashIdx === -1 ? "/" : str.slice(slashIdx);
    }
    const qIdx = pathPart.indexOf("?");
    if (qIdx !== -1) pathPart = pathPart.slice(0, qIdx);
    const hIdx = pathPart.indexOf("#");
    if (hIdx !== -1) pathPart = pathPart.slice(0, hIdx);
  }

  if (pathPart.includes("\0") || pathPart.includes("\\")) return true;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(pathPart)) return true;

  let decoded;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return true;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return true;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(decoded)) return true;
  return false;
}

function extractPathname(urlInput) {
  if (urlInput && typeof urlInput === "object") {
    const p = urlInput.pathname ?? urlInput.path;
    if (typeof p === "string") return p;
    if (typeof urlInput.href === "string") urlInput = urlInput.href;
  }
  const raw = String(urlInput ?? "/");
  const parsed = Url_parse(raw);
  if (parsed && parsed.tag === 0 && parsed._0) {
    const p = parsed._0.pathname ?? parsed._0.path;
    if (typeof p === "string") return p;
  }
  try {
    return new URL(raw, "http://localhost").pathname;
  } catch {
    const q = raw.indexOf("?");
    return q === -1 ? raw : raw.slice(0, q);
  }
}

function getMimeType(filePath) {
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  const ext = filePath.slice(dot).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function isFingerprintedPath(pathname, manifest) {
  if (manifest) {
    if (manifest instanceof Set && manifest.has(pathname)) return true;
    if (manifest instanceof Map && manifest.has(pathname)) return true;
    if (typeof manifest === "object") {
      if (Object.prototype.hasOwnProperty.call(manifest, pathname)) return true;
      const values = Object.values(manifest);
      if (values.includes(pathname)) return true;
    }
  }
  return FINGERPRINT_RE.test(pathname);
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const stripWeak = (t) => (t.startsWith("W/") ? t.slice(2).trim() : t.trim());
  const target = stripWeak(etag);
  const parts = trimmed.split(",");
  for (let i = 0; i < parts.length; i++) {
    if (stripWeak(parts[i]) === target) return true;
  }
  return false;
}

function parseByteRange(rangeHeader, fileSize) {
  if (!rangeHeader || !rangeHeader.startsWith("bytes=")) return null;
  const spec = rangeHeader.slice(6).trim();
  // Multi-range not needed; handle single range cleanly
  if (spec.includes(",")) return null;
  const dash = spec.indexOf("-");
  if (dash === -1) return null;

  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  let start;
  let end;

  if (startStr === "") {
    // Suffix range: bytes=-500
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? fileSize - 1 : Number(endStr);
    if (!Number.isInteger(start) || !Number.isInteger(end)) return { invalid: true };
  }

  if (start < 0 || start >= fileSize || end < start) {
    return { invalid: true };
  }
  if (end >= fileSize) {
    end = fileSize - 1;
  }
  return { invalid: false, start, end };
}

function nodeReadStreamToWebStream(readStream) {
  return new ReadableStream({
    start(controller) {
      readStream.on("data", (chunk) => {
        const u8 =
          chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        controller.enqueue(u8);
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          readStream.pause();
        }
      });
      readStream.on("end", () => controller.close());
      readStream.on("error", (err) => controller.error(err));
    },
    pull() {
      readStream.resume();
    },
    cancel() {
      readStream.destroy();
    },
  });
}

function resolveSafePath(rootDir, relPath) {
  try {
    const resolved = Path_resolve_within(rootDir, relPath);
    if (!resolved || typeof resolved !== "object" || resolved.tag === 0) {
      return null;
    }
    if (resolved.tag === 1 && typeof resolved._0 === "string") {
      return resolved._0;
    }
    return null;
  } catch {
    return null;
  }
}

function isWithinRealRoot(realFile, realRoot, sep) {
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  return realFile === realRoot || realFile.startsWith(rootPrefix);
}

function parseAcceptEncoding(headerVal) {
  if (!headerVal) return [];
  const weights = new Map();
  for (const rawItem of headerVal.split(",")) {
    const item = rawItem.trim();
    if (!item) continue;
    const segs = item.split(";");
    const coding = segs[0].trim().toLowerCase();
    if (!coding) continue;
    let q = 1;
    let valid = true;
    for (let i = 1; i < segs.length; i++) {
      const param = segs[i].trim();
      const eq = param.indexOf("=");
      if (eq > 0 && param.slice(0, eq).trim().toLowerCase() === "q") {
        const parsed = Number(param.slice(eq + 1).trim());
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          valid = false;
        } else {
          q = parsed;
        }
        break;
      }
    }
    if (!valid) continue;
    const prev = weights.get(coding);
    if (prev === undefined || q > prev) {
      weights.set(coding, q);
    }
  }

  const getWeight = (coding) => {
    if (weights.has(coding)) return weights.get(coding);
    if (weights.has("*")) return weights.get("*");
    return 0;
  };

  const candidates = [];
  const brQ = getWeight("br");
  const gzipQ = getWeight("gzip");
  if (brQ > 0) candidates.push({ ext: ".br", enc: "br", q: brQ, order: 0 });
  if (gzipQ > 0) candidates.push({ ext: ".gz", enc: "gzip", q: gzipQ, order: 1 });
  candidates.sort((a, b) => b.q - a.q || a.order - b.order);
  return candidates;
}

function hasDotSegment(p) {
  const parts = p.split("/");
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length > 0 && parts[i].startsWith(".")) return true;
  }
  return false;
}

export async function serveStatic(req, options = {}) {
  const {
    rootDir = options.dir,
    manifest,
    maxAgeImmutable = DEFAULT_MAX_AGE_IMMUTABLE,
    index = "index.html",
    precompressed = true,
  } = options;

  if (!rootDir) {
    throw new TypeError("serveStatic requires `rootDir`");
  }

  const methodName =
    typeof req.method === "string"
      ? req.method.toUpperCase()
      : typeof req.method?.tag === "number"
        ? Method_to_str(req.method).toUpperCase()
        : String(req.method?.tag ?? req.method?.name ?? req.method ?? "GET").toUpperCase();

  if (methodName !== "GET" && methodName !== "HEAD") {
    return makeTextResponse(405, "Method Not Allowed", [
      ["content-type", "text/plain; charset=utf-8"],
      ["allow", "GET, HEAD"],
    ]);
  }

  if (hasRawTraversal(req.url)) {
    return makeTextResponse(403, "Forbidden", [
      ["content-type", "text/plain; charset=utf-8"],
    ]);
  }

  let pathname = extractPathname(req.url);
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return makeTextResponse(400, "Bad Request", [
      ["content-type", "text/plain; charset=utf-8"],
    ]);
  }

  if (hasDotSegment(pathname)) {
    return makeTextResponse(403, "Forbidden", [
      ["content-type", "text/plain; charset=utf-8"],
    ]);
  }

  if (pathname.endsWith("/")) {
    pathname = `${pathname}${index}`;
  }
  const relPath = pathname.replace(/^\/+/, "");
  const resolvedPath = resolveSafePath(rootDir, relPath);
  if (!resolvedPath) {
    return makeTextResponse(403, "Forbidden", [
      ["content-type", "text/plain; charset=utf-8"],
    ]);
  }

  const [fsp, fs, pathMod] = await Promise.all([
    loadNodeFsPromises(),
    loadNodeFs(),
    loadNodePath(),
  ]);

  let realRoot;
  try {
    realRoot = await fsp.realpath(rootDir);
  } catch {
    return makeTextResponse(404, "Not Found", [
      ["content-type", "text/plain; charset=utf-8"],
    ]);
  }

  let targetPath = resolvedPath;
  let stat;
  try {
    stat = await fsp.stat(targetPath);
    if (stat.isDirectory()) {
      const idxPath = resolveSafePath(rootDir, `${relPath}/${index}`);
      if (!idxPath) {
        return makeTextResponse(403, "Forbidden", [
          ["content-type", "text/plain; charset=utf-8"],
        ]);
      }
      targetPath = idxPath;
      stat = await fsp.stat(targetPath);
    }
    if (!stat.isFile()) {
      return makeTextResponse(404, "Not Found", [
        ["content-type", "text/plain; charset=utf-8"],
      ]);
    }
  } catch {
    return makeTextResponse(404, "Not Found", [
      ["content-type", "text/plain; charset=utf-8"],
    ]);
  }

  let realTarget;
  try {
    realTarget = await fsp.realpath(targetPath);
  } catch {
    return makeTextResponse(404, "Not Found", [
      ["content-type", "text/plain; charset=utf-8"],
    ]);
  }
  if (!isWithinRealRoot(realTarget, realRoot, pathMod.sep)) {
    return makeTextResponse(403, "Forbidden", [
      ["content-type", "text/plain; charset=utf-8"],
    ]);
  }

  // Compute MIME from resolved uncompressed file (e.g. index.html for directories)
  const contentFilePath = targetPath;
  const rangeHeader = getHeader(req.headers, "range");
  let contentEncoding = null;

  // Optional .br / .gz precompressed lookup (skipped on Range requests)
  if (precompressed && !rangeHeader) {
    const candidates = parseAcceptEncoding(getHeader(req.headers, "accept-encoding"));
    for (let i = 0; i < candidates.length; i++) {
      const candPath = `${targetPath}${candidates[i].ext}`;
      try {
        const candStat = await fsp.stat(candPath);
        if (candStat.isFile()) {
          const realCand = await fsp.realpath(candPath);
          if (!isWithinRealRoot(realCand, realRoot, pathMod.sep)) {
            return makeTextResponse(403, "Forbidden", [
              ["content-type", "text/plain; charset=utf-8"],
            ]);
          }
          targetPath = realCand;
          realTarget = realCand;
          stat = candStat;
          contentEncoding = candidates[i].enc;
          break;
        }
      } catch {
        // Precompressed variant does not exist
      }
    }
  }

  const mime = getMimeType(contentFilePath);
  const etagSuffix = contentEncoding ? `-${contentEncoding}` : "";
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}${etagSuffix}"`;
  const cacheControl = isFingerprintedPath(pathname, manifest)
    ? `public, max-age=${maxAgeImmutable}, immutable`
    : "public, max-age=0, must-revalidate";

  const baseHeaders = [
    ["etag", etag],
    ["cache-control", cacheControl],
    ["accept-ranges", "bytes"],
  ];
  if (contentEncoding) {
    baseHeaders.push(["content-encoding", contentEncoding]);
  }
  if (precompressed) {
    baseHeaders.push(["vary", "Accept-Encoding"]);
  }

  // ETag / If-None-Match (304 Not Modified)
  const ifNoneMatch = getHeader(req.headers, "if-none-match");
  if (etagMatches(ifNoneMatch, etag)) {
    return makeEmptyResponse(304, baseHeaders);
  }

  // Range: bytes=... (206 Partial Content)
  if (rangeHeader) {
    const parsedRange = parseByteRange(rangeHeader, stat.size);
    if (parsedRange) {
      if (parsedRange.invalid) {
        return makeEmptyResponse(416, [
          ...baseHeaders,
          ["content-range", `bytes */${stat.size}`],
        ]);
      }
      const { start, end } = parsedRange;
      const chunkLen = end - start + 1;
      const rangeHeaders = [
        ...baseHeaders,
        ["content-type", mime],
        ["content-range", `bytes ${start}-${end}/${stat.size}`],
        ["content-length", String(chunkLen)],
      ];

      if (methodName === "HEAD") {
        return makeEmptyResponse(206, rangeHeaders);
      }

      const stream = nodeReadStreamToWebStream(fs.createReadStream(realTarget, { start, end }));
      return makeStreamResponse(206, stream, rangeHeaders);
    }
  }

  const fullHeaders = [
    ...baseHeaders,
    ["content-type", mime],
    ["content-length", String(stat.size)],
  ];

  if (methodName === "HEAD") {
    return makeEmptyResponse(200, fullHeaders);
  }

  if (stat.size <= SMALL_STATIC_FILE_BYTES) {
    const buf = await fsp.readFile(realTarget);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    return makeBytesResponse(200, bytes, fullHeaders);
  }

  const stream = nodeReadStreamToWebStream(fs.createReadStream(realTarget));
  return makeStreamResponse(200, stream, fullHeaders);
}
