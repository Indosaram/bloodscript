// BloodScript development server: HTTP, module versioning, import rewriting,
// WebSocket events, OS-native file watching, and compiler child management.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat, lstat } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createAppServerManager } from "./dev_app_server.js";
import { OVERLAY_CSS } from "./dev_client.js";
import { createDepBundler, DEP_MANIFEST_FILES, isBareSpecifier } from "./dev_deps.js";
import { createDevPages, injectDevClient } from "./dev_pages.js";
import { proxyHttp, proxyUpgrade } from "./proxy.js";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_MAX_INCOMING = 65536;

// Encode a single unmasked server-to-client RFC 6455 WebSocket frame.
export function wsFrame(opcode, payload) {
  const data = typeof payload === "string"
    ? Buffer.from(payload, "utf8")
    : (payload ? Buffer.from(payload) : Buffer.alloc(0));
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len === 0 ? header : Buffer.concat([header, data]);
}

// Verify Origin matches Host so other websites cannot connect to the dev WebSocket.
// Non-browser clients (no Origin header) are allowed; browsers always send Origin.
export function isAllowedWsOrigin(origin, hostHeader) {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  if (origin === undefined) return true;
  if (typeof origin !== "string") return false;
  let originUrl;
  try { originUrl = new URL(origin); } catch { return false; }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
  let expected;
  try { expected = new URL(`${originUrl.protocol}//${hostHeader}`); } catch { return false; }
  if (expected.pathname !== "/" || expected.search !== "" || expected.hash !== "" || expected.username !== "" || expected.password !== "") {
    return false;
  }
  return originUrl.host === expected.host;
}

function normalizePublicDir(raw) {
  if (typeof raw !== "string") return "public";
  const norm = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!norm || norm === "." || norm.split("/").some((p) => p === "..")) return "public";
  return norm;
}

const CSS_IMPORT_RE = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)|"([^"]+)"|'([^']+)')/g;

function extractLocalCssImports(cssText, relFrom) {
  const out = [];
  const baseDir = posix.dirname(relFrom);
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
  CSS_IMPORT_RE.lastIndex = 0;
  let m;
  while ((m = CSS_IMPORT_RE.exec(stripped)) !== null) {
    const spec = (m[1] || m[2] || m[3] || m[4] || m[5] || "").trim();
    if (!spec || /^(?:https?:|data:|\/\/)/.test(spec)) continue;
    const joined = baseDir === "." ? posix.normalize(spec) : posix.normalize(`${baseDir}/${spec}`);
    if (!joined || joined.startsWith("..") || joined.startsWith("/")) continue;
    out.push(joined);
  }
  return out;
}

function sameStringSet(a, b) {
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

function runBunCssBuild(bunCmd, absSrc, absOut) {
  return new Promise((resolve) => {
    const proc = spawn(bunCmd, ["build", absSrc, `--outfile=${absOut}`], {
      stdio: "ignore",
    });
    proc.on("error", () => resolve(false));
    proc.on("exit", (code) => resolve(code === 0));
  });
}

function rejectUpgrade(socket, status, reason) {
  try {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

const IGNORED_DIRS = new Set([".bls", ".git", "node_modules"]);
const MAX_VNODE_FILES = 4096;

let darwinWakePromise = null;
let darwinWakeBuf = null; // rooted at module scope so Bun GC never frees the EVFILT_USER struct kevent
function getDarwinWakeFn() {
  if (!darwinWakePromise) {
    darwinWakePromise = import("bun:ffi").then(({ dlopen, FFIType, ptr }) => {
      const libc = dlopen("libSystem.B.dylib", {
        kevent: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      });
      // EVFILT_USER (-10) with NOTE_TRIGGER (0x01000000), ident = 1
      darwinWakeBuf = new ArrayBuffer(32);
      const v = new DataView(darwinWakeBuf);
      v.setBigUint64(0, 1n, true);
      v.setInt16(8, -10, true);
      v.setUint16(10, 0, true);
      v.setUint32(12, 0x01000000, true);
      v.setBigInt64(16, 0n, true);
      v.setBigUint64(24, 0n, true);
      return (fd) => { libc.symbols.kevent(fd, ptr(darwinWakeBuf), 1, null, 0, null); };
    });
  }
  return darwinWakePromise;
}

// macOS EVFILT_VNODE accelerator for watched source files (cuts ~10 ms FSEvents coalescing to ~0.1-0.2 ms).
// Runs alongside the recursive FSEvents watcher, which stays active for new files, directories, and LRU overflow.
export function createDarwinFileWatcher({ realRoot, maxFiles = MAX_VNODE_FILES, onEvents }) {
  if (process.platform !== "darwin") return null;
  const requestedMax = Number.isFinite(maxFiles) ? Math.max(0, Math.floor(maxFiles)) : MAX_VNODE_FILES;

  if (typeof Bun !== "undefined" && typeof Worker === "function") {
    let closed = false;
    let worker = null;
    let kqFd = -1;
    let wakeFn = null;
    const wakeCtrl = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
    let pendingFiles = null;
    const pendingTouches = new Map(); // rel -> seq
    const droppedRels = new Set();
    let lastKey = "";
    let lastSourceCount = 0;
    let activeCount = 0;
    let effectiveMaxFiles = requestedMax;
    let terminateTimer = null;
    let syncSeq = 0;
    const syncWaiters = [];
    let resolveReady;
    const ready = new Promise((r) => { resolveReady = r; });

    const postToWorker = (w, msg) => {
      if (wakeCtrl) Atomics.add(wakeCtrl, 0, 1);
      w.postMessage(msg);
    };

    const resolveSyncWaiters = (seq) => {
      for (let i = syncWaiters.length - 1; i >= 0; i--) {
        if (syncWaiters[i].seq <= seq) {
          syncWaiters[i].resolve();
          syncWaiters.splice(i, 1);
        }
      }
    };

    const flushPending = () => {
      if (closed || !worker || kqFd < 0 || !wakeFn) return;
      resolveReady();
      let sent = false;
      if (pendingFiles !== null) {
        const { files, seq } = pendingFiles;
        pendingFiles = null;
        postToWorker(worker, { type: "sync", files, maxFiles: requestedMax, seq });
        sent = true;
      }
      if (pendingTouches.size > 0) {
        for (const [rel, seq] of pendingTouches) {
          postToWorker(worker, { type: "touch", rel, absPath: join(realRoot, rel), seq });
        }
        pendingTouches.clear();
        sent = true;
      }
      if (sent) wakeFn(kqFd);
    };

    try {
      worker = new Worker(new URL("./dev_kqueue_worker.js", import.meta.url));
      worker.unref?.();
      worker.onmessage = (e) => {
        if (closed) return;
        const msg = e.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ready" && typeof msg.kq === "number" && msg.kq >= 0) {
          kqFd = msg.kq;
          if (typeof msg.maxFiles === "number") effectiveMaxFiles = Math.min(requestedMax, msg.maxFiles);
          flushPending();
        } else if (msg.type === "synced" || msg.type === "touched") {
          if (typeof msg.activeCount === "number") activeCount = msg.activeCount;
          if (typeof msg.maxFiles === "number") effectiveMaxFiles = msg.maxFiles;
          resolveSyncWaiters(typeof msg.seq === "number" ? msg.seq : syncSeq);
        } else if (msg.type === "events" && Array.isArray(msg.files)) {
          onEvents(msg.files);
        } else if (msg.type === "dropped") {
          lastKey = "";
          if (typeof msg.rel === "string") droppedRels.add(msg.rel);
        } else if (msg.type === "error") {
          closed = true;
          resolveReady();
          resolveSyncWaiters(Infinity);
          try { worker.terminate(); } catch {}
          worker = null;
        }
      };
      worker.onerror = () => {
        closed = true;
        resolveReady();
        resolveSyncWaiters(Infinity);
        try { worker?.terminate(); } catch {}
        worker = null;
      };
      worker.postMessage({ type: "init", ctrl: wakeCtrl });
    } catch {
      return null;
    }

    getDarwinWakeFn().then((fn) => {
      if (closed) return;
      wakeFn = fn;
      flushPending();
    }).catch(() => {
      if (!closed) {
        closed = true;
        resolveReady();
        resolveSyncWaiters(Infinity);
        try { worker?.terminate(); } catch {}
        worker = null;
      }
    });

    return {
      ready,
      get stats() {
        return { activeCount, maxFiles: effectiveMaxFiles };
      },
      sync(sourcesSet) {
        if (closed || !worker) return Promise.resolve();
        const files = sourcesSet.size > 0
          ? [...sourcesSet].sort().map((rel) => [rel, join(realRoot, rel)])
          : [];
        const key = `${requestedMax}\n${files.map((f) => f[0]).join("\0")}`;
        if (key === lastKey) return Promise.resolve();
        lastKey = key;
        lastSourceCount = files.length;
        droppedRels.clear();
        const seq = ++syncSeq;
        pendingFiles = { files, seq };
        const done = new Promise((resolve) => { syncWaiters.push({ seq, resolve }); });
        flushPending();
        return done;
      },
      touch(rel) {
        if (closed || !worker || !rel) return Promise.resolve();
        if (
          pendingFiles === null &&
          lastSourceCount > 0 &&
          lastSourceCount <= effectiveMaxFiles &&
          activeCount >= lastSourceCount &&
          !droppedRels.has(rel)
        ) {
          return Promise.resolve();
        }
        droppedRels.delete(rel);
        const seq = ++syncSeq;
        pendingTouches.set(rel, seq);
        const done = new Promise((resolve) => { syncWaiters.push({ seq, resolve }); });
        flushPending();
        return done;
      },
      close() {
        if (closed) return;
        closed = true;
        pendingFiles = null;
        pendingTouches.clear();
        droppedRels.clear();
        activeCount = 0;
        resolveReady();
        resolveSyncWaiters(Infinity);
        const w = worker;
        worker = null;
        if (!w) return;
        if (kqFd >= 0 && wakeFn) {
          try {
            postToWorker(w, { type: "close" });
            wakeFn(kqFd);
          } catch {}
          terminateTimer = setTimeout(() => {
            terminateTimer = null;
            try { w.terminate(); } catch {}
          }, 100);
          terminateTimer.unref?.();
        } else {
          try { w.terminate(); } catch {}
        }
      },
    };
  }

  // Node.js on macOS: fs.watch on individual files uses libuv kqueue EVFILT_VNODE (~0.2 ms).
  const fileWatchers = new Map(); // rel -> FSWatcher in LRU (oldest first) -> MRU (newest last) order
  let closed = false;

  const markUsed = (rel) => {
    const cur = fileWatchers.get(rel);
    if (!cur) return;
    fileWatchers.delete(rel);
    fileWatchers.set(rel, cur);
  };

  const evictOne = () => {
    const first = fileWatchers.entries().next();
    if (first.done) return false;
    const [rel, w] = first.value;
    fileWatchers.delete(rel);
    try { w.close(); } catch {}
    return true;
  };

  const attachFile = (rel) => {
    if (closed || fileWatchers.has(rel) || requestedMax <= 0) return true;
    const absPath = join(realRoot, rel);
    try {
      const w = watch(absPath, { recursive: false }, (ev) => {
        if (closed) return;
        markUsed(rel);
        if (ev === "rename") {
          const cur = fileWatchers.get(rel);
          if (cur === w) {
            fileWatchers.delete(rel);
            try { w.close(); } catch {}
            attachFile(rel);
          }
        }
        onEvents([rel]);
      });
      w.on("error", () => {
        if (fileWatchers.get(rel) === w) fileWatchers.delete(rel);
        try { w.close(); } catch {}
      });
      fileWatchers.set(rel, w);
      return true;
    } catch (err) {
      if (err?.code === "EMFILE" || err?.code === "ENFILE") return false;
      // File may not exist yet; FSEvents covers it.
      return true;
    }
  };

  return {
    ready: Promise.resolve(),
    get stats() {
      return { activeCount: fileWatchers.size, maxFiles: requestedMax };
    },
    sync(sourcesSet) {
      if (closed) return Promise.resolve();
      for (const [rel, w] of [...fileWatchers.entries()]) {
        if (!sourcesSet.has(rel)) {
          fileWatchers.delete(rel);
          try { w.close(); } catch {}
        }
      }
      while (fileWatchers.size > requestedMax) {
        if (!evictOne()) break;
      }
      for (const rel of sourcesSet) {
        if (fileWatchers.size >= requestedMax) break;
        if (!fileWatchers.has(rel) && !attachFile(rel)) break;
      }
      return Promise.resolve();
    },
    touch(rel) {
      if (closed || !rel || requestedMax <= 0) return Promise.resolve();
      if (fileWatchers.has(rel)) {
        markUsed(rel);
        return Promise.resolve();
      }
      while (fileWatchers.size >= requestedMax) {
        if (!evictOne()) break;
      }
      if (fileWatchers.size < requestedMax) attachFile(rel);
      return Promise.resolve();
    },
    close() {
      if (closed) return;
      closed = true;
      for (const w of fileWatchers.values()) { try { w.close(); } catch {} }
      fileWatchers.clear();
    },
  };
}
const REGEX_PREV = new Set(["return", "typeof", "in", "of", "case", "throw", "new", "void", "delete", "yield", "await"]);
const ONLY_VIEWS_RE = /\$hot\.module\s*\([^,]+,\s*\{\s*onlyViews\s*:\s*(true|false)\s*\}\s*\)/;
const clientTag = (build) => `<script type="module" src="/@bls/client.js?build=${build}"></script>`;

const isIdentStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isIdentPart = (c) => isIdentStart(c) || (c >= 48 && c <= 57);

// Token kinds for single-pass streaming scanImports.
const TOK_EOF = 0;
const TOK_IDENT = 1;
const TOK_STR = 2;
const TOK_PUNCT = 3;
const TOK_OTHER = 4;

// Scans ES module import / export-from specifiers in a single streaming pass
// without allocating a token array, while respecting strings, comments, templates, and regexes.
export function scanImports(code) {
  const n = code.length;
  const specs = [];
  let i = 0;
  let prevKind = TOK_PUNCT;
  let prevCode = 59; // ';'
  let prevVal = "";

  // Current token slots (overwritten by nextToken to avoid per-token allocations).
  let tokKind = TOK_EOF;
  let tokStart = 0;
  let tokEnd = 0;
  let tokCode = 0;
  let tokQuote = "";
  let tokVal = "";

  const skipString = (quoteCode) => {
    const start = i++;
    while (i < n) {
      const c = code.charCodeAt(i++);
      if (c === 92 /* \\ */) { i++; continue; }
      if (c === quoteCode) break;
    }
    tokKind = TOK_STR;
    tokStart = start;
    tokEnd = i;
    tokCode = 0;
    tokQuote = quoteCode === 34 ? "\"" : "'";
    tokVal = "";
  };

  const skipTemplate = () => {
    i++; // opening `
    while (i < n) {
      const c = code.charCodeAt(i++);
      if (c === 92 /* \\ */) { i++; continue; }
      if (c === 96 /* ` */) return;
      if (c === 36 /* $ */ && i < n && code.charCodeAt(i) === 123 /* { */) {
        i++;
        let depth = 1;
        while (i < n && depth > 0) {
          const ch = code.charCodeAt(i);
          if (ch === 39 /* ' */ || ch === 34 /* " */) {
            i++;
            while (i < n) {
              const sc = code.charCodeAt(i++);
              if (sc === 92 /* \\ */) { i++; continue; }
              if (sc === ch) break;
            }
          } else if (ch === 96 /* ` */) {
            skipTemplate();
          } else if (ch === 47 /* / */ && i + 1 < n && code.charCodeAt(i + 1) === 47 /* / */) {
            i += 2;
            while (i < n && code.charCodeAt(i) !== 10 /* \\n */) i++;
          } else if (ch === 47 /* / */ && i + 1 < n && code.charCodeAt(i + 1) === 42 /* * */) {
            i += 2;
            while (i < n && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++;
            i += 2;
          } else {
            if (ch === 123 /* { */) depth++;
            else if (ch === 125 /* } */) depth--;
            i++;
          }
        }
      }
    }
  };

  const canPrecedeRegex = () => {
    if (prevKind === TOK_IDENT) return prevVal !== "" && REGEX_PREV.has(prevVal);
    if (prevKind === TOK_PUNCT) return prevCode !== 41 /* ) */ && prevCode !== 93 /* ] */ && prevCode !== -1 /* ++/-- */;
    return false;
  };

  const nextToken = () => {
    while (i < n) {
      const cc = code.charCodeAt(i);
      if (cc === 32 || cc === 9 || cc === 10 || cc === 13 || cc === 12 || cc === 11) { i++; continue; }
      if (cc === 47 /* / */) {
        const nextCc = i + 1 < n ? code.charCodeAt(i + 1) : 0;
        if (nextCc === 47 /* / */) {
          i += 2;
          while (i < n && code.charCodeAt(i) !== 10) i++;
          continue;
        }
        if (nextCc === 42 /* * */) {
          i += 2;
          while (i < n && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++;
          i += 2;
          continue;
        }
        if (canPrecedeRegex()) {
          i++;
          let inClass = false;
          while (i < n) {
            const c = code.charCodeAt(i++);
            if (c === 92 /* \\ */) { i++; continue; }
            if (c === 91 /* [ */) inClass = true;
            else if (c === 93 /* ] */) inClass = false;
            else if (c === 47 /* / */ && !inClass) break;
            else if (c === 10 /* \\n */) break;
          }
          while (i < n && isIdentPart(code.charCodeAt(i))) i++;
          tokKind = TOK_OTHER; tokCode = 0; tokVal = "";
          prevKind = TOK_STR; prevCode = 0; prevVal = "";
          return true;
        }
      }
      if (cc === 39 /* ' */ || cc === 34 /* " */) {
        skipString(cc);
        prevKind = TOK_STR; prevCode = 0; prevVal = "";
        return true;
      }
      if (cc === 96 /* ` */) {
        skipTemplate();
        tokKind = TOK_OTHER; tokCode = 0; tokVal = "";
        prevKind = TOK_STR; prevCode = 0; prevVal = "";
        return true;
      }
      if (isIdentStart(cc)) {
        const start = i++;
        while (i < n && isIdentPart(code.charCodeAt(i))) i++;
        const len = i - start;
        const val = (len >= 2 && len <= 6) ? code.slice(start, i) : "";
        tokKind = TOK_IDENT; tokStart = start; tokEnd = i; tokCode = 0; tokVal = val;
        prevKind = TOK_IDENT; prevCode = 0; prevVal = val;
        return true;
      }
      if (cc >= 48 && cc <= 57) {
        i++;
        while (i < n && (isIdentPart(code.charCodeAt(i)) || code.charCodeAt(i) === 46)) i++;
        tokKind = TOK_OTHER; tokCode = 0; tokVal = "";
        prevKind = TOK_OTHER; prevCode = 0; prevVal = "";
        return true;
      }
      if ((cc === 43 /* + */ && code.charCodeAt(i + 1) === 43) || (cc === 45 /* - */ && code.charCodeAt(i + 1) === 45)) {
        tokKind = TOK_PUNCT; tokCode = -1; tokVal = "";
        prevKind = TOK_PUNCT; prevCode = -1; prevVal = "";
        i += 2;
        return true;
      }
      tokKind = TOK_PUNCT; tokCode = cc; tokVal = "";
      prevKind = TOK_PUNCT; prevCode = cc; prevVal = "";
      i++;
      return true;
    }
    tokKind = TOK_EOF; tokCode = 0; tokVal = "";
    return false;
  };

  const pushCurrentStr = () => {
    specs.push({
      kind: "str",
      start: tokStart,
      end: tokEnd,
      quote: tokQuote,
      value: code.slice(tokStart + 1, tokEnd - 1),
    });
  };

  let prevWasDot = false;
  while (nextToken()) {
    const wasDot = prevWasDot;
    prevWasDot = (tokKind === TOK_PUNCT && tokCode === 46 /* . */);
    if (tokKind !== TOK_IDENT || wasDot) continue;

    if (tokVal === "import") {
      const savedI = i, savedPrevKind = prevKind, savedPrevCode = prevCode, savedPrevVal = prevVal;
      if (!nextToken()) break;
      if (tokKind === TOK_STR) {
        pushCurrentStr();
        prevWasDot = false;
        continue;
      }
      if (tokKind === TOK_PUNCT && tokCode === 40 /* ( */) {
        if (nextToken() && tokKind === TOK_STR) {
          const argStart = tokStart, argEnd = tokEnd, argQuote = tokQuote;
          if (nextToken() && tokKind === TOK_PUNCT && (tokCode === 41 /* ) */ || tokCode === 44 /* , */)) {
            specs.push({
              kind: "str",
              start: argStart,
              end: argEnd,
              quote: argQuote,
              value: code.slice(argStart + 1, argEnd - 1),
            });
            prevWasDot = false;
            continue;
          }
        }
        i = savedI; prevKind = savedPrevKind; prevCode = savedPrevCode; prevVal = savedPrevVal;
        continue;
      }
      if (tokKind === TOK_PUNCT && tokCode === 46 /* . */) {
        prevWasDot = true; // import.meta
        continue;
      }
      // import ... from "spec"
      let braceDepth = 0;
      let matched = false;
      for (;;) {
        if (tokKind === TOK_PUNCT && tokCode === 123 /* { */) braceDepth++;
        else if (tokKind === TOK_PUNCT && tokCode === 125 /* } */) braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && tokKind === TOK_PUNCT && tokCode === 59 /* ; */) break;
        else if (braceDepth === 0 && tokKind === TOK_IDENT && tokVal === "from") {
          if (nextToken() && tokKind === TOK_STR) {
            pushCurrentStr();
            matched = true;
          }
          break;
        }
        if (!nextToken()) break;
      }
      if (matched) {
        prevWasDot = false;
      } else {
        i = savedI; prevKind = savedPrevKind; prevCode = savedPrevCode; prevVal = savedPrevVal;
      }
    } else if (tokVal === "export") {
      const savedI = i, savedPrevKind = prevKind, savedPrevCode = prevCode, savedPrevVal = prevVal;
      if (!nextToken()) break;
      if (tokKind === TOK_PUNCT && tokCode === 42 /* * */) {
        let matched = false;
        if (nextToken()) {
          let hasTok = true;
          if (tokKind === TOK_IDENT && tokVal === "as") {
            hasTok = nextToken() && nextToken();
          }
          if (hasTok && tokKind === TOK_IDENT && tokVal === "from") {
            if (nextToken() && tokKind === TOK_STR) {
              pushCurrentStr();
              matched = true;
            }
          }
        }
        if (matched) {
          prevWasDot = false;
        } else {
          i = savedI; prevKind = savedPrevKind; prevCode = savedPrevCode; prevVal = savedPrevVal;
        }
      } else if (tokKind === TOK_PUNCT && tokCode === 123 /* { */) {
        let depth = 1;
        let matched = false;
        while (depth > 0 && nextToken()) {
          if (tokKind === TOK_PUNCT && tokCode === 123 /* { */) depth++;
          else if (tokKind === TOK_PUNCT && tokCode === 125 /* } */) depth--;
        }
        if (depth === 0 && nextToken() && tokKind === TOK_IDENT && tokVal === "from") {
          if (nextToken() && tokKind === TOK_STR) {
            pushCurrentStr();
            matched = true;
          }
        }
        if (matched) {
          prevWasDot = false;
        } else {
          i = savedI; prevKind = savedPrevKind; prevCode = savedPrevCode; prevVal = savedPrevVal;
        }
      } else {
        i = savedI; prevKind = savedPrevKind; prevCode = savedPrevCode; prevVal = savedPrevVal;
      }
    }
  }
  return specs;
}

function splitSpec(spec) {
  let hashIdx = spec.indexOf("#");
  const hash = hashIdx >= 0 ? spec.slice(hashIdx) : "";
  const noHash = hashIdx >= 0 ? spec.slice(0, hashIdx) : spec;
  let qIdx = noHash.indexOf("?");
  const base = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
  return { base, hash };
}

function resolveImportUrl(moduleUrl, spec) {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
  const { base } = splitSpec(spec);
  return posix.normalize(posix.join(posix.dirname(moduleUrl), base));
}

export function parseModuleMeta(code, moduleUrl) {
  const m = ONLY_VIEWS_RE.exec(code);
  const onlyViews = m ? m[1] === "true" : false;
  const imports = new Set();
  const bareImports = new Set();
  const specs = [];
  for (const tok of scanImports(code)) {
    const { base, hash } = splitSpec(tok.value);
    if (isBareSpecifier(tok.value)) {
      bareImports.add(base);
      specs.push({ start: tok.start, end: tok.end, quote: tok.quote, base, hash, target: null, bare: base });
      continue;
    }
    const target = resolveImportUrl(moduleUrl, tok.value);
    if (target && target.startsWith("/modules/")) imports.add(target);
    if (target && !target.startsWith("/runtime/")) {
      specs.push({ start: tok.start, end: tok.end, quote: tok.quote, base, hash, target, bare: null });
    }
  }
  return { onlyViews, imports, bareImports, code, specs };
}

function rewriteFromSpecs(code, specs, versions, depMap) {
  if (specs.length === 0) return code;
  let out = "";
  let pos = 0;
  let changed = false;
  for (const s of specs) {
    if (s.bare) {
      const mapped = depMap?.get(s.bare);
      if (!mapped) continue;
      out += code.slice(pos, s.start) + s.quote + mapped + s.hash + s.quote;
      pos = s.end;
      changed = true;
      continue;
    }
    const v = versions.get(s.target) || 0;
    if (v <= 0) continue;
    out += code.slice(pos, s.start) + s.quote + s.base + "?v=" + v + s.hash + s.quote;
    pos = s.end;
    changed = true;
  }
  return changed ? out + code.slice(pos) : code;
}

export function rewriteImports(code, moduleUrl, versions, depMap) {
  return rewriteFromSpecs(code, parseModuleMeta(code, moduleUrl).specs, versions, depMap);
}

function toModuleUrl(relPath) {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return "/" + norm;
}

async function runPool(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function createModuleGraph() {
  const modules = new Map();   // url -> { onlyViews, imports: Set<string> }
  const importers = new Map(); // url -> Set<string>
  const versions = new Map();  // url -> number
  let entry = null;

  function setEdges(url, newImports) {
    const prev = modules.get(url);
    if (prev) {
      for (const dep of prev.imports) {
        const set = importers.get(dep);
        if (set) { set.delete(url); if (set.size === 0) importers.delete(dep); }
      }
    }
    for (const dep of newImports) {
      let set = importers.get(dep);
      if (!set) { set = new Set(); importers.set(dep, set); }
      set.add(url);
    }
  }

  function removeModule(url) {
    const prev = modules.get(url);
    if (prev) {
      for (const dep of prev.imports) {
        const set = importers.get(dep);
        if (set) { set.delete(url); if (set.size === 0) importers.delete(dep); }
      }
      modules.delete(url);
    }
    versions.delete(url);
  }

  async function applyCompile(outDir, msg, isInitial) {
    const prevEntry = entry;
    if (msg.entry !== undefined) entry = msg.entry ? toModuleUrl(msg.entry) : null;
    const writtenUrls = (msg.written || []).map(toModuleUrl);
    const removedUrls = (msg.removed || []).map(toModuleUrl);

    const browserWritten = writtenUrls.filter((u) => u.startsWith("/modules/"));
    const browserRemoved = removedUrls.filter((u) => u.startsWith("/modules/"));
    const serverWritten = writtenUrls.filter((u) => u.startsWith("/server/"));
    const serverRemoved = removedUrls.filter((u) => u.startsWith("/server/"));
    const serverChanged = serverWritten.length > 0 || serverRemoved.length > 0;

    const affectedByRemoval = new Set();
    let fullReload = false;
    for (const url of browserRemoved) {
      if (url === entry || url === "/modules/islands_start.js") fullReload = true;
      const parents = importers.get(url);
      if (parents) for (const p of parents) affectedByRemoval.add(p);
      removeModule(url);
    }

    // Optional inline module metadata from dev-compile (backwards-compatible: falls back to disk reads).
    const rawInlineMeta = (msg.writtenMeta && typeof msg.writtenMeta === "object")
      ? msg.writtenMeta
      : ((msg.meta && typeof msg.meta === "object") ? msg.meta : null);
    let inlineMeta = null;
    if (rawInlineMeta) {
      inlineMeta = new Map();
      for (const [k, v] of Object.entries(rawInlineMeta)) {
        if (v && typeof v === "object") inlineMeta.set(toModuleUrl(k), v);
      }
    }

    const jsWritten = browserWritten.filter((u) => u.endsWith(".js") || u.endsWith(".mjs"));
    const learn = async (url) => {
      try {
        const inline = inlineMeta?.get(url);
        let meta;
        if (inline && typeof inline.code === "string") {
          meta = parseModuleMeta(inline.code, url);
        } else if (inline && typeof inline.onlyViews === "boolean" && Array.isArray(inline.imports)) {
          const imports = new Set();
          for (const imp of inline.imports) {
            if (typeof imp === "string") {
              const target = imp.startsWith("/") ? imp : (imp.startsWith("./") || imp.startsWith("../") ? resolveImportUrl(url, imp) : toModuleUrl(imp));
              if (target && target.startsWith("/modules/")) imports.add(target);
            }
          }
          const bareImports = new Set(Array.isArray(inline.bareImports) ? inline.bareImports : []);
          meta = { onlyViews: inline.onlyViews, imports, bareImports, code: undefined, specs: [] };
        } else {
          const code = await readFile(join(outDir, url.slice(1)), "utf8");
          meta = parseModuleMeta(code, url);
        }
        setEdges(url, meta.imports);
        modules.set(url, meta);
        if (!versions.has(url)) versions.set(url, 0);
      } catch {
        // File might have been deleted right after compile; ignore.
      }
    };
    if (jsWritten.length > 0) await runPool(jsWritten, 32, learn);

    // The compiler names only what it wrote; what an earlier run left on the disk is found from the entry
    // on initial compile or entry change. On normal incremental edits, only walk newly unseen dependencies
    // so a 1-file edit in a 1,000-module app stays O(1) instead of O(N).
    const needFullWalk = isInitial || entry !== prevEntry;
    let reached = [];
    const seen = new Set();
    const enqueue = (u) => {
      if (!seen.has(u)) { seen.add(u); reached.push(u); }
    };
    if (needFullWalk) {
      if (entry) enqueue(entry);
      if (Array.isArray(msg.pages) && msg.pages.length > 0) enqueue("/modules/islands_start.js");
      while (reached.length > 0) {
        const missing = reached.filter((u) => !modules.has(u));
        if (missing.length > 0) await runPool(missing, 32, learn);
        const next = [];
        for (const u of reached) {
          for (const d of modules.get(u)?.imports ?? []) {
            if (!seen.has(d)) { seen.add(d); next.push(d); }
          }
        }
        reached = next;
      }
    } else {
      if (entry && !modules.has(entry)) enqueue(entry);
      if (Array.isArray(msg.pages) && msg.pages.length > 0 && !modules.has("/modules/islands_start.js")) {
        enqueue("/modules/islands_start.js");
      }
      for (const u of jsWritten) {
        for (const d of modules.get(u)?.imports ?? []) {
          if (!modules.has(d)) enqueue(d);
        }
      }
      while (reached.length > 0) {
        await runPool(reached, 32, learn);
        const next = [];
        for (const u of reached) {
          for (const d of modules.get(u)?.imports ?? []) {
            if (!modules.has(d) && !seen.has(d)) { seen.add(d); next.push(d); }
          }
        }
        reached = next;
      }
    }

    if (isInitial) return { action: "initial", serverChanged };
    if (writtenUrls.length === 0 && removedUrls.length === 0) return { action: "ok", serverChanged: false };

    const browserWrittenSet = new Set(browserWritten);
    // Non-JS browser outputs (e.g. wasm) or islands_start.js changes trigger reload.
    for (const url of browserWritten) {
      if (url === "/modules/islands_start.js" || (!url.endsWith(".js") && !url.endsWith(".mjs"))) {
        fullReload = true;
      }
    }
    // Server page/component removals or server-only module changes trigger reload;
    // server mirrors of hot-updatable browser modules (and app.server.js) do not force reload on their own.
    if (serverRemoved.length > 0) fullReload = true;
    for (const url of serverWritten) {
      if (url.startsWith("/server/runtime/")) continue;
      if (url === "/server/app.server.js" && browserWritten.length > 0) continue;
      if (url.startsWith("/server/modules/")) {
        const browserMirror = "/modules/" + url.slice("/server/modules/".length);
        const mirrorMeta = modules.get(browserMirror);
        if (!browserWrittenSet.has(browserMirror) || (msg.serverEntry && !mirrorMeta?.onlyViews)) {
          fullReload = true;
        }
      } else {
        fullReload = true;
      }
    }
    for (const url of writtenUrls) {
      if (!url.startsWith("/modules/") && !url.startsWith("/server/") && !url.startsWith("/runtime/")) {
        fullReload = true;
      }
    }

    const queue = [...jsWritten, ...affectedByRemoval];
    const visited = new Set();
    const bumped = new Set();
    const boundaries = new Set();

    for (let qi = 0; qi < queue.length; qi++) {
      const url = queue[qi];
      if (visited.has(url)) continue;
      visited.add(url);
      bumped.add(url);

      const meta = modules.get(url);
      if (meta && meta.onlyViews) {
        boundaries.add(url);
        continue;
      }
      if (url === entry || url === "/modules/islands_start.js") {
        fullReload = true;
        continue;
      }
      const parents = importers.get(url);
      if (parents && parents.size > 0) {
        for (const p of parents) {
          if (!visited.has(p)) queue.push(p);
        }
      } else if (url.startsWith("/modules/pages/")) {
        fullReload = true;
      }
    }

    for (const url of bumped) {
      versions.set(url, (versions.get(url) || 0) + 1);
    }

    if (fullReload || boundaries.size === 0) {
      return { action: "reload", serverChanged };
    }

    const updateModules = [...boundaries].map((u) => `${u}?v=${versions.get(u)}`);
    return { action: "update", modules: updateModules, serverChanged };
  }

  function getRewrittenEntry(url, depMap, needBuffer = true) {
    const meta = modules.get(url);
    if (!meta || meta.code === undefined) return null;
    const specs = meta.specs;
    let key = "";
    if (specs.length > 0) {
      for (let i = 0; i < specs.length; i++) {
        const s = specs[i];
        if (i > 0) key += "\0";
        key += s.bare ? (depMap?.get(s.bare) || "") : (versions.get(s.target) || 0);
      }
    }
    let cached = meta._cache;
    if (!cached || cached.key !== key) {
      const code = rewriteFromSpecs(meta.code, specs, versions, depMap);
      cached = { key, code, buf: null, etag: null };
      meta._cache = cached;
    }
    if (needBuffer && cached.buf === null) {
      cached.buf = Buffer.from(cached.code, "utf8");
      cached.etag = makeEtag(cached.buf);
    }
    return cached;
  }

  function getRewritten(url, depMap) {
    const cached = getRewrittenEntry(url, depMap, false);
    return cached ? cached.code : null;
  }

  function getBareImports() {
    const out = new Set();
    for (const meta of modules.values()) {
      if (meta.bareImports) {
        for (const spec of meta.bareImports) out.add(spec);
      }
    }
    return out;
  }

  return {
    modules,
    importers,
    versions,
    get entry() { return entry; },
    set entry(v) { entry = v; },
    applyCompile,
    getRewritten,
    getRewrittenEntry,
    getBareImports,
  };
}

function makeEtag(buf) {
  return `"${createHash("sha256").update(buf).digest("hex").slice(0, 16)}"`;
}

const OVERLAY_CSS_BUF = Buffer.from(OVERLAY_CSS, "utf8");
const OVERLAY_CSS_ETAG = makeEtag(OVERLAY_CSS_BUF);

function sendWithEtag(req, res, status, contentType, body, precomputedEtag = null) {
  const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const etag = precomputedEtag || makeEtag(buf);
  const headers = {
    "content-type": contentType,
    "cache-control": "no-cache",
    etag,
  };
  if (status === 200 && req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  headers["content-length"] = buf.length;
  res.writeHead(status, headers);
  if (req.method === "HEAD") res.end();
  else res.end(buf);
}

function sendError(req, res, status, message) {
  sendWithEtag(req, res, status, "text/plain; charset=utf-8", message);
}

function decodeSafePath(rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return { status: 400, error: "bad request" };
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return { status: 403, error: "forbidden" };
  }
  const parts = decoded.split("/");
  for (const part of parts) {
    if (part === "..") return { status: 403, error: "forbidden" };
  }
  return { pathname: decoded };
}

async function resolveSafeFile(baseDir, relPath) {
  let realBase;
  try {
    realBase = await realpath(baseDir);
  } catch {
    return { status: 404 };
  }
  const candidate = resolve(realBase, relPath);
  if (candidate !== realBase && !candidate.startsWith(realBase + sep)) {
    return { status: 403 };
  }
  let realTarget;
  try {
    realTarget = await realpath(candidate);
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return { status: 404 };
    return { status: 403 };
  }
  if (realTarget !== realBase && !realTarget.startsWith(realBase + sep)) {
    return { status: 403 };
  }
  try {
    const st = await stat(realTarget);
    if (!st.isFile()) return { status: 404 };
    return { status: 200, path: realTarget, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino };
  } catch {
    return { status: 404 };
  }
}

// Starts what the entry exports.
const START = `import { browserServices, hydrate, renderTo } from "/runtime/index.js";
if ($entry.App) {
  if (document.getElementById("app-state")) hydrate($entry.App, browserServices());
  else renderTo(document.getElementById("app"), $entry.App, browserServices(), $entry.App.takesUrl ? { url: location.pathname + location.search } : undefined);
} else if ($entry.main) {
  $entry.main(browserServices());
}
`;

function buildAppHtml(entryUrl, build) {
  const stem = entryUrl ? posix.basename(entryUrl, posix.extname(entryUrl)) : "app";
  const boot = entryUrl
    ? `<script type="module">
import * as $entry from ${JSON.stringify(entryUrl)};
${START}</script>\n`
    : "";
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${stem}</title>
<div id="app"></div>
${clientTag(build)}
${boot}`;
}

function buildVirtualEntryShim(entryUrl, versions, build) {
  const v = versions.get(entryUrl) || 0;
  const spec = v > 0 ? `${entryUrl}?v=${v}` : entryUrl;
  return `import "/@bls/client.js?build=${build}";
import * as $entry from ${JSON.stringify(spec)};
${START}`;
}

function isIgnoredRelPath(rel, outRelPrefix) {
  if (!rel) return true;
  if (outRelPrefix && (rel === outRelPrefix || rel.startsWith(outRelPrefix + "/"))) return true;
  for (const part of rel.split("/")) {
    if (IGNORED_DIRS.has(part)) return true;
  }
  return false;
}

function isTempFilename(rel) {
  const base = posix.basename(rel);
  return base === "4913" || base.startsWith(".#") || base.startsWith(".~") ||
    base.endsWith("~") || base.endsWith(".swp") || base.endsWith(".swo") ||
    base.endsWith(".swx") || base.endsWith(".swn") || base.endsWith(".swm") ||
    base.endsWith(".tmp") || base.includes(".tmp.") || base.endsWith(".part") ||
    base.endsWith(".crdownload") || base.endsWith("___jb_tmp___") ||
    base.endsWith("___jb_old___") || base.endsWith("___jb_bak___");
}

function hashBytes(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function listenWithPortFallback(server, host, port, strictPort) {
  const maxTries = strictPort || port === 0 ? 1 : 100;
  for (let attempt = 0; attempt < maxTries; attempt++) {
    const tryPort = port === 0 ? 0 : port + attempt;
    try {
      await new Promise((res, rej) => {
        const onErr = (e) => { server.off("listening", onOk); rej(e); };
        const onOk = () => { server.off("error", onErr); res(); };
        server.once("error", onErr);
        server.once("listening", onOk);
        server.listen(tryPort, host);
      });
      return server.address().port;
    } catch (e) {
      if (e?.code === "EADDRINUSE") {
        if (!strictPort && port !== 0 && attempt + 1 < maxTries) continue;
        const err = new Error(`port ${tryPort} is already in use`);
        err.code = "EADDRINUSE";
        throw err;
      }
      throw e;
    }
  }
  throw new Error(`no free port found starting at ${port}`);
}

export async function startDevServer(options = {}) {
  const rootDir = resolve(options.rootDir || process.cwd());
  const realRoot = await realpath(rootDir);
  const rootBase = posix.basename(realRoot.split(sep).join("/"));
  const outDir = resolve(realRoot, options.outDir ? relative(rootDir, resolve(rootDir, options.outDir)) : ".bls/dev/out");
  const outRel = relative(realRoot, outDir).split(sep).join("/");
  const outRelPrefix = outRel && !outRel.startsWith("..") ? outRel : null;
  const host = options.host || "127.0.0.1";
  const hasExplicitPort = options.port !== undefined && options.port !== null;
  const requestedPort = hasExplicitPort ? Number(options.port) : 5173;
  const strictPort = options.strictPort !== undefined ? Boolean(options.strictPort) : hasExplicitPort;
  const debounceMs = options.debounceMs ?? 0;
  const emptyGraceMs = options.emptyGraceMs ?? 250;
  const missingGraceMs = options.missingGraceMs ?? 25;
  const keepaliveMs = options.keepaliveMs ?? 15000;
  const restartDelayMs = options.restartDelayMs ?? 50;
  const compilerCmd = options.compilerCmd || process.env.BLS_BIN || "bls";
  const compilerArgs = options.compilerArgs || (options.entry ? ["dev-compile", options.entry] : ["dev-compile"]);
  const serverRuntimeCmd = options.serverRuntimeCmd || process.execPath;
  const stdoutStream = options.stdout || process.stdout;
  const stderrStream = options.stderr || process.stderr;
  const readSourceFile = options.readFile || readFile;

  const graph = createModuleGraph();
  const depBundler = createDepBundler({ rootDir: realRoot, outDir, bunCmd: options.bunCmd });
  const wsClients = new Set();
  const proxiedUpgradeSockets = new Set();
  // Counts up from the time of the start, so that a page from before a restart sees another number.
  let build = Date.now();
  let lastErrors = null;
  let closing = false;
  let lastServerEntry = "";
  let publicDir = "public";
  let currentCssEntries = [];
  const watchedCssDeps = new Set();
  const bunCmd = options.bunCmd || "bun";
  let lastDotenvDigest = null;
  let lastCssDepsDigest = null;
  const lastCssBuildKey = new Map(); // outRel -> { key: string, outHash: string }

  // Compiler child & compile queue state
  let child = null;
  let childGeneration = 0;
  let nextReqId = 1;
  let inflight = null; // { id, resolve, reject }
  let compiling = false;
  let hasCompletedInitial = false;
  let needsFullCompile = false;
  let consecutiveCrashes = 0;
  let restartTimer = null;
  let debounceTimer = null;
  let debounceQueued = false;
  let settleTimer = null;
  let lateTimer = null;
  let publicReloadTimer = null;
  let staticReloadTimer = null;
  let depsReloadTimer = null;
  let envReloadTimer = null;
  let cssRebuildTimer = null;
  let depsSyncing = false;
  let depsResyncPending = false;
  const pendingChanged = new Set();
  let pendingFull = false;
  const watchedSources = new Set();
  const fileDigests = new Map(); // relPath -> { size, hash }
  const deferredEmpty = new Map(); // relPath -> deadlineMs
  const deferredMissing = new Map(); // relPath -> deadlineMs
  let currentPages = [];
  let devPages = null;

  function ensureDevPages() {
    if (!devPages) {
      devPages = createDevPages({
        serverDir: join(outDir, "server"),
        cwd: realRoot,
        pages: currentPages,
        clientScript: null,
        islandScript: "/islands/start.js",
      });
    }
    return devPages;
  }

  // Watcher state
  const watchers = new Map(); // dirPath -> { watcher, ino, dev }
  const watchedDirInos = new Map(); // dirPath -> { ino, dev } when recursiveWatch is active
  let recursiveWatch = false;
  const fastWatcher = createDarwinFileWatcher({
    realRoot,
    onEvents(files) {
      if (closing) return;
      for (const rel of files) handleFsEvent("", rel, "change", true);
    },
  });

  // What the terminal says after a save: how long it took, or what is wrong.
  let sentAt = 0;
  function report({ type, errors }) {
    if (!options.log) return;
    if (type !== "error") { options.log(`${type === "update" ? "updated" : type === "reload" ? "reloaded" : "no mistakes"} in ${Date.now() - sentAt} ms`); return; }
    for (const e of errors) {
      const at = e.file ? e.file + (e.line ? `:${e.line}:${e.column}` : "") + ": " : "";
      options.log(`${at}${e.code} ${e.message}${e.frame ? "\n" + e.frame : ""}`);
    }
  }

  function broadcast(payload) {
    report(payload);
    const frame = wsFrame(0x1, JSON.stringify(payload));
    for (const socket of wsClients) {
      try { socket.write(frame); } catch { wsClients.delete(socket); }
    }
  }

  const serverCrashFile = () => (lastServerEntry === "server/server.js" ? "" : "main.bls");

  const appServer = createAppServerManager({
    cwd: realRoot,
    runtimeCmd: serverRuntimeCmd,
    readyTimeoutMs: options.appServerReadyTimeoutMs,
    stopGraceMs: options.appServerStopGraceMs,
    stdout: stdoutStream,
    stderr: stderrStream,
    onCrash(errObj) {
      if (closing) return;
      build++;
      lastErrors = [{ file: serverCrashFile(), line: 0, column: 0, ...errObj }];
      broadcast({ type: "error", build, errors: lastErrors });
    },
  });

  function spawnCompiler() {
    if (closing || child) return;
    const gen = ++childGeneration;
    const recentStderr = [];
    let stdoutBuf = "";

    const proc = spawn(compilerCmd, compilerArgs, {
      cwd: realRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = proc;
    proc.stdin.on("error", () => {});

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      if (gen !== childGeneration) return;
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          stderrStream.write(`[dev_server] invalid compiler JSON: ${line}\n`);
          continue;
        }
        if (inflight && msg.id === inflight.id) {
          const cur = inflight;
          inflight = null;
          cur.resolve(msg);
        }
      }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      stderrStream.write(chunk);
      for (const l of chunk.split("\n")) {
        if (l) {
          recentStderr.push(l);
          if (recentStderr.length > 20) recentStderr.shift();
        }
      }
    });

    const onDead = (reason) => {
      if (gen !== childGeneration) return;
      child = null;
      if (closing) {
        if (inflight) {
          const cur = inflight;
          inflight = null;
          cur.reject(new Error("server closing"));
        }
        return;
      }
      const errObj = {
        file: "",
        line: 0,
        column: 0,
        code: "E_COMPILER_EXIT",
        message: `compiler exited (${reason})`,
        frame: recentStderr.join("\n"),
      };
      if (inflight) {
        const cur = inflight;
        inflight = null;
        cur.reject(Object.assign(new Error(errObj.message), { compilerError: errObj }));
      } else {
        build++;
        lastErrors = [errObj];
        broadcast({ type: "error", build, errors: lastErrors });
      }
      needsFullCompile = true;
      consecutiveCrashes++;
      if (consecutiveCrashes >= 5) return;
      const delay = Math.min(2000, restartDelayMs * Math.pow(2, Math.min(6, consecutiveCrashes - 1)));
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (closing) return;
        spawnCompiler();
        // The request that was lost is sent again, unless the compiler dies from it every time.
        if (!compiling && (consecutiveCrashes < 3 || pendingFull || pendingChanged.size > 0)) {
          if (needsFullCompile) pendingFull = true;
          runCompileLoop();
        }
      }, delay);
      restartTimer.unref?.();
    };

    proc.on("error", (err) => onDead(err.message));
    proc.on("exit", (code, signal) => onDead(signal ? `signal ${signal}` : `code ${code}`));
  }

  function sendCompileRequest(changed) {
    return new Promise((resolveReq, rejectReq) => {
      if (closing) { rejectReq(new Error("server closing")); return; }
      if (!child || !child.stdin || child.stdin.destroyed) {
        spawnCompiler();
      }
      if (!child || !child.stdin || child.stdin.destroyed) {
        rejectReq(new Error("compiler process unavailable"));
        return;
      }
      const id = nextReqId++;
      inflight = { id, resolve: resolveReq, reject: rejectReq };
      try {
        child.stdin.write(JSON.stringify({ id, changed }) + "\n");
      } catch (e) {
        inflight = null;
        rejectReq(e);
      }
    });
  }

  function syncFastWatcher() {
    if (!fastWatcher) return null;
    if (watchedCssDeps.size === 0 && !lastServerEntry) {
      return fastWatcher.sync(watchedSources);
    }
    const all = new Set(watchedSources);
    for (const rel of watchedCssDeps) all.add(rel);
    if (lastServerEntry) {
      all.add(".env");
      all.add(".env.local");
    }
    return fastWatcher.sync(all);
  }

  function updateWatchedSources(sources) {
    if (!Array.isArray(sources)) return { changed: false, fastSync: null };
    const next = new Set();
    for (const s of sources) {
      if (typeof s === "string" && s.length > 0) {
        next.add(s.replace(/\\/g, "/").replace(/^\.\//, ""));
      }
    }
    let changed = next.size !== watchedSources.size;
    if (!changed) {
      for (const s of next) {
        if (!watchedSources.has(s)) { changed = true; break; }
      }
    }
    watchedSources.clear();
    for (const s of next) watchedSources.add(s);
    for (const k of [...fileDigests.keys()]) {
      if (!watchedSources.has(k)) fileDigests.delete(k);
    }
    const fastSync = syncFastWatcher();
    return { changed, fastSync };
  }

  // With `since`, a file saved after that time gets a digest without a hash and is compiled again: the compiler may have read it before the save.
  async function syncFileDigests(refreshAll = false, since = Infinity) {
    const targets = [];
    for (const rel of watchedSources) {
      if (refreshAll || !fileDigests.has(rel)) targets.push(rel);
    }
    if (targets.length === 0) return;
    await runPool(targets, 32, async (rel) => {
      try {
        const path = join(realRoot, rel);
        let st = await stat(path);
        let buf = await readSourceFile(path);
        if (st.size !== buf.length) {
          st = await stat(path);
          buf = await readSourceFile(path);
        }
        const { ctimeMs } = st;
        // The clock of the file system can be some milliseconds behind.
        const late = ctimeMs >= since - 20;
        fileDigests.set(rel, { size: buf.length, hash: late ? null : hashBytes(buf), ctimeMs });
        if (late && !isIgnoredRelPath(rel, outRelPrefix)) pendingChanged.add(rel);
      } catch {
        fileDigests.delete(rel);
      }
    });
  }

  // A file saved between its digest and the end of the compile may have been read by the compiler in another state than
  // the digest names, so its hash goes and the file is compiled again. There may be no event for it: on Linux, Bun
  // drops an event that comes about 1 ms after another one of the same file.
  // With `readByCompiler`, the compile that the digests belong to was over before the save, so they are still right.
  async function queueFilesSavedSince(files, readByCompiler = false) {
    await runPool(files, 32, async (rel) => {
      const known = fileDigests.get(rel);
      if (!known || isIgnoredRelPath(rel, outRelPrefix)) return;
      const now = await stat(join(realRoot, rel)).catch(() => null);
      if (now?.ctimeMs === known.ctimeMs) return;
      // The size stays, so that a file that is empty in the middle of a save is still waited for.
      if (now && !readByCompiler) fileDigests.set(rel, { ...known, hash: null });
      pendingChanged.add(rel);
    });
  }

  // The same dropped event can also belong to a save that comes just after the compile, so its files are looked at once
  // more when such an event would long have come.
  function scheduleLateCheck(files) {
    if (closing) return;
    if (lateTimer) clearTimeout(lateTimer.id);
    const all = new Set([...(lateTimer?.files ?? []), ...files]);
    const id = setTimeout(async () => {
      lateTimer = null;
      await queueFilesSavedSince([...all], true);
      if (!closing && pendingChanged.size > 0) runCompileLoop();
    }, 30);
    id.unref?.();
    lateTimer = { id, files: all };
  }

  function scheduleSettleRecheck(delayMs) {
    if (closing || settleTimer) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (closing) return;
      for (const rel of deferredEmpty.keys()) pendingChanged.add(rel);
      for (const rel of deferredMissing.keys()) pendingChanged.add(rel);
      if (pendingChanged.size > 0 && !compiling) runCompileLoop();
    }, Math.max(5, delayMs));
    settleTimer.unref?.();
  }

  async function resolvePendingChanges(candidates) {
    // Bulk bursts (e.g. git checkout / stash changing hundreds of files) can overflow OS watcher queues
    // and silently drop individual file events; escalate to a full incremental scan so nothing is missed.
    if (candidates.length >= 32) {
      deferredEmpty.clear();
      deferredMissing.clear();
      return { mode: "full" };
    }
    const lowerWatched = new Map();
    for (const s of watchedSources) lowerWatched.set(s.toLowerCase(), s);
    const seenLower = new Map();
    for (const rel of candidates) {
      const low = rel.toLowerCase();
      if ((seenLower.has(low) && seenLower.get(low) !== rel) ||
          (!watchedSources.has(rel) && lowerWatched.has(low) && lowerWatched.get(low) !== rel)) {
        deferredEmpty.clear();
        deferredMissing.clear();
        return { mode: "full" };
      }
      seenLower.set(low, rel);
    }

    const now = Date.now();
    const effective = [];
    let nextRecheck = Infinity;

    await runPool(candidates, 32, async (rel) => {
      try {
        const path = join(realRoot, rel);
        let st = await stat(path);
        let buf = await readSourceFile(path);
        if (st.size !== buf.length) {
          st = await stat(path);
          buf = await readSourceFile(path);
        }
        const { ctimeMs } = st;
        deferredMissing.delete(rel);
        const prev = fileDigests.get(rel);
        if (buf.length === 0 && prev && prev.size > 0 && emptyGraceMs > 0) {
          let deadline = deferredEmpty.get(rel);
          if (deadline === undefined) {
            deadline = now + emptyGraceMs;
            deferredEmpty.set(rel, deadline);
          }
          if (now < deadline) {
            nextRecheck = Math.min(nextRecheck, Math.min(30, deadline - now));
            return;
          }
        }
        deferredEmpty.delete(rel);
        const hash = hashBytes(buf);
        if (prev && prev.size === buf.length && prev.hash === hash) return;
        fileDigests.set(rel, { size: buf.length, hash, ctimeMs });
        effective.push(rel);
      } catch (e) {
        const code = e?.code;
        if (code === "ENOENT" || code === "ENOTDIR" || code === "EBUSY" || code === "EPERM" || code === "EACCES") {
          const isMissing = code === "ENOENT" || code === "ENOTDIR";
          const wasKnown = watchedSources.has(rel) || fileDigests.has(rel);
          if (isMissing && !wasKnown) {
            deferredEmpty.delete(rel);
            deferredMissing.delete(rel);
            return;
          }
          if (missingGraceMs > 0) {
            let deadline = deferredMissing.get(rel);
            if (deadline === undefined) {
              deadline = now + missingGraceMs;
              deferredMissing.set(rel, deadline);
            }
            if (now < deadline) {
              nextRecheck = Math.min(nextRecheck, isMissing ? deadline - now : Math.min(10, deadline - now));
              return;
            }
          }
          deferredMissing.delete(rel);
          deferredEmpty.delete(rel);
          if (isMissing) fileDigests.delete(rel);
          effective.push(rel);
        } else {
          effective.push(rel);
        }
      }
    });

    if (nextRecheck < Infinity) scheduleSettleRecheck(nextRecheck);
    if (effective.length === 0) return { mode: "skip" };
    return { mode: "changed", changed: effective };
  }

  async function runCompileLoop() {
    if (compiling || closing) return;
    compiling = true;
    try {
      while (!closing && (pendingFull || pendingChanged.size > 0 || !hasCompletedInitial)) {
        const isInitial = !hasCompletedInitial;
        let useFull = isInitial || pendingFull || needsFullCompile;
        const rawCandidates = useFull ? [] : [...pendingChanged];
        pendingFull = false;
        pendingChanged.clear();
        needsFullCompile = false;

        let changed = [];
        if (!useFull) {
          const resolved = await resolvePendingChanges(rawCandidates);
          if (closing) break;
          if (resolved.mode === "skip") continue;
          if (resolved.mode === "full") {
            useFull = true;
            changed = [];
          } else {
            changed = resolved.changed;
          }
        } else {
          deferredEmpty.clear();
          deferredMissing.clear();
          if (!isInitial) {
            // Snapshot digests BEFORE sending a full compile so edits arriving during compile
            // can never be overwritten as "already compiled".
            await syncFileDigests(true);
            if (closing) break;
          }
        }

        let msg;
        sentAt = Date.now();
        try {
          msg = await sendCompileRequest(changed);
        } catch (err) {
          if (closing) break;
          hasCompletedInitial = true;
          build++;
          const errObj = err.compilerError || {
            file: "", line: 0, column: 0, code: "E_COMPILER_EXIT",
            message: err.message || "compiler failed", frame: "",
          };
          lastErrors = [errObj];
          broadcast({ type: "error", build, errors: lastErrors });
          // Wait for restartTimer to respawn compiler before retrying any subsequent changes.
          break;
        }

        if (closing) break;
        consecutiveCrashes = 0;
        const { changed: sourcesChanged } = updateWatchedSources(msg.sources);
        let needWatcherSync = isInitial || useFull || sourcesChanged;
        const syncWatchers = async () => {
          if (!needWatcherSync) return;
          await syncWatchedDirWatchers();
        };
        const digestTargets = useFull ? [...fileDigests.keys()] : changed;
        const finishDigests = async () => {
          if (!isInitial) await queueFilesSavedSince(digestTargets);
          await syncFileDigests(isInitial, sentAt);
          scheduleLateCheck(digestTargets);
        };

        if (msg.ok) {
          const hadError = lastErrors !== null;
          lastErrors = null;
          const res = await graph.applyCompile(outDir, msg, isInitial);
          const bareSpecs = graph.getBareImports();
          if (bareSpecs.size > 0 || depBundler.hash || depBundler.lastError) {
            const depRes = await depBundler.sync(bareSpecs, false);
            if (closing) break;
            if (!depRes.ok) {
              await syncWatchers();
              await finishDigests();
              hasCompletedInitial = true;
              build++;
              lastErrors = [depRes.error];
              broadcast({ type: "error", build, errors: lastErrors });
              continue;
            }
            if (depRes.changed && !isInitial) {
              res.action = "reload";
            }
          }
          const nextPages = Array.isArray(msg.pages) ? msg.pages : currentPages;
          const pagesListChanged = nextPages.length !== currentPages.length || nextPages.some((p, i) => p !== currentPages[i]);
          currentPages = nextPages;
          if (typeof msg.publicDir === "string") {
            const nextPub = normalizePublicDir(msg.publicDir);
            if (nextPub !== publicDir) {
              publicDir = nextPub;
              needWatcherSync = true;
            }
          }
          if (Array.isArray(msg.css)) {
            const prevCssDeps = new Set(watchedCssDeps);
            await syncDevCssBundles(msg.css);
            lastCssDepsDigest = await readCssDepsDigest();
            if (!sameStringSet(prevCssDeps, watchedCssDeps)) {
              needWatcherSync = true;
              syncFastWatcher();
            }
          } else if (currentCssEntries.length > 0) {
            currentCssEntries = [];
            watchedCssDeps.clear();
            lastCssBuildKey.clear();
            lastCssDepsDigest = null;
            syncFastWatcher();
          }
          if (currentPages.length > 0) {
            if (devPages && (pagesListChanged || res.serverChanged)) {
              await devPages.reload(currentPages);
            }
          } else if (devPages) {
            await devPages.close();
            devPages = null;
          }

          const tellBrowsers = () => {
            hasCompletedInitial = true;
            if (isInitial) {
              build++;
              if (wsClients.size > 0) broadcast({ type: "reload", build });
            } else if (res.action === "update") {
              build++;
              broadcast({ type: "update", build, modules: res.modules });
            } else if (res.action === "reload" || pagesListChanged) {
              build++;
              broadcast({ type: "reload", build });
            } else if (hadError) {
              build++;
              broadcast({ type: "ok", build });
            }
          };
          const nextServerEntry = typeof msg.serverEntry === "string" ? msg.serverEntry : "";
          if (!nextServerEntry) {
            if (lastServerEntry) {
              lastServerEntry = "";
              await appServer.stop();
            }
            if (needWatcherSync) await syncWatchers();
            await finishDigests();
            tellBrowsers();
          } else {
            const hadServerEntry = Boolean(lastServerEntry);
            lastServerEntry = nextServerEntry;
            if (!hadServerEntry) syncFastWatcher();
            if (isInitial) lastDotenvDigest = await readDotenvDigest();
            const serverChanged = msg.serverChanged !== undefined ? Boolean(msg.serverChanged) : res.serverChanged;
            const needsRestart = isInitial || serverChanged || appServer.state === "crashed" || appServer.state === "idle";
            if (needsRestart) {
              const scriptPath = join(outDir, nextServerEntry);
              if (!isInitial && res.action === "update" && appServer.state === "ready") {
                // View-only edit: hot-refresh browser now and restart app server in the background for fresh SSR.
                if (needWatcherSync) await syncWatchers();
                await finishDigests();
                hasCompletedInitial = true;
                build++;
                broadcast({ type: "update", build, modules: res.modules });
                appServer.restart(scriptPath).then((st) => {
                  if (st.status === "crashed" && !closing && appServer.state === "crashed") {
                    build++;
                    lastErrors = [{ file: serverCrashFile(), line: 0, column: 0, ...st.error }];
                    broadcast({ type: "error", build, errors: lastErrors });
                  }
                });
              } else {
                await syncWatchers();
                await finishDigests();
                const st = await appServer.restart(scriptPath);
                if (closing) break;
                hasCompletedInitial = true;
                if (st.status === "crashed") {
                  build++;
                  lastErrors = [{ file: serverCrashFile(), line: 0, column: 0, ...st.error }];
                  broadcast({ type: "error", build, errors: lastErrors });
                } else if (st.status === "ready") {
                  build++;
                  if (isInitial) {
                    if (wsClients.size > 0) broadcast({ type: "reload", build });
                  } else if (hadError && !serverChanged && res.action === "ok") {
                    broadcast({ type: "ok", build });
                  } else {
                    broadcast({ type: "reload", build });
                  }
                }
              }
            } else {
              if (needWatcherSync) await syncWatchers();
              await finishDigests();
              tellBrowsers();
            }
          }
        } else {
          await syncWatchers();
          await finishDigests();
          if (typeof msg.serverEntry === "string" && msg.serverEntry) {
            lastServerEntry = msg.serverEntry;
          }
          hasCompletedInitial = true;
          build++;
          lastErrors = Array.isArray(msg.errors) ? msg.errors : [];
          broadcast({ type: "error", build, errors: lastErrors });
        }
      }
    } finally {
      compiling = false;
    }
  }

  function scheduleCompile(relPath) {
    if (closing) return;
    if (relPath === null) pendingFull = true;
    else pendingChanged.add(relPath);

    if (compiling) return; // Will be joined into the next compile as soon as current one finishes.
    if (debounceMs <= 0) {
      if (!debounceQueued) {
        debounceQueued = true;
        queueMicrotask(() => {
          debounceQueued = false;
          if (!closing) runCompileLoop();
        });
      }
      return;
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runCompileLoop();
    }, debounceMs);
    debounceTimer.unref?.();
  }

  async function syncDevCssBundles(cssEntries) {
    currentCssEntries = Array.isArray(cssEntries) ? cssEntries : [];
    watchedCssDeps.clear();
    const activeOuts = new Set();
    if (currentCssEntries.length === 0) {
      lastCssBuildKey.clear();
      return false;
    }
    let bundledAny = false;
    for (const entry of currentCssEntries) {
      const src = typeof entry?.src === "string" ? entry.src : "";
      const out = typeof entry?.out === "string" ? entry.out : "";
      if (!src || !out) continue;
      activeOuts.add(out);
      const absSrc = join(realRoot, src.split("/").join(sep));
      let rawBuf;
      try {
        rawBuf = await readFile(absSrc);
      } catch {
        lastCssBuildKey.delete(out);
        continue;
      }
      const text = rawBuf.toString("utf8");
      const imports = extractLocalCssImports(text, src);
      if (imports.length === 0) {
        lastCssBuildKey.delete(out);
        continue;
      }
      const stack = [...imports];
      const visited = new Set([src]);
      const depDigests = [`${src}:${hashBytes(rawBuf)}`];
      let depth = 0;
      while (stack.length > 0 && depth < 64) {
        depth++;
        const depRel = stack.pop();
        if (visited.has(depRel)) continue;
        visited.add(depRel);
        watchedCssDeps.add(depRel);
        try {
          const depBuf = await readFile(join(realRoot, depRel.split("/").join(sep)));
          depDigests.push(`${depRel}:${hashBytes(depBuf)}`);
          for (const nested of extractLocalCssImports(depBuf.toString("utf8"), depRel)) {
            if (!visited.has(nested)) stack.push(nested);
          }
        } catch {
          depDigests.push(`${depRel}:missing`);
        }
      }
      depDigests.sort();
      const bundleKey = depDigests.join("|");
      const absOut = join(outDir, out.split("/").join(sep));
      const prev = lastCssBuildKey.get(out);
      if (prev && prev.key === bundleKey) {
        const curOutHash = await readFile(absOut).then((b) => hashBytes(b)).catch(() => null);
        if (curOutHash === prev.outHash) continue;
      }
      await mkdir(dirname(absOut), { recursive: true }).catch(() => {});
      if (await runBunCssBuild(bunCmd, absSrc, absOut)) {
        const outHash = await readFile(absOut).then((b) => hashBytes(b)).catch(() => null);
        if (outHash) lastCssBuildKey.set(out, { key: bundleKey, outHash });
        bundledAny = true;
      }
    }
    for (const key of [...lastCssBuildKey.keys()]) {
      if (!activeOuts.has(key)) lastCssBuildKey.delete(key);
    }
    return bundledAny;
  }

  async function readCssDepsDigest() {
    if (watchedCssDeps.size === 0) return "";
    const parts = [];
    for (const rel of [...watchedCssDeps].sort()) {
      try {
        const raw = await readFile(join(realRoot, rel.split("/").join(sep)));
        parts.push(`${rel}:${hashBytes(raw)}`);
      } catch {
        parts.push(`${rel}:missing`);
      }
    }
    return parts.join("|");
  }

  function scheduleCssRebuild() {
    if (closing || currentCssEntries.length === 0) return;
    if (cssRebuildTimer) clearTimeout(cssRebuildTimer);
    cssRebuildTimer = setTimeout(async () => {
      cssRebuildTimer = null;
      if (closing) return;
      const digest = await readCssDepsDigest();
      if (closing) return;
      if (digest === lastCssDepsDigest) return;
      lastCssDepsDigest = digest;
      const prevCssDeps = new Set(watchedCssDeps);
      sentAt = Date.now();
      await syncDevCssBundles(currentCssEntries);
      if (closing) return;
      if (!sameStringSet(prevCssDeps, watchedCssDeps)) {
        lastCssDepsDigest = await readCssDepsDigest();
        syncFastWatcher();
        await syncWatchedDirWatchers();
      }
      if (closing) return;
      build++;
      broadcast({ type: "reload", build });
    }, debounceMs);
    cssRebuildTimer.unref?.();
  }

  async function readDotenvDigest() {
    const parts = [];
    for (const name of [".env", ".env.local"]) {
      try {
        const raw = await readFile(join(realRoot, name));
        parts.push(`${name}:${hashBytes(raw)}`);
      } catch {
        parts.push(`${name}:missing`);
      }
    }
    return parts.join("|");
  }

  function scheduleEnvRestart() {
    if (closing || !lastServerEntry) return;
    if (envReloadTimer) clearTimeout(envReloadTimer);
    envReloadTimer = setTimeout(async () => {
      envReloadTimer = null;
      if (closing || !lastServerEntry) return;
      const digest = await readDotenvDigest();
      if (closing || !lastServerEntry) return;
      if (digest === lastDotenvDigest) return;
      lastDotenvDigest = digest;
      syncFastWatcher();
      sentAt = Date.now();
      const scriptPath = join(outDir, lastServerEntry);
      const st = await appServer.restart(scriptPath);
      if (closing) return;
      if (st.status === "crashed") {
        build++;
        lastErrors = [{ file: serverCrashFile(), line: 0, column: 0, ...st.error }];
        broadcast({ type: "error", build, errors: lastErrors });
      } else if (st.status === "ready") {
        build++;
        broadcast({ type: "reload", build });
      }
    }, debounceMs);
    envReloadTimer.unref?.();
  }

  function schedulePublicReload() {
    if (closing) return;
    if (publicReloadTimer) clearTimeout(publicReloadTimer);
    publicReloadTimer = setTimeout(() => {
      publicReloadTimer = null;
      if (closing) return;
      sentAt = Date.now();
      build++;
      broadcast({ type: "reload", build });
    }, debounceMs);
    publicReloadTimer.unref?.();
  }

  function detachDirWatcherTree(absDir) {
    const prefix = absDir + sep;
    for (const [dirPath, entry] of watchers) {
      if (dirPath === absDir || dirPath.startsWith(prefix)) {
        try { entry.watcher.close(); } catch {}
        watchers.delete(dirPath);
      }
    }
  }

  function scheduleStaticReload() {
    if (closing || currentPages.length === 0) return;
    if (staticReloadTimer) clearTimeout(staticReloadTimer);
    staticReloadTimer = setTimeout(async () => {
      staticReloadTimer = null;
      sentAt = Date.now();
      if (closing || currentPages.length === 0) return;
      if (devPages) await devPages.reload(currentPages);
      if (closing) return;
      build++;
      broadcast({ type: "reload", build });
    }, debounceMs);
    staticReloadTimer.unref?.();
  }

  async function runDepsResync() {
    if (depsSyncing || closing) {
      depsResyncPending = true;
      return;
    }
    depsSyncing = true;
    try {
      do {
        depsResyncPending = false;
        const specs = graph.getBareImports();
        if (specs.size === 0 && !depBundler.lastError) break;
        sentAt = Date.now();
        const hadDepErr = lastErrors?.some((e) => e.code === "E_DEV_DEP") ?? false;
        const depRes = await depBundler.sync(specs, true);
        if (closing) break;
        if (!depRes.ok) {
          build++;
          lastErrors = [depRes.error];
          broadcast({ type: "error", build, errors: lastErrors });
        } else if (depRes.changed) {
          if (hadDepErr) lastErrors = null;
          build++;
          broadcast({ type: "reload", build });
        } else if (hadDepErr) {
          lastErrors = null;
          build++;
          broadcast({ type: "ok", build });
        }
      } while (depsResyncPending && !closing);
    } finally {
      depsSyncing = false;
    }
  }

  function scheduleDepsReload() {
    if (closing) return;
    if (graph.getBareImports().size === 0 && !depBundler.lastError) return;
    if (depsReloadTimer) clearTimeout(depsReloadTimer);
    depsReloadTimer = setTimeout(() => {
      depsReloadTimer = null;
      if (!closing) runDepsResync();
    }, Math.max(debounceMs, 25));
    depsReloadTimer.unref?.();
  }

  async function scanDirForSources(absDir, relDir) {
    try {
      const entries = await readdir(absDir, { withFileTypes: true });
      for (const ent of entries) {
        const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (isIgnoredRelPath(childRel, outRelPrefix)) continue;
        const childAbs = join(absDir, ent.name);
        if (ent.isDirectory()) {
          if (!recursiveWatch) await attachDirWatcher(childAbs);
          await scanDirForSources(childAbs, childRel);
        } else if (watchedSources.has(childRel) || childRel.endsWith(".bls") || childRel.endsWith(".blsx")) {
          scheduleCompile(childRel);
        }
      }
    } catch {
      // Directory may have been removed concurrently.
    }
  }

  function isAncestorOfWatched(rel) {
    const prefix = rel + "/";
    for (const s of watchedSources) {
      if (s.startsWith(prefix)) return true;
    }
    return false;
  }

  async function syncWatchedDirWatchers() {
    if (closing) return;
    const needed = new Set([realRoot]);
    for (const rel of watchedSources) {
      let dir = posix.dirname(rel);
      while (dir && dir !== ".") {
        if (!isIgnoredRelPath(dir, outRelPrefix)) {
          needed.add(join(realRoot, dir.split("/").join(sep)));
        }
        dir = posix.dirname(dir);
      }
    }
    for (const rel of watchedCssDeps) {
      let dir = posix.dirname(rel);
      while (dir && dir !== ".") {
        if (!isIgnoredRelPath(dir, outRelPrefix)) {
          needed.add(join(realRoot, dir.split("/").join(sep)));
        }
        dir = posix.dirname(dir);
      }
    }
    if (publicDir) {
      needed.add(join(realRoot, publicDir.split("/").join(sep)));
    }
    if (recursiveWatch) {
      for (const dirPath of [...watchedDirInos.keys()]) {
        if (!needed.has(dirPath)) watchedDirInos.delete(dirPath);
      }
      const dirs = [...needed].filter((p) => p !== realRoot);
      await runPool(dirs, 32, async (absDir) => {
        try {
          const st = await stat(absDir);
          if (st.isDirectory()) watchedDirInos.set(absDir, { ino: st.ino, dev: st.dev });
          else watchedDirInos.delete(absDir);
        } catch {
          watchedDirInos.delete(absDir);
        }
      });
      return;
    }
    const existingEntries = [...watchers.entries()].filter(([p]) => p !== realRoot);
    await runPool(existingEntries, 32, async ([dirPath, entry]) => {
      try {
        const st = await stat(dirPath);
        if (!st.isDirectory() || st.ino !== entry.ino || st.dev !== entry.dev) {
          if (watchers.get(dirPath) === entry) {
            try { entry.watcher.close(); } catch {}
            watchers.delete(dirPath);
          }
        }
      } catch {
        if (watchers.get(dirPath) === entry) {
          try { entry.watcher.close(); } catch {}
          watchers.delete(dirPath);
        }
      }
    });
    await runPool([...needed], 32, (absDir) => attachDirWatcher(absDir));
  }

  function handleFsEvent(baseRel, filename, eventType = "", fromFastWatcher = false) {
    if (closing) return;
    if (!filename) {
      scheduleCompile(null);
      return;
    }
    const raw = String(filename).split(sep).join("/").replace(/^\.\//, "");
    const rel = baseRel ? `${baseRel}/${raw}` : raw;
    if (isIgnoredRelPath(rel, outRelPrefix)) return;

    if (rel === publicDir || rel.startsWith(publicDir + "/")) {
      schedulePublicReload();
      if (!recursiveWatch) {
        const abs = join(realRoot, rel);
        const prev = watchers.get(abs);
        stat(abs).then((st) => {
          if (!closing && st.isDirectory()) attachDirWatcher(abs);
        }).catch(() => {
          if (!closing && prev && watchers.get(abs) === prev) detachDirWatcherTree(abs);
        });
      }
      return;
    }

    if (rel === ".env" || rel === ".env.local") {
      scheduleEnvRestart();
      return;
    }

    if (watchedCssDeps.has(rel)) {
      scheduleCssRebuild();
      return;
    }

    if (watchedSources.has(rel)) {
      if (!fromFastWatcher) fastWatcher?.touch(rel);
      scheduleCompile(rel);
      return;
    }

    if (isTempFilename(rel)) return;

    if (rel.endsWith(".bls") || rel.endsWith(".blsx") || rel === "bls.toml") {
      scheduleCompile(rel);
      return;
    }

    if (DEP_MANIFEST_FILES.has(rel)) {
      scheduleDepsReload();
      return;
    }

    const abs = join(realRoot, rel);
    if (isAncestorOfWatched(rel) || rel === "routes" || rel.startsWith("routes/")) {
      const existing = !recursiveWatch ? watchers.get(abs) : watchedDirInos.get(abs);
      if (eventType === "change" || existing) {
        // On Windows (ReadDirectoryChangesW) and macOS/POSIX (FSEvents/dir mtime updates), child writes
        // or metadata touches emit an event on the ancestor directory itself (often "rename" on macOS);
        // only trigger a full compile if the directory actually vanished, changed inode, or is not a directory.
        stat(abs).then((st) => {
          if (closing) return;
          if (!st.isDirectory() || (existing && (existing.ino !== st.ino || existing.dev !== st.dev))) {
            if (!recursiveWatch) {
              if (existing && watchers.get(abs) === existing) detachDirWatcherTree(abs);
              if (st.isDirectory()) attachDirWatcher(abs);
            } else if (st.isDirectory()) {
              watchedDirInos.set(abs, { ino: st.ino, dev: st.dev });
            } else {
              watchedDirInos.delete(abs);
            }
            scheduleCompile(null);
          }
        }).catch(() => {
          if (closing) return;
          if (!recursiveWatch) {
            if (existing && watchers.get(abs) === existing) detachDirWatcherTree(abs);
          } else {
            watchedDirInos.delete(abs);
          }
          scheduleCompile(null);
        });
        return;
      }
      scheduleCompile(null);
      if (!recursiveWatch) {
        const prev = watchers.get(abs);
        stat(abs).then((st) => {
          if (!closing && st.isDirectory()) attachDirWatcher(abs);
        }).catch(() => {
          if (!closing && prev && watchers.get(abs) === prev) detachDirWatcherTree(abs);
        });
      }
      return;
    }

    // Check if a new directory was created (and watch / scan it), or macOS libuv root-dir coalesced event.
    const isHidden = posix.basename(rel).startsWith(".");
    const prevWatcher = !recursiveWatch ? watchers.get(abs) : null;
    stat(abs).then(async (st) => {
      if (closing) return;
      if (st.isDirectory()) {
        if (!recursiveWatch) await attachDirWatcher(abs);
        await scanDirForSources(abs, rel);
      }
      if (currentPages.length > 0 && hasCompletedInitial && !isHidden) scheduleStaticReload();
    }).catch(() => {
      if (closing) return;
      if (!recursiveWatch && prevWatcher && watchers.get(abs) === prevWatcher) detachDirWatcherTree(abs);
      if (baseRel === "" && rel === rootBase) {
        scheduleCompile(null);
      } else if (currentPages.length > 0 && hasCompletedInitial && !isHidden) {
        scheduleStaticReload();
      }
    });
  }

  async function attachDirWatcher(absDir) {
    if (closing) return;
    const relDir = relative(realRoot, absDir).split(sep).join("/");
    if (relDir && isIgnoredRelPath(relDir, outRelPrefix)) return;
    let st;
    try {
      st = await stat(absDir);
      if (!st.isDirectory()) return;
    } catch {
      detachDirWatcherTree(absDir);
      return;
    }
    const existing = watchers.get(absDir);
    if (existing) {
      if (existing.ino === st.ino && existing.dev === st.dev) return;
      detachDirWatcherTree(absDir);
    }
    try {
      const w = watch(absDir, { recursive: false }, (ev, fname) => handleFsEvent(relDir, fname, ev));
      w.on("error", () => {
        const cur = watchers.get(absDir);
        if (cur && cur.watcher === w) watchers.delete(absDir);
        try { w.close(); } catch {}
      });
      watchers.set(absDir, { watcher: w, ino: st.ino, dev: st.dev });
      const entries = await readdir(absDir, { withFileTypes: true });
      const subDirs = [];
      for (const ent of entries) {
        if (ent.isDirectory()) {
          const subRel = relDir ? `${relDir}/${ent.name}` : ent.name;
          if (!isIgnoredRelPath(subRel, outRelPrefix)) {
            subDirs.push(join(absDir, ent.name));
          }
        }
      }
      if (subDirs.length > 0) {
        await runPool(subDirs, 32, (sub) => attachDirWatcher(sub));
      }
    } catch {
      // Directory vanished before watching.
    }
  }

  async function startWatcher() {
    // Only use recursive: true on macOS/Windows (OS-native FSEvents/ReadDirectoryChangesW).
    // On Linux, recursive: true walks every subdirectory including node_modules (50k+ files).
    const wantRecursive = options.recursiveWatch !== undefined
      ? Boolean(options.recursiveWatch)
      : (process.platform === "darwin" || process.platform === "win32");
    if (wantRecursive) {
      try {
        const st = await stat(realRoot);
        const w = watch(realRoot, { recursive: true }, (ev, fname) => handleFsEvent("", fname, ev));
        w.on("error", () => {});
        watchers.set(realRoot, { watcher: w, ino: st.ino, dev: st.dev });
        recursiveWatch = true;
        return;
      } catch {
        // Fall back to per-directory watching.
      }
    }
    recursiveWatch = false;
    await attachDirWatcher(realRoot);
  }

  async function renderStaticPage(pathname) {
    if (currentPages.length === 0) return null;
    return await ensureDevPages().render(pathname);
  }

  function sendStaticPage(req, res, pageRes) {
    const html = injectDevClient(pageRes.html, `/@bls/client.js?build=${build}`);
    sendWithEtag(req, res, pageRes.status, MIME[".html"], html);
  }

  // In-memory cache for static /runtime/, /@bls/deps/, and /@bls/client.js assets keyed by (path, mtimeMs, ctimeMs, size, ino).
  const STATIC_CACHE_MAX = 256;
  const staticAssetCache = new Map(); // absPath -> { mtimeMs, ctimeMs, size, ino, buf, etag }
  async function readCachedAsset(found) {
    const prev = staticAssetCache.get(found.path);
    if (
      prev &&
      prev.mtimeMs === found.mtimeMs &&
      prev.ctimeMs === found.ctimeMs &&
      prev.size === found.size &&
      prev.ino === found.ino
    ) {
      return prev;
    }
    const buf = await readFile(found.path);
    const etag = makeEtag(buf);
    const entryObj = { mtimeMs: found.mtimeMs, ctimeMs: found.ctimeMs, size: found.size, ino: found.ino, buf, etag };
    if (staticAssetCache.size >= STATIC_CACHE_MAX && !staticAssetCache.has(found.path)) {
      const oldest = staticAssetCache.keys().next().value;
      if (oldest !== undefined) staticAssetCache.delete(oldest);
    }
    staticAssetCache.set(found.path, entryObj);
    return entryObj;
  }

  // Requests wait for the first compile; a page from before it would have nothing to show and load twice.
  let firstDone;
  const first = new Promise((r) => { firstDone = r; });
  const server = createServer(async (req, res) => {
    try {
      await first;
      const isReadMethod = req.method === "GET" || req.method === "HEAD";

      const rawUrl = req.url || "/";
      const qIdx = rawUrl.indexOf("?");
      const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
      const safe = decodeSafePath(rawPath);
      if (safe.error) {
        sendError(req, res, safe.status, safe.error);
        return;
      }
      const pathname = safe.pathname;

      // Dev client script
      if (pathname === "/@bls/client.js") {
        if (!isReadMethod) { sendError(req, res, 405, "method not allowed"); return; }
        const candidates = [
          options.clientFile,
          join(outDir, "runtime", "dev_client.js"),
          fileURLToPath(new URL("./dev_client.js", import.meta.url)),
        ].filter(Boolean);
        for (const p of candidates) {
          try {
            const st = await stat(p);
            if (!st.isFile()) continue;
            const asset = await readCachedAsset({ path: p, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino });
            sendWithEtag(req, res, 200, MIME[".js"], asset.buf, asset.etag);
            return;
          } catch {}
        }
        sendError(req, res, 404, "dev_client.js not found");
        return;
      }

      // Overlay stylesheet served from same origin so strict style-src 'self' CSP allows it
      if (pathname === "/@bls/overlay.css") {
        if (!isReadMethod) { sendError(req, res, 405, "method not allowed"); return; }
        sendWithEtag(req, res, 200, MIME[".css"], OVERLAY_CSS_BUF, OVERLAY_CSS_ETAG);
        return;
      }

      // Pre-bundled npm dependencies served from <outDir>/_deps/<hash>/<file>
      if (pathname.startsWith("/@bls/deps/")) {
        if (!isReadMethod) { sendError(req, res, 405, "method not allowed"); return; }
        const rel = pathname.slice("/@bls/deps/".length);
        if (!rel) { sendError(req, res, 404, "not found"); return; }
        const found = await resolveSafeFile(depBundler.depsDir, rel);
        if (found.status !== 200) {
          sendError(req, res, found.status, found.status === 403 ? "forbidden" : "not found");
          return;
        }
        const ext = extname(found.path).toLowerCase();
        const ct = MIME[ext] || "application/octet-stream";
        const asset = await readCachedAsset(found);
        const headers = {
          "content-type": ct,
          "cache-control": "public, max-age=31536000, immutable",
          etag: asset.etag,
        };
        if (req.headers["if-none-match"] === asset.etag) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        headers["content-length"] = asset.buf.length;
        res.writeHead(200, headers);
        if (req.method === "HEAD") res.end();
        else res.end(asset.buf);
        return;
      }

      // Island bootstrap script served at /islands/start.js from .bls/dev/out/modules/islands_start.js
      if (pathname === "/islands/start.js") {
        if (!isReadMethod) { sendError(req, res, 405, "method not allowed"); return; }
        const found = await resolveSafeFile(join(outDir, "modules"), "islands_start.js");
        if (found.status !== 200) {
          sendError(req, res, found.status, found.status === 403 ? "forbidden" : "not found");
          return;
        }
        const rawCode = await readFile(found.path, "utf8");
        const rewritten = rewriteImports(rawCode, pathname, graph.versions, depBundler.map);
        sendWithEtag(req, res, 200, MIME[".js"], rewritten);
        return;
      }

      // Compiled modules from .bls/dev/out/modules
      if (pathname.startsWith("/modules/")) {
        if (!isReadMethod) { sendError(req, res, 405, "method not allowed"); return; }
        const rel = pathname.slice("/modules/".length);
        if (!rel) { sendError(req, res, 404, "not found"); return; }
        const ext = extname(pathname).toLowerCase();
        if (ext === ".js" || ext === ".mjs") {
          const cached = graph.getRewrittenEntry(pathname, depBundler.map);
          if (cached !== null) {
            const st = await lstat(join(outDir, "modules", rel)).catch(() => null);
            if (!st) { sendError(req, res, 404, "not found"); return; }
            if (st.isFile()) {
              sendWithEtag(req, res, 200, MIME[ext], cached.buf, cached.etag);
              return;
            }
          }
        }
        const found = await resolveSafeFile(join(outDir, "modules"), rel);
        if (found.status !== 200) {
          sendError(req, res, found.status, found.status === 403 ? "forbidden" : "not found");
          return;
        }
        const fileExt = extname(found.path).toLowerCase();
        const ct = MIME[fileExt] || "application/octet-stream";
        if (fileExt === ".js" || fileExt === ".mjs") {
          const metaBefore = graph.modules.get(pathname);
          const rawCode = await readFile(found.path, "utf8");
          if (metaBefore && metaBefore.code === undefined && graph.modules.get(pathname) === metaBefore) {
            const parsed = parseModuleMeta(rawCode, pathname);
            metaBefore.code = parsed.code;
            metaBefore.specs = parsed.specs;
            metaBefore._cache = null;
            const entry = graph.getRewrittenEntry(pathname, depBundler.map);
            if (entry !== null) {
              sendWithEtag(req, res, 200, ct, entry.buf, entry.etag);
              return;
            }
          }
          const rewritten = rewriteImports(rawCode, pathname, graph.versions, depBundler.map);
          sendWithEtag(req, res, 200, ct, rewritten);
        } else {
          const data = await readFile(found.path);
          sendWithEtag(req, res, 200, ct, data);
        }
        return;
      }

      // Runtime files from .bls/dev/out/runtime (never versioned)
      if (pathname.startsWith("/runtime/")) {
        if (!isReadMethod) { sendError(req, res, 405, "method not allowed"); return; }
        const rel = pathname.slice("/runtime/".length);
        if (!rel) { sendError(req, res, 404, "not found"); return; }
        const found = await resolveSafeFile(join(outDir, "runtime"), rel);
        if (found.status !== 200) {
          sendError(req, res, found.status, found.status === 403 ? "forbidden" : "not found");
          return;
        }
        const ext = extname(found.path).toLowerCase();
        const asset = await readCachedAsset(found);
        sendWithEtag(req, res, 200, MIME[ext] || "application/octet-stream", asset.buf, asset.etag);
        return;
      }

      // Virtual browser entry shim for file-based routes (/routes.client.js or <basePath>/routes.client.js)
      if (
        lastServerEntry &&
        graph.entry === "/modules/routes.client.js" &&
        isReadMethod &&
        (pathname === "/routes.client.js" || pathname.endsWith("/routes.client.js"))
      ) {
        const v = graph.versions.get("/modules/routes.client.js") || 0;
        const spec = v > 0 ? `/modules/routes.client.js?v=${v}` : "/modules/routes.client.js";
        const shim = `import "/@bls/client.js?build=${build}";\nimport ${JSON.stringify(spec)};\n`;
        sendWithEtag(req, res, 200, MIME[".js"], shim);
        return;
      }

      // Virtual browser entry shim (e.g. /app.js) for SSR pages served by the managed app server
      const entryStem = graph.entry ? posix.basename(graph.entry, posix.extname(graph.entry)) : null;
      if (lastServerEntry && entryStem && pathname === `/${entryStem}.js` && isReadMethod) {
        const shim = buildVirtualEntryShim(graph.entry, graph.versions, build);
        sendWithEtag(req, res, 200, MIME[".js"], shim);
        return;
      }

      // Managed app server mode: serve project publicDir live (never hiding built files or /api/), proxy everything else
      if (lastServerEntry) {
        if (isReadMethod && pathname !== "/" && pathname !== "/index.html" && pathname !== "/api" && !pathname.startsWith("/api/")) {
          const pubFound = await resolveSafeFile(join(realRoot, publicDir), pathname.slice(1));
          if (pubFound.status === 200) {
            const ext = extname(pubFound.path).toLowerCase();
            const data = await readFile(pubFound.path);
            sendWithEtag(req, res, 200, MIME[ext] || "application/octet-stream", data);
            return;
          }
          if (pubFound.status === 403) {
            sendError(req, res, 403, "forbidden");
            return;
          }
        }

        const isApiOrMutation = pathname === "/api" || pathname.startsWith("/api/") || !isReadMethod;
        if (lastErrors && appServer.state !== "ready" && appServer.state !== "starting" && appServer.state !== "crashed") {
          if (isApiOrMutation) {
            sendError(req, res, 503, `Compile error: ${lastErrors[0]?.message || "unavailable"}\n`);
          } else {
            sendWithEtag(req, res, 500, MIME[".html"], buildAppHtml(null, build));
          }
          return;
        }

        const up = await appServer.waitForTarget({ track: true });
        if (res.writableEnded || res.destroyed || req.destroyed) {
          up.release?.();
          return;
        }
        if (up.ok) {
          try {
            await proxyHttp(req, res, up.target, {
              onResponseHeaders(upRes) {
                const ct = String(upRes?.headers?.["content-type"] || "").toLowerCase();
                if (ct.startsWith("text/event-stream")) {
                  up.release?.();
                }
              },
              onError(err, _req, _res) {
                if (!_res.headersSent) {
                  if (isApiOrMutation) {
                    sendError(req, _res, 502, `App server unavailable: ${err.message}\n`);
                  } else {
                    sendWithEtag(req, _res, 502, MIME[".html"], buildAppHtml(null, build));
                  }
                }
              },
            });
          } finally {
            up.release?.();
          }
          return;
        }
        if (up.reason === "crashed") {
          if (isApiOrMutation) {
            sendError(req, res, 502, `${up.error?.message || "app server crashed"}\n`);
          } else {
            sendWithEtag(req, res, 502, MIME[".html"], buildAppHtml(null, build));
          }
          return;
        }
        if (up.reason === "stopped") {
          sendError(req, res, 503, "server stopping\n");
          return;
        }
      }

      if (!isReadMethod) {
        sendError(req, res, 405, "method not allowed");
        return;
      }

      // Root HTML page (static page if matched, else app entry, else public/index.html)
      if (pathname === "/" || pathname === "/index.html") {
        const pageRes = await renderStaticPage(pathname);
        if (pageRes && pageRes.status !== 404) {
          sendStaticPage(req, res, pageRes);
          return;
        }
        if (graph.entry) {
          const html = buildAppHtml(graph.entry, build);
          sendWithEtag(req, res, 200, MIME[".html"], html);
          return;
        }
        const pubIndex = await resolveSafeFile(join(realRoot, publicDir), "index.html");
        if (pubIndex.status === 200) {
          const data = await readFile(pubIndex.path);
          sendWithEtag(req, res, 200, MIME[".html"], data);
          return;
        }
        if (pageRes) {
          sendStaticPage(req, res, pageRes);
          return;
        }
        if (lastErrors) {
          const html = buildAppHtml(null, build);
          sendWithEtag(req, res, 200, MIME[".html"], html);
          return;
        }
        sendError(req, res, 404, "not found");
        return;
      }

      // publicDir files at /
      const pubRel = pathname.slice(1);
      const pubFound = await resolveSafeFile(join(realRoot, publicDir), pubRel);
      if (pubFound.status === 200) {
        const ext = extname(pubFound.path).toLowerCase();
        const data = await readFile(pubFound.path);
        sendWithEtag(req, res, 200, MIME[ext] || "application/octet-stream", data);
        return;
      }
      if (pubFound.status === 403) {
        sendError(req, res, 403, "forbidden");
        return;
      }

      // App HTML entry when both app.blsx and pages/index.blsx exist
      if (pathname === "/app.html" && graph.entry) {
        const html = buildAppHtml(graph.entry, build);
        sendWithEtag(req, res, 200, MIME[".html"], html);
        return;
      }

      // Static page route fallback
      const pageRes = await renderStaticPage(pathname);
      if (pageRes) {
        sendStaticPage(req, res, pageRes);
        return;
      }

      sendError(req, res, 404, "not found");
    } catch (e) {
      sendError(req, res, 500, e?.message || "internal error");
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const cleanup = () => { wsClients.delete(socket); };
    socket.on("error", () => { cleanup(); socket.destroy(); });
    // Bun may hand a reused keep-alive HTTP/1.1 socket to `upgrade` while still corked.
    if (typeof socket.uncork === "function") {
      let n = 0;
      while (socket.writableCorked > 0 && n++ < 16) socket.uncork();
    }

    const rawUrl = req.url || "/";
    const qIdx = rawUrl.indexOf("?");
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const safe = decodeSafePath(rawPath);
    if (safe.error) {
      rejectUpgrade(socket, safe.status, safe.status === 400 ? "Bad Request" : "Forbidden");
      return;
    }
    if (safe.pathname !== "/@bls/ws") {
      if (safe.pathname === "/@bls" || safe.pathname.startsWith("/@bls/")) {
        rejectUpgrade(socket, 404, "Not Found");
        return;
      }
      if (closing) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      if (socket.destroyed) return;
      socket.pause?.();
      proxiedUpgradeSockets.add(socket);
      socket.once("close", () => { proxiedUpgradeSockets.delete(socket); });
      (async () => {
        await first;
        if (closing || socket.destroyed || !socket.writable) {
          if (!socket.destroyed) rejectUpgrade(socket, 503, "Service Unavailable");
          return;
        }
        if (!lastServerEntry) {
          // Nothing else here takes a WebSocket, and without an answer the caller would wait forever.
          rejectUpgrade(socket, 404, "Not Found");
          return;
        }
        if (lastErrors && appServer.state !== "ready" && appServer.state !== "starting" && appServer.state !== "crashed") {
          rejectUpgrade(socket, 503, "Service Unavailable");
          return;
        }
        const up = await appServer.waitForTarget({ track: true });
        if (closing || socket.destroyed || !socket.writable) {
          up.release?.();
          if (!socket.destroyed) rejectUpgrade(socket, 503, "Service Unavailable");
          return;
        }
        if (up.ok) {
          try {
            await proxyUpgrade(req, socket, head, up.target, {
              onUpstreamResponse() {
                up.release?.();
              },
            });
          } finally {
            up.release?.();
          }
          return;
        }
        if (up.reason === "crashed") {
          rejectUpgrade(socket, 502, "Bad Gateway");
          return;
        }
        if (up.reason === "stopped") {
          rejectUpgrade(socket, 503, "Service Unavailable");
          return;
        }
        rejectUpgrade(socket, 404, "Not Found");
      })().catch(() => {
        if (!socket.destroyed) socket.destroy();
      });
      return;
    }

    const upgrade = String(req.headers.upgrade || "").toLowerCase();
    const connTokens = String(req.headers.connection || "").toLowerCase().split(",").map((s) => s.trim());
    const version = req.headers["sec-websocket-version"];
    const key = req.headers["sec-websocket-key"];
    if (req.method !== "GET" || upgrade !== "websocket" || !connTokens.includes("upgrade") || version !== "13" || typeof key !== "string" || !key) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    if (!isAllowedWsOrigin(req.headers.origin, req.headers.host)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    first.then(() => {
      if (closing || socket.destroyed) { socket.destroy(); return; }
      const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
      socket.setNoDelay?.(true);
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      wsClients.add(socket);
      socket.write(wsFrame(0x1, JSON.stringify({ type: "hello", build })));
      if (lastErrors) {
        socket.write(wsFrame(0x1, JSON.stringify({ type: "error", build, errors: lastErrors })));
      }

      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const onData = (chunk) => {
        if (chunk && chunk.length) buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let payloadLen = buf[1] & 0x7f;
          let offset = 2;
          if (payloadLen === 126) {
            if (buf.length < 4) break;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buf.length < 10) break;
            const big = buf.readBigUInt64BE(2);
            if (big > BigInt(WS_MAX_INCOMING)) {
              cleanup();
              try { socket.end(wsFrame(0x8, Buffer.from([0x03, 0xf1]))); } catch {}
              socket.destroy();
              return;
            }
            payloadLen = Number(big);
            offset = 10;
          }
          if ((opcode >= 0x8 && payloadLen > 125) || payloadLen > WS_MAX_INCOMING) {
            cleanup();
            try { socket.end(wsFrame(0x8, Buffer.from([0x03, 0xea]))); } catch {}
            socket.destroy();
            return;
          }
          const maskOffset = offset;
          if (masked) offset += 4;
          const frameEnd = offset + payloadLen;
          if (buf.length < frameEnd) break;
          let payload = buf.subarray(offset, frameEnd);
          if (masked) {
            const unmasked = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i++) {
              unmasked[i] = payload[i] ^ buf[maskOffset + (i & 3)];
            }
            payload = unmasked;
          }
          buf = buf.subarray(frameEnd);
          if (opcode === 0x8) {
            cleanup();
            const reply = payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0);
            try { socket.end(wsFrame(0x8, reply)); } catch { socket.destroy(); }
            return;
          }
          if (opcode === 0x9) {
            try { socket.write(wsFrame(0xa, payload)); } catch { cleanup(); socket.destroy(); return; }
          }
        }
      };
      socket.on("data", onData);
      socket.on("end", cleanup);
      socket.on("close", cleanup);
      if (buf.length) onData(null);
    }).catch(() => {
      cleanup();
      socket.destroy();
    });
  });

  const pingFrame = wsFrame(0x9, Buffer.alloc(0));
  const keepaliveTimer = setInterval(() => {
    for (const socket of wsClients) {
      try { socket.write(pingFrame); } catch { wsClients.delete(socket); }
    }
  }, keepaliveMs);
  keepaliveTimer.unref?.();

  const port = await listenWithPortFallback(server, host, requestedPort, strictPort);

  spawnCompiler();
  // Watching comes first, so that a save during the first compile is not lost.
  await startWatcher();
  await runCompileLoop();
  firstDone();

  async function close() {
    if (closing) return;
    closing = true;
    firstDone();
    clearInterval(keepaliveTimer);
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    if (lateTimer) { clearTimeout(lateTimer.id); lateTimer = null; }
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (publicReloadTimer) { clearTimeout(publicReloadTimer); publicReloadTimer = null; }
    if (staticReloadTimer) { clearTimeout(staticReloadTimer); staticReloadTimer = null; }
    if (depsReloadTimer) { clearTimeout(depsReloadTimer); depsReloadTimer = null; }
    if (envReloadTimer) { clearTimeout(envReloadTimer); envReloadTimer = null; }
    if (cssRebuildTimer) { clearTimeout(cssRebuildTimer); cssRebuildTimer = null; }

    if (devPages) {
      const dp = devPages;
      devPages = null;
      await dp.close();
    }

    fastWatcher?.close();
    for (const entry of watchers.values()) {
      try { entry.watcher.close(); } catch {}
    }
    watchers.clear();
    watchedDirInos.clear();
    staticAssetCache.clear();

    const closeFrame = wsFrame(0x8, Buffer.alloc(0));
    for (const socket of wsClients) {
      try { socket.end(closeFrame); } catch {}
      try { socket.destroy(); } catch {}
    }
    wsClients.clear();

    await appServer.close();

    for (const socket of proxiedUpgradeSockets) {
      try { socket.destroy(); } catch {}
    }
    proxiedUpgradeSockets.clear();

    const proc = child;
    child = null;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await new Promise((done) => {
        let finished = false;
        const finish = () => { if (!finished) { finished = true; clearTimeout(t1); clearTimeout(t2); done(); } };
        proc.once("exit", finish);
        proc.once("error", finish);
        try { proc.stdin?.end(); } catch {}
        const t1 = setTimeout(() => { try { proc.kill("SIGTERM"); } catch {} }, 150);
        const t2 = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {}; finish(); }, 500);
        t1.unref?.();
        t2.unref?.();
      });
    }

    await new Promise((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }

  return {
    server,
    host,
    port,
    url: `http://${host}:${port}`,
    graph,
    appServer,
    get build() { return build; },
    get compilerPid() { return child?.pid ?? null; },
    get serverPid() { return appServer.pid; },
    close,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  let entry = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port" && i + 1 < argv.length) { opts.port = Number(argv[++i]); opts.strictPort = true; }
    else if (a === "--host" && i + 1 < argv.length) opts.host = argv[++i];
    else if (a === "--root" && i + 1 < argv.length) opts.rootDir = argv[++i];
    else if (a === "--out" && i + 1 < argv.length) opts.outDir = argv[++i];
    else if ((a === "--bls" || a === "--compiler") && i + 1 < argv.length) opts.compilerCmd = argv[++i];
    else if (a === "--compiler-args" && i + 1 < argv.length) opts.compilerArgs = JSON.parse(argv[++i]);
    else if (a === "--client-file" && i + 1 < argv.length) opts.clientFile = argv[++i];
    else if (a === "--debounce-ms" && i + 1 < argv.length) opts.debounceMs = Number(argv[++i]);
    else if (a === "--keepalive-ms" && i + 1 < argv.length) opts.keepaliveMs = Number(argv[++i]);
    else if (!a.startsWith("-") && !entry) entry = a;
  }
  if (!opts.rootDir && process.env.BLS_DEV_ROOT) opts.rootDir = process.env.BLS_DEV_ROOT;
  if (!opts.outDir && process.env.BLS_DEV_OUT) opts.outDir = process.env.BLS_DEV_OUT;
  if (!opts.host && process.env.BLS_DEV_HOST) opts.host = process.env.BLS_DEV_HOST;
  if (opts.port === undefined && process.env.BLS_DEV_PORT) {
    opts.port = Number(process.env.BLS_DEV_PORT);
    opts.strictPort = true;
  }
  if (!entry && process.env.BLS_DEV_ENTRY) entry = process.env.BLS_DEV_ENTRY;
  if (entry) opts.entry = entry;
  return opts;
}

const mainEntry = process.argv[1] ? resolve(process.argv[1]) : "";
const selfPath = fileURLToPath(import.meta.url);
const isMain = Boolean(mainEntry) && (
  process.platform === "win32"
    ? mainEntry.toLowerCase() === selfPath.toLowerCase()
    : mainEntry === selfPath
);
if (isMain) {
  let srv = null;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) { process.exit(130); return; }
    stopping = true;
    try { if (srv) await srv.close(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);
  // No signal arrives when `bls dev` is killed at once.
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) { shutdown(); return; }
    try { process.kill(parent, 0); } catch { shutdown(); }
  }, 200).unref();

  const opts = parseCliArgs(process.argv.slice(2));
  opts.log = (text) => process.stdout.write(text + "\n");
  try {
    srv = await startDevServer(opts);
  } catch (e) {
    process.stderr.write(`bls dev: ${e?.message || e}\n`);
    process.exit(2);
  }
  process.stdout.write(`BloodScript dev server listening on ${srv.url}\n`);
}
