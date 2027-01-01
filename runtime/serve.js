// Serves a finished `bls build` directory as a static or SSR host.
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, gzip } from "node:zlib";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4173;
const DEFAULT_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_COMPRESS_BYTES = 4 * 1024 * 1024;
const MAX_PORT_TRIES = 100;
const NOSNIFF = "nosniff";
const SERVER_FILENAMES = new Set([
  "server.js",
  "server.mjs",
  "server.js.map",
  "server.mjs.map",
  "main.js",
  "main.js.map",
  "worker.js",
  "worker.js.map",
  "dockerfile",
  "wrangler.toml",
  "vercel.json",
]);

export const CONTENT_TYPES = {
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

export function contentTypeOf(filePath) {
  return CONTENT_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream";
}

function isCompressible(ct) {
  return ct.startsWith("text/") ||
    ct.startsWith("application/javascript") ||
    ct.startsWith("application/json") ||
    ct.startsWith("application/xml") ||
    ct.startsWith("application/wasm") ||
    ct.startsWith("application/manifest+json") ||
    ct.startsWith("image/svg+xml");
}

// Long immutable cache only for filenames containing a content hash (e.g. chunk-a1b2c3d4.js, app.9f8e7d6c.css).
export function isHashedName(filePath) {
  const base = basename(filePath);
  if (base.endsWith(".html") || base.endsWith(".htm")) return false;
  return /[.-](?=[0-9a-zA-Z]*[0-9])[0-9a-fA-F]{8,}\.[^.]+$/.test(base) ||
    /[.-](?=[0-9a-z]*[0-9])(?=[0-9a-z]*[a-z])[0-9a-z]{8,}\.[^.]+$/.test(base);
}

export function cacheControlOf(filePath) {
  return isHashedName(filePath) ? "public, max-age=31536000, immutable" : "public, max-age=0, must-revalidate";
}

export function pickEncoding(header) {
  if (!header) return null;
  let brQ = null, gzipQ = null, starQ = null;
  for (const part of String(header).split(",")) {
    const pieces = part.trim().split(";");
    const name = pieces[0].trim().toLowerCase();
    let q = 1;
    for (let i = 1; i < pieces.length; i++) {
      const m = pieces[i].trim().match(/^q=([0-9.]+)$/i);
      if (m) q = Number(m[1]);
    }
    if (Number.isNaN(q)) q = 0;
    if (name === "br") brQ = q;
    else if (name === "gzip") gzipQ = q;
    else if (name === "*") starQ = q;
  }
  const br = brQ !== null ? brQ : (starQ ?? 0);
  const gz = gzipQ !== null ? gzipQ : (starQ ?? 0);
  if (br > 0 && br >= gz) return "br";
  if (gz > 0) return "gzip";
  return null;
}

function etagOf(st, encoding) {
  const base = `${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}`;
  return encoding ? `"${base}-${encoding}"` : `"${base}"`;
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch) return false;
  const strip = (s) => s.trim().replace(/^W\//, "");
  const target = strip(etag);
  return String(ifNoneMatch).split(",").some((t) => {
    const s = strip(t);
    return s === "*" || s === target;
  });
}

function parseRange(header, size) {
  if (!header || !header.startsWith("bytes=") || header.includes(",")) return null;
  const m = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return { unsatisfiable: true };
  if (size === 0) return { unsatisfiable: true };
  let start, end;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else if (rawEnd === "") {
    start = Number(rawStart);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = Math.min(Number(rawEnd), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
    return { unsatisfiable: true };
  }
  return { start, end };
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
  const normalized = decoded.replace(/\/{2,}/g, "/");
  return { path: normalized, trailingSlash: normalized.length > 1 && normalized.endsWith("/") };
}

async function safeFile(rootReal, candidate) {
  let real;
  try {
    real = await realpath(candidate);
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null;
    return { forbidden: true };
  }
  if (real !== rootReal && !real.startsWith(rootReal + sep)) return { forbidden: true };
  let st;
  try {
    st = await stat(real);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  return { real, stat: st };
}

async function resolveFile(rootDir, rootReal, decoded, trailingSlash, indexFallback) {
  const candidates = [];
  if (decoded === "/") {
    candidates.push(join(rootDir, "index.html"));
    if (indexFallback) candidates.push(join(rootDir, indexFallback));
  } else {
    const rel = decoded.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!trailingSlash) candidates.push(join(rootDir, rel));
    candidates.push(join(rootDir, rel, "index.html"));
    candidates.push(join(rootDir, rel + ".html"));
  }
  for (const c of candidates) {
    const res = await safeFile(rootReal, c);
    if (!res) continue;
    if (res.forbidden) return { forbidden: true };
    return { found: true, real: res.real, stat: res.stat };
  }
  return { found: false };
}

// Blocks server-only build outputs, deploy configs, DB files, and dotfiles case-insensitively.
export function isServerPath(decodedPath, hideServerDirs = true) {
  const parts = decodedPath.split("/").filter(Boolean).map((p) => p.toLowerCase());
  if (parts.length === 0) return false;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith(".")) return true;
  }
  const last = parts[parts.length - 1];
  if (
    SERVER_FILENAMES.has(last) ||
    last.endsWith(".server.js") ||
    last.endsWith(".server.js.map") ||
    last.endsWith(".server.mjs") ||
    last.endsWith(".server.mjs.map") ||
    last.endsWith(".db") ||
    last.endsWith(".db-wal") ||
    last.endsWith(".db-shm")
  ) {
    return true;
  }
  if (hideServerDirs) {
    const first = parts[0];
    if (first === "modules" || first === "runtime" || first === "server" || first === "package.json") {
      return true;
    }
  }
  return false;
}

class CompressionCache {
  constructor(maxBytes = DEFAULT_CACHE_BYTES) {
    this.maxBytes = maxBytes;
    this.entries = new Map();
    this.inflight = new Map();
    this.bytes = 0;
    this.compressions = 0;
  }

  keyOf(real, st, encoding) {
    return `${real}\0${st.mtimeMs}\0${st.size}\0${encoding}`;
  }

  peek(real, st, encoding) {
    return this.entries.get(this.keyOf(real, st, encoding)) ?? null;
  }

  async get(real, st, encoding) {
    const key = this.keyOf(real, st, encoding);
    if (this.entries.has(key)) {
      const buf = this.entries.get(key);
      this.entries.delete(key);
      this.entries.set(key, buf);
      return buf;
    }
    if (this.inflight.has(key)) {
      return await this.inflight.get(key);
    }
    const task = (async () => {
      const raw = await readFile(real);
      const buf = encoding === "br" ? await brotliAsync(raw) : await gzipAsync(raw);
      this.compressions++;
      if (buf.length <= this.maxBytes && !this.entries.has(key)) {
        while (this.bytes + buf.length > this.maxBytes && this.entries.size > 0) {
          const oldestKey = this.entries.keys().next().value;
          const oldest = this.entries.get(oldestKey);
          this.entries.delete(oldestKey);
          this.bytes -= oldest.length;
        }
        this.entries.set(key, buf);
        this.bytes += buf.length;
      }
      return buf;
    })();
    this.inflight.set(key, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(key);
    }
  }
}

async function isDir(p) {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}

async function isFile(p) {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

async function resolveBuild(dir, ssr) {
  const absDir = resolve(dir);
  if (!(await isDir(absDir))) {
    throw new Error(`no build found in ${dir} (run \`bls build\` first)`);
  }
  let ssrStream = null;
  if (ssr) {
    const serverPath = join(absDir, "app.server.js");
    if (!(await isFile(serverPath))) {
      throw new Error(`no app.server.js in ${dir} (run \`bls build\` first)`);
    }
    const mod = await import(pathToFileURL(serverPath).href);
    if (typeof mod.stream !== "function") {
      throw new Error(`${serverPath} does not export a \`stream\` function`);
    }
    ssrStream = mod.stream;
    const ssrTakesUrl = Boolean(mod.takesUrl);
    const rootReal = await realpath(absDir);
    return { rootDir: absDir, rootReal, indexFallback: "app.html", ssrStream, ssrTakesUrl, hideServerDirs: true };
  }
  const siteDir = join(absDir, "site");
  if (await isDir(siteDir)) {
    const rootReal = await realpath(siteDir);
    return { rootDir: siteDir, rootReal, indexFallback: null, ssrStream: null, hideServerDirs: false };
  }
  if (await isFile(join(absDir, "app.html"))) {
    const rootReal = await realpath(absDir);
    return { rootDir: absDir, rootReal, indexFallback: "app.html", ssrStream: null, hideServerDirs: true };
  }
  if (await isFile(join(absDir, "index.html"))) {
    const rootReal = await realpath(absDir);
    const hasServer = (await isFile(join(absDir, "app.server.js"))) ||
      (await isFile(join(absDir, "server.js"))) ||
      (await isFile(join(absDir, "routes.server.js")));
    return { rootDir: absDir, rootReal, indexFallback: null, ssrStream: null, hideServerDirs: hasServer };
  }
  throw new Error(`no build found in ${dir} (run \`bls build\` first)`);
}

async function serveSsr(req, res, ssrStream, ssrTakesUrl, pageUrl) {
  const ac = new AbortController();
  const onClose = () => { if (!res.writableEnded) ac.abort(); };
  res.on("close", onClose);
  let headSent = false;
  let skipBody = false;
  const writeHead = (status, location = null) => {
    if (headSent || res.writableEnded || res.destroyed) return;
    headSent = true;
    if (location !== null) {
      if (/[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(location)) {
        throw new Error("invalid redirect location");
      }
      res.writeHead(status || 302, { "cache-control": "no-cache", location });
      res.end();
      skipBody = true;
      return;
    }
    res.writeHead(status === 404 ? 404 : 200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
      "x-content-type-options": NOSNIFF,
    });
    if (req.method === "HEAD") {
      res.end();
      skipBody = true;
    }
  };
  let readable;
  try {
    const props = ssrTakesUrl ? { url: pageUrl } : {};
    readable = await ssrStream(props, {
      signal: ac.signal,
      onHead: (head) => {
        writeHead(head?.status ?? 200, head?.location ?? null);
        return !skipBody;
      },
    });
  } catch (e) {
    console.error(e);
    res.off("close", onClose);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Internal Server Error\n");
    }
    return;
  }
  if (ac.signal.aborted) {
    readable?.cancel?.().catch(() => {});
    res.off("close", onClose);
    return;
  }
  if (!headSent) writeHead(200, null);
  if (skipBody) {
    ac.abort();
    readable?.cancel?.().catch(() => {});
    res.off("close", onClose);
    return;
  }
  const reader = readable.getReader();
  const onAbort = () => { reader.cancel().catch(() => {}); };
  ac.signal.addEventListener("abort", onAbort, { once: true });
  let sentDoctype = false;
  let streamDone = false;
  try {
    while (true) {
      if (ac.signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) { streamDone = true; break; }
      if (ac.signal.aborted) break;
      const chunk = typeof value === "string" ? Buffer.from(value) : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (chunk.length === 0) continue;
      if (!sentDoctype) {
        sentDoctype = true;
        const head = chunk.subarray(0, 15).toString("utf8").trimStart().toLowerCase();
        if (!head.startsWith("<!doctype")) {
          res.write("<!doctype html>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width\">\n");
        }
      }
      if (!res.write(chunk) && !ac.signal.aborted) {
        await new Promise((r) => {
          const go = () => { res.off("drain", go); res.off("close", go); r(); };
          res.on("drain", go);
          res.on("close", go);
        });
      }
    }
  } catch (e) {
    if (!ac.signal.aborted) { console.error(e); res.destroy(); }
  } finally {
    ac.signal.removeEventListener("abort", onAbort);
    res.off("close", onClose);
    if (!streamDone) {
      if (!ac.signal.aborted) ac.abort();
      reader.cancel().catch(() => {});
    }
    try { reader.releaseLock(); } catch {}
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

async function sendFile(req, res, real, st, status, cache) {
  const ct = contentTypeOf(real);
  const cc = status === 200 ? cacheControlOf(real) : "no-cache";
  const compressible = isCompressible(ct) && st.size > 0 && st.size <= MAX_COMPRESS_BYTES;
  const isHead = req.method === "HEAD";

  // Range requests apply only to 200 responses and serve raw bytes.
  if (status === 200 && req.headers.range) {
    const range = parseRange(req.headers.range, st.size);
    if (range) {
      if (range.unsatisfiable) {
        res.writeHead(416, { "content-range": `bytes */${st.size}`, "accept-ranges": "bytes" });
        res.end();
        return;
      }
      const etag = etagOf(st, null);
      res.writeHead(206, {
        "content-type": ct,
        "content-length": String(range.end - range.start + 1),
        "content-range": `bytes ${range.start}-${range.end}/${st.size}`,
        "accept-ranges": "bytes",
        "etag": etag,
        "cache-control": cc,
        "x-content-type-options": NOSNIFF,
      });
      if (isHead) { res.end(); return; }
      const stream = createReadStream(real, { start: range.start, end: range.end });
      const onClose = () => { if (!res.writableEnded) stream.destroy(); };
      res.once("close", onClose);
      stream.once("close", () => res.off("close", onClose));
      stream.on("error", () => { if (!res.destroyed) res.destroy(); });
      stream.pipe(res);
      return;
    }
  }

  const requestedEncoding = compressible ? pickEncoding(req.headers["accept-encoding"]) : null;
  const cachedHeadBody = requestedEncoding && isHead ? cache.peek(real, st, requestedEncoding) : null;
  const encoding = requestedEncoding && (!isHead || cachedHeadBody !== null) ? requestedEncoding : null;
  const etag = etagOf(st, encoding);

  if (status === 200 && etagMatches(req.headers["if-none-match"], etag)) {
    const headers = { "etag": etag, "cache-control": cc };
    if (compressible) headers["vary"] = "Accept-Encoding";
    res.writeHead(304, headers);
    res.end();
    return;
  }

  if (encoding) {
    const body = cachedHeadBody ?? await cache.get(real, st, encoding);
    const headers = {
      "content-type": ct,
      "content-length": String(body.length),
      "content-encoding": encoding,
      "vary": "Accept-Encoding",
      "accept-ranges": "bytes",
      "etag": etag,
      "cache-control": cc,
      "x-content-type-options": NOSNIFF,
    };
    res.writeHead(status, headers);
    res.end(isHead ? undefined : body);
    return;
  }

  const headers = {
    "content-type": ct,
    "content-length": String(st.size),
    "accept-ranges": "bytes",
    "etag": etag,
    "cache-control": cc,
    "x-content-type-options": NOSNIFF,
  };
  if (compressible) headers["vary"] = "Accept-Encoding";
  res.writeHead(status, headers);
  if (isHead) { res.end(); return; }
  const stream = createReadStream(real);
  const onClose = () => { if (!res.writableEnded) stream.destroy(); };
  res.once("close", onClose);
  stream.once("close", () => res.off("close", onClose));
  stream.on("error", () => { if (!res.destroyed) res.destroy(); });
  stream.pipe(res);
}

function listenOnce(server, port, host) {
  return new Promise((res, rej) => {
    const onErr = (e) => { server.off("listening", onOk); rej(e); };
    const onOk = () => { server.off("error", onErr); res(); };
    server.once("error", onErr);
    server.once("listening", onOk);
    server.listen(port, host);
  });
}

export async function startServer(options = {}) {
  const dir = options.dir ?? "out";
  const host = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  const portExplicit = Boolean(options.portExplicit);
  const ssr = Boolean(options.ssr);
  const cache = new CompressionCache(options.maxCacheBytes ?? DEFAULT_CACHE_BYTES);

  const { rootDir, rootReal, indexFallback, ssrStream, ssrTakesUrl, hideServerDirs } = await resolveBuild(dir, ssr);

  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "allow": "GET, HEAD", "content-type": "text/plain; charset=utf-8" });
        res.end("Method Not Allowed\n");
        return;
      }
      const rawUrl = req.url || "/";
      const parsed = decodeSafePath(rawUrl);
      if (parsed.error) {
        res.writeHead(parsed.error, { "content-type": "text/plain; charset=utf-8" });
        res.end(parsed.error === 403 ? "Forbidden\n" : "Bad Request\n");
        return;
      }
      if (isServerPath(parsed.path, hideServerDirs)) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end(req.method === "HEAD" ? undefined : "Forbidden\n");
        return;
      }
      const hIdx = rawUrl.indexOf("#");
      const pageUrl = (hIdx === -1 ? rawUrl : rawUrl.slice(0, hIdx)).toWellFormed();
      if (ssrStream && parsed.path === "/") {
        await serveSsr(req, res, ssrStream, ssrTakesUrl, pageUrl);
        return;
      }
      const found = await resolveFile(rootDir, rootReal, parsed.path, parsed.trailingSlash, indexFallback);
      if (found.forbidden) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end("Forbidden\n");
        return;
      }
      if (found.found) {
        await sendFile(req, res, found.real, found.stat, 200, cache);
        return;
      }
      if (ssrStream && ssrTakesUrl) {
        await serveSsr(req, res, ssrStream, ssrTakesUrl, pageUrl);
        return;
      }
      const notFound = await safeFile(rootReal, join(rootDir, "404.html"));
      if (notFound && !notFound.forbidden) {
        await sendFile(req, res, notFound.real, notFound.stat, 404, cache);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : "Not Found\n");
    } catch (e) {
      console.error(e);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("Internal Server Error\n");
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  });

  let boundPort = requestedPort;
  const maxTries = portExplicit || requestedPort === 0 ? 1 : MAX_PORT_TRIES;
  for (let attempt = 0; attempt < maxTries; attempt++) {
    try {
      await listenOnce(server, boundPort, host);
      break;
    } catch (e) {
      if (e?.code === "EADDRINUSE") {
        if (portExplicit) {
          const err = new Error(`port ${requestedPort} is already in use`);
          err.code = "EADDRINUSE";
          throw err;
        }
        if (attempt + 1 >= maxTries) {
          const err = new Error(`no free port found starting at ${requestedPort}`);
          err.code = "EADDRINUSE";
          throw err;
        }
        boundPort++;
        continue;
      }
      throw e;
    }
  }

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : boundPort;
  const urlHost = host.includes(":") ? `[${host}]` : host;
  const url = `http://${urlHost}:${actualPort}`;

  const close = () => new Promise((res) => {
    server.close(() => res());
    server.closeAllConnections?.();
  });

  return { server, host, port: actualPort, url, rootDir, ssr: Boolean(ssrStream), cache, close };
}

function parseArgs(argv) {
  let dir = "out", host = DEFAULT_HOST, port = DEFAULT_PORT, portExplicit = false, ssr = false, watchParent = false;
  let dirSet = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ssr") { ssr = true; continue; }
    if (a === "--watch-parent") { watchParent = true; continue; }
    if (a === "--port" || a === "--host") {
      if (i + 1 >= argv.length) throw new Error(`\`${a}\` needs a value`);
      const v = argv[++i];
      if (a === "--port") {
        if (!/^\d+$/.test(v) || Number(v) > 65535) throw new Error(`invalid port \`${v}\``);
        port = Number(v);
        portExplicit = true;
      } else {
        if (!v) throw new Error("`--host` needs a value");
        host = v;
      }
      continue;
    }
    if (a.startsWith("-")) throw new Error(`unknown option \`${a}\``);
    if (dirSet) throw new Error("only one directory can be named");
    dir = a;
    dirSet = true;
  }
  return { dir, host, port, portExplicit, ssr, watchParent };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`bls serve: ${e.message}\n`);
    process.exit(2);
  }
  let started;
  try {
    started = await startServer(opts);
  } catch (e) {
    process.stderr.write(`bls serve: ${e.message}\n`);
    process.exit(2);
  }
  let stopping = false;
  const shutdown = () => {
    if (stopping) { process.exit(130); return; }
    stopping = true;
    started.close().then(() => process.exit(0), () => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);

  const mode = started.ssr ? "ssr" : "static";
  process.stdout.write(`serving ${started.rootDir} (${mode}) at ${started.url}\n`);

  if (opts.watchParent) {
    const ppid = process.ppid;
    const timer = setInterval(() => {
      if (process.ppid !== ppid) { shutdown(); return; }
      try { process.kill(ppid, 0); } catch { shutdown(); }
    }, 200);
    timer.unref();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
