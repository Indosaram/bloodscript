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
    if (marks) out.push("<!--[-->");
    putOut(out, body(x));
    if (marks) out.push("<!--]-->");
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
const addAll = (to, from) => { for (let i = 0; i < from.length; i++) to.push(from[i]); };
const newPart = (id, stream, boundary, catches) => ({ id, stream, boundary, catches, log: [], next: 0, waiting: [], missing: null, need: null, islands: null, done: null });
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
      r.value = { tag: 1, _0: await load() };
      stream.chunk("r" + id, { v: r.value });
      r.state = 1;
    } catch (e) {
      r.value = None;
      r.state = 2;
      r.error = e;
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
  const { stream } = part, whole = stream && stream.whole;
  const b = logged((id) => newPart(id, stream, true, Boolean(error)));
  if (whole && b.done) {
    out.push("<!--" + b.done.kind + b.id + "-->" + b.done.html);
    if (b.done.islands.length) addAll(part.islands, b.done.islands);
    return;
  }
  b.content = content;
  b.error = error;
  const done = attempt(b);
  if (done) {
    out.push("<!--" + done.kind + b.id + "-->" + done.html);
    if (whole) {
      b.done = { kind: done.kind, html: done.html, islands: b.islands };
      if (b.islands.length) addAll(part.islands, b.islands);
    } else part.waiting.push(...b.waiting);
  } else if (whole) {
    addAll(part.need, b.need);
  } else {
    out.push("<!--?" + b.id + "-->" + alone(fallback));
    part.waiting.push(b);
  }
}
// The boundary's HTML, or null when it reads something that is not there yet.
function attempt(b) {
  const out = newOut(), whole = b.stream && b.stream.whole;
  b.next = 0;
  b.waiting = [];
  b.missing = null;
  if (whole) { b.need = []; b.islands = []; }
  try {
    inPart(b, () => putOut(out, b.content));
    if (whole && b.need.length) return null;
    return { kind: "!", html: out.join("") };
  } catch (e) {
    b.waiting = [];
    if (e === STOP) {
      if (whole && b.missing) b.need.push(b.missing);
      return null;
    }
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

// The page at once with fallbacks, then each boundary when its data is there. A ReadableStream of UTF-8.
export function renderToStream(view, ctx, props = {}, options = {}) {
  const encoder = new TextEncoder();
  let open = 0, closed = false, control, made;
  const write = (text) => { if (!closed) control.enqueue(encoder.encode(text)); };
  const ran = (key) => "<script" + made.mark + ">$bls(" + JSON.stringify(made.id).replace(/</g, "\\u003c") + "," + JSON.stringify(key) + ")</script>";
  const stream = {
    // The stream stays open until every task has ended.
    task(f) {
      open++;
      // Later than the shell, which is still being made.
      const work = Promise.resolve().then(f).catch(onTaskError);
      work.then(() => { if (!--open && !closed) { closed = true; control.close(); } });
      return work;
    },
    chunk(key, v) {
      write('<script type="application/json"' + attrOut("id", made.id + "-" + key) + made.mark + ">" + stateOut(v) + "</script>" + ran(key));
    },
    failed: onTaskError,
  };
  const follow = (boundaries) => {
    for (const b of boundaries) stream.task(async () => {
      let done = null;
      while (!done && !closed) {
        await b.missing.arrived;
        done = attempt(b);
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
    cancel() { closed = true; },
  });
}

// On a static page an island is marked, so that the browser finds it. On any other page it is an ordinary view.
export function islandOut(out, name, on, view, ctx, props) {
  const { stream } = part;
  if (!stream?.islands) return view(ctx, props)(out);
  const b = logged((id) => newPart(id, { ...stream, islands: null }, true));
  if (b.done) {
    out.push(b.done.html);
    part.islands.push([b.id, b.done.island]);
    return;
  }
  // Props can be getters, and what they read can be missing.
  props = { ...props };
  const sub = Object.assign([], { select: out.select.slice() });
  b.next = 0;
  b.missing = null;
  b.need = [];
  try {
    inPart(b, () => view(ctx, props)(sub));
  } catch (e) {
    if (e !== STOP) throw e;
    if (b.missing) b.need.push(b.missing);
  }
  if (b.need.length) { addAll(part.need, b.need); return; }
  const html = "<!--island:" + b.id + "-->" + sub.join("") + "<!--]-->";
  const island = { name, on, props };
  b.done = { html, island };
  out.push(html);
  part.islands.push([b.id, island]);
}

// A whole document, made once everything it loads has arrived. A load that fails fails the page: a mistake must not be
// kept in a file. Without islands the page has no JavaScript; with them, script takes them over (see takeIslands).
export async function renderToStatic(view, ctx, props = {}, { title = "", script } = {}) {
  const sent = new Map(), islands = new Map(), tasks = [], errors = [], queue = [];
  let active = 0, head = 0;
  const drain = () => {
    while (head < queue.length) queue[head++]();
    queue.length = 0;
    head = 0;
  };
  const pump = () => {
    if (errors.length) { drain(); return; }
    while (active < MAX_LOADS && head < queue.length) {
      const next = queue[head++];
      if (head === queue.length) { queue.length = 0; head = 0; }
      next();
    }
  };
  // Runs resource loads under the concurrency limit, starting queued loads in page order.
  const load = (f) => {
    let done;
    const work = new Promise((res) => { done = res; });
    const run = () => {
      if (errors.length) { done(); return; }
      active++;
      Promise.resolve().then(f).catch((e) => errors.push(e)).then(() => { active--; pump(); done(); });
    };
    tasks.push(work);
    if (errors.length) done();
    else if (active < MAX_LOADS) run();
    else queue.push(run);
    return work;
  };
  const stream = {
    whole: true,
    islands,
    task: load,
    load,
    chunk: (key, v) => sent.set(key, v),
    failed: (e) => { errors.push(e); drain(); },
  };
  const now = ctx.std$Clock.now_ms(), page = newPart("0", stream, true), still = atTime(ctx, now);
  let html;
  while (html === undefined) {
    const out = newOut();
    page.next = 0;
    page.missing = null;
    page.need = [];
    page.islands = [];
    try {
      inPart(page, () => view(still, props)(out));
      if (!page.need.length) html = out.join("");
    } catch (e) {
      if (e !== STOP) {
        if (page.need.length) await Promise.all(page.need.map((r) => r.arrived));
        for (const r of page.need) if (r.state === 2) throw r.error;
        throw errors.length ? errors[0] : e;
      }
      if (page.missing) page.need.push(page.missing);
    }
    if (page.need.length) {
      await Promise.all(page.need.map((r) => r.arrived));
      for (const r of page.need) if (r.state === 2) throw r.error;
    }
    if (errors.length) throw errors[0];
  }
  await Promise.all(tasks);
  if (errors.length) throw errors[0];
  for (const [id, i] of page.islands) islands.set(id, i);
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
