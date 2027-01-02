// macOS kqueue (EVFILT_VNODE) worker for sub-millisecond file-save detection under Bun.
// Bun's fs.watch uses FSEvents (~10-15 ms coalescing latency); EVFILT_VNODE fires in ~0.13 ms.
import { dlopen, FFIType, ptr, read } from "bun:ffi";

// 64-bit Darwin struct kevent (32 bytes, verified against <sys/event.h>):
// 0: uintptr_t ident (u64), 8: int16_t filter (i16), 10: uint16_t flags (u16),
// 12: uint32_t fflags (u32), 16: intptr_t data (i64), 24: void *udata (u64)
const KEVENT_SIZE = 32;
const MAX_EVENTS = 64;
const MAX_REGISTER_BATCH = 128;

// 64-bit Darwin <sys/resource.h>: RLIMIT_NOFILE = 8, struct rlimit { uint64_t rlim_cur, rlim_max }.
const RLIMIT_NOFILE = 8;
const FD_HEADROOM = 256;
const DEFAULT_MAX_FILES = 4096;
const EMFILE = 24;
const ENFILE = 23;

const EVFILT_VNODE = -4;
const EVFILT_USER = -10;
const EV_ADD = 0x0001;
const EV_CLEAR = 0x0020;

const NOTE_DELETE = 0x00000001;
const NOTE_WRITE = 0x00000002;
const NOTE_EXTEND = 0x00000004;
const NOTE_ATTRIB = 0x00000008;
const NOTE_RENAME = 0x00000020;
const NOTE_REVOKE = 0x00000040;
const VNODE_NOTES = NOTE_DELETE | NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_RENAME | NOTE_REVOKE;
const REOPEN_NOTES = NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE;

const O_EVTONLY = 0x8000;
const O_CLOEXEC = 0x1000000;
const WAKE_IDENT = 1n;

const libc = dlopen("libSystem.B.dylib", {
  kqueue: { args: [], returns: FFIType.i32 },
  fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  kevent: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  open: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
  getrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  __error: { args: [], returns: FFIType.ptr },
});

const rlimitBuf = new ArrayBuffer(16);
const rlimitView = new DataView(rlimitBuf);
const evIn = new ArrayBuffer(KEVENT_SIZE);
const evInView = new DataView(evIn);
const evBatch = new ArrayBuffer(KEVENT_SIZE * MAX_REGISTER_BATCH);
const evBatchView = new DataView(evBatch);
const evOut = new ArrayBuffer(KEVENT_SIZE * MAX_EVENTS);
const evOutView = new DataView(evOut);

function getErrno() {
  try {
    const errPtr = libc.symbols.__error();
    return errPtr ? read.i32(errPtr, 0) : 0;
  } catch {
    return 0;
  }
}

function computeMaxVnodeFiles(requestedMax = DEFAULT_MAX_FILES) {
  const cap = Number.isFinite(requestedMax) ? Math.max(0, Math.floor(requestedMax)) : DEFAULT_MAX_FILES;
  if (cap === 0) return 0;
  if (libc.symbols.getrlimit(RLIMIT_NOFILE, ptr(rlimitBuf)) !== 0) {
    return Math.min(cap, 256);
  }
  const softLimit = rlimitView.getBigUint64(0, true);
  const headroom = BigInt(FD_HEADROOM);
  if (softLimit <= headroom) return 0;
  const available = softLimit - headroom;
  const bigCap = BigInt(cap);
  return Number(available < bigCap ? available : bigCap);
}

const kq = libc.symbols.kqueue();
if (kq < 0) {
  self.postMessage({ type: "error", message: "kqueue() failed" });
  self.close();
}
// F_SETFD (2), FD_CLOEXEC (1) so child processes never inherit kq.
libc.symbols.fcntl(kq, 2, 1);

// Register EVFILT_USER so the main thread can wake a blocked kevent() call immediately.
evInView.setBigUint64(0, WAKE_IDENT, true);
evInView.setInt16(8, EVFILT_USER, true);
evInView.setUint16(10, EV_ADD | EV_CLEAR, true);
evInView.setUint32(12, 0, true);
evInView.setBigInt64(16, 0n, true);
evInView.setBigUint64(24, 0n, true);
if (libc.symbols.kevent(kq, ptr(evIn), 1, null, 0, null) < 0) {
  libc.symbols.close(kq);
  self.postMessage({ type: "error", message: "kevent(EVFILT_USER) failed" });
  self.close();
}

const fdToEntry = new Map(); // fd -> { rel, absPath }
const relToEntry = new Map(); // rel -> { fd, absPath } in LRU (oldest first) -> MRU (newest last) order
let maxFiles = computeMaxVnodeFiles(DEFAULT_MAX_FILES);
let wakeCtrl = null;
let stopped = false;
let pollScheduled = false;

function writeVnodeEvent(view, offset, fd) {
  view.setBigUint64(offset, BigInt(fd), true);
  view.setInt16(offset + 8, EVFILT_VNODE, true);
  view.setUint16(offset + 10, EV_ADD | EV_CLEAR, true);
  view.setUint32(offset + 12, VNODE_NOTES, true);
  view.setBigInt64(offset + 16, 0n, true);
  view.setBigUint64(offset + 24, 0n, true);
}

function markUsed(rel) {
  const cur = relToEntry.get(rel);
  if (!cur) return;
  relToEntry.delete(rel);
  relToEntry.set(rel, cur);
}

function evictOne() {
  const first = relToEntry.entries().next();
  if (first.done) return false;
  const [rel, cur] = first.value;
  relToEntry.delete(rel);
  fdToEntry.delete(cur.fd);
  libc.symbols.close(cur.fd);
  return true;
}

function registerBatch(pending) {
  if (pending.length === 0) return;
  let count = 0;
  for (let i = 0; i < pending.length; i++) {
    writeVnodeEvent(evBatchView, count * KEVENT_SIZE, pending[i].fd);
    count++;
  }
  if (libc.symbols.kevent(kq, ptr(evBatch), count, null, 0, null) >= 0) {
    for (let i = 0; i < pending.length; i++) {
      const { fd, rel, absPath } = pending[i];
      fdToEntry.set(fd, { rel, absPath });
      relToEntry.set(rel, { fd, absPath });
    }
    return;
  }
  // Batch failed (e.g. a single invalid fd): register individually so valid fds survive.
  for (let i = 0; i < pending.length; i++) {
    const { fd, rel, absPath } = pending[i];
    writeVnodeEvent(evInView, 0, fd);
    if (libc.symbols.kevent(kq, ptr(evIn), 1, null, 0, null) < 0) {
      libc.symbols.close(fd);
    } else {
      fdToEntry.set(fd, { rel, absPath });
      relToEntry.set(rel, { fd, absPath });
    }
  }
}

function openAndWatch(rel, absPath) {
  const cstr = Buffer.from(absPath + "\0");
  const fd = libc.symbols.open(cstr, O_EVTONLY | O_CLOEXEC);
  if (fd < 0) return false;
  writeVnodeEvent(evInView, 0, fd);
  if (libc.symbols.kevent(kq, ptr(evIn), 1, null, 0, null) < 0) {
    libc.symbols.close(fd);
    return false;
  }
  fdToEntry.set(fd, { rel, absPath });
  relToEntry.set(rel, { fd, absPath });
  return true;
}

function openAndBatchWatch(items) {
  let pending = [];
  for (let i = 0; i < items.length; i++) {
    if (relToEntry.size + pending.length >= maxFiles) break;
    const [rel, absPath] = items[i];
    if (relToEntry.has(rel)) continue;
    const cstr = Buffer.from(absPath + "\0");
    const fd = libc.symbols.open(cstr, O_EVTONLY | O_CLOEXEC);
    if (fd < 0) {
      const err = getErrno();
      if (err === EMFILE || err === ENFILE) break;
      continue;
    }
    pending.push({ fd, rel, absPath });
    if (pending.length >= MAX_REGISTER_BATCH) {
      registerBatch(pending);
      pending = [];
    }
  }
  if (pending.length > 0) registerBatch(pending);
}

function unwatchRel(rel) {
  const cur = relToEntry.get(rel);
  if (!cur) return;
  relToEntry.delete(rel);
  fdToEntry.delete(cur.fd);
  libc.symbols.close(cur.fd);
}

function syncFiles(files, requestedMax) {
  maxFiles = computeMaxVnodeFiles(typeof requestedMax === "number" ? requestedMax : DEFAULT_MAX_FILES);
  const next = new Map();
  for (const [rel, absPath] of files) next.set(rel, absPath);

  for (const [rel, cur] of [...relToEntry.entries()]) {
    if (next.get(rel) !== cur.absPath) unwatchRel(rel);
  }
  while (relToEntry.size > maxFiles) {
    if (!evictOne()) break;
  }
  if (relToEntry.size >= maxFiles) return;

  const toAdd = [];
  for (const [rel, absPath] of next) {
    if (!relToEntry.has(rel)) toAdd.push([rel, absPath]);
  }
  if (toAdd.length > 0) openAndBatchWatch(toAdd);
}

function touchRel(rel, absPath) {
  if (maxFiles <= 0 || !rel || !absPath) return;
  const cur = relToEntry.get(rel);
  if (cur) {
    if (cur.absPath === absPath) {
      markUsed(rel);
      return;
    }
    unwatchRel(rel);
  }
  while (relToEntry.size >= maxFiles) {
    if (!evictOne()) break;
  }
  if (relToEntry.size < maxFiles) {
    openAndWatch(rel, absPath);
  }
}

function shutdown() {
  if (stopped) return;
  stopped = true;
  for (const fd of fdToEntry.keys()) libc.symbols.close(fd);
  fdToEntry.clear();
  relToEntry.clear();
  libc.symbols.close(kq);
  self.close();
}

function schedulePoll() {
  if (stopped || pollScheduled) return;
  if (wakeCtrl && Atomics.load(wakeCtrl, 0) > 0) return;
  pollScheduled = true;
  setTimeout(pollLoop, 0);
}

function pollLoop() {
  pollScheduled = false;
  while (!stopped) {
    if (wakeCtrl && Atomics.load(wakeCtrl, 0) > 0) return;
    const n = libc.symbols.kevent(kq, null, 0, ptr(evOut), MAX_EVENTS, null);
    if (n < 0) {
      // EINTR or closed kq: yield so onmessage (e.g. close) can run before retrying.
      schedulePoll();
      return;
    }
    let woken = false;
    const changed = new Set();
    for (let i = 0; i < n; i++) {
      const off = i * KEVENT_SIZE;
      const filter = evOutView.getInt16(off + 8, true);
      if (filter === EVFILT_USER) {
        woken = true;
        continue;
      }
      if (filter !== EVFILT_VNODE) continue;
      const fd = Number(evOutView.getBigUint64(off, true));
      const fflags = evOutView.getUint32(off + 12, true);
      const entry = fdToEntry.get(fd);
      if (!entry) continue;
      markUsed(entry.rel);
      changed.add(entry.rel);
      if (fflags & REOPEN_NOTES) {
        // Atomic save (rename over target) or unlink: close old vnode fd and re-attach to the new inode.
        fdToEntry.delete(fd);
        relToEntry.delete(entry.rel);
        libc.symbols.close(fd);
        if (!openAndWatch(entry.rel, entry.absPath)) {
          self.postMessage({ type: "dropped", rel: entry.rel });
        }
      }
    }
    if (changed.size > 0) {
      self.postMessage({ type: "events", files: [...changed] });
    }
    if (woken) {
      // Yield to the worker event loop so pending sync/touch/close messages run immediately.
      if (!wakeCtrl || Atomics.load(wakeCtrl, 0) === 0) schedulePoll();
      return;
    }
  }
}

self.onmessage = (e) => {
  if (stopped) return;
  const msg = e.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "init") {
    wakeCtrl = msg.ctrl instanceof Int32Array ? msg.ctrl : null;
    self.postMessage({ type: "ready", kq, maxFiles });
    schedulePoll();
    return;
  }
  try {
    if (msg.type === "sync" && Array.isArray(msg.files)) {
      syncFiles(msg.files, msg.maxFiles);
      self.postMessage({ type: "synced", seq: msg.seq ?? 0, activeCount: relToEntry.size, maxFiles });
    } else if (msg.type === "touch" && typeof msg.rel === "string" && typeof msg.absPath === "string") {
      touchRel(msg.rel, msg.absPath);
      self.postMessage({ type: "touched", seq: msg.seq ?? 0, activeCount: relToEntry.size, maxFiles });
    } else if (msg.type === "close") {
      shutdown();
    }
  } finally {
    if (wakeCtrl) Atomics.sub(wakeCtrl, 0, 1);
  }
  if (!stopped) schedulePoll();
};
