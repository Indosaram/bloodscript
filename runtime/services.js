// Services that work wherever fetch and timers do, and the browser's own.
import { Fail, None, trap } from "./core.js";
import { adopt, batch } from "./ui.js";

export const message = (e) => String(e?.message ?? e);
// Internal symbols so renderToStream can abort open GET/HEAD requests without changing std$Http's shape.
export const abortSignal = /*#__PURE__*/ Symbol("bls.abortSignal");
export const aborted = /*#__PURE__*/ Symbol("bls.aborted");

function readHeaders(headers) {
  const out = [];
  if (!headers) return out;
  const setCookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : null;
  if (typeof headers.entries === "function") {
    for (const [k, v] of headers.entries()) {
      const low = String(k).toLowerCase();
      if (setCookies && low === "set-cookie") continue;
      out.push([low, String(v).toWellFormed()]);
    }
  }
  if (setCookies) {
    for (const c of setCookies) out.push(["set-cookie", String(c).toWellFormed()]);
  }
  return out;
}

export function stdClock() {
  return {
    now_ms: () => Date.now(),
    sleep_ms: (ms) => new Promise((done) => { setTimeout(done, ms); }),
  };
}

export function stdRandom() {
  return { next_f64: () => Math.random() };
}

export function stdUnsafeJs() {
  return { eval: (code) => String((0, eval)(code)).toWellFormed() };
}

// Browsers ignore control characters and spaces when they read a scheme.
export function checkUrl(url) {
  if (/^(javascript|data|vbscript):/i.test(url.replace(/[\u0000-\u0020\u007f-\u00a0]/g, ""))) trap("panic", "refused URL " + url);
  return url;
}

export function stdDom() {
  const here = () => location.pathname + location.search + location.hash;
  return {
    set_title: (title) => { document.title = title; },
    focus: (id) => { document.getElementById(id)?.focus(); },
    location: () => location.href,
    navigate: (url) => { location.assign(checkUrl(url)); },
    // The page stays. An address that is there already makes no second entry for Back.
    push_url: (url) => { if (new URL(url, location.href).href !== location.href) history.pushState(null, "", url); },
    replace_url: (url) => { history.replaceState(null, "", url); },
    // Back and Forward. f needs no services, so it gets none. Ends with the view or the effect that called it.
    on_url: (f) => {
      const go = () => { batch(() => f(undefined, here())); };
      addEventListener("popstate", go);
      adopt(() => removeEventListener("popstate", go));
    },
  };
}

// A server gives its own "fetch" to answer requests to itself, which have no host, without the network.
export function stdHttp({ httpTimeoutMs = 30000, fetch = (...args) => globalThis.fetch(...args) } = {}) {
  const send = async (method, url, headers, body, outer) => {
    const m = String(method || "GET").toUpperCase();
    const safe = m === "GET" || m === "HEAD";
    const timeout = AbortSignal.timeout(httpTimeoutMs);
    const signal = outer && safe ? AbortSignal.any([timeout, outer]) : timeout;
    const init = { method: m, signal };
    if (body !== undefined && body !== "") init.body = body;
    try {
      if (headers && headers.length > 0) {
        const h = new Headers();
        for (const [k, v] of headers) h.append(k, v);
        init.headers = h;
      }
      const r = await fetch(url, init);
      return {
        status: r.status,
        body: (await r.text()).toWellFormed(),
        headers: readHeaders(r.headers),
        status_text: String(r.statusText ?? "").toWellFormed(),
      };
    } catch (e) {
      const err = new Fail(timeout.aborted ? { tag: 1 } : { tag: 0, _0: message(e) });
      if (outer && safe && outer.aborted && !timeout.aborted) err[aborted] = true;
      throw err;
    }
  };
  return {
    get: (url) => send("GET", url, undefined, undefined, undefined),
    post: (url, body) => send("POST", url, undefined, body, undefined),
    request: (method, url, headers = [], body = "") => send(method, url, headers, body, undefined),
    [abortSignal]: (outer) => ({
      get: (url) => send("GET", url, undefined, undefined, outer),
      post: (url, body) => send("POST", url, undefined, body, undefined),
      request: (method, url, headers = [], body = "") => send(method, url, headers, body, outer),
    }),
  };
}

export function Response_header(res, name) {
  if (!res?.headers) return None;
  const want = String(name).toLowerCase();
  for (const [k, v] of res.headers) {
    if (k.toLowerCase() === want) return { tag: 1, _0: v };
  }
  return None;
}

export function sharedServices(options = {}) {
  return {
    std$Clock: stdClock(),
    std$Random: stdRandom(),
    std$Http: stdHttp(options),
    std$UnsafeJs: stdUnsafeJs(),
  };
}

export const browserServices = (options) => Object.freeze({
  ...sharedServices(options),
  std$Dom: stdDom(),
});
