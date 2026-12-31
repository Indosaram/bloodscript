// Services that work wherever fetch and timers do, and the browser's own.
import { Fail, trap } from "./core.js";

export const message = (e) => String(e?.message ?? e);
// Internal symbols so renderToStream can abort open GET requests without changing std$Http's shape.
export const abortSignal = Symbol("bls.abortSignal");
export const aborted = Symbol("bls.aborted");

// A server gives its own "fetch" to answer requests to itself, which have no host, without the network.
export function sharedServices({ httpTimeoutMs = 30000, fetch = (...args) => globalThis.fetch(...args) } = {}) {
  const request = async (url, init, outer) => {
    const timeout = AbortSignal.timeout(httpTimeoutMs);
    const signal = outer ? AbortSignal.any([timeout, outer]) : timeout;
    try {
      const r = await fetch(url, { ...init, signal });
      return { status: r.status, body: (await r.text()).toWellFormed() };
    } catch (e) {
      const err = new Fail(timeout.aborted ? { tag: 1 } : { tag: 0, _0: message(e) });
      if (outer?.aborted && !timeout.aborted) err[aborted] = true;
      throw err;
    }
  };
  return {
    std$Clock: {
      now_ms: () => Date.now(),
      sleep_ms: (ms) => new Promise((done) => { setTimeout(done, ms); }),
    },
    std$Random: { next_f64: () => Math.random() },
    std$Http: {
      get: (url) => request(url),
      post: (url, body) => request(url, { method: "POST", body }),
      [abortSignal]: (outer) => ({
        get: (url) => request(url, undefined, outer),
        post: (url, body) => request(url, { method: "POST", body }),
      }),
    },
    std$UnsafeJs: { eval: (code) => String((0, eval)(code)).toWellFormed() },
  };
}

// Browsers ignore control characters and spaces when they read a scheme.
export function checkUrl(url) {
  if (/^(javascript|data|vbscript):/i.test(url.replace(/[\u0000-\u0020\u007f-\u00a0]/g, ""))) trap("panic", "refused URL " + url);
  return url;
}

export const browserServices = (options) => Object.freeze({
  ...sharedServices(options),
  std$Dom: {
    set_title: (title) => { document.title = title; },
    focus: (id) => { document.getElementById(id)?.focus(); },
    location: () => location.href,
    navigate: (url) => { location.assign(checkUrl(url)); },
  },
});
