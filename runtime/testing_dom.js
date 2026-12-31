import { batch, dispose, mount, scope } from "./ui.js";
import { noCtx } from "./core.js";
import { install as installDom, document as shimDocument, PageEvent } from "./dom.js";

export async function setupDomEnv() {
  if (typeof globalThis.document === "undefined" || !globalThis.document?.body) {
    installDom();
    if (typeof globalThis.Event === "undefined") {
      globalThis.Event = PageEvent;
    }
    if (typeof globalThis.MouseEvent === "undefined") {
      globalThis.MouseEvent = PageEvent;
    }
    if (typeof globalThis.Element === "undefined") {
      globalThis.Element = shimDocument.body.constructor;
    }
    if (typeof globalThis.HTMLInputElement === "undefined") {
      globalThis.HTMLInputElement = shimDocument.body.constructor;
    }
  }
  return () => {
    if (globalThis.document?.body) {
      globalThis.document.body.textContent = "";
    }
  };
}

function resolveHandler(fetchHandler) {
  if (typeof fetchHandler === "function") return fetchHandler;
  if (fetchHandler && typeof fetchHandler.fetch === "function") {
    return fetchHandler.fetch.bind(fetchHandler);
  }
  if (fetchHandler?.default) {
    return resolveHandler(fetchHandler.default);
  }
  throw new TypeError(
    "TestHttp_request expected a fetch handler function or an object with a fetch() method"
  );
}

function buildRequest(req) {
  if (req instanceof Request) return req;

  if (typeof req === "string") {
    const url = /^https?:\/\//i.test(req)
      ? req
      : new URL(req, "http://localhost").toString();
    return new Request(url, { method: "GET" });
  }

  const opts = req && typeof req === "object" ? req : {};
  const base = opts.baseUrl || "http://localhost";
  const rawUrl = opts.url ?? opts.path ?? "/";
  const url = /^https?:\/\//i.test(rawUrl)
    ? new URL(rawUrl)
    : new URL(rawUrl, base);

  if (opts.query) {
    const params =
      opts.query instanceof URLSearchParams
        ? opts.query
        : new URLSearchParams(opts.query);
    for (const [k, v] of params.entries()) {
      url.searchParams.append(k, v);
    }
  }

  const headers = new Headers(opts.headers || {});
  let body = opts.body;

  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
  }

  const method = (opts.method || (body !== undefined ? "POST" : "GET")).toUpperCase();
  const init = { method, headers };
  if (body !== undefined && method !== "GET" && method !== "HEAD") {
    init.body = body;
  }

  return new Request(url.toString(), init);
}

function isBsBody(b) {
  return (
    b !== null &&
    typeof b === "object" &&
    (b.tag === 0 || b.tag === 1 || b.tag === 2 || b.tag === 3)
  );
}

function toWebHeaders(h) {
  if (!h) return undefined;
  if (h instanceof Headers) return h;
  const out = new Headers();
  if (typeof h.entries === "function") {
    for (const [k, v] of h.entries()) {
      out.append(String(k), String(v));
    }
    return out;
  }
  if (Array.isArray(h)) {
    for (const pair of h) {
      if (Array.isArray(pair)) {
        out.append(String(pair[0]), String(pair[1]));
      }
    }
    return out;
  }
  if (typeof h === "object") {
    if ("_map" in h || "_raw" in h) {
      if (h._map instanceof Map) {
        for (const [k, vals] of h._map.entries()) {
          if (Array.isArray(vals)) {
            for (const v of vals) out.append(String(k), String(v));
          } else if (vals !== undefined && vals !== null) {
            out.append(String(k), String(vals));
          }
        }
        return out;
      }
      if (h._raw) {
        return toWebHeaders(h._raw);
      }
      return out;
    }
    for (const [k, v] of Object.entries(h)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        for (const item of v) out.append(String(k), String(item));
      } else {
        out.append(String(k), String(v));
      }
    }
  }
  return out;
}

export async function TestHttp_request(fetchHandler, req = "/") {
  const handler = resolveHandler(fetchHandler);
  const request = buildRequest(req);
  const result = await handler(request);

  if (result instanceof Response) {
    return result;
  }

  if (result && typeof result === "object") {
    const status = typeof result.status === "number" ? result.status : 200;
    const headers = toWebHeaders(result.headers);
    let body;
    if (typeof result.status === "number" && isBsBody(result.body)) {
      switch (result.body.tag) {
        case 0:
          body = null;
          break;
        case 1:
          body = String(result.body._0 ?? "");
          break;
        case 2:
          body =
            result.body._0 instanceof Uint8Array
              ? result.body._0
              : new Uint8Array(result.body._0 ?? []);
          break;
        case 3:
          body = result.body._0 ?? null;
          break;
      }
    } else if (result.body === undefined || result.body === null) {
      body = null;
    } else if (
      typeof result.body === "string" ||
      result.body instanceof Uint8Array ||
      (typeof ReadableStream !== "undefined" && result.body instanceof ReadableStream)
    ) {
      body = result.body;
    } else {
      body = JSON.stringify(result.body);
    }
    if (status === 204 || status === 205 || status === 304) {
      body = null;
    }
    return new Response(body, { status, headers });
  }

  return new Response(result == null ? null : String(result), { status: 200 });
}

export function renderTest(view, ctx, props = {}) {
  if (typeof document === "undefined" || !document.body) {
    throw new Error("renderTest requires a DOM environment with document.body");
  }

  const container = document.createElement("div");
  document.body.appendChild(container);

  const resolvedCtx =
    ctx !== undefined ? ctx : typeof noCtx === "function" ? noCtx() : noCtx;
  let rootScope = null;
  batch(() => {
    rootScope = scope(() => {
      const vnode = typeof view === "function" ? view(resolvedCtx, props) : view;
      mount(container, null, vnode);
    });
  });

  let disposed = false;

  const isDomElement = (x) =>
    x != null &&
    typeof x === "object" &&
    (x.nodeType === 1 || (typeof Element !== "undefined" && x instanceof Element));

  const resolveElement = (target, fallbackSelector = null) => {
    if (isDomElement(target)) return target;
    if (typeof target === "string") {
      const el = container.querySelector(target);
      if (!el) {
        throw new Error(`Element not found for selector: ${target}`);
      }
      return el;
    }
    if (fallbackSelector) {
      const el = container.querySelector(fallbackSelector);
      if (!el) {
        throw new Error(`Element not found for selector: ${fallbackSelector}`);
      }
      return el;
    }
    throw new TypeError("Target must be a CSS selector string or DOM Element");
  };

  const query = (selector) => container.querySelector(selector);

  const queryAll = (selector) => Array.from(container.querySelectorAll(selector));

  const text = (selector) => {
    const el = selector === undefined ? container : query(selector);
    return el ? el.textContent ?? "" : "";
  };

  const flush = async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  const click = async (target) => {
    const el = resolveElement(target);
    if (typeof el.click === "function") {
      el.click();
    } else {
      const EvCtor = typeof MouseEvent === "function" ? MouseEvent : PageEvent;
      el.dispatchEvent(
        new EvCtor("click", { bubbles: true, cancelable: true, composed: true })
      );
    }
    await flush();
  };

  const input = async (target, value) => {
    const el = resolveElement(target);
    const isInput =
      el.localName === "input" ||
      el.tagName === "INPUT" ||
      (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement);
    if (
      isInput &&
      (el.type === "checkbox" || el.type === "radio") &&
      typeof value === "boolean"
    ) {
      el.checked = value;
    } else if ("value" in el) {
      el.value = String(value);
    }
    const EvCtor = typeof Event === "function" ? Event : PageEvent;
    el.dispatchEvent(
      new EvCtor("input", { bubbles: true, cancelable: true, composed: true })
    );
    el.dispatchEvent(
      new EvCtor("change", { bubbles: true, cancelable: true, composed: true })
    );
    await flush();
  };

  const submit = async (target) => {
    const el = resolveElement(target, "form");
    const form = el.tagName === "FORM" ? el : el.closest?.("form") || el;
    const EvCtor =
      typeof SubmitEvent === "function"
        ? SubmitEvent
        : typeof Event === "function"
          ? Event
          : PageEvent;
    const ev = new EvCtor("submit", { bubbles: true, cancelable: true });
    form.dispatchEvent(ev);
    await flush();
  };

  const unmount = () => {
    if (disposed) return;
    disposed = true;
    try {
      if (rootScope) {
        dispose(rootScope);
        rootScope = null;
      }
    } finally {
      container.textContent = "";
      if (container.isConnected) {
        container.remove();
      }
    }
  };

  return {
    container,
    query,
    queryAll,
    text,
    click,
    input,
    submit,
    flush,
    unmount,
  };
}
