// HTTP server implementation for std$Server on Node 22+ and Bun 1.4+.
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BsMap } from "./collections.js";
import { Fail, None } from "./core.js";
import { Method_from_str } from "./http.js";
import { WS_UPGRADE_SYM, acceptNodeWebSocket } from "./realtime.js";
import { BsHeaders, message } from "./services.js";
import { Url_parse } from "./url.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3000;
const DEFAULT_MAX_BODY = 65536; // 64 KiB
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_HEADERS_TIMEOUT_MS = 10000;
const DEFAULT_KEEP_ALIVE_MS = 5000;
const STOP_WAIT_MS = 3000; // For requests that are being answered when the server stops.
const DEFAULT_MAX_HEADERS = 100;
const STREAM_FILE_THRESHOLD = 65536;
const API_PREFIX = "/api/";

const Some = (v) => ({ tag: 1, _0: v });
const BODY_EMPTY = Object.freeze({ tag: 0 });

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;
const UNSAFE_HEADER_VALUE_RE = /[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const BUILT_CLIENT_ASSETS = new Set(["/app.js", "/app.js.map", "/app.wasm", "/app.gc.wasm"]);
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

const DEFAULT_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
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
  ".eot": "application/vnd.ms-fontobject",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

function makeBsMap(entries) {
  const m = new BsMap();
  for (const [k, v] of entries) m.entries.set(k, [k, v]);
  return m;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toDirPath(dir) {
  if (!dir) return null;
  if (dir instanceof URL) return fileURLToPath(dir);
  const s = String(dir);
  return s.startsWith("file:") ? fileURLToPath(s) : s;
}

function normalizeIp(ip) {
  if (!ip || typeof ip !== "string") return null;
  const trimmed = ip.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

// Inspects the raw request target before URL normalization so /../ and /%2e%2e/ are refused.
export function decodeSafePath(rawUrl) {
  const q = rawUrl.indexOf("?");
  const h = rawUrl.indexOf("#");
  const cut = q === -1 ? h : (h === -1 ? q : Math.min(q, h));
  const raw = cut === -1 ? rawUrl : rawUrl.slice(0, cut);
  if (/[\0\\]|%00|%5c/i.test(raw)) return { error: 403 };
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { error: 400 };
  }
  if (!decoded.startsWith("/") || decoded.includes("\0") || decoded.includes("\\")) return { error: 403 };
  const parts = decoded.split("/");
  for (let i = 1; i < parts.length; i++) {
    if (parts[i] === "." || parts[i] === "..") return { error: 403 };
  }
  return { path: decoded };
}

function hasDotSegment(decodedPath) {
  return decodedPath.split("/").some((seg) => seg.startsWith(".") && seg.length > 0);
}

function isServerPath(decodedPath) {
  const parts = decodedPath.split("/").filter(Boolean).map((p) => p.toLowerCase());
  if (parts.length === 0) return false;
  const last = parts[parts.length - 1];
  if (
    last.endsWith(".server.js") ||
    last.endsWith(".server.js.map") ||
    last.endsWith(".server.mjs") ||
    last.endsWith(".server.mjs.map")
  ) {
    return true;
  }
  const first = parts[0];
  return first === "modules" || first === "runtime" || first === "server" || first === "package.json" || first === "main.js";
}

export function parseCookies(header) {
  const entries = [];
  if (!header || typeof header !== "string") return makeBsMap(entries);
  const seen = new Set();
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim().toWellFormed();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    let rawVal = trimmed.slice(eq + 1).trim();
    if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
      rawVal = rawVal.slice(1, -1);
    }
    let val = rawVal;
    try {
      val = decodeURIComponent(rawVal);
    } catch {
      // Keep raw value if percent-encoding is malformed.
    }
    entries.push([name, val.toWellFormed()]);
  }
  return makeBsMap(entries);
}

export function parseQuery(search) {
  const entries = [];
  if (!search) return makeBsMap(entries);
  const params = new URLSearchParams(search);
  for (const [k, v] of params.entries()) {
    entries.push([k.toWellFormed(), v.toWellFormed()]);
  }
  return makeBsMap(entries);
}

export function headersToBsMap(rawHeaders) {
  const entries = [];
  if (!rawHeaders) return makeBsMap(entries);
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    const low = k.toLowerCase();
    const val = Array.isArray(v) ? v.join(low === "cookie" ? "; " : ", ") : String(v);
    entries.push([low, val.toWellFormed()]);
  }
  return makeBsMap(entries);
}

function buildRequestUrl(rawTarget, hostHeader, decodedPathname, search) {
  const target = rawTarget && rawTarget.startsWith("/") ? rawTarget : `${decodedPathname}${search}`;
  if (hostHeader && isValidHostHeader(hostHeader)) {
    const parsed = Url_parse(`http://${hostHeader}${target}`);
    if (parsed.tag === 0) return parsed._0;
  }
  const rel = Url_parse(target);
  if (rel.tag === 0) return rel._0;
  return {
    protocol: "http:",
    host: "",
    hostname: "",
    port: "",
    pathname: decodedPathname,
    search,
    hash: "",
    query: parseQuery(search),
  };
}

function matchesHostOrigin(rawUrl, reqHeaders, isEncrypted) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return false;
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.origin === "null") return false;
  if (isEncrypted && u.protocol !== "https:") return false;
  const rawHost = reqHeaders["host"];
  const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (typeof host !== "string" || !isValidHostHeader(host.trim())) return false;
  const expectedHost = host.trim().toLowerCase();
  let normExpected = expectedHost;
  try {
    normExpected = new URL(`${u.protocol}//${expectedHost}`).host.toLowerCase();
  } catch {}
  return u.host.toLowerCase() === normExpected;
}

export function checkCsrf(method, reqHeaders, isEncrypted = false) {
  if (SAFE_METHODS.has(method)) return true;

  const sfs = reqHeaders["sec-fetch-site"];
  const hasSfs = sfs !== undefined;
  if (hasSfs) {
    const sfsStr = String(Array.isArray(sfs) ? sfs[0] : sfs).trim().toLowerCase();
    if (sfsStr !== "same-origin" && sfsStr !== "none") return false;
  }

  const origin = reqHeaders["origin"];
  const hasOrigin = origin !== undefined;
  if (hasOrigin) {
    const originVal = Array.isArray(origin) ? origin[0] : origin;
    if (!matchesHostOrigin(originVal, reqHeaders, isEncrypted)) {
      return false;
    }
  }

  if (!hasSfs && !hasOrigin) {
    const referer = reqHeaders["referer"];
    if (referer !== undefined) {
      const refVal = Array.isArray(referer) ? referer[0] : referer;
      if (!matchesHostOrigin(refVal, reqHeaders, isEncrypted)) {
        return false;
      }
    }
  }

  return true;
}

async function readBody(req, res, maxBytes) {
  const cl = req.headers["content-length"];
  if (cl !== undefined) {
    const s = String(cl).trim();
    if (!/^\d+$/.test(s)) return { error: 400 };
    if (Number(s) > maxBytes) {
      req.pause();
      return { error: 413 };
    }
  }
  const parts = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      if (req.destroyed || res.destroyed) return { aborted: true };
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > maxBytes) {
        req.pause();
        return { error: 413 };
      }
      parts.push(buf);
    }
  } catch {
    return { aborted: true };
  }
  if (req.aborted || req.complete === false) return { aborted: true };
  if (size === 0) return { body: BODY_EMPTY };
  const buf = Buffer.concat(parts, size);
  return { body: { tag: 2, _0: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) } };
}

function matchesPageRoute(pathname, routes) {
  for (const r of routes) {
    if (r === "*" || r === pathname) return true;
    if (r.endsWith("/*")) {
      const prefix = r.slice(0, -1); // "/tasks/"
      if (pathname.startsWith(prefix) || pathname === r.slice(0, -2)) return true;
    }
  }
  return false;
}

function buildHtmlHead(opts, nonce, script) {
  const lang = escapeHtml(opts.lang || "en");
  const lines = [
    "<!doctype html>",
    `<html lang="${lang}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width">',
  ];
  if (opts.title) lines.push(`<title>${escapeHtml(opts.title)}</title>`);
  if (opts.description) lines.push(`<meta name="description" content="${escapeHtml(opts.description)}">`);
  if (opts.icon) lines.push(`<link rel="icon" href="${escapeHtml(opts.icon)}">`);
  for (const href of opts.styles || []) {
    lines.push(`<link rel="stylesheet" href="${escapeHtml(href)}">`);
  }
  lines.push(`<link rel="modulepreload" href="${script}" nonce="${nonce}">`);
  lines.push("</head>");
  lines.push("<body>");
  for (const id of opts.portals || []) {
    lines.push(`<div id="${escapeHtml(id)}"></div>`);
  }
  return lines.join("\n") + "\n";
}

function extractHeaderPairs(rawHeaders) {
  if (!rawHeaders) return [];
  if (rawHeaders instanceof BsHeaders) return rawHeaders.entries();
  if (rawHeaders instanceof Headers) return new BsHeaders(rawHeaders).entries();
  if (Array.isArray(rawHeaders)) return rawHeaders;
  if (typeof rawHeaders.entries === "function") return Array.from(rawHeaders.entries());
  if (typeof rawHeaders === "object") return new BsHeaders(rawHeaders).entries();
  return [];
}

function extractResponseBody(body) {
  if (body === undefined || body === null) return { kind: "Empty", value: null };
  if (typeof body === "string") return { kind: "Text", value: body };
  if (body instanceof Uint8Array || ArrayBuffer.isView(body)) {
    return {
      kind: "Bytes",
      value: body instanceof Uint8Array ? body : new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    };
  }
  if (body instanceof ReadableStream) return { kind: "Stream", value: body };
  if (typeof body === "object" && "tag" in body) {
    switch (body.tag) {
      case 0:
        return { kind: "Empty", value: null };
      case 1:
        return { kind: "Text", value: String(body._0 ?? "") };
      case 2: {
        const v = body._0;
        return { kind: "Bytes", value: v instanceof Uint8Array ? v : new Uint8Array(v ?? 0) };
      }
      case 3:
        return { kind: "Stream", value: body._0 };
    }
  }
  return { kind: "Text", value: String(body) };
}

function buildResponseHeaders(rawHeaders, status) {
  const rawPairs = extractHeaderPairs(rawHeaders);
  const out = {};
  const lowerSeen = new Set();
  for (const pair of rawPairs) {
    const name = String(Array.isArray(pair) ? pair[0] : pair._0);
    const value = String(Array.isArray(pair) ? pair[1] : pair._1);
    if (!HEADER_NAME_RE.test(name) || UNSAFE_HEADER_VALUE_RE.test(value)) {
      throw new Error(`invalid response header: ${JSON.stringify(name)}`);
    }
    const low = name.toLowerCase();
    lowerSeen.add(low);
    if (Object.prototype.hasOwnProperty.call(out, low)) {
      if (Array.isArray(out[low])) out[low].push(value);
      else out[low] = [out[low], value];
    } else {
      out[low] = value;
    }
  }
  for (const [k, v] of Object.entries(DEFAULT_SECURITY_HEADERS)) {
    if (!lowerSeen.has(k)) out[k] = v;
  }
  if (status !== 204 && status !== 304 && !lowerSeen.has("content-type")) {
    out["content-type"] = "text/plain; charset=utf-8";
  }
  return out;
}

function resolvePort(optPort) {
  if (optPort && optPort.tag === 1) {
    const p = optPort._0;
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      throw new Fail({ tag: 0, _0: `invalid port: ${p}` });
    }
    return p;
  }
  const envPort = process.env.BLS_PORT || process.env.PORT;
  if (envPort !== undefined && envPort !== "") {
    if (!/^\d+$/.test(envPort) || Number(envPort) > 65535) {
      throw new Fail({ tag: 0, _0: `invalid PORT env var: ${envPort}` });
    }
    return Number(envPort);
  }
  return DEFAULT_PORT;
}

function normalizeOptions(raw) {
  const o = raw && raw.tag === 1 ? raw._0 : (raw && raw.tag === 0 ? {} : (raw || {}));
  return {
    port: resolvePort(o.port),
    host: o.host || process.env.BLS_HOST || process.env.HOST || DEFAULT_HOST,
    max_body_bytes: o.max_body_bytes ?? DEFAULT_MAX_BODY,
    request_timeout_ms: o.request_timeout_ms ?? DEFAULT_REQUEST_TIMEOUT_MS,
    page_routes: o.page_routes && o.page_routes.length > 0 ? o.page_routes : ["/"],
    title: o.title ?? "",
    description: o.description ?? "",
    lang: o.lang ?? "en",
    styles: o.styles ?? [],
    icon: o.icon ?? "",
    portals: o.portals ?? [],
  };
}

async function resolveStaticFile(pathname, buildDirPath, publicRootReal) {
  // Built client assets always take precedence over public/.
  if (buildDirPath && BUILT_CLIENT_ASSETS.has(pathname)) {
    const candidate = join(buildDirPath, pathname.slice(1));
    try {
      const st = await stat(candidate);
      if (st.isFile()) return { path: candidate, size: st.size };
    } catch {
      return null;
    }
  }
  if (publicRootReal) {
    if (hasDotSegment(pathname) || isServerPath(pathname)) return { forbidden: true };
    const rel = pathname.replace(/^\/+/, "");
    if (!rel) return null;
    try {
      const real = await realpath(join(publicRootReal, rel));
      if (real !== publicRootReal && !real.startsWith(publicRootReal + sep)) return { forbidden: true };
      const st = await stat(real);
      if (st.isFile()) return { path: real, size: st.size };
    } catch (e) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null;
      return { forbidden: true };
    }
  }
  return null;
}

function sendPlain(res, status, body, isHead = false) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { ...DEFAULT_SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
  res.end(isHead || status === 204 || status === 304 ? undefined : body);
}

export function createServerService({
  buildDir = null,
  ssrStream: injectedSsrStream = null,
  signal: externalSignal = null,
  onListening = null,
  quiet = false,
  trustProxy = false,
} = {}) {
  const buildDirPath = toDirPath(buildDir);

  return {
    async serve(ctx, handler, rawOptions) {
      const opts = normalizeOptions(rawOptions);
      if (!Number.isInteger(opts.max_body_bytes) || opts.max_body_bytes < 0) {
        throw new Fail({ tag: 0, _0: `invalid max_body_bytes: ${opts.max_body_bytes}` });
      }

      let ssrStream = injectedSsrStream;
      let ssrTakesUrl = Boolean(injectedSsrStream?.takesUrl);
      if (!ssrStream && buildDirPath) {
        // Without app.server.js there are no pages. One that does not load is an error.
        const file = join(buildDirPath, "app.server.js");
        if (existsSync(file)) {
          try {
            const mod = await import(pathToFileURL(file).href);
            ssrStream = mod.stream;
            ssrTakesUrl = Boolean(mod.takesUrl);
          } catch (e) {
            throw new Fail({ tag: 0, _0: `app.server.js does not load: ${message(e)}` });
          }
        }
      }

      let publicRootReal = null;
      if (buildDirPath) {
        try {
          const real = await realpath(join(buildDirPath, "public"));
          const st = await stat(real);
          if (st.isDirectory()) publicRootReal = real;
        } catch {
          // No public/ directory beside the build output.
        }
      }

      const activeCancels = new Set();
      const activeWsSockets = new Set();
      let closing = false;
      let boundHostHeader = `${opts.host.includes(":") ? `[${opts.host}]` : opts.host}:${opts.port}`;

      const pipeReadableToRes = async (readable, res, endSuffix = null) => {
        const reader = readable.getReader();
        const cancelStream = () => {
          reader.cancel().catch(() => {});
          if (!res.writableEnded && !res.destroyed) res.destroy();
        };
        const onClose = () => {
          if (!res.writableEnded) reader.cancel().catch(() => {});
        };
        activeCancels.add(cancelStream);
        res.on("close", onClose);
        try {
          for (;;) {
            if (closing || res.writableEnded || res.destroyed) break;
            const { done, value } = await reader.read();
            if (done || closing || res.writableEnded || res.destroyed) break;
            if (value === undefined || value === null) continue;
            if (!res.write(value)) {
              await new Promise((doneWait) => {
                const finish = () => {
                  res.off("drain", finish);
                  res.off("close", finish);
                  res.off("error", finish);
                  doneWait();
                };
                res.on("drain", finish);
                res.on("close", finish);
                res.on("error", finish);
              });
            }
          }
          if (!closing && !res.writableEnded && !res.destroyed) {
            if (endSuffix !== null) res.end(endSuffix);
            else res.end();
          }
        } catch (e) {
          if (!closing && !res.destroyed) {
            console.error(e);
            res.destroy();
          }
        } finally {
          activeCancels.delete(cancelStream);
          res.off("close", onClose);
          try { reader.releaseLock(); } catch {}
        }
      };

      const runHandler = async (methodStr, rawTarget, decodedPathname, search, reqHeaders, bodyUnion, hostHeader, clientIp) => {
        const blsReq = {
          method: Method_from_str(methodStr),
          url: buildRequestUrl(rawTarget, hostHeader, decodedPathname, search),
          headers: new BsHeaders(reqHeaders),
          body: bodyUnion,
          client_ip: clientIp ? Some(clientIp) : None,
        };
        return await handler(ctx, blsReq);
      };

      const isRequestEncrypted = (req) => {
        if (req.socket?.encrypted) return true;
        if (trustProxy) {
          const rawProto = req.headers["x-forwarded-proto"];
          if (rawProto !== undefined) {
            const parts = String(Array.isArray(rawProto) ? rawProto[0] : rawProto)
              .split(",")
              .map((p) => p.trim().toLowerCase())
              .filter(Boolean);
            if (parts.length > 0 && parts[parts.length - 1] === "https") return true;
          }
        }
        return false;
      };

      const handleApi = async (req, res, method, rawUrl, pathname, search) => {
        const isHead = method === "HEAD";
        if (!checkCsrf(method, req.headers, isRequestEncrypted(req))) {
          return sendPlain(res, 403, "", isHead);
        }
        let bodyUnion = BODY_EMPTY;
        if (method !== "GET" && !isHead) {
          const read = await readBody(req, res, opts.max_body_bytes);
          if (read.aborted) return;
          if (read.error) {
            if (read.error === 413) {
              req.pause();
              if (!res.writableEnded && !res.destroyed) {
                res.writeHead(413, {
                  ...DEFAULT_SECURITY_HEADERS,
                  "content-type": "text/plain; charset=utf-8",
                  connection: "close",
                });
                res.end(isHead ? undefined : "", () => {
                  try {
                    req.destroy();
                    req.socket?.destroy();
                  } catch {}
                });
              }
              return;
            }
            return sendPlain(res, read.error, "", isHead);
          }
          bodyUnion = read.body;
        }
        if (res.writableEnded || res.destroyed) return;
        const hostHeader = req.headers.host || boundHostHeader;
        const clientIp = normalizeIp(req.socket?.remoteAddress);
        const r = await runHandler(
          isHead ? "GET" : method,
          rawUrl,
          pathname,
          search,
          req.headers,
          bodyUnion,
          hostHeader,
          clientIp,
        );
        if (res.writableEnded || res.destroyed) return;
        const status = Number.isInteger(r?.status) ? r.status : 500;
        const headers = buildResponseHeaders(r?.headers, status);
        if (closing) headers.connection = "close";
        const bodyInfo = extractResponseBody(r?.body);
        res.writeHead(status, headers);
        if (isHead || status === 204 || status === 304 || bodyInfo.kind === "Empty") {
          if (bodyInfo.kind === "Stream") bodyInfo.value?.cancel?.().catch?.(() => {});
          res.end();
        } else if (bodyInfo.kind === "Text" || bodyInfo.kind === "Bytes") {
          res.end(bodyInfo.value);
        } else if (bodyInfo.kind === "Stream" && bodyInfo.value && typeof bodyInfo.value.getReader === "function") {
          res.flushHeaders?.();
          await pipeReadableToRes(bodyInfo.value, res);
        } else {
          res.end();
        }
      };

      const handlePage = async (req, res, method, pageUrl) => {
        const isHead = method === "HEAD";
        const nonce = randomBytes(16).toString("base64");
        const csp = `default-src 'none'; script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'; style-src 'self'; style-src-attr 'unsafe-inline'; connect-src 'self'; img-src 'self' https: data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
        const pageHeaders = {
          ...DEFAULT_SECURITY_HEADERS,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": csp,
          "cache-control": "no-cache",
        };
        const incomingCookie = req.headers["cookie"];
        const pageHostHeader = req.headers.host || boundHostHeader;
        const pageClientIp = normalizeIp(req.socket?.remoteAddress);
        const inProcessFetch = async (url, init = {}) => {
          const target = String(url);
          const isRelative = target.startsWith("/") && !target.startsWith("//") && !target.startsWith("/\\");
          if (!isRelative) return globalThis.fetch(url, init);
          const u = new URL(target, "http://localhost");
          if (u.origin !== "http://localhost" || !u.pathname.startsWith(API_PREFIX)) {
            return globalThis.fetch(url, init);
          }
          const rawMethod = String(init.method ?? "GET").toUpperCase();
          const isApiHead = rawMethod === "HEAD";
          const fwdHeaders = {};
          if (incomingCookie) fwdHeaders["cookie"] = incomingCookie;
          if (init.headers) {
            const h = new Headers(init.headers);
            for (const [k, v] of h.entries()) fwdHeaders[k.toLowerCase()] = v;
          }
          let bodyUnion = BODY_EMPTY;
          if (init.body !== undefined && init.body !== null && init.body !== "") {
            if (init.body instanceof Uint8Array) bodyUnion = { tag: 2, _0: init.body };
            else if (ArrayBuffer.isView(init.body)) bodyUnion = { tag: 2, _0: new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength) };
            else bodyUnion = { tag: 1, _0: String(init.body) };
          }
          const r = await runHandler(
            isApiHead ? "GET" : rawMethod,
            u.pathname + u.search,
            u.pathname,
            u.search,
            fwdHeaders,
            bodyUnion,
            pageHostHeader,
            pageClientIp,
          );
          const resHeaders = new Headers();
          for (const pair of extractHeaderPairs(r?.headers)) {
            const k = Array.isArray(pair) ? pair[0] : pair._0;
            const v = Array.isArray(pair) ? pair[1] : pair._1;
            resHeaders.append(String(k), String(v));
          }
          const bodyInfo = extractResponseBody(r?.body);
          const dropBody = isApiHead || r.status === 204 || r.status === 304 || bodyInfo.kind === "Empty";
          if (dropBody && bodyInfo.kind === "Stream") bodyInfo.value?.cancel?.().catch?.(() => {});
          return new Response(dropBody ? null : bodyInfo.value, {
            status: r.status,
            statusText: r.status_text || "",
            headers: resHeaders,
          });
        };

        // Under `bls dev` every page asks for the script anew: WebKit keeps modules in memory whatever the headers say.
        const script = process.env.BLS_DEV ? `/app.js?${Date.now()}` : "/app.js";
        let headSent = false;
        let skipBody = false;
        const writeHeadAndShell = (status, location = null) => {
          if (headSent || res.writableEnded || res.destroyed) return;
          headSent = true;
          if (location !== null) {
            if (UNSAFE_HEADER_VALUE_RE.test(location)) {
              throw new Error("invalid redirect location");
            }
            res.writeHead(status || 302, { ...DEFAULT_SECURITY_HEADERS, "cache-control": "no-cache", location });
            res.end();
            skipBody = true;
            return;
          }
          res.writeHead(status === 404 ? 404 : 200, pageHeaders);
          if (isHead) {
            res.end();
            skipBody = true;
            return;
          }
          res.write(buildHtmlHead(opts, nonce, script));
        };
        const pageProps = ssrTakesUrl ? { url: pageUrl } : {};
        const readable = ssrStream(pageProps, {
          services: { fetch: inProcessFetch },
          nonce,
          script,
          onHead: (head) => {
            writeHeadAndShell(head?.status ?? 200, head?.location ?? null);
            return !skipBody;
          },
        });
        if (!headSent) writeHeadAndShell(200, null);
        if (skipBody) {
          readable?.cancel?.().catch(() => {});
          return;
        }
        await pipeReadableToRes(readable, res, "</body>\n</html>\n");
      };

      const sendStaticFile = async (res, filePath, size, isHead) => {
        const ct = CONTENT_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream";
        res.writeHead(200, { ...DEFAULT_SECURITY_HEADERS, "content-type": ct, "content-length": String(size) });
        if (isHead || size === 0) {
          res.end();
          return;
        }
        if (size <= STREAM_FILE_THRESHOLD) {
          const data = await readFile(filePath);
          if (!res.writableEnded && !res.destroyed) res.end(data);
          return;
        }
        await new Promise((done) => {
          const rs = createReadStream(filePath);
          const cleanup = () => {
            res.off("close", onClose);
            rs.off("error", onErr);
            rs.off("end", done);
          };
          const onClose = () => {
            if (!res.writableEnded) rs.destroy();
            cleanup();
            done();
          };
          const onErr = (err) => {
            cleanup();
            if (!res.destroyed) {
              console.error(err);
              res.destroy();
            }
            done();
          };
          res.on("close", onClose);
          rs.on("error", onErr);
          rs.on("end", () => { cleanup(); done(); });
          rs.pipe(res);
        });
      };

      const handle = async (req, res) => {
        const method = String(req.method || "GET").toUpperCase();
        const rawHostHeader = req.headers.host;
        if (rawHostHeader !== undefined && !isValidHostHeader(rawHostHeader)) {
          res.writeHead(400, {
            ...DEFAULT_SECURITY_HEADERS,
            "content-type": "text/plain; charset=utf-8",
            connection: "close",
          });
          res.end(method === "HEAD" ? undefined : "Bad Request");
          return;
        }
        const rawUrl = req.url || "/";
        const qIdx = rawUrl.indexOf("?");
        const search = qIdx === -1 ? "" : rawUrl.slice(qIdx);
        const parsed = decodeSafePath(rawUrl);
        if (parsed.error) {
          return sendPlain(res, parsed.error, parsed.error === 403 ? "Forbidden" : "Bad Request", method === "HEAD");
        }
        const pathname = parsed.path;

        if (pathname.startsWith(API_PREFIX)) {
          return await handleApi(req, res, method, rawUrl, pathname, search);
        }

        const found = await resolveStaticFile(pathname, ssrStream ? buildDirPath : null, publicRootReal);
        if (found?.forbidden) {
          return sendPlain(res, 403, "Forbidden", method === "HEAD");
        }
        if (found?.path) {
          if (method !== "GET" && method !== "HEAD") {
            res.writeHead(405, { ...DEFAULT_SECURITY_HEADERS, allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" });
            res.end();
            return;
          }
          return await sendStaticFile(res, found.path, found.size, method === "HEAD");
        }

        if (ssrStream && matchesPageRoute(pathname, opts.page_routes)) {
          if (method !== "GET" && method !== "HEAD") {
            res.writeHead(405, { ...DEFAULT_SECURITY_HEADERS, allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" });
            res.end();
            return;
          }
          const hIdx = rawUrl.indexOf("#");
          const pageUrl = (hIdx === -1 ? rawUrl : rawUrl.slice(0, hIdx)).toWellFormed();
          return await handlePage(req, res, method, pageUrl);
        }

        return sendPlain(res, 404, "There is nothing here.", method === "HEAD");
      };

      return await new Promise((stopped, failed) => {
        const server = createServer((req, res) => {
          req.on("error", () => {});
          res.on("error", () => {});
          handle(req, res).catch((e) => {
            if (res.destroyed) return;
            console.error(e);
            if (!res.headersSent) {
              res.writeHead(500, { ...DEFAULT_SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
            }
            if (!res.writableEnded && !res.destroyed) res.end();
          });
        });
        server.headersTimeout = DEFAULT_HEADERS_TIMEOUT_MS;
        server.requestTimeout = opts.request_timeout_ms;
        server.keepAliveTimeout = DEFAULT_KEEP_ALIVE_MS;
        server.maxHeadersCount = DEFAULT_MAX_HEADERS;

        server.on("upgrade", (req, socket, head) => {
          socket.on("error", () => {});
          if (typeof socket.uncork === "function") {
            let n = 0;
            while (socket.writableCorked > 0 && n++ < 16) socket.uncork();
          }
          if (closing) {
            socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
            return;
          }
          if ((req.method || "").toUpperCase() !== "GET") {
            socket.end("HTTP/1.1 405 Method Not Allowed\r\nAllow: GET\r\nConnection: close\r\n\r\n");
            return;
          }
          const rawHostHeader = req.headers.host;
          if (rawHostHeader !== undefined && !isValidHostHeader(rawHostHeader)) {
            socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
            return;
          }
          const hostHeader = rawHostHeader || boundHostHeader;
          const originHeader = req.headers.origin;
          if (originHeader !== undefined) {
            let sameOrigin = false;
            try {
              const u = new URL(String(originHeader));
              sameOrigin = (u.protocol === "http:" || u.protocol === "https:") && u.host.toLowerCase() === String(hostHeader).toLowerCase();
            } catch {}
            if (!sameOrigin) {
              socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
              return;
            }
          }
          (async () => {
            try {
              const rawUrl = req.url || "/";
              const qIdx = rawUrl.indexOf("?");
              const search = qIdx === -1 ? "" : rawUrl.slice(qIdx);
              const parsed = decodeSafePath(rawUrl);
              if (parsed.error) {
                const status = parsed.error === 403 ? 403 : 400;
                const reason = status === 403 ? "Forbidden" : "Bad Request";
                socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
                return;
              }
              const pathname = parsed.path;
              const clientIp = normalizeIp(req.socket?.remoteAddress);
              const r = await runHandler("GET", rawUrl, pathname, search, req.headers, BODY_EMPTY, hostHeader, clientIp);
              if (socket.destroyed || !socket.writable) {
                r?.body?._0?.cancel?.().catch?.(() => {});
                return;
              }
              if (closing) {
                r?.body?._0?.cancel?.().catch?.(() => {});
                socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
                return;
              }
              if (r && r[WS_UPGRADE_SYM]) {
                await acceptNodeWebSocket(req, socket, head, r[WS_UPGRADE_SYM], {
                  activeSockets: activeWsSockets,
                });
                return;
              }
              r?.body?._0?.cancel?.().catch?.(() => {});
              const status =
                Number.isInteger(r?.status) && r.status >= 100 && r.status <= 599 ? r.status : 404;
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
            }
          })();
        });

        let stopTimer;
        const stopServer = () => {
          if (closing) return;
          closing = true;
          for (const cancel of Array.from(activeCancels)) cancel();
          activeCancels.clear();
          for (const ws of [...activeWsSockets]) ws.close(1001, "Server shutting down");
          activeWsSockets.clear();
          server.close();
          server.closeIdleConnections?.();
          stopTimer = setTimeout(() => server.closeAllConnections?.(), STOP_WAIT_MS);
        };

        const cleanupSignals = () => {
          process.off("SIGINT", stopServer);
          process.off("SIGTERM", stopServer);
          externalSignal?.removeEventListener("abort", stopServer);
        };

        server.on("error", (e) => {
          cleanupSignals();
          failed(new Fail({ tag: 0, _0: message(e) }));
        });
        server.on("close", () => {
          clearTimeout(stopTimer);
          cleanupSignals();
          stopped();
        });

        process.once("SIGINT", stopServer);
        process.once("SIGTERM", stopServer);
        if (externalSignal) {
          if (externalSignal.aborted) { stopServer(); return; }
          externalSignal.addEventListener("abort", stopServer, { once: true });
        }

        server.listen(opts.port, opts.host, () => {
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : opts.port;
          const hostPart = opts.host.includes(":") ? `[${opts.host}]` : opts.host;
          boundHostHeader = `${hostPart}:${actualPort}`;
          const displayHost = opts.host === "127.0.0.1" ? "localhost" : hostPart;
          const url = `http://${displayHost}:${actualPort}/`;
          // `bls dev` has an address of its own and passes requests on.
          if (!quiet && !process.env.BLS_DEV) console.log(url);
          onListening?.({ port: actualPort, host: opts.host, url, close: stopServer });
        });
      });
    },
  };
}
