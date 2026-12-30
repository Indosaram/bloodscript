// Views as HTML on the server, and the data the browser needs to take over the page.
import { BsMap, BsSet } from "./collections.js";
import { None, trap } from "./core.js";
import { signal } from "./ui.js";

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
export const waiting = () => ({ value: signal(None), loading: signal(true) });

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

// Everything read from the clock while rendering is one moment, which the browser uses again for its first rendering.
export function renderToString(view, ctx, props = {}, { id = "app", nonce, script } = {}) {
  const now = ctx.std$Clock.now_ms();
  const out = [];
  out.select = [];
  view(Object.freeze({ ...ctx, std$Clock: { ...ctx.std$Clock, now_ms: () => now } }), props)(out);
  const mark = nonce === undefined ? "" : attrOut("nonce", nonce);
  return "<div" + attrOut("id", id) + ">" + out.join("") + '</div><script type="application/json"' + attrOut("id", id + "-state") + mark + ">" +
    stateOut({ now, props }) + "</script>" + (script === undefined ? "" : '<script type="module"' + mark + attrOut("src", script) + "></script>");
}
