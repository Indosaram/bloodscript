// Views as HTML on the server, whole or in parts, and the data the browser needs to take over the page.
import { BsMap, BsSet } from "./collections.js";
import { None, onTaskError, trap } from "./core.js";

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
    partOut(out, (o) => {
      if (marks) o.push("<!--[-->");
      putOut(o, body(x));
      if (marks) o.push("<!--]-->");
    });
  }
}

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
  if (Array.isArray(v)) return ["a", v.map(encode)];
  if (v instanceof BsMap) return ["m", Array.from(v.entries, ([k, e]) => [encode(k), encode(e[0]), encode(e[1])])];
  if (v instanceof BsSet) return ["s", Array.from(v.entries, ([k, x]) => [encode(k), encode(x)])];
  if (v instanceof Uint8Array) return ["b", Array.from(v)];
  if (v instanceof Float64Array) return ["d", Array.from(v, encode)];
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)]));
}
function decode(v) {
  if (typeof v !== "object") return v;
  if (!Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
  const [kind, data] = v;
  switch (kind) {
    case "n": return BigInt(data);
    case "f": return Number(data);
    case "a": return data.map(decode);
    case "b": return Uint8Array.from(data);
    case "d": return Float64Array.from(data, decode);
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
// Caps concurrent resource loads per render so large pages do not fan out unboundedly.
const MAX_LOADS = 16;
const newPart = (id, stream, boundary, catches) => ({ id, stream, boundary, catches, log: [], next: 0, waiting: [], missing: [], pending: [] });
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
  if (stream) r.arrived = stream.load(async () => {
    try {
      r.value = { tag: 1, _0: await load() };
      stream.chunk("r" + id, { v: r.value });
      r.state = 1;
    } catch (e) {
      r.value = None;
      r.state = 2;
      stream.chunk("r" + id, {});
      stream.failed(e);
    }
  });
  return r;
});
function read(r) {
  if (part.boundary && !r.state) { part.missing.push(r); throw STOP; }
  if (part.catches && r.state === 2) throw FAILED;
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
  } else {
    if (p.wait) part.pending.push(p);
    for (let i = 0; i < p.pending.length; i++) part.pending.push(p.pending[i]);
  }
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
    part.missing.push(...b.missing);
    part.pending.push(...b.pending);
    if (b.missing.length) throw STOP;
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
const reveal = "$bls=(a,k)=>{const e=document.getElementById(a),t=document.getElementById(a+'-'+k),i=k.slice(1);if(e.$arrive)return e.$arrive(k);if(k[0]!='b')return;" +
  "const w=document.createTreeWalker(e,128);let m,n,d=0;while((m=w.nextNode())&&m.data!='?'+i);if(!m)return;" +
  "while((n=m.nextSibling)&&(d||n.data!=']'||n.nodeType!=8)){if(n.nodeType==8)d+=n.data=='['?1:n.data==']'?-1:0;n.remove()}" +
  "m.data=(t.dataset.bad==null?'!':'x')+i;m.after(t.content)}";

// Runs resource loads under the per-render concurrency limit, starting queued loads in page order.
function makeLoader(onStart, onEnd, isClosed) {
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
      Promise.resolve().then(f).catch(onTaskError).then(() => {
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
  const encoder = new TextEncoder();
  const wakes = new Set();
  let open = 0, closed = false, control, made;
  const write = (text) => { if (!closed) control.enqueue(encoder.encode(text)); };
  const ran = (key) => "<script" + made.mark + ">$bls(" + JSON.stringify(made.id).replace(/</g, "\\u003c") + "," + JSON.stringify(key) + ")</script>";
  const loader = makeLoader(() => { open++; }, () => { if (!--open && !closed) { closed = true; control.close(); } }, () => closed);
  const stream = {
    // The stream stays open until every task has ended.
    task(f) {
      open++;
      // Later than the shell, which is still being made.
      const work = Promise.resolve().then(f).catch(onTaskError);
      work.then(() => { if (!--open && !closed) { closed = true; control.close(); } });
      return work;
    },
    load: loader.load,
    chunk(key, v) {
      write('<script type="application/json"' + attrOut("id", made.id + "-" + key) + made.mark + ">" + stateOut(v) + "</script>" + ran(key));
    },
    failed: onTaskError,
  };
  const follow = (boundaries) => {
    for (const b of boundaries) stream.task(async () => {
      const pending = new Set();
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
        if (pending.has(p)) return;
        pending.add(p);
        const r = p.wait;
        if (r.state) { ready.push(p); return; }
        r.arrived.then(() => {
          if (pending.has(p)) { ready.push(p); notify(); }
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
        if (!ready.length && !directReady && (pending.size || direct)) {
          await new Promise((res) => { wake = res; wakes.add(res); });
          if (closed) return;
        }
        if (ready.length) {
          const batch = ready;
          ready = [];
          for (let i = 0; i < batch.length; i++) {
            const p = batch[i];
            if (!pending.delete(p)) continue;
            try {
              const sub = runPart(p, p.fn, p.select);
              if (!sub) {
                if (p.wait) watchPart(p);
                collect(p.pending);
              }
            } catch (e) {
              if (e === FAILED) { done = { kind: "x", html: alone(b.error) }; break; }
              throw e;
            }
          }
        }
        if (done || closed) break;
        if (directReady || (!pending.size && !direct)) {
          directReady = false;
          direct = null;
          done = attempt(b);
          if (!done) {
            collect(b.pending);
            watchDirect(b.missing[0]);
          }
        }
      }
      if (closed) return;
      write("<template" + attrOut("id", made.id + "-b" + b.id) + (done.kind === "x" ? " data-bad" : "") + ">" + done.html + "</template>" + ran("b" + b.id));
      follow(b.waiting);
    });
  };
  return new ReadableStream({
    start(c) {
      control = c;
      made = shell(view, ctx, props, options, stream);
      write(made.html);
      stream.task(() => follow(made.page.waiting));
    },
    cancel() {
      closed = true;
      loader.cancel();
      for (const w of wakes) w();
      wakes.clear();
    },
  });
}

// On a static page an island is marked, so that the browser finds it. On any other page it is an ordinary view.
export function islandOut(out, name, on, view, ctx, props) {
  const { stream } = part;
  if (!stream?.islands) return partOut(out, (o) => view(ctx, props)(o));
  const b = logged((id) => newPart(id, { ...stream, islands: null }, true));
  // Props can be getters, and what they read can be missing.
  props = { ...props };
  b.next = 0;
  b.missing = [];
  b.pending = [];
  out.push("<!--island:" + b.id + "-->");
  try {
    inPart(b, () => view(ctx, props)(out));
  } catch (e) {
    if (e === STOP) part.missing.push(...b.missing);
    throw e;
  }
  if (b.pending.length) {
    part.pending.push(...b.pending);
    return;
  }
  out.push("<!--]-->");
  stream.islands.set(b.id, { name, on, props });
}

// A whole document, made once everything it loads has arrived. A load that fails fails the page: a mistake must not be
// kept in a file. Without islands the page has no JavaScript; with them, script takes them over (see takeIslands).
export async function renderToStatic(view, ctx, props = {}, { title = "", script } = {}) {
  const sent = new Map(), islands = new Map(), tasks = [], errors = [];
  let stopped = false;
  const loader = makeLoader(() => {}, () => {}, () => stopped);
  const stream = {
    whole: true,
    islands,
    load(f) { const work = loader.load(f); tasks.push(work); return work; },
    chunk: (key, v) => sent.set(key, v),
    failed: (e) => errors.push(e),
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
        if (errors.length) throw errors[0];
        if (!page.missing.length && !page.pending.length) {
          html = out.join("");
          break;
        }
      } catch (e) {
        if (e !== STOP) throw errors.length ? errors[0] : e;
      }
      if (errors.length) throw errors[0];
      const waits = [];
      for (const r of page.missing) if (!r.state) waits.push(r.arrived);
      for (const p of page.pending) if (p.wait && !p.wait.state) waits.push(p.wait.arrived);
      if (waits.length) await Promise.race(waits);
      if (errors.length) throw errors[0];
    }
    await Promise.all(tasks);
    if (errors.length) throw errors[0];
  } finally {
    stopped = true;
    loader.cancel();
  }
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
