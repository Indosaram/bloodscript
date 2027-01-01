// Views as HTML on the server, whole or in parts, and the data the browser needs to take over the page.
import { BsMap, BsSet } from "./collections.js";
import { Fail, None, onTaskError, trap } from "./core.js";
import { aborted, abortSignal, checkUrl } from "./services.js";

const codes = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\r": "&#13;" };
export const textOut = (v) => String(v).replace(/[&<>\r]/g, (c) => codes[c]);
const quoted = (v) => '"' + v.replace(/[&"\r]/g, (c) => codes[c]) + '"';
export const attrOut = (name, v) => (v === null ? "" : v === "" ? " " + name : " " + name + "=" + quoted(v));
export const selectedOut = (out, v) => (out.select.length && out.select[out.select.length - 1] === v ? " selected" : "");
export function putOut(out, v) {
  if (typeof v === "function") v(out);
  else if (Array.isArray(v)) for (const x of v) putOut(out, x);
  else if (v.tag === 1) putOut(out, v._0);
}
// With marks set, a row is a changing part.
// Whether what is made now is never taken over by code in the browser.
export const staysStatic = () => Boolean(part?.stream?.islands);
export function eachOut(out, items, key, body, marks, seen = new Set()) {
  for (const x of items) {
    const k = key(x);
    if (seen.has(k)) trap("duplicate_key", String(k));
    seen.add(k);
    partOut(out, (o) => {
      if (marks) o.push("<!--[-->");
      putOut(o, body(x));
      if (marks) o.push("<!--]-->");
    });
  }
}

// Bytes and Float64Array are sent as base64 of their little-endian bytes when shorter than plain JSON.
// Every Node, Bun, and browser platform supported here is little-endian.
const toB64 = (v) => {
  const bytes = v instanceof Uint8Array ? v : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
};
function fromB64(s) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
  // Older browsers. A plain loop: Uint8Array.from with a function is slower than reading the plain array.
  const text = atob(s), out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}
function f64PlainShorter(v) {
  const n = v.length, k = Math.min(n, 100);
  if (!k) return true;
  let sum = 0;
  for (let i = 0; i < k; i++) {
    const x = v[k === n ? i : Math.floor((i * (n - 1)) / (k - 1))];
    sum += Number.isFinite(x) && !Object.is(x, -0) ? String(x).length + 1 : Object.is(x, -0) ? 11 : String(x).length + 9;
  }
  return 1 + (sum / k) * n <= Math.ceil((n * 8) / 3) * 4 + 2;
}
// Define "__proto__" as an own field instead of calling Object.prototype.__proto__'s setter.
const setOwn = (o, k, v) => (k === "__proto__" ? Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }) : (o[k] = v));

// Values as JSON. What JSON cannot say is written as [kind, data]; plain arrays become ["a", items].
function encode(v) {
  switch (typeof v) {
    case "bigint": return ["n", String(v)];
    case "undefined": return ["u"];
    case "number": return Number.isFinite(v) && !Object.is(v, -0) ? v : ["f", Object.is(v, -0) ? "-0" : String(v)];
    case "function": return trap("panic", "a function cannot be sent to the browser");
    case "object": break;
    default: return v;
  }
  if (v === null) return null;
  if (Array.isArray(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = encode(v[i]);
    return ["a", out];
  }
  if (v instanceof BsMap) return ["m", Array.from(v.entries, ([k, e]) => [encode(k), encode(e[0]), encode(e[1])])];
  if (v instanceof BsSet) return ["s", Array.from(v.entries, ([k, x]) => [encode(k), encode(x)])];
  if (v instanceof Uint8Array) return ["b", v.length < 3 ? Array.from(v) : toB64(v)];
  if (v instanceof Float64Array) return ["d", f64PlainShorter(v) ? Array.from(v, encode) : toB64(v)];
  const out = {};
  for (const k of Object.keys(v)) setOwn(out, k, encode(v[k]));
  return out;
}
// Values come from JSON.parse and belong to no one else, so decode updates them in place.
function decode(v) {
  if (typeof v !== "object" || v === null) return v;
  if (!Array.isArray(v)) {
    for (const k of Object.keys(v)) {
      const x = v[k], d = decode(x);
      if (d !== x) setOwn(v, k, d);
    }
    return v;
  }
  const [kind, data] = v;
  switch (kind) {
    case "n": return BigInt(data);
    case "f": return Number(data);
    case "a":
      for (let i = 0; i < data.length; i++) {
        const x = data[i], d = decode(x);
        if (d !== x) data[i] = d;
      }
      return data;
    case "b": return typeof data === "string" ? fromB64(data) : Uint8Array.from(data);
    case "d": return typeof data === "string" ? new Float64Array(fromB64(data).buffer) : Float64Array.from(data, decode);
    case "m": case "s": {
      const out = kind === "m" ? new BsMap() : new BsSet();
      for (const [k, x, y] of data) out.entries.set(decode(k), kind === "m" ? [decode(x), decode(y)] : decode(x));
      return out;
    }
  }
}
// Inside <script> only "<" can end the element or start a comment.
export const stateOut = (v) => JSON.stringify(encode(v)).replace(/</g, "\\u003c");
export const stateIn = (text) => decode(JSON.parse(text));


// Resources and boundaries are numbered in the order they are made inside their part ("0" is the page outside every
// boundary). What a boundary makes before it reads something missing is always the same, so it can be made again from
// the start when that arrives, and the numbers in `log` find what was already begun.
let part = null, lastFailedErr = null;
const STOP = {}, FAILED = {};
const toResourceErr = (e) => ({
  message: String(e instanceof Fail ? (e.value?.message ?? e.value?._0 ?? e.value) : (e?.message ?? e ?? "Resource failed")),
});
const failDone = (b, e) => {
  const err = toResourceErr(e);
  return { kind: "x", html: b.error ? alone(() => b.error(err, () => {})) : "", err: err.message };
};
// Caps concurrent resource loads per render so large pages do not fan out unboundedly.
const MAX_LOADS = 16;
// Page status and redirects for SSR before streaming starts, and location.replace in the browser.
export function safeRedirectUrl(url, allowExternal = false) {
  const s = String(url);
  if (/[\x00-\x1f\x7f]/.test(s)) trap("panic", "refused redirect URL");
  if (allowExternal) return checkUrl(s);
  if (!s.startsWith("/") || s.startsWith("//") || s.startsWith("/\\")) {
    trap("panic", "refused external redirect URL " + s);
  }
  return s;
}
export function Page_not_found() {
  const m = part?.meta;
  if (m && !m.sent && m.redirect === null) m.status = 404;
}
export function Page_redirect(url, allowExternal = false) {
  const safe = safeRedirectUrl(url, allowExternal);
  const m = part?.meta;
  if (m) {
    if (!m.sent && m.redirect === null) m.redirect = safe;
    return;
  }
  if (typeof globalThis.location?.replace === "function") {
    globalThis.location.replace(safe);
  }
}

const newPart = (id, stream, boundary, catches, meta = stream?.meta ?? null) => ({ id, stream, boundary, catches, meta, log: [], next: 0, waiting: [], missing: [], pending: [] });
function inPart(p, f) {
  const outer = part;
  part = p;
  try { return f(); } finally { part = outer; }
}
function logged(make) {
  const at = part.next++;
  return (part.log[at] ??= make(part.id + "." + at));
}

export const resourceOut = (load) => logged((id) => {
  const { stream } = part, r = {
    value: None,
    state: 0,
    err: null,
    arrived: null,
    isLoading: () => (read(r), !r.state),
    get: () => (read(r), r.value),
    error: () => (read(r), r.state === 2 ? { tag: 1, _0: toResourceErr(r.err) } : None),
  };
  if (stream) r.arrived = stream.load(async () => {
    try {
      const value = await load();
      if (stream.isClosed()) return;
      r.value = { tag: 1, _0: value };
      stream.chunk("r" + id, { v: r.value });
      r.state = 1;
    } catch (e) {
      if (stream.isClosed()) return;
      r.value = None;
      r.state = 2;
      r.err = e;
      if (e?.[aborted]) return;
      stream.chunk("r" + id, {});
      stream.failed(e, id);
    }
  });
  return r;
});
function read(r) {
  if (part.boundary && !r.state) { part.missing.push(r); throw STOP; }
  if (part.catches && r.state === 2) { lastFailedErr = r.err; throw FAILED; }
}
function runPart(p, f, select) {
  const sub = Object.assign([], { select: select.slice() });
  p.next = 0;
  p.waiting = [];
  p.missing = [];
  p.pending = [];
  p.wait = null;
  try {
    inPart(p, () => f(sub));
    if (p.pending.length) return null;
    if (!p.waiting.length) { p.done = true; p.html = sub.join(""); }
    return sub;
  } catch (e) {
    if (e !== STOP) throw e;
    p.wait = p.missing[0];
    return null;
  }
}
// Runs a sibling view or row in its own sub-part so a missing resource discards only its output and lets siblings load together.
// The boundary or part `b` waits for a load, and so does what is in it. Its siblings go on.
function hold(b) {
  if (b.wait) part.pending.push(b);
  for (let i = 0; i < b.pending.length; i++) part.pending.push(b.pending[i]);
}
export function partOut(out, f) {
  if (!part.boundary) return f(out);
  const p = logged((id) => newPart(id, part.stream, true, part.catches));
  if (p.done) { out.push(p.html); return; }
  if (p.wait && !p.wait.state) { part.pending.push(p); return; }
  p.fn = f;
  p.select = out.select.slice();
  const sub = runPart(p, f, p.select);
  if (sub) {
    if (p.done) out.push(p.html);
    else for (let i = 0; i < sub.length; i++) out.push(sub[i]);
    for (let i = 0; i < p.waiting.length; i++) part.waiting.push(p.waiting[i]);
  } else hold(p);
}
const alone = (f) => { const out = newOut(); inPart(newPart("", null), () => putOut(out, f())); return out.join(""); };
const newOut = () => Object.assign([], { select: [] });

export function suspenseOut(out, content, fallback, error) {
  const { stream } = part, b = logged((id) => newPart(id, stream, true, Boolean(error)));
  if (b.done) { out.push(b.html); return; }
  if (stream?.whole && b.wait && !b.wait.state && !b.pending.length) { part.pending.push(b); return; }
  b.content = content;
  b.error = error;
  const done = attempt(b);
  if (done) {
    const html = "<!--" + done.kind + b.id + (done.err ? ":" + JSON.stringify(done.err).replace(/[-<>]/g, (c) => "\\u00" + c.charCodeAt(0).toString(16)) : "") + "-->" + done.html;
    if (stream?.whole) { b.done = true; b.html = html; }
    out.push(html);
    part.waiting.push(...b.waiting);
  } else if (stream?.whole) {
    b.wait = b.missing[0];
    hold(b);
  } else {
    out.push("<!--?" + b.id + "-->" + alone(fallback));
    part.waiting.push(b);
  }
}
// The boundary's HTML, or null when it reads something that is not there yet.
function attempt(b) {
  const out = newOut();
  b.next = 0;
  b.waiting = [];
  b.missing = [];
  b.pending = [];
  try {
    inPart(b, () => putOut(out, b.content));
    if (b.missing.length || b.pending.length) { b.waiting = []; return null; }
    return { kind: "!", html: out.join("") };
  } catch (e) {
    b.waiting = [];
    if (e === STOP) return null;
    if (e === FAILED) return failDone(b, lastFailedErr);
    throw e;
  }
}

// Everything read from the clock while rendering is one moment, which the browser uses again for its first rendering.
const atTime = (ctx, now) => Object.freeze({ ...ctx, std$Clock: { ...ctx.std$Clock, now_ms: () => now } });
function shell(view, ctx, props, { id = "app", nonce, script }, stream, meta = { status: 200, redirect: null, sent: false }) {
  if (stream) stream.meta = meta;
  const now = ctx.std$Clock.now_ms(), out = newOut(), page = newPart("0", stream, false, false, meta);
  inPart(page, () => view(atTime(ctx, now), props)(out));
  const mark = nonce === undefined ? "" : attrOut("nonce", nonce);
  const body = "<div" + attrOut("id", id) + ">" + out.join("") + "</div>";
  if (view.static && script === undefined) return { html: body, page, mark, id };
  const html = body + '<script type="application/json"' + attrOut("id", id + "-state") + mark + ">" +
    stateOut({ now, props, stream: Boolean(stream) }) + "</script>" +
    (stream ? "<script" + mark + ">" + reveal + "</script>" : "") +
    // While the page is still arriving, WebKit does not run a script with a src, not even an async one, but it does this.
    (script === undefined ? "" : stream ? "<script" + mark + ">import(" + JSON.stringify(script).replace(/</g, "\\u003c") + ")</script>" : '<script type="module"' + mark + attrOut("src", script) + "></script>");
  return { html, page, mark, id };
}
export const renderToString = (view, ctx, props = {}, options = {}) => shell(view, ctx, props, options).html;

// Buffered async SSR: resolves all resources (honoring <Suspense error={...}> without aborting the page)
// and embeds resolved `data` into #<id>-state so hydrate() takes over with zero double-fetch.
export async function renderToStringAsync(view, ctx, props = {}, options = {}) {
  const { id = "app", nonce, script, onError, signal: outerSignal, timeoutMs } = options;
  const reportErr = (e) => { if (!e?.[aborted]) (onError ?? onTaskError)(e); };
  const ac = new AbortController();
  let timer;
  const onOuterAbort = () => ac.abort(outerSignal.reason);
  if (outerSignal) {
    if (outerSignal.aborted) ac.abort(outerSignal.reason);
    else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  if (timeoutMs != null) {
    timer = setTimeout(() => ac.abort(new Error(`render timeout after ${timeoutMs}ms`)), timeoutMs);
  }
  const http = ctx.std$Http?.[abortSignal];
  const reqCtx = http ? Object.freeze({ ...ctx, std$Http: http(ac.signal) }) : ctx;
  const data = Object.create(null);
  const tasks = [];
  let closed = false;
  const loader = makeLoader(() => {}, () => {}, () => closed, reportErr);
  const stream = {
    whole: true,
    meta: { status: 200, redirect: null, sent: false },
    load(f) { const work = loader.load(f); tasks.push(work); return work; },
    chunk(key, value) { if (!closed) data[key] = value; },
    failed(e) { reportErr(e); },
    isClosed: () => closed,
  };
  let rejectAbort;
  const abortPromise = new Promise((_, rej) => { rejectAbort = rej; });
  abortPromise.catch(() => {});
  const fireAbort = () => rejectAbort(ac.signal.reason ?? new Error("render aborted"));
  if (ac.signal.aborted) fireAbort();
  else ac.signal.addEventListener("abort", fireAbort, { once: true });

  const now = reqCtx.std$Clock.now_ms(), page = newPart("0", stream, true), still = atTime(reqCtx, now);
  let body;
  try {
    while (body === undefined) {
      if (ac.signal.aborted) throw ac.signal.reason ?? new Error("render aborted");
      const out = newOut();
      page.next = 0;
      page.missing = [];
      page.pending = [];
      try {
        inPart(page, () => view(still, props)(out));
        if (!page.missing.length && !page.pending.length) {
          body = out.join("");
          break;
        }
      } catch (e) {
        if (e !== STOP) throw e;
      }
      const waits = [];
      for (const r of page.missing) if (!r.state) waits.push(r.arrived);
      for (const p of page.pending) if (p.wait && !p.wait.state) waits.push(p.wait.arrived);
      if (waits.length) {
        await Promise.race([Promise.race(waits), abortPromise]);
      } else {
        await Promise.race([Promise.all(tasks), abortPromise]);
      }
    }
    await Promise.race([Promise.all(tasks), abortPromise]);
  } finally {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
    ac.signal.removeEventListener("abort", fireAbort);
    loader.cancel();
    ac.abort();
  }
  stream.meta.sent = true;
  if (options.onHead) {
    const status = stream.meta.redirect !== null ? 302 : stream.meta.status;
    if (options.onHead({ status, location: stream.meta.redirect, redirect: stream.meta.redirect }) === false) {
      return "";
    }
  }
  const mark = nonce === undefined ? "" : attrOut("nonce", nonce);
  const htmlBody = "<div" + attrOut("id", id) + ">" + body + "</div>";
  if (view.static && script === undefined) return htmlBody;
  return htmlBody + '<script type="application/json"' + attrOut("id", id + "-state") + mark + ">" +
    stateOut({ now, props, stream: false, data }) + "</script>" +
    (script === undefined ? "" : '<script type="module"' + mark + attrOut("src", script) + "></script>");
}

// Puts a boundary's content in place of its fallback, or hands it to the app if that has already taken over the page.
// Indexes pending marker comments once per app root (and any nested ones in revealed templates) to avoid rescanning.
const reveal = "$bls=(a,k,r)=>{const e=document.getElementById(a);if(e.$arrive)return e.$b=0,e.$arrive(k);if(k[0]!='b')return;" +
  "const t=document.getElementById(a+'-'+k),i=k.slice(1),x=(p,o)=>{for(let w=document.createTreeWalker(p,128),c,s;c=w.nextNode();)(s=c.data)[0]=='?'&&o.set(s.slice(1),c);return o};" +
  "const b=e.$b||=x(e,new Map),m=b.get(i);if(!m)return;b.delete(i);" +
  "let n,d=0;while((n=m.nextSibling)&&(d||n.data!=']'||n.nodeType!=8)){if(n.nodeType==8)d+=n.data=='['?1:n.data==']'?-1:0;n.remove()}" +
  "r&&x(t.content,b);m.data=(t.dataset.bad==null?'!':'x')+i;m.after(t.content)}";

const encoder = /*#__PURE__*/ new TextEncoder();
const BATCH = 16384;

// Runs resource loads under the per-render concurrency limit, starting queued loads in page order.
const report = (e) => { if (!e?.[aborted]) onTaskError(e); };
function makeLoader(onStart, onEnd, isClosed, onErr = report) {
  const queue = [];
  let active = 0, head = 0;
  const pump = () => {
    while (!isClosed() && active < MAX_LOADS && head < queue.length) {
      const next = queue[head++];
      if (head === queue.length) { queue.length = 0; head = 0; }
      next();
    }
  };
  const load = (f) => {
    onStart();
    let done;
    const work = new Promise((res) => { done = res; });
    const finish = () => { done(); onEnd(); };
    const run = () => {
      if (isClosed()) { finish(); return; }
      active++;
      Promise.resolve().then(() => (isClosed() ? undefined : f())).catch(onErr).then(() => {
        active--;
        pump();
        finish();
      });
    };
    if (active < MAX_LOADS) run();
    else queue.push(run);
    return work;
  };
  const cancel = () => {
    while (head < queue.length) queue[head++]();
    queue.length = 0;
    head = 0;
  };
  return { load, cancel };
}

// The page at once with fallbacks, then each boundary when its data is there. A ReadableStream of UTF-8.
export function renderToStream(view, ctx, props = {}, options = {}) {
  const { onError, signal: outerSignal, timeoutMs } = options;
  const reportErr = (e) => { if (!e?.[aborted]) (onError ?? onTaskError)(e); };
  const ac = new AbortController();
  let timer;
  let onOuterAbort;
  const cleanupTimers = () => {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    if (outerSignal && onOuterAbort) outerSignal.removeEventListener("abort", onOuterAbort);
  };
  if (outerSignal?.aborted) {
    const reason = outerSignal.reason ?? new Error("render aborted");
    return new ReadableStream({
      start(c) { c.error(reason); },
    });
  }
  const http = ctx.std$Http?.[abortSignal];
  const reqCtx = http ? Object.freeze({ ...ctx, std$Http: http(ac.signal) }) : ctx;
  // `ahead` is the length of the boundary HTML in `pending`; `rooms` are the boundaries that wait for it to shrink.
  let open = 0, closed = false, scheduled = false, draining = false, head = 0, ahead = 0, rooms = [], control, made;
  const pending = [], wakes = new Set();
  const write = (text) => { if (!closed) control.enqueue(encoder.encode(text)); };
  const ran = (key, more) => "<script" + made.mark + ">$bls(" + JSON.stringify(made.id).replace(/</g, "\\u003c") + "," + JSON.stringify(key) + (more ? ",1" : "") + ")</script>";
  const release = (b) => { b.content = b.error = b.log = b.waiting = b.missing = b.pending = null; };
  const tryClose = () => {
    if (!closed && !open && head === pending.length) {
      closed = true;
      cleanupTimers();
      control.close();
    }
  };
  const enter = () => { const all = rooms; rooms = []; for (const go of all) go(); };
  // Encode and enqueue queued resources and boundaries only while the reader wants more.
  const drain = () => {
    scheduled = false;
    if (draining || closed || !control) return;
    draining = true;
    try {
      while (!closed && control.desiredSize > 0 && head < pending.length) {
        let out = "";
        while (!closed && head < pending.length && out.length < BATCH) {
          const item = pending[head];
          pending[head++] = null;
          if (head === pending.length) { pending.length = 0; head = 0; }
          if (typeof item === "string") {
            ahead -= item.length;
            out += item;
          } else {
            const [key, data] = item;
            try {
              out += '<script type="application/json"' + attrOut("id", made.id + "-" + key) + made.mark + ">" + stateOut(data) + "</script>" + ran(key);
            } catch (e) { reportErr(e); }
          }
        }
        if (out) write(out);
      }
      if (ahead < BATCH) enter();
      tryClose();
    } finally {
      draining = false;
    }
  };
  const schedule = () => {
    if (!scheduled && !closed && control && control.desiredSize > 0) {
      scheduled = true;
      queueMicrotask(drain);
    }
  };
  const loader = makeLoader(() => { open++; }, () => { open--; tryClose(); }, () => closed, reportErr);
  const stream = {
    isClosed: () => closed,
    // The stream stays open until every task has ended and all queued items have been sent.
    task(f) {
      open++;
      // Later than the shell, which is still being made.
      const work = Promise.resolve().then(() => (closed ? undefined : f())).catch(reportErr);
      work.then(() => { open--; tryClose(); });
      return work;
    },
    load: loader.load,
    chunk(key, data) {
      if (closed) return;
      pending.push([key, data]);
      schedule();
    },
    failed: reportErr,
  };
  const follow = (boundaries) => {
    for (let i = 0; i < boundaries.length; i++) {
      const b = boundaries[i];
      boundaries[i] = null;
      stream.task(async () => {
        const parts = new Set();
        let ready = [], done = null, direct = null, directReady = false, wake = null, queued = false;
        const notify = () => {
          if (queued) return;
          queued = true;
          queueMicrotask(() => {
            queued = false;
            if (wake) { const w = wake; wake = null; wakes.delete(w); w(); }
          });
        };
        const watchPart = (p) => {
          if (parts.has(p)) return;
          parts.add(p);
          const r = p.wait;
          if (r.state) { ready.push(p); return; }
          r.arrived.then(() => {
            if (parts.has(p)) { ready.push(p); notify(); }
          });
        };
        const watchDirect = (r) => {
          if (!r || r === direct) return;
          direct = r;
          if (r.state) { directReady = true; return; }
          r.arrived.then(() => {
            if (direct === r) { directReady = true; notify(); }
          });
        };
        const collect = (list) => { for (let i = 0; i < list.length; i++) watchPart(list[i]); };
        collect(b.pending);
        watchDirect(b.missing[0]);
        while (!done && !closed) {
          if (!ready.length && !directReady && (parts.size || direct)) {
            await new Promise((res) => { wake = res; wakes.add(res); });
            if (closed) return;
          }
          if (ready.length) {
            const batch = ready;
            ready = [];
            for (let i = 0; i < batch.length; i++) {
              const p = batch[i];
              if (!parts.delete(p)) continue;
              try {
                const sub = runPart(p, p.fn, p.select);
                if (!sub) {
                  if (p.wait) watchPart(p);
                  collect(p.pending);
                }
              } catch (e) {
                if (e === FAILED) { done = failDone(b, lastFailedErr); break; }
                reportErr(e);
                done = failDone(b, e);
                break;
              }
            }
          }
          if (done || closed) break;
          if (directReady || (!parts.size && !direct)) {
            directReady = false;
            direct = null;
            // The parts have started every load they can. The HTML waits when a stopped reader has enough already.
            while (ahead >= BATCH && !closed) await new Promise((res) => rooms.push(res));
            if (closed) return;
            try {
              done = attempt(b);
            } catch (e) {
              reportErr(e);
              done = failDone(b, e);
            }
            if (!done) {
              collect(b.pending);
              watchDirect(b.missing[0]);
            }
          }
        }
        if (closed) return;
        const html = "<template" + attrOut("id", made.id + "-b" + b.id) + (done.kind === "x" ? (done.err ? attrOut("data-err", done.err) : "") + " data-bad" : "") + ">" + done.html + "</template>" + ran("b" + b.id, b.waiting.length);
        const next = b.waiting;
        release(b);
        ahead += html.length;
        pending.push(html);
        schedule();
        follow(next);
      });
    }
  };
  const abortStream = (reason) => {
    if (closed) return;
    closed = true;
    cleanupTimers();
    ac.abort(reason);
    loader.cancel();
    for (const w of wakes) w();
    wakes.clear();
    enter();
    pending.length = 0;
    head = 0;
    if (made?.page) made.page.waiting = made.page.log = null;
  };
  onOuterAbort = () => {
    const reason = outerSignal.reason ?? new Error("render aborted");
    abortStream(reason);
    try { control?.error(reason); } catch {}
  };
  if (outerSignal) {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  if (timeoutMs != null) {
    timer = setTimeout(() => {
      reportErr(new Error(`stream timeout after ${timeoutMs}ms`));
      abortStream();
      try { control?.close(); } catch {}
    }, timeoutMs);
  }
  // Render synchronous shell() BEFORE returning ReadableStream so sync traps propagate before HTTP 200.
  const meta = { status: 200, redirect: null, sent: false };
  try {
    made = shell(view, reqCtx, props, options, stream, meta);
  } catch (e) {
    abortStream();
    throw e;
  }
  meta.sent = true;
  let sendBody = true;
  if (!closed && options.onHead) {
    try {
      sendBody = options.onHead({ status: meta.redirect !== null ? 302 : meta.status, location: meta.redirect }) !== false;
    } catch (e) {
      abortStream();
      throw e;
    }
  }
  if (!sendBody) {
    abortStream();
    return new ReadableStream({ start(c) { c.close(); } });
  }
  return new ReadableStream({
    start(c) {
      control = c;
      if (closed) {
        try { c.error(ac.signal.reason ?? new Error("render aborted")); } catch {}
        return;
      }
      write(made.html);
      follow(made.page.waiting);
      if (head < pending.length) schedule();
      tryClose();
    },
    pull() { drain(); },
    cancel() { abortStream(); },
  });
}

// On a static page an island is marked, so that the browser finds it. On any other page it is an ordinary view.
export function islandOut(out, name, on, view, ctx, props) {
  const { stream } = part;
  if (!stream?.islands) {
    if (on === "client_only") {
      out.push('<template data-on="client_only"></template>');
      return;
    }
    return partOut(out, (o) => view(ctx, props)(o));
  }
  const b = logged((id) => {
    const data = {};
    // Keep chunks on the island itself so packing does not scan every resource on the page.
    return Object.assign(newPart(id, { ...stream, islands: null, chunk: (k, v) => { data[k] = v; } }, true), { data });
  });
  if (b.done) { out.push(b.html); return; }
  if (b.wait && !b.wait.state && !b.pending.length) { part.pending.push(b); return; }
  // Props can be getters, and what they read can be missing.
  let read, hasSlot = false;
  const sub = runPart(b, (o) => {
    read = { ...props };
    if (on === "client_only") {
      if (typeof read.children === "function") {
        hasSlot = true;
        const origChildren = read.children;
        delete read.children;
        o.push("<!--island-slot:" + b.id + "-->");
        origChildren(o);
        o.push("<!--/island-slot-->");
      }
      return;
    }
    if (typeof read.children === "function") {
      hasSlot = true;
      const origChildren = read.children;
      const renderProps = { ...read, children: (co) => { co.push("<!--island-slot:" + b.id + "-->"); origChildren(co); co.push("<!--/island-slot-->"); } };
      delete read.children;
      view(ctx, renderProps)(o);
    } else {
      view(ctx, read)(o);
    }
  }, out.select);
  if (!sub) { hold(b); return; }
  b.done = true;
  const prefix = on === "client_only" ? '<template data-on="client_only"></template>' : "";
  b.html = "<!--island:" + b.id + "-->" + prefix + sub.join("") + "<!--]-->";
  out.push(b.html);
  stream.islands.set(b.id, { name, on, props: read, data: b.data, ...(hasSlot ? { hasSlot: true } : {}) });
}

// A whole document, made once everything it loads has arrived. A load that fails fails the page: a mistake must not be
// kept in a file. Without islands the page has no JavaScript; with them, script takes them over (see takeIslands).
// Ids are paths of positions, so they give the order on the page.
function before(a, b) {
  const xs = a.split("."), ys = b.split(".");
  for (let i = 0; i < xs.length && i < ys.length; i++) if (xs[i] !== ys[i]) return +xs[i] < +ys[i];
  return xs.length < ys.length;
}
export async function renderToStatic(view, ctx, props = {}, { title = "", script } = {}) {
  const islands = new Map(), tasks = [], errors = [];
  let stopped = false;
  const loader = makeLoader(() => {}, () => {}, () => stopped);
  const stream = {
    whole: true,
    islands,
    load(f) { const work = loader.load(f); tasks.push(work); return work; },
    chunk() {},
    failed(error, id) {
      errors.push({ error, id });
      stopped = true;
      loader.cancel();
    },
    isClosed: () => false,
  };
  // The first failure in the order of the page, whatever order the loads ended in.
  const check = async () => {
    if (!errors.length) return;
    await Promise.all(tasks);
    throw errors.reduce((a, b) => (before(b.id, a.id) ? b : a)).error;
  };
  const now = ctx.std$Clock.now_ms(), page = newPart("0", stream, true), still = atTime(ctx, now);
  let html;
  try {
    while (html === undefined) {
      const out = newOut();
      page.next = 0;
      page.missing = [];
      page.pending = [];
      try {
        inPart(page, () => view(still, props)(out));
        if (!errors.length && !page.missing.length && !page.pending.length) {
          html = out.join("");
          break;
        }
      } catch (e) {
        if (e !== STOP) { await check(); throw e; }
      }
      await check();
      const waits = [];
      for (const r of page.missing) if (!r.state) waits.push(r.arrived);
      for (const p of page.pending) if (p.wait && !p.wait.state) waits.push(p.wait.arrived);
      if (waits.length) await Promise.race(waits);
      await check();
    }
    await Promise.all(tasks);
    await check();
  } finally {
    stopped = true;
    loader.cancel();
  }
  if (!/^<html[\s>]/.test(html)) {
    html = '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + textOut(title) + "</title></head><body>" + html + "</body></html>";
  }
  if (islands.size) {
    // The markers give the order on the page, and leave out islands that are not on it.
    const state = [];
    for (const [, id] of html.matchAll(/<!--island:([\d.]+)-->/g)) if (islands.has(id)) state.push({ id, ...islands.get(id) });
    const end = html.lastIndexOf("</body>"), at = end < 0 ? html.length : end;
    html = html.slice(0, at) + '<script type="application/json" id="bls-islands">' + stateOut({ now, islands: state }) + "</script>" +
      (script === undefined ? "" : '<script type="module"' + attrOut("src", script) + "></script>") + html.slice(at);
  }
  return "<!doctype html>\n" + html + "\n";
}
