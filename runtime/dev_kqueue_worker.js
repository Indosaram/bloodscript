// macOS kqueue (EVFILT_VNODE) worker for sub-millisecond file-save detection under Bun.
// Bun's fs.watch uses FSEvents (~10-15 ms coalescing latency); EVFILT_VNODE fires in ~0.13 ms.
import { dlopen, FFIType, ptr } from "bun:ffi";

// 64-bit Darwin struct kevent (32 bytes, verified against <sys/event.h>):
// 0: uintptr_t ident (u64), 8: int16_t filter (i16), 10: uint16_t flags (u16),
// 12: uint32_t fflags (u32), 16: intptr_t data (i64), 24: void *udata (u64)
const KEVENT_SIZE = 32;
const MAX_EVENTS = 64;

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
});

const evIn = new ArrayBuffer(KEVENT_SIZE);
const evInView = new DataView(evIn);
const evOut = new ArrayBuffer(KEVENT_SIZE * MAX_EVENTS);
const evOutView = new DataView(evOut);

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
const relToEntry = new Map(); // rel -> { fd, absPath }
let stopped = false;
let pollScheduled = false;

function openAndWatch(rel, absPath) {
  const cstr = Buffer.from(absPath + "\0");
  const fd = libc.symbols.open(cstr, O_EVTONLY | O_CLOEXEC);
  if (fd < 0) return false;
  evInView.setBigUint64(0, BigInt(fd), true);
  evInView.setInt16(8, EVFILT_VNODE, true);
  evInView.setUint16(10, EV_ADD | EV_CLEAR, true);
  evInView.setUint32(12, VNODE_NOTES, true);
  evInView.setBigInt64(16, 0n, true);
  evInView.setBigUint64(24, 0n, true);
  if (libc.symbols.kevent(kq, ptr(evIn), 1, null, 0, null) < 0) {
    libc.symbols.close(fd);
    return false;
  }
  fdToEntry.set(fd, { rel, absPath });
  relToEntry.set(rel, { fd, absPath });
  return true;
}

function unwatchRel(rel) {
  const cur = relToEntry.get(rel);
  if (!cur) return;
  relToEntry.delete(rel);
  fdToEntry.delete(cur.fd);
  libc.symbols.close(cur.fd);
}

function syncFiles(files) {
  const next = new Map();
  for (const [rel, absPath] of files) next.set(rel, absPath);

  for (const [rel, cur] of [...relToEntry.entries()]) {
    if (next.get(rel) !== cur.absPath) unwatchRel(rel);
  }
  for (const [rel, absPath] of next) {
    if (!relToEntry.has(rel)) openAndWatch(rel, absPath);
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
  pollScheduled = true;
  setTimeout(pollLoop, 0);
}

function pollLoop() {
  pollScheduled = false;
  while (!stopped) {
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
      // Yield to the worker event loop so pending sync/close messages run immediately.
      schedulePoll();
      return;
    }
  }
}

self.onmessage = (e) => {
  if (stopped) return;
  const msg = e.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "sync" && Array.isArray(msg.files)) {
    syncFiles(msg.files);
    self.postMessage({ type: "synced", seq: msg.seq ?? 0 });
    schedulePoll();
  } else if (msg.type === "close") {
    shutdown();
  }
};

self.postMessage({ type: "ready", kq });
schedulePoll();
