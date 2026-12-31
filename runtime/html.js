// Views as HTML on the server, whole or in parts, and the data the browser needs to take over the page.
import { BsMap, BsSet } from "./collections.js";
import { None, onTaskError, trap } from "./core.js";
import { aborted, abortSignal } from "./services.js";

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
export function eachOut(out, items, key, body, marks) {
  const seen = new Set();
  for (const x of items) {
    const k = key(x);
    if (seen.has(k)) trap("duplicate_key", String(k));
    seen.add(k);
    if (marks) out.push("<!--[-->");
    putOut(out, body(x));
    if (marks) out.push("<!--]-->");
  }
}

// Bytes and Float64Array are sent as base64 of their little-endian bytes when shorter than plain JSON.
// Every Node, Bun, and browser platform supported here is little-endian.
const toB64 = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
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
let part = null;
const STOP = {}, FAILED = {};
const newPart = (id, stream, boundary, catches) => ({ id, stream, boundary, catches, log: [], next: 0, waiting: [], missing: null });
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
  const { stream } = part, r = { value: None, state: 0, arrived: null, isLoading: () => (read(r), !r.state), get: () => (read(r), r.value) };
  if (stream) r.arrived = stream.task(async () => {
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
      if (e?.[aborted]) return;
      stream.chunk("r" + id, {});
      stream.failed(e);
    }
  });
  return r;
});
function read(r) {
  if (part.boundary && !r.state) { part.missing = r; throw STOP; }
  if (part.catches && r.state === 2) throw FAILED;
}
const alone = (f) => { const out = newOut(); inPart(newPart("", null), () => putOut(out, f())); return out.join(""); };
const newOut = () => Object.assign([], { select: [] });

export function suspenseOut(out, content, fallback, error) {
  const { stream } = part, b = logged((id) => newPart(id, stream, true, Boolean(error)));
  b.content = content;
  b.error = error;
  const done = attempt(b);
  if (done) {
    out.push("<!--" + done.kind + b.id + "-->" + done.html);
    part.waiting.push(...b.waiting);
  } else if (stream?.whole) {
    part.missing = b.missing;
    throw STOP;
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
  try {
    inPart(b, () => putOut(out, b.content));
    return { kind: "!", html: out.join("") };
  } catch (e) {
    b.waiting = [];
    if (e === STOP) return null;
    if (e === FAILED) return { kind: "x", html: alone(b.error) };
    throw e;
  }
}

// Everything read from the clock while rendering is one moment, which the browser uses again for its first rendering.
const atTime = (ctx, now) => Object.freeze({ ...ctx, std$Clock: { ...ctx.std$Clock, now_ms: () => now } });
function shell(view, ctx, props, { id = "app", nonce, script }, stream) {
  const now = ctx.std$Clock.now_ms(), out = newOut(), page = newPart("0", stream);
  inPart(page, () => view(atTime(ctx, now), props)(out));
  const mark = nonce === undefined ? "" : attrOut("nonce", nonce);
  const html = "<div" + attrOut("id", id) + ">" + out.join("") + '</div><script type="application/json"' + attrOut("id", id + "-state") + mark + ">" +
    stateOut({ now, props, stream: Boolean(stream) }) + "</script>" +
    (stream ? "<script" + mark + ">" + reveal + "</script>" : "") +
    // While the page is still arriving, WebKit does not run a script with a src, not even an async one, but it does this.
    (script === undefined ? "" : stream ? "<script" + mark + ">import(" + JSON.stringify(script).replace(/</g, "\\u003c") + ")</script>" : '<script type="module"' + mark + attrOut("src", script) + "></script>");
  return { html, page, mark, id };
}
export const renderToString = (view, ctx, props = {}, options = {}) => shell(view, ctx, props, options).html;

// Puts a boundary's content in place of its fallback, or hands it to the app if that has already taken over the page.
// Indexes pending marker comments once per app root (and any nested ones in revealed templates) to avoid rescanning.
const reveal = "$bls=(a,k,r)=>{const e=document.getElementById(a);if(e.$arrive)return e.$b=0,e.$arrive(k);if(k[0]!='b')return;" +
  "const t=document.getElementById(a+'-'+k),i=k.slice(1),x=(p,o)=>{for(let w=document.createTreeWalker(p,128),c,s;c=w.nextNode();)(s=c.data)[0]=='?'&&o.set(s.slice(1),c);return o};" +
  "const b=e.$b||=x(e,new Map),m=b.get(i);if(!m)return;b.delete(i);" +
  "let n,d=0;while((n=m.nextSibling)&&(d||n.data!=']'||n.nodeType!=8)){if(n.nodeType==8)d+=n.data=='['?1:n.data==']'?-1:0;n.remove()}" +
  "r&&x(t.content,b);m.data=(t.dataset.bad==null?'!':'x')+i;m.after(t.content)}";

const encoder = new TextEncoder();
const BATCH = 16384;

// The page at once with fallbacks, then each boundary when its data is there. A ReadableStream of UTF-8.
export function renderToStream(view, ctx, props = {}, options = {}) {
  const ac = new AbortController();
  const http = ctx.std$Http?.[abortSignal];
  const reqCtx = http ? Object.freeze({ ...ctx, std$Http: http(ac.signal) }) : ctx;
  let open = 0, closed = false, scheduled = false, draining = false, head = 0, ahead = 0, control, made;
  const pending = [];
  const write = (text) => { if (!closed) control.enqueue(encoder.encode(text)); };
  const ran = (key, more) => "<script" + made.mark + ">$bls(" + JSON.stringify(made.id).replace(/</g, "\\u003c") + "," + JSON.stringify(key) + (more ? ",1" : "") + ")</script>";
  const release = (b) => { b.content = b.error = b.log = b.waiting = b.missing = null; };
  const report = (e) => { if (!e?.[aborted]) onTaskError(e); };
  const tryClose = () => {
    if (!closed && !open && head === pending.length) {
      closed = true;
      control.close();
    }
  };
  // The HTML of a boundary, or "" when it failed or waits for another load, which this starts.
  const arrived = (b) => {
    let done;
    try { done = attempt(b); } catch (e) { onTaskError(e); open--; return ""; }
    if (!done) { watch(b); return ""; }
    const html = "<template" + attrOut("id", made.id + "-b" + b.id) + (done.kind === "x" ? " data-bad" : "") + ">" + done.html + "</template>" + ran("b" + b.id, b.waiting.length);
    const next = b.waiting;
    release(b);
    follow(next);
    open--;
    return html;
  };
  // Encode and enqueue queued resources and ready boundaries only while the reader wants more.
  const drain = () => {
    scheduled = false;
    if (draining || closed) return;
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
          } else if (Array.isArray(item)) {
            const [key, data] = item;
            try {
              out += '<script type="application/json"' + attrOut("id", made.id + "-" + key) + made.mark + ">" + stateOut(data) + "</script>" + ran(key);
            } catch (e) { onTaskError(e); }
          } else {
            out += arrived(item);
          }
        }
        if (out) write(out);
      }
      tryClose();
    } finally {
      draining = false;
    }
  };
  const schedule = () => {
    if (!scheduled && !closed && control.desiredSize > 0) {
      scheduled = true;
      queueMicrotask(drain);
    }
  };
  const stream = {
    isClosed: () => closed,
    // The stream stays open until every task has ended and all queued items have been sent.
    task(f) {
      open++;
      // Later than the shell, which is still being made.
      const work = Promise.resolve().then(() => (closed ? undefined : f())).catch(report);
      work.then(() => { open--; tryClose(); });
      return work;
    },
    chunk(key, data) {
      if (closed) return;
      pending.push([key, data]);
      schedule();
    },
    failed: onTaskError,
  };
  const watch = (b) => {
    b.missing.arrived.then(() => {
      if (closed) return;
      // Loads that depend on this one start now, but a reader that has stopped gets only a little HTML made ahead.
      if (ahead < BATCH) {
        const html = arrived(b);
        if (html) { ahead += html.length; pending.push(html); }
      } else pending.push(b);
      schedule();
      tryClose();
    });
  };
  const follow = (boundaries) => {
    for (let i = 0; i < boundaries.length; i++) {
      open++;
      watch(boundaries[i]);
      boundaries[i] = null;
    }
  };
  return new ReadableStream({
    start(c) {
      control = c;
      made = shell(view, reqCtx, props, options, stream);
      write(made.html);
      follow(made.page.waiting);
      tryClose();
    },
    pull() { drain(); },
    cancel() {
      closed = true;
      ac.abort();
      pending.length = 0;
      head = 0;
      if (made?.page) made.page.waiting = made.page.log = null;
    },
  });
}

// On a static page an island is marked, so that the browser finds it. On any other page it is an ordinary view.
export function islandOut(out, name, on, view, ctx, props) {
  const { stream } = part;
  if (!stream?.islands) return view(ctx, props)(out);
  const b = logged((id) => newPart(id, { ...stream, islands: null }, true));
  // Props can be getters, and what they read can be missing.
  props = { ...props };
  b.next = 0;
  out.push("<!--island:" + b.id + "-->");
  try { inPart(b, () => view(ctx, props)(out)); } catch (e) { part.missing = b.missing; throw e; }
  out.push("<!--]-->");
  stream.islands.set(b.id, { name, on, props });
}

// A whole document, made once everything it loads has arrived. A load that fails fails the page: a mistake must not be
// kept in a file. Without islands the page has no JavaScript; with them, script takes them over (see takeIslands).
export async function renderToStatic(view, ctx, props = {}, { title = "", script } = {}) {
  const sent = new Map(), islands = new Map(), tasks = [], errors = [];
  const stream = {
    whole: true,
    islands,
    task(f) { const work = Promise.resolve().then(f); tasks.push(work); return work; },
    chunk: (key, v) => sent.set(key, v),
    failed: (e) => errors.push(e),
    isClosed: () => false,
  };
  const now = ctx.std$Clock.now_ms(), page = newPart("0", stream, true), still = atTime(ctx, now);
  let html;
  while (html === undefined) {
    const out = newOut();
    page.next = 0;
    try {
      inPart(page, () => view(still, props)(out));
      html = out.join("");
    } catch (e) {
      if (e !== STOP) throw errors.length ? errors[0] : e;
      await page.missing.arrived;
    }
    if (errors.length) throw errors[0];
  }
  await Promise.all(tasks);
  if (errors.length) throw errors[0];
  if (!/^<html[\s>]/.test(html)) {
    html = '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + textOut(title) + "</title></head><body>" + html + "</body></html>";
  }
  if (islands.size) {
    const state = Array.from(islands, ([id, i]) => ({ id, ...i, data: Object.fromEntries([...sent].filter(([k]) => k.startsWith("r" + id + "."))) }));
    const end = html.lastIndexOf("</body>"), at = end < 0 ? html.length : end;
    html = html.slice(0, at) + '<script type="application/json" id="bls-islands">' + stateOut({ now, islands: state }) + '</script><script type="module"' + attrOut("src", script) + "></script>" + html.slice(at);
  }
  return "<!doctype html>\n" + html + "\n";
}
