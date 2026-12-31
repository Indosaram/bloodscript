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
export function eachOut(out, items, key, body) {
  const seen = new Set();
  for (const x of items) {
    const k = key(x);
    if (seen.has(k)) trap("duplicate_key", String(k));
    seen.add(k);
    body(x)(out);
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
      r.value = { tag: 1, _0: await load() };
      stream.chunk("r" + id, { v: r.value });
      r.state = 1;
    } catch (e) {
      r.value = None;
      r.state = 2;
      stream.chunk("r" + id, {});
      onTaskError(e);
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
function shell(view, ctx, props, { id = "app", nonce, script }, stream) {
  const now = ctx.std$Clock.now_ms(), out = newOut(), page = newPart("0", stream);
  inPart(page, () => view(Object.freeze({ ...ctx, std$Clock: { ...ctx.std$Clock, now_ms: () => now } }), props)(out));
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
const reveal = "$bs=(a,k)=>{const e=document.getElementById(a),t=document.getElementById(a+'-'+k),i=k.slice(1);if(e.$arrive)return e.$arrive(k);if(k[0]!='b')return;" +
  "const w=document.createTreeWalker(e,128);let m,n,d=0;while((m=w.nextNode())&&m.data!='?'+i);if(!m)return;" +
  "while((n=m.nextSibling)&&(d||n.data!=']'||n.nodeType!=8)){if(n.nodeType==8)d+=n.data=='['?1:n.data==']'?-1:0;n.remove()}" +
  "m.data=(t.dataset.bad==null?'!':'x')+i;m.after(t.content)}";

const encoder = new TextEncoder();
const BATCH = 16384;

// The page at once with fallbacks, then each boundary when its data is there. A ReadableStream of UTF-8.
export function renderToStream(view, ctx, props = {}, options = {}) {
  let open = 0, closed = false, scheduled = false, draining = false, head = 0, control, made;
  const pending = [];
  const write = (text) => { if (!closed) control.enqueue(encoder.encode(text)); };
  const ran = (key) => "<script" + made.mark + ">$bs(" + JSON.stringify(made.id).replace(/</g, "\\u003c") + "," + JSON.stringify(key) + ")</script>";
  const tryClose = () => {
    if (!closed && !open && head === pending.length) {
      closed = true;
      control.close();
    }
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
          if (Array.isArray(item)) {
            const [key, data] = item;
            try {
              out += '<script type="application/json"' + attrOut("id", made.id + "-" + key) + made.mark + ">" + stateOut(data) + "</script>" + ran(key);
            } catch (e) { onTaskError(e); }
          } else {
            let done;
            try { done = attempt(item); } catch (e) { onTaskError(e); open--; continue; }
            if (!done) { watch(item); continue; }
            out += "<template" + attrOut("id", made.id + "-b" + item.id) + (done.kind === "x" ? " data-bad" : "") + ">" + done.html + "</template>" + ran("b" + item.id);
            follow(item.waiting);
            open--;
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
    // The stream stays open until every task has ended and all queued items have been sent.
    task(f) {
      open++;
      // Later than the shell, which is still being made.
      const work = Promise.resolve().then(f).catch(onTaskError);
      work.then(() => { open--; tryClose(); });
      return work;
    },
    chunk(key, data) {
      if (closed) return;
      pending.push([key, data]);
      schedule();
    },
  };
  const watch = (b) => {
    b.missing.arrived.then(() => {
      if (closed) return;
      pending.push(b);
      schedule();
    });
  };
  const follow = (boundaries) => {
    for (const b of boundaries) {
      open++;
      watch(b);
    }
  };
  return new ReadableStream({
    start(c) {
      control = c;
      made = shell(view, ctx, props, options, stream);
      write(made.html);
      follow(made.page.waiting);
      tryClose();
    },
    pull() { drain(); },
    cancel() {
      closed = true;
      pending.length = 0;
      head = 0;
    },
  });
}
