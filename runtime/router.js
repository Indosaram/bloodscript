import { adopt, batch, insert, signal, untrack } from "./ui.js";
import { select } from "./select.js";
import { stateIn, stateOut } from "./html.js";
import { checkUrl } from "./services.js";
import { BsMap } from "./collections.js";

export const DATA_MIME = "application/x-bls-data";
export const DATA_CONTENT_TYPE = "application/x-bls-data; charset=utf-8";

const EMPTY_PARAMS = Object.freeze({});
const EMPTY_PARAM_NAMES = Object.freeze([]);
const PREFETCH_TTL_MS = 30_000;
const MAX_REDIRECTS = 10;

// ---------------------------------------------------------------------------
// Zero-RegExp URL & segment helpers
// ---------------------------------------------------------------------------

function normalizePathname(raw) {
  if (!raw || raw === "/") return "/";
  let end = raw.length;
  const qIdx = raw.indexOf("?");
  if (qIdx !== -1 && qIdx < end) end = qIdx;
  const hIdx = raw.indexOf("#");
  if (hIdx !== -1 && hIdx < end) end = hIdx;
  let path = end < raw.length ? raw.slice(0, end) : raw;
  if (!path || path === "/") return "/";
  if (path.charCodeAt(0) !== 47) path = "/" + path;
  while (path.length > 1 && path.charCodeAt(path.length - 1) === 47) {
    path = path.slice(0, -1);
  }
  return path;
}

function splitSegments(pathname) {
  if (pathname === "/" || pathname.length === 0) return [];
  const segments = [];
  let start = 1;
  const len = pathname.length;
  for (let i = 1; i <= len; i++) {
    if (i === len || pathname.charCodeAt(i) === 47) {
      if (i > start) {
        segments.push(pathname.slice(start, i));
      }
      start = i + 1;
    }
  }
  return segments;
}

function decodeSegment(seg) {
  if (seg.indexOf("%") === -1) return seg;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function isSafeUrl(to) {
  if (typeof to !== "string" || to.length === 0) return false;
  try {
    const res = checkUrl(to);
    return res !== false && res !== null;
  } catch {
    return false;
  }
}

function getBaseOrigin() {
  if (
    typeof globalThis.location !== "undefined" &&
    globalThis.location &&
    typeof globalThis.location.origin === "string" &&
    globalThis.location.origin !== "null"
  ) {
    return globalThis.location.origin;
  }
  return "http://localhost";
}

function parseRelativeUrl(input, baseHref) {
  const parsed = new URL(input, baseHref);
  const pathname = normalizePathname(parsed.pathname);
  const query = {};
  parsed.searchParams.forEach((value, key) => {
    query[key] = value;
  });
  const relUrl = pathname + parsed.search + parsed.hash;
  return {
    origin: parsed.origin,
    href: parsed.href,
    relUrl,
    pathname,
    search: parsed.search,
    hash: parsed.hash,
    query,
  };
}

// ---------------------------------------------------------------------------
// 1. Compile-Time Radix Segment Trie (Zero Runtime RegExp)
// ---------------------------------------------------------------------------

function createTrieNode() {
  return {
    staticChildren: null, // Map<string, TrieNode> | null
    paramChild: null,     // TrieNode | null
    catchAllLeaf: null,   // { route, paramNames } | null
    leaf: null,           // { route, paramNames } | null
  };
}

function classifySegment(seg) {
  const len = seg.length;
  if (len > 5 && seg.startsWith("[...") && seg.charCodeAt(len - 1) === 93) {
    return { kind: "catchall", name: seg.slice(4, len - 1) };
  }
  if (len > 1 && seg.charCodeAt(0) === 42) {
    return { kind: "catchall", name: seg.slice(1) };
  }
  if (len > 2 && seg.charCodeAt(0) === 91 && seg.charCodeAt(len - 1) === 93) {
    return { kind: "param", name: seg.slice(1, len - 1) };
  }
  if (len > 1 && seg.charCodeAt(0) === 58) {
    return { kind: "param", name: seg.slice(1) };
  }
  return { kind: "static", name: seg };
}

export function compileRoutes(routes) {
  const root = createTrieNode();
  const staticRoutes = new Map();

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    const pattern = normalizePathname(route.path ?? route.pattern ?? "/");
    const segments = splitSegments(pattern);

    let node = root;
    let isPureStatic = true;
    const paramNames = [];
    let isCatchAll = false;

    for (let s = 0; s < segments.length; s++) {
      const token = classifySegment(segments[s]);
      if (token.kind === "static") {
        if (node.staticChildren === null) {
          node.staticChildren = new Map();
        }
        let next = node.staticChildren.get(token.name);
        if (!next) {
          next = createTrieNode();
          node.staticChildren.set(token.name, next);
        }
        node = next;
      } else if (token.kind === "param") {
        isPureStatic = false;
        paramNames.push(token.name);
        if (node.paramChild === null) {
          node.paramChild = createTrieNode();
        }
        node = node.paramChild;
      } else {
        isPureStatic = false;
        isCatchAll = true;
        paramNames.push(token.name);
        if (node.catchAllLeaf === null) {
          node.catchAllLeaf = { route, paramNames };
        }
        break;
      }
    }

    if (!isCatchAll) {
      if (node.leaf === null) {
        node.leaf = {
          route,
          paramNames: paramNames.length === 0 ? EMPTY_PARAM_NAMES : paramNames,
        };
      }
      if (isPureStatic && !staticRoutes.has(pattern)) {
        staticRoutes.set(pattern, route);
      }
    }
  }

  return { root, staticRoutes };
}

function buildParams(paramNames, values) {
  const len = paramNames.length;
  if (len === 0) return EMPTY_PARAMS;
  const params = {};
  for (let i = 0; i < len; i++) {
    params[paramNames[i]] = values[i];
  }
  return params;
}

function matchNode(node, segments, index, captured) {
  // End of pathname segments
  if (index === segments.length) {
    if (node.leaf !== null) {
      return {
        route: node.leaf.route,
        params:
          node.leaf.paramNames.length === 0
            ? EMPTY_PARAMS
            : buildParams(node.leaf.paramNames, captured),
      };
    }
    return null;
  }

  const seg = segments[index];

  // Priority 1: Static segment (O(1) Map lookup)
  if (node.staticChildren !== null) {
    const staticChild = node.staticChildren.get(seg);
    if (staticChild !== undefined) {
      const hit = matchNode(staticChild, segments, index + 1, captured);
      if (hit !== null) return hit;
    }
  }

  // Priority 2: Param segment (O(depth))
  if (node.paramChild !== null) {
    const arr = captured === null ? [decodeSegment(seg)] : (captured.push(decodeSegment(seg)), captured);
    const hit = matchNode(node.paramChild, segments, index + 1, arr);
    if (hit !== null) return hit;
    if (captured !== null) arr.pop();
  }

  // Priority 3: Catch-all segment (1+ remaining segments)
  if (node.catchAllLeaf !== null) {
    let rest = decodeSegment(segments[index]);
    for (let i = index + 1; i < segments.length; i++) {
      rest += "/" + decodeSegment(segments[i]);
    }
    const arr = captured === null ? [rest] : (captured.push(rest), captured);
    const result = {
      route: node.catchAllLeaf.route,
      params: buildParams(node.catchAllLeaf.paramNames, arr),
    };
    if (captured !== null) arr.pop();
    return result;
  }

  return null;
}

export function matchRoute(tree, pathname) {
  const norm = normalizePathname(pathname);

  // Fast O(1) static path lookup: zero segment splitting, zero param allocation
  const staticHit = tree.staticRoutes.get(norm);
  if (staticHit !== undefined) {
    return { route: staticHit, params: EMPTY_PARAMS };
  }

  const segments = splitSegments(norm);
  return matchNode(tree.root, segments, 0, null);
}

export function paramsToBsMap(params) {
  const map = new BsMap();
  if (params) {
    for (const key in params) {
      if (Object.prototype.hasOwnProperty.call(params, key)) {
        map.entries.set(key, [key, params[key]]);
      }
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// 4. SPA Data Protocol Helpers
// ---------------------------------------------------------------------------

export function isDataRequest(headers) {
  if (!headers) return false;
  let accept = null;
  if (typeof headers.get === "function") {
    const raw = headers.get("accept");
    accept =
      raw && typeof raw === "object" && "tag" in raw
        ? raw.tag === 1
          ? raw._0
          : null
        : raw;
  } else if (typeof headers === "object") {
    if (typeof headers.accept === "string") {
      accept = headers.accept;
    } else if (typeof headers.Accept === "string") {
      accept = headers.Accept;
    } else {
      for (const key in headers) {
        if (
          Object.prototype.hasOwnProperty.call(headers, key) &&
          key.toLowerCase() === "accept" &&
          typeof headers[key] === "string"
        ) {
          accept = headers[key];
          break;
        }
      }
    }
  }
  return typeof accept === "string" && accept.toLowerCase().indexOf(DATA_MIME) !== -1;
}

export function formatDataResponse({
  status = 200,
  redirect = null,
  propsByRoute = {},
  head = null,
  data,
  errors,
} = {}) {
  const payload = { status, redirect, propsByRoute, head };
  if (data !== undefined) payload.data = data;
  if (errors !== undefined) payload.errors = errors;
  const body = stateOut(payload);
  return {
    status,
    headers: {
      "content-type": DATA_CONTENT_TYPE,
      vary: "Accept",
    },
    body,
  };
}

function getHeader(headers, name) {
  if (!headers) return null;
  const lower = name.toLowerCase();
  if (typeof headers.get === "function") {
    const raw = headers.get(lower);
    return raw && typeof raw === "object" && "tag" in raw ? (raw.tag === 1 ? raw._0 : null) : raw;
  }
  if (typeof headers === "object") {
    for (const key in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, key) && key.toLowerCase() === lower) {
        return typeof headers[key] === "string" ? headers[key] : null;
      }
    }
  }
  return null;
}

async function decodeDataPayload(response) {
  if (response == null) return null;
  if (typeof response === "string") {
    return stateIn(response);
  }
  if (typeof response.text === "function") {
    const text = await response.text();
    if (!text) return { status: response.status ?? 200, redirect: null, propsByRoute: {}, head: null };
    return stateIn(text);
  }
  if (typeof response.body === "string") {
    return stateIn(response.body);
  }
  return response;
}

// ---------------------------------------------------------------------------
// 2. Hybrid SSR + SPA Router
// ---------------------------------------------------------------------------

export function createRouter({
  tree,
  routes,
  basePath = "",
  initialUrl,
  initialProps = {},
  loadView,
  fetchData,
  onNavigate,
} = {}) {
  const sourceTree = tree ?? routes;
  const compiledTree = Array.isArray(sourceTree) ? compileRoutes(sourceTree) : sourceTree;
  const normBasePath = (() => {
    if (!basePath || basePath === "/") return "";
    let b = String(basePath).trim();
    if (!b || b === "/") return "";
    if (!b.startsWith("/")) b = "/" + b;
    while (b.length > 1 && b.endsWith("/")) b = b.slice(0, -1);
    return b;
  })();
  const stripBasePath = (p) => {
    if (!normBasePath) return p;
    if (p === normBasePath) return "/";
    if (p.startsWith(normBasePath + "/")) return p.slice(normBasePath.length) || "/";
    return null;
  };
  const matchPathname = (p) => {
    if (!compiledTree) return null;
    const stripped = stripBasePath(p);
    return stripped === null ? null : matchRoute(compiledTree, stripped);
  };
  const routeKeyOf = (route) => route?.id ?? route?.pattern ?? route?.path;
  const baseOrigin = getBaseOrigin();
  const startUrl =
    initialUrl ??
    (typeof globalThis.location !== "undefined" && globalThis.location
      ? globalThis.location.pathname + globalThis.location.search + globalThis.location.hash
      : "/");

  const initialParsed = parseRelativeUrl(startUrl, baseOrigin + "/");
  const initialMatch = matchPathname(initialParsed.pathname);

  const mkSig = (v) => { const s = signal(v); return [() => s.get(), (n) => s.set(n)]; };
  const [url, setUrl] = mkSig(initialParsed.relUrl);
  const [pathname, setPathname] = mkSig(initialParsed.pathname);
  const [params, setParams] = mkSig(initialMatch ? initialMatch.params : EMPTY_PARAMS);
  const [query, setQuery] = mkSig(initialParsed.query);
  const [navigating, setNavigating] = mkSig(false);
  const [matchedRoute, setMatchedRoute] = mkSig(initialMatch ? initialMatch.route : null);
  const [propsByRoute, setPropsByRoute] = mkSig(initialProps || {});
  const [viewsByRoute, setViewsByRoute] = mkSig({});

  const fetcher = fetchData ?? ((targetUrl, init) => globalThis.fetch(targetUrl, init));

  // Monotonic navigation ID & active AbortController for race cancellation
  let navId = 0;
  let activeController = null;
  let disposed = false;

  // Per-history-entry scroll position map
  const scrollPositions = new Map();
  let entrySeq = 0;
  const nextEntryKey = () => `bls_${++entrySeq}`;
  let currentEntryKey =
    (typeof globalThis.history !== "undefined" && globalThis.history?.state?.__blsKey) ||
    nextEntryKey();

  // Deduplicated prefetch cache: relUrl -> { dataPromise, viewPromise, timestamp }
  const prefetchCache = new Map();

  function saveCurrentScroll() {
    if (typeof globalThis.window !== "undefined" && globalThis.window) {
      scrollPositions.set(currentEntryKey, {
        x: globalThis.window.scrollX || 0,
        y: globalThis.window.scrollY || 0,
      });
    }
  }

  function applyScroll(hash, restoreKey, shouldScroll) {
    if (typeof globalThis.window === "undefined" || !globalThis.window) return;
    if (restoreKey && scrollPositions.has(restoreKey)) {
      const pos = scrollPositions.get(restoreKey);
      if (typeof globalThis.window.scrollTo === "function") {
        globalThis.window.scrollTo(pos.x, pos.y);
      }
      return;
    }
    if (!shouldScroll) return;
    if (hash && typeof globalThis.document !== "undefined" && globalThis.document) {
      const targetId = decodeSegment(hash.slice(1));
      const el = globalThis.document.getElementById?.(targetId);
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView();
        return;
      }
    }
    if (typeof globalThis.window.scrollTo === "function") {
      globalThis.window.scrollTo(0, 0);
    }
  }

  function applyHead(head) {
    if (!head || typeof globalThis.document === "undefined" || !globalThis.document) return;
    if (typeof head.title === "string") {
      globalThis.document.title = head.title;
    }
  }

  async function parseProtocolResponse(res, reqRelUrl) {
    if (res && typeof res === "object") {
      const contentType = getHeader(res.headers, "content-type");
      const isData = contentType === null || contentType.toLowerCase().includes(DATA_MIME);
      if (res.redirected && res.url) {
        const dest = new URL(res.url, baseOrigin + "/");
        const target =
          dest.origin === baseOrigin
            ? normalizePathname(dest.pathname) + dest.search
            : dest.href;
        const reqPath =
          reqRelUrl && reqRelUrl.includes("#")
            ? reqRelUrl.slice(0, reqRelUrl.indexOf("#"))
            : reqRelUrl;
        if (target !== reqPath) {
          return { status: 200, redirect: target, propsByRoute: {}, head: null };
        }
      }
      if (!isData) {
        if (res.status >= 300 && res.status < 400) {
          const loc = getHeader(res.headers, "location");
          if (loc) return { status: res.status, redirect: loc, propsByRoute: {}, head: null };
        }
        throw new Error(`Expected ${DATA_MIME} response (got ${contentType}, status ${res.status ?? "unknown"})`);
      }
    }
    return decodeDataPayload(res);
  }

  async function fetchRouteData(relUrl, abortSignal) {
    const res = await fetcher(relUrl, {
      method: "GET",
      headers: { Accept: DATA_MIME },
      signal: abortSignal,
    });
    return parseProtocolResponse(res, relUrl);
  }

  function loadRouteView(route) {
    if (!route) return Promise.resolve(null);
    const key = routeKeyOf(route);
    const existing = untrack(viewsByRoute)[key];
    if (existing !== undefined) return Promise.resolve(existing);
    if (typeof loadView === "function") return Promise.resolve(loadView(key, route));
    if (typeof route.load === "function") return Promise.resolve(route.load());
    return Promise.resolve(null);
  }

  function getWarmPrefetch(relUrl) {
    const entry = prefetchCache.get(relUrl);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > PREFETCH_TTL_MS) {
      prefetchCache.delete(relUrl);
      return null;
    }
    return entry;
  }

  async function navigate(to, opts = {}) {
    const {
      replace = false,
      scroll = true,
      _fromPopstate = false,
      _restoreKey = null,
      _redirectDepth = 0,
    } = opts;

    if (disposed) return { ok: false, aborted: true };
    if (!isSafeUrl(to)) return { ok: false, reason: "unsafe-url" };

    const currentBase = new URL(untrack(url), baseOrigin + "/").href;
    const parsed = parseRelativeUrl(to, currentBase);

    // Cross-origin check
    if (parsed.origin !== baseOrigin) {
      if (typeof globalThis.location !== "undefined" && globalThis.location) {
        if (replace && typeof globalThis.location.replace === "function") {
          globalThis.location.replace(parsed.href);
        } else {
          globalThis.location.href = parsed.href;
        }
      }
      return { ok: false, external: true };
    }

    if (!_fromPopstate) {
      saveCurrentScroll();
    }

    const myNavId = ++navId;
    if (activeController) {
      activeController.abort();
    }
    const controller = new AbortController();
    activeController = controller;

    const match = matchPathname(parsed.pathname);
    setNavigating(true);

    try {
      const warm = getWarmPrefetch(parsed.relUrl);
      if (warm) {
        prefetchCache.delete(parsed.relUrl);
      }

      // Fetch SPA data and route view chunk IN PARALLEL
      const dataPromise = warm
        ? warm.dataPromise
        : fetchRouteData(parsed.relUrl, controller.signal);
      const viewPromise = warm
        ? warm.viewPromise
        : match
          ? loadRouteView(match.route)
          : Promise.resolve(null);

      const [payload, view] = await Promise.all([dataPromise, viewPromise]);

      // Cancel stale in-flight navigation
      if (disposed || myNavId !== navId || controller.signal.aborted) {
        return { ok: false, aborted: true };
      }

      // Handle server-initiated redirect
      if (payload && payload.redirect) {
        if (_redirectDepth >= MAX_REDIRECTS) {
          throw new Error(`Exceeded maximum redirect depth (${MAX_REDIRECTS})`);
        }
        return navigate(payload.redirect, {
          replace: true,
          scroll,
          _redirectDepth: _redirectDepth + 1,
        });
      }

      batch(() => {
        setUrl(parsed.relUrl);
        setPathname(parsed.pathname);
        setParams(match ? match.params : EMPTY_PARAMS);
        setQuery(parsed.query);
        setMatchedRoute(match ? match.route : null);
        if (payload && payload.propsByRoute !== undefined) {
          setPropsByRoute(payload.propsByRoute);
        }
        if (match && view !== null && view !== undefined) {
          const prevViews = untrack(viewsByRoute);
          const key = routeKeyOf(match.route);
          if (prevViews[key] !== view) {
            setViewsByRoute({ ...prevViews, [key]: view });
          }
        }
        setNavigating(false);
      });

      if (payload && payload.head) {
        applyHead(payload.head);
      }

      if (typeof onNavigate === "function") {
        onNavigate({
          route: match ? match.route : null,
          params: match ? match.params : EMPTY_PARAMS,
          pathname: parsed.pathname,
          propsByRoute: payload?.propsByRoute,
          view,
        });
      }

      // History update
      if (!_fromPopstate && typeof globalThis.history !== "undefined" && globalThis.history) {
        if (replace) {
          globalThis.history.replaceState?.({ __blsKey: currentEntryKey }, "", parsed.relUrl);
        } else {
          currentEntryKey = nextEntryKey();
          globalThis.history.pushState?.({ __blsKey: currentEntryKey }, "", parsed.relUrl);
        }
      } else if (_fromPopstate && _restoreKey) {
        currentEntryKey = _restoreKey;
      }

      applyScroll(parsed.hash, _fromPopstate ? _restoreKey : null, scroll);

      return { ok: true, status: payload?.status ?? 200, route: match?.route ?? null };
    } catch (err) {
      if (disposed || myNavId !== navId || controller.signal.aborted || err?.name === "AbortError") {
        return { ok: false, aborted: true };
      }
      setNavigating(false);
      throw err;
    } finally {
      if (myNavId === navId && activeController === controller) {
        activeController = null;
      }
    }
  }

  function prefetch(to) {
    if (disposed || !isSafeUrl(to)) return null;
    const currentBase = new URL(untrack(url), baseOrigin + "/").href;
    const parsed = parseRelativeUrl(to, currentBase);
    if (parsed.origin !== baseOrigin) return null;

    const existing = getWarmPrefetch(parsed.relUrl);
    if (existing) return existing;

    const match = matchPathname(parsed.pathname);
    const dataPromise = fetchRouteData(parsed.relUrl, undefined).catch((err) => {
      prefetchCache.delete(parsed.relUrl);
      throw err;
    });
    const viewPromise = (match ? loadRouteView(match.route) : Promise.resolve(null)).catch((err) => {
      prefetchCache.delete(parsed.relUrl);
      throw err;
    });
    dataPromise.catch(() => {});
    viewPromise.catch(() => {});

    const entry = {
      dataPromise,
      viewPromise,
      timestamp: Date.now(),
    };
    prefetchCache.set(parsed.relUrl, entry);
    return entry;
  }

  async function submitAction(actionUrl, formData, { method = "POST" } = {}) {
    if (disposed) return { status: 0, redirect: null, data: null, errors: null };
    if (!isSafeUrl(actionUrl)) {
      throw new Error(`Unsafe action URL: ${actionUrl}`);
    }

    const currentBase = new URL(untrack(url), baseOrigin + "/").href;
    const parsed = parseRelativeUrl(actionUrl, currentBase);
    if (parsed.origin !== baseOrigin) {
      throw new Error(`Cross-origin action URL rejected: ${actionUrl}`);
    }

    const upperMethod = String(method).toUpperCase();
    const init = {
      method: upperMethod,
      headers: { Accept: DATA_MIME },
    };
    if (upperMethod !== "GET" && upperMethod !== "HEAD") {
      init.body = formData;
    }

    const myNavId = navId;
    setNavigating(true);
    let revalController = null;
    let actionResult = null;
    try {
      const res = await fetcher(parsed.relUrl, init);
      const payload = (await parseProtocolResponse(res, parsed.relUrl)) || {};
      const result = {
        status: payload.status ?? res?.status ?? 200,
        redirect: payload.redirect ?? null,
        data: payload.data ?? null,
        errors: payload.errors ?? null,
      };
      actionResult = result;

      if (disposed || myNavId !== navId) {
        return result;
      }

      if (result.redirect) {
        await navigate(result.redirect, { replace: false });
        return result;
      }

      // Automatically revalidate active route loaders
      const activeRelUrl = untrack(url);
      prefetchCache.delete(activeRelUrl);
      revalController = new AbortController();
      if (activeController) activeController.abort();
      activeController = revalController;
      const revalidated = await fetchRouteData(activeRelUrl, revalController.signal);

      if (disposed || myNavId !== navId || revalController.signal.aborted) {
        return result;
      }

      if (revalidated && revalidated.redirect) {
        await navigate(revalidated.redirect, { replace: true });
        return result;
      }

      batch(() => {
        if (revalidated && revalidated.propsByRoute !== undefined) {
          setPropsByRoute(revalidated.propsByRoute);
        }
        setNavigating(false);
      });
      if (revalidated && revalidated.head) {
        applyHead(revalidated.head);
      }

      return result;
    } catch (err) {
      if (revalController && (disposed || myNavId !== navId || revalController.signal.aborted || err?.name === "AbortError")) {
        return actionResult ?? { status: 0, redirect: null, data: null, errors: null };
      }
      if (!disposed && myNavId === navId) setNavigating(false);
      throw err;
    } finally {
      if (revalController && activeController === revalController) {
        activeController = null;
      }
    }
  }

  function hasMatch(to) {
    if (!compiledTree) return true;
    if (!isSafeUrl(to)) return false;
    const currentBase = new URL(untrack(url), baseOrigin + "/").href;
    const parsed = parseRelativeUrl(to, currentBase);
    if (parsed.origin !== baseOrigin) return false;
    return matchPathname(parsed.pathname) !== null;
  }

  function onPopState(e) {
    if (disposed) return;
    const target =
      typeof globalThis.location !== "undefined" && globalThis.location
        ? globalThis.location.pathname + globalThis.location.search + globalThis.location.hash
        : "/";
    navigate(target, {
      _fromPopstate: true,
      _restoreKey: e?.state?.__blsKey ?? null,
      scroll: true,
    }).catch(() => {});
  }

  if (
    typeof globalThis.window !== "undefined" &&
    globalThis.window &&
    typeof globalThis.window.addEventListener === "function"
  ) {
    globalThis.window.addEventListener("popstate", onPopState);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    prefetchCache.clear();
    scrollPositions.clear();
    if (
      typeof globalThis.window !== "undefined" &&
      globalThis.window &&
      typeof globalThis.window.removeEventListener === "function"
    ) {
      globalThis.window.removeEventListener("popstate", onPopState);
    }
  }

  if (typeof adopt === "function") {
    try {
      adopt(dispose);
    } catch {
      // Allow standalone router instantiation outside a reactive owner
    }
  }

  return {
    url,
    pathname,
    params,
    query,
    navigating,
    matchedRoute,
    propsByRoute,
    viewsByRoute,
    navigate,
    prefetch,
    submitAction,
    hasMatch,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// 3. Link Click Handling, O(1) Active-Link Selector & <Outlet/>
// ---------------------------------------------------------------------------

export function handleLinkClick(router, e, href, opts = {}) {
  if (!e) return false;
  if (e.defaultPrevented) return false;
  if (e.button !== undefined && e.button !== 0) return false;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;

  const anchor = e.target?.closest?.("a") ?? e.currentTarget;
  const target = opts.target ?? anchor?.getAttribute?.("target");
  if (target && target !== "_self") return false;
  if (opts.download || anchor?.hasAttribute?.("download")) return false;

  if (!isSafeUrl(href)) return false;

  const baseOrigin = getBaseOrigin();
  const currentBase =
    typeof router?.url === "function"
      ? new URL(untrack(router.url), baseOrigin + "/").href
      : baseOrigin + "/";
  const parsed = new URL(href, currentBase);
  if (parsed.origin !== baseOrigin) return false;

  if (typeof router?.hasMatch === "function" && !router.hasMatch(href)) return false;

  e.preventDefault?.();
  Promise.resolve(router.navigate(href, opts)).catch(() => {});
  return true;
}

export function isActiveSelector(router) {
  const isSelected = select(router.pathname);
  return (href) => isSelected(normalizePathname(href));
}

export function outlet(el, start, router, depth = 0, ctx = {}) {
  return insert(el, start, () => {
    const matched = router.matchedRoute();
    if (!matched) return null;

    const chain = Array.isArray(matched.chain) ? matched.chain : [matched];
    const activeRoute = chain[depth];
    if (!activeRoute) return null;

    const views = router.viewsByRoute ? router.viewsByRoute() : {};
    const key = activeRoute.id ?? activeRoute.pattern ?? activeRoute.path;
    let view = views[key] ?? activeRoute.view ?? activeRoute.component ?? null;
    if (view && typeof view === "object" && typeof view.default === "function") {
      view = view.default;
    }
    if (typeof view !== "function") return view;

    const allProps = router.propsByRoute();
    const props = allProps ? allProps[key] : undefined;

    return view({
      router,
      route: activeRoute,
      params: router.params(),
      query: router.query(),
      props,
      depth,
      ctx,
    });
  });
}
