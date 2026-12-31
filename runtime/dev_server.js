import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEV_CLIENT_PATH = path.join(__dirname, "dev_client.js");
const DEV_CLIENT_SCRIPT = `<script type="module" src="/__bls_dev_client.js"></script>`;
const DEFAULT_IGNORES = new Set([".git", ".bls", "out", "node_modules"]);
const DEBOUNCE_MS = 25;
const SSE_HEARTBEAT_MS = 25_000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    port: 3000,
    bls: "bls",
    root: process.cwd(),
    out: "out",
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let key = arg;
    let val;
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      key = arg.slice(0, eq);
      val = arg.slice(eq + 1);
    }

    const next = () => (val !== undefined ? val : argv[++i]);

    switch (key) {
      case "--port": {
        const parsed = Number.parseInt(next(), 10);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error(`Invalid --port value: ${val ?? argv[i]}`);
        }
        opts.port = parsed;
        break;
      }
      case "--bls":
        opts.bls = next();
        break;
      case "--root":
        opts.root = path.resolve(next());
        break;
      case "--out":
        opts.out = next();
        break;
      default:
        break;
    }
  }

  opts.root = path.resolve(opts.root);
  opts.outDir = path.isAbsolute(opts.out)
    ? opts.out
    : path.resolve(opts.root, opts.out);
  return opts;
}

class WatchDaemonClient {
  constructor(blsPath, rootDir) {
    this.blsPath = blsPath;
    this.rootDir = rootDir;
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  start() {
    if (this.proc || this.closed) return;

    const proc = spawn(this.blsPath, ["_watch-daemon"], {
      cwd: this.rootDir,
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.proc = proc;

    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl = rl;

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      entry.resolve(msg);
    });

    const rejectAll = (err) => {
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
    };

    proc.on("error", (err) => {
      this.proc = null;
      this.rl = null;
      rejectAll(err);
    });

    proc.on("exit", (code, signal) => {
      this.proc = null;
      this.rl = null;
      if (!this.closed) {
        rejectAll(
          new Error(
            `bls _watch-daemon exited unexpectedly (code=${code}, signal=${signal})`
          )
        );
      } else {
        rejectAll(new Error("bls _watch-daemon closed"));
      }
    });
  }

  rebuild(changed = []) {
    if (this.closed) {
      return Promise.reject(new Error("Daemon client is closed"));
    }
    if (!this.proc) {
      this.start();
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ id, method: "rebuild", changed }) + "\n";

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(payload, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async close() {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (!proc) return;

    try {
      proc.stdin.end();
    } catch {
      // ignore
    }

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }, 1500);
      killTimer.unref?.();

      proc.once("exit", done);
      try {
        proc.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }
}

function createIgnoreChecker(rootDir, outDir) {
  const relOut = path.relative(rootDir, outDir);
  const outFirstSeg =
    relOut && !relOut.startsWith("..") && !path.isAbsolute(relOut)
      ? relOut.split(path.sep)[0]
      : null;

  return function isIgnored(filePath) {
    const rel = path.isAbsolute(filePath)
      ? path.relative(rootDir, filePath)
      : filePath;
    if (!rel || rel.startsWith("..")) return false;
    const parts = rel.split(/[\\/]+/);
    for (const part of parts) {
      if (!part) continue;
      if (DEFAULT_IGNORES.has(part)) return true;
      if (outFirstSeg && part === outFirstSeg) return true;
    }
    return false;
  };
}

function watchProjectRoot(rootDir, isIgnored, onChange) {
  const watchers = new Map();
  let closed = false;

  const emitChange = (relPath) => {
    if (closed || !relPath) return;
    const normalized = relPath.split(path.sep).join("/");
    if (isIgnored(normalized)) return;
    onChange(normalized);
  };

  try {
    const rootWatcher = fs.watch(
      rootDir,
      { recursive: true },
      (_eventType, filename) => {
        if (!filename) return;
        emitChange(String(filename));
      }
    );
    watchers.set(rootDir, rootWatcher);
    return {
      close() {
        closed = true;
        for (const w of watchers.values()) {
          try {
            w.close();
          } catch {
            // ignore
          }
        }
        watchers.clear();
      },
    };
  } catch (err) {
    if (
      err?.code !== "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" &&
      err?.code !== "ENOSYS" &&
      err?.code !== "EINVAL"
    ) {
      throw err;
    }
  }

  // Linux fallback: walk subdirectories and attach non-recursive fs.watch instances
  const watchDir = (dir) => {
    if (closed || watchers.has(dir)) return;
    if (dir !== rootDir && isIgnored(dir)) return;

    let watcher;
    try {
      watcher = fs.watch(dir, (_eventType, filename) => {
        if (!filename) return;
        const full = path.join(dir, String(filename));
        const rel = path.relative(rootDir, full);
        if (isIgnored(rel)) return;

        // If a new subdirectory appeared, start watching it too
        try {
          if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
            walkAndWatch(full);
          }
        } catch {
          // ignore transient races
        }

        emitChange(rel);
      });
    } catch {
      return;
    }

    watcher.on("error", () => {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      watchers.delete(dir);
    });

    watchers.set(dir, watcher);
  };

  const walkAndWatch = (dir) => {
    if (closed) return;
    if (dir !== rootDir && isIgnored(dir)) return;
    watchDir(dir);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      if (isIgnored(child)) continue;
      walkAndWatch(child);
    }
  };

  walkAndWatch(rootDir);

  return {
    close() {
      closed = true;
      for (const w of watchers.values()) {
        try {
          w.close();
        } catch {
          // ignore
        }
      }
      watchers.clear();
    },
  };
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function injectDevClient(html) {
  if (html.includes("/__bls_dev_client.js")) return html;
  const bodyClose = /<\/body>/i;
  if (bodyClose.test(html)) {
    return html.replace(bodyClose, `${DEV_CLIENT_SCRIPT}</body>`);
  }
  return `${html}\n${DEV_CLIENT_SCRIPT}`;
}

function renderErrorPage(diagnostics, title = "BloodScript Compile Error") {
  const items = (diagnostics || [])
    .map((d) => {
      const loc = [d.file || "<unknown>", d.line, d.col ?? d.column]
        .filter((v) => v !== undefined && v !== null && v !== "")
        .join(":");
      const code = d.code ? `<span class="code">${escapeHtml(d.code)}</span>` : "";
      const msg = escapeHtml(d.message || String(d));
      return `<li class="diag">
        <div class="meta">${code}<span class="loc">${escapeHtml(loc)}</span></div>
        <pre class="msg">${msg}</pre>
      </li>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0;
      padding: 32px;
      background: #0e1015;
      color: #f3f4f6;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    h1 { color: #f87171; font-size: 20px; margin: 0 0 16px; }
    ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
    .diag {
      background: #171a22;
      border: 1px solid #3f2027;
      border-left: 4px solid #ef4444;
      border-radius: 6px;
      padding: 14px 16px;
    }
    .meta { display: flex; gap: 10px; align-items: center; margin-bottom: 8px; font-size: 13px; }
    .code { background: #3f2027; color: #fca5a5; padding: 2px 6px; border-radius: 4px; font-weight: 600; }
    .loc { color: #93c5fd; }
    .msg { margin: 0; white-space: pre-wrap; word-break: break-word; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <ul>${items}</ul>
  ${DEV_CLIENT_SCRIPT}
</body>
</html>`;
}

function findServerEntry(outDir) {
  const candidates = ["server.js", "server.mjs", "index.js", "index.mjs"];
  for (const name of candidates) {
    const full = path.join(outDir, name);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

function resolveFetchHandler(mod) {
  if (!mod) return null;
  if (typeof mod.webFetch === "function") return mod.webFetch;
  if (typeof mod.default === "function") return mod.default;
  if (mod.default && typeof mod.default.fetch === "function") {
    return mod.default.fetch.bind(mod.default);
  }
  if (typeof mod.fetch === "function") return mod.fetch.bind(mod);
  if (typeof mod.fetchHandler === "function") return mod.fetchHandler;
  if (typeof mod.handler === "function") return mod.handler;
  return null;
}

function toWebResponse(result) {
  if (result instanceof Response) return result;
  if (!result || typeof result !== "object" || typeof result.status !== "number") return null;
  const headers = new Headers();
  const h = result.headers;
  if (h instanceof Headers) {
    for (const [k, v] of h.entries()) headers.append(k, v);
  } else if (h && typeof h.entries === "function") {
    for (const [k, v] of h.entries()) headers.append(String(k), String(v));
  } else if (h && typeof h === "object") {
    for (const [k, v] of Object.entries(h)) {
      if (v !== undefined && v !== null) headers.append(k, String(v));
    }
  }
  const b = result.body;
  let body = null;
  if (b == null) body = null;
  else if (typeof b === "string" || b instanceof Uint8Array || b instanceof ReadableStream) body = b;
  else if (typeof b === "object") {
    const tag = b.tag;
    if (tag === 0 || tag === "Empty") body = null;
    else if (tag === 1 || tag === "Text") body = String(b._0 ?? b.value ?? "");
    else if (tag === 2 || tag === "Bytes") body = b._0 ?? b.value ?? new Uint8Array(0);
    else if (tag === 3 || tag === "Stream") body = b._0 ?? b.value ?? null;
  }
  if (result.status === 204 || result.status === 205 || result.status === 304) body = null;
  return new Response(body, { status: result.status, headers });
}

async function nodeReqToWebRequest(req, port, signal) {
  const host = req.headers.host || `localhost:${port}`;
  const url = `http://${host}${req.url || "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }

  const method = req.method || "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  let body;
  if (hasBody) {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  }

  return new Request(url, signal ? { method, headers, body, signal } : { method, headers, body });
}

async function sendWebResponse(res, webRes, signal) {
  const contentType = webRes.headers.get("content-type") || "";
  const isHtml = contentType.toLowerCase().includes("text/html");

  const headersObj = {};
  const setCookies =
    typeof webRes.headers.getSetCookie === "function"
      ? webRes.headers.getSetCookie()
      : [];

  for (const [k, v] of webRes.headers.entries()) {
    if (k.toLowerCase() === "set-cookie") continue;
    if (isHtml && k.toLowerCase() === "content-length") continue;
    headersObj[k] = v;
  }
  if (setCookies.length > 0) {
    headersObj["set-cookie"] = setCookies;
  }

  if (webRes.status === 204 || webRes.status === 205 || webRes.status === 304 || !webRes.body) {
    res.writeHead(webRes.status, headersObj);
    res.end();
    return;
  }

  if (isHtml) {
    const rawHtml = await webRes.text();
    const injected = injectDevClient(rawHtml);
    const buf = Buffer.from(injected, "utf8");
    headersObj["content-length"] = String(buf.byteLength);
    res.writeHead(webRes.status, headersObj);
    res.end(buf);
    return;
  }

  if (typeof webRes.body.getReader === "function") {
    res.writeHead(webRes.status, headersObj);
    res.flushHeaders?.();
    const reader = webRes.body.getReader();
    const onClose = () => {
      reader.cancel().catch(() => {});
    };
    res.once("close", onClose);
    if (signal) {
      if (signal.aborted) onClose();
      else signal.addEventListener("abort", onClose, { once: true });
    }
    try {
      while (true) {
        if (res.destroyed || res.writableEnded) {
          await reader.cancel().catch(() => {});
          break;
        }
        const { value, done } = await reader.read();
        if (done) break;
        if (value === undefined || value === null) continue;
        const ok = res.write(value);
        if (!ok && !res.destroyed && !res.writableEnded) {
          await new Promise((resolve) => {
            const onDone = () => {
              res.off("drain", onDone);
              res.off("close", onDone);
              res.off("error", onDone);
              resolve();
            };
            res.once("drain", onDone);
            res.once("close", onDone);
            res.once("error", onDone);
          });
        }
      }
    } catch (err) {
      if (!signal?.aborted && !res.destroyed) {
        throw err;
      }
    } finally {
      res.off("close", onClose);
      if (signal) signal.removeEventListener("abort", onClose);
      reader.releaseLock();
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
    return;
  }

  const buf = Buffer.from(await webRes.arrayBuffer());
  res.writeHead(webRes.status, headersObj);
  res.end(buf);
}

async function tryServeFromRoot(rootDir, pathname, res) {
  let realRoot;
  try {
    realRoot = await fsp.realpath(rootDir);
  } catch {
    return false;
  }
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  const rel = pathname.replace(/^\/+/, "");
  let candidate = path.resolve(realRoot, rel || "index.html");

  if (candidate !== realRoot && !candidate.startsWith(rootPrefix)) return false;

  try {
    let realPath = await fsp.realpath(candidate);
    if (realPath !== realRoot && !realPath.startsWith(rootPrefix)) return false;
    let st = await fsp.stat(realPath);
    if (st.isDirectory()) {
      candidate = path.join(realPath, "index.html");
      realPath = await fsp.realpath(candidate);
      if (realPath !== realRoot && !realPath.startsWith(rootPrefix)) return false;
      st = await fsp.stat(realPath);
    }
    if (!st.isFile()) return false;
    const ext = path.extname(realPath).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    const data = await fsp.readFile(realPath);
    if (ext === ".html") {
      const injected = injectDevClient(data.toString("utf8"));
      const buf = Buffer.from(injected, "utf8");
      res.writeHead(200, {
        "content-type": mime,
        "content-length": String(buf.byteLength),
        "cache-control": "no-store",
      });
      res.end(buf);
    } else {
      res.writeHead(200, {
        "content-type": mime,
        "content-length": String(data.byteLength),
        "cache-control": "no-store",
      });
      res.end(data);
    }
    return true;
  } catch {
    return false;
  }
}

async function tryServeStatic(outDir, reqUrl, res) {
  let pathname;
  try {
    pathname = decodeURIComponent((reqUrl || "/").split("?")[0]);
  } catch {
    return false;
  }
  if (pathname.includes("\0") || pathname.includes("\\")) return false;

  const roots = [path.join(outDir, "site"), path.join(outDir, "public"), outDir];
  for (const root of roots) {
    if (await tryServeFromRoot(root, pathname, res)) {
      return true;
    }
  }
  return false;
}

export async function startDevServer(rawOpts = {}) {
  const opts = {
    port: rawOpts.port ?? 3000,
    bls: rawOpts.bls ?? "bls",
    root: path.resolve(rawOpts.root ?? process.cwd()),
    out: rawOpts.out ?? "out",
  };
  opts.outDir = path.isAbsolute(opts.out)
    ? opts.out
    : path.resolve(opts.root, opts.out);

  const daemon = new WatchDaemonClient(opts.bls, opts.root);
  daemon.start();

  const sseClients = new Set();
  let version = 1;
  let lastDiagnostics = [];
  let cachedHandler = null;
  let cachedMod = null;
  let cachedVersion = -1;
  let devClientSource = null;

  const closeCachedModule = async () => {
    const prevHandler = cachedHandler;
    const prevMod = cachedMod;
    cachedHandler = null;
    cachedMod = null;
    cachedVersion = -1;
    const shutdownFn =
      typeof prevHandler?.shutdown === "function"
        ? () => prevHandler.shutdown()
        : typeof prevMod?.default?.shutdown === "function"
          ? () => prevMod.default.shutdown()
          : typeof prevMod?.default?.fetch?.shutdown === "function"
            ? () => prevMod.default.fetch.shutdown()
            : typeof prevMod?.shutdown === "function"
              ? () => prevMod.shutdown()
              : null;
    if (shutdownFn) {
      try {
        await shutdownFn();
      } catch {
        // ignore shutdown errors during reload/exit
      }
    }
    if (typeof prevMod?.closeDb === "function") {
      try {
        await prevMod.closeDb();
      } catch {
        // ignore closeDb errors during reload/exit
      }
    }
  };

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  heartbeatTimer.unref?.();

  // Coalesced rebuild queue
  let pendingChanged = new Set();
  let debounceTimer = null;
  let rebuilding = false;
  let rebuildAgain = false;

  const isCssOnlyChange = (changed, written) => {
    const list = written && written.length > 0 ? written : changed;
    return list.length > 0 && list.every((f) => String(f).toLowerCase().endsWith(".css"));
  };

  const runRebuild = async (changedList) => {
    rebuilding = true;
    const hadErrors = lastDiagnostics.length > 0;
    try {
      const result = await daemon.rebuild(changedList);
      const diagnostics = Array.isArray(result.diagnostics) ? result.diagnostics : [];
      const hasErrors =
        result.ok === false ||
        diagnostics.some((d) => (d.severity ?? "error") === "error");

      if (hasErrors) {
        lastDiagnostics = diagnostics.length
          ? diagnostics
          : [{ file: "", line: 0, col: 0, code: "BLS_BUILD", message: "Build failed" }];
        broadcast("error", {
          diagnostics: lastDiagnostics,
          durationMs: result.durationMs ?? 0,
        });
      } else {
        lastDiagnostics = [];
        const written = Array.isArray(result.written) ? result.written : [];
        version += 1;

        if (hadErrors) {
          broadcast("ok", { durationMs: result.durationMs ?? 0, version });
        }

        if (!hadErrors && isCssOnlyChange(changedList, written)) {
          broadcast("css", {
            files: written.length > 0 ? written : changedList,
            version,
            durationMs: result.durationMs ?? 0,
          });
        } else {
          await closeCachedModule();
          broadcast("reload", {
            written,
            version,
            durationMs: result.durationMs ?? 0,
          });
        }
      }
    } catch (err) {
      lastDiagnostics = [
        {
          file: "",
          line: 0,
          col: 0,
          code: "BLS_DAEMON",
          message: err?.message || String(err),
        },
      ];
      broadcast("error", { diagnostics: lastDiagnostics, durationMs: 0 });
    } finally {
      rebuilding = false;
      if (rebuildAgain) {
        rebuildAgain = false;
        const nextChanged = Array.from(pendingChanged);
        pendingChanged.clear();
        void runRebuild(nextChanged);
      }
    }
  };

  const scheduleRebuild = (relPath) => {
    if (relPath) pendingChanged.add(relPath);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (rebuilding) {
        rebuildAgain = true;
        return;
      }
      const batch = Array.from(pendingChanged);
      pendingChanged.clear();
      void runRebuild(batch);
    }, DEBOUNCE_MS);
  };

  const isIgnored = createIgnoreChecker(opts.root, opts.outDir);
  const watcher = watchProjectRoot(opts.root, isIgnored, (relPath) => {
    scheduleRebuild(relPath);
  });

  const loadHandler = async () => {
    if (cachedHandler && cachedVersion === version) {
      return cachedHandler;
    }
    await closeCachedModule();
    const entry = findServerEntry(opts.outDir);
    if (!entry) return null;
    process.env.BLS_DEV_NO_LISTEN = "1";
    const loadVersion = version;
    const modUrl = `${pathToFileURL(entry).href}?t=${loadVersion}`;
    const mod = await import(modUrl);
    const handler = resolveFetchHandler(mod);
    if (handler) {
      cachedHandler = handler;
      cachedMod = mod;
      cachedVersion = loadVersion;
    } else if (typeof mod?.closeDb === "function") {
      try {
        await mod.closeDb();
      } catch {
        // ignore
      }
    }
    return handler;
  };

  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url || "/").split("?")[0];

    if (reqPath === "/__bls_dev") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.write(": connected\n\n");
      sseClients.add(res);

      if (lastDiagnostics.length > 0) {
        res.write(
          `event: error\ndata: ${JSON.stringify({ diagnostics: lastDiagnostics })}\n\n`
        );
      }

      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (reqPath === "/__bls_dev_client.js") {
      try {
        if (!devClientSource) {
          devClientSource = await fsp.readFile(DEV_CLIENT_PATH, "utf8");
        }
        const buf = Buffer.from(devClientSource, "utf8");
        res.writeHead(200, {
          "content-type": "application/javascript; charset=utf-8",
          "content-length": String(buf.byteLength),
          "cache-control": "no-store",
        });
        res.end(buf);
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(`Failed to load dev client: ${err.message}`);
      }
      return;
    }

    if (lastDiagnostics.length > 0) {
      const html = renderErrorPage(lastDiagnostics);
      const buf = Buffer.from(html, "utf8");
      res.writeHead(500, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(buf.byteLength),
        "cache-control": "no-store",
      });
      res.end(buf);
      return;
    }

    const ac = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded && !ac.signal.aborted) {
        ac.abort(new Error("Client disconnected"));
      }
    };
    const onReqClose = () => {
      if (!req.complete) onDisconnect();
    };
    res.on("close", onDisconnect);
    req.on("aborted", onDisconnect);
    req.on("close", onReqClose);

    try {
      const handler = await loadHandler();
      if (handler) {
        const webReq = await nodeReqToWebRequest(req, opts.port, ac.signal);
        const rawRes = await handler(webReq, process.env);
        const webRes = toWebResponse(rawRes);
        if (webRes) {
          await sendWebResponse(res, webRes, ac.signal);
          return;
        }
      }

      if (await tryServeStatic(opts.outDir, req.url, res)) {
        return;
      }

      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    } catch (err) {
      if (res.headersSent || res.destroyed) {
        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
        return;
      }
      const diag = [
        {
          file: err?.fileName || "",
          line: err?.lineNumber || 0,
          col: err?.columnNumber || 0,
          code: "RUNTIME_ERROR",
          message: err?.stack || err?.message || String(err),
        },
      ];
      const html = renderErrorPage(diag, "BloodScript Runtime Error");
      const buf = Buffer.from(html, "utf8");
      res.writeHead(500, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(buf.byteLength),
        "cache-control": "no-store",
      });
      res.end(buf);
    } finally {
      res.off("close", onDisconnect);
      req.off("aborted", onDisconnect);
      req.off("close", onReqClose);
    }
  });

  // Trigger initial warm build before accepting traffic
  await runRebuild([]);

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, () => {
      server.off("error", reject);
      resolve();
    });
  });

  let shuttingDown = false;
  const close = async () => {
    if (shuttingDown) return;
    shuttingDown = true;

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    clearInterval(heartbeatTimer);
    watcher.close();

    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();

    await Promise.all([
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
      daemon.close(),
    ]);
    await closeCachedModule();
  };

  return {
    server,
    port: server.address()?.port ?? opts.port,
    close,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const instance = await startDevServer(opts);
  console.log(`[bls dev] listening on http://localhost:${instance.port}`);

  const handleSignal = async (signal) => {
    console.log(`\n[bls dev] received ${signal}, shutting down...`);
    await instance.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void handleSignal("SIGINT"));
  process.once("SIGTERM", () => void handleSignal("SIGTERM"));
}
