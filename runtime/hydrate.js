// Take over what the server or the build rendered: a whole page, or the islands of a static one.
import { withPart } from "./async.js";
import { onTaskError } from "./core.js";
import { stateIn } from "./html.js";
import { batch, dispose, nextNode, place, put, scope, withCursor } from "./ui.js";

// Services whose clock shows the time of rendering while `still.first` is set.
function standStill(ctx, now) {
  const real = ctx.std$Clock, still = { first: true };
  still.ctx = Object.freeze({ ...ctx, std$Clock: { ...real, now_ms: () => (still.first ? now : real.now_ms()) } });
  return still;
}

function mountRoot(el, view, ctx, props, done, take) {
  let root;
  try {
    batch(() => {
      const go = () => {
        scope((n) => { root = n; view(ctx, props)(el, null); });
        if (take && nextNode()) throw new Error("extra nodes");
      };
      take ? withCursor(el.firstChild, go) : go();
      done?.();
    });
  } catch (e) {
    if (root) dispose(root);
    throw e;
  }
  return () => { dispose(root); el.textContent = ""; };
}

// Show a view in an element. Returns a function that takes it away.
export const renderTo = (el, view, ctx, props = {}, done) => mountRoot(el, view, ctx, props, done, false);

// Take over existing DOM nodes made by SSR. Resets cursor BEFORE batch() flushes effects.
export const hydrateIn = (el, view, ctx, props = {}, done) => mountRoot(el, view, ctx, props, done, true);

// Mount a client-only view, consuming SSR's <template data-on="client_only"> placeholder when hydrating.
export function clientOnly(el, start, view) {
  const at = place(el, start), mark = nextNode();
  if (mark?.nodeType === 1 && (mark.localName === "template" || mark.tagName === "TEMPLATE") && (mark.getAttribute?.("data-on") ?? mark.dataset?.on) === "client_only") {
    const next = mark.nextSibling;
    mark.remove();
    withCursor(undefined, () => withPart(null, "", () => put(view, { parent: at.parent, before: next })));
    withCursor(next);
    return;
  }
  put(view, at);
}

export function hydrate(view, ctx, { id = "app" } = {}) {
  const el = document.getElementById(id), state = document.getElementById(id + "-state");
  if (!state) throw new Error(`#${id}-state missing (needs script)`);
  const { now, props, stream, data } = stateIn(state.textContent), still = standStill(ctx, now), waits = new Map();
  const arrive = (key) => { const f = waits.get(key); waits.delete(key); f?.(); };
  const page = (stream || data) && {
    waits,
    late: stream ? [] : null,
    read(key) {
      if (data && Object.hasOwn(data, key)) return data[key];
      if (!stream) return undefined;
      const sent = document.getElementById(id + "-" + key);
      if (sent && !sent.nextSibling && document.readyState === "loading") return undefined;
      return sent && key[0] === "r" ? stateIn(sent.textContent) : sent;
    },
    sameTime(f) { still.first = true; try { f(); } finally { still.first = false; } },
  };
  const end = () => { for (const k of [...waits.keys()]) arrive(k); };
  el.$arrive = arrive;
  try {
    const stop = withPart(page, "0", () => hydrateIn(el, view, still.ctx, props, () => { still.first = false; }));
    if (page?.late) batch(() => { for (const early of page.late) early.set(false); });
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", end, { once: true }); else end();
    return () => { waits.clear(); stop(); };
  } catch (e) {
    console.error("could not take over the page, so it is shown again:", e);
    still.first = false;
    waits.clear();
    el.textContent = "";
    return renderTo(el, view, ctx, props);
  }
}

// `views` loads the view of each island by name. A view is not loaded before its island asks for it.
// Returns a root dispose() function cancelling pending observers/listeners and unmounting hydrated islands.
export function takeIslands(views, ctx) {
  const el = document.getElementById("bls-islands");
  if (!el) return () => {};
  const { now, islands } = stateIn(el.textContent);
  const starts = new Map(), walk = document.createTreeWalker(document.documentElement, 128);
  while (walk.nextNode()) if (walk.currentNode.data.startsWith("island:")) starts.set(walk.currentNode.data.slice(7), walk.currentNode);
  const cleanups = [];
  const mounted = [];
  let disposed = false;
  for (const island of islands) {
    const start = starts.get(island.id);
    if (!start) continue;
    const cancel = whenReady(island.on, start, () => {
      if (disposed) return;
      views[island.name]().then((view) => {
        if (disposed) return;
        const stop = takeIsland(start, view, ctx, now, island);
        if (stop) mounted.push(stop);
      }).catch((e) => onTaskError(e));
    });
    if (cancel) cleanups.push(cancel);
  }
  return () => {
    disposed = true;
    for (const c of cleanups) c();
    cleanups.length = 0;
    for (const m of mounted) m();
    mounted.length = 0;
  };
}

function whenReady(on, start, f) {
  if (on === "idle") {
    // Safari has no requestIdleCallback.
    if (globalThis.requestIdleCallback) {
      const id = requestIdleCallback(f);
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(f, 200);
    return () => clearTimeout(id);
  }
  if (on === "interaction") {
    const { before } = placeOf(start);
    const els = [];
    for (let n = start.nextSibling; n && n !== before; n = n.nextSibling) if (n.nodeType === 1) els.push(n);
    if (!els.length) { f(); return null; }
    const evs = ["click", "focusin", "pointerenter"];
    let done = false;
    const off = () => { for (const el of els) for (const ev of evs) el.removeEventListener(ev, hit); };
    const hit = () => { if (done) return; done = true; off(); f(); };
    for (const el of els) for (const ev of evs) el.addEventListener(ev, hit, { once: true });
    return off;
  }
  if (on && on.startsWith("media:")) {
    const q = on.slice(6).trim();
    if (typeof matchMedia === "function" && q) {
      const mql = matchMedia(q);
      if (mql.matches) { f(); return null; }
      const hit = (e) => { if (e.matches) { mql.removeEventListener("change", hit); f(); } };
      mql.addEventListener("change", hit);
      return () => mql.removeEventListener("change", hit);
    }
    f();
    return null;
  }
  const seen = [];
  if (on === "visible") {
    const { before } = placeOf(start);
    for (let n = start.nextSibling; n && n !== before; n = n.nextSibling) if (n.nodeType === 1) seen.push(n);
  }
  // Without an element there is nothing to watch.
  if (!seen.length) { f(); return null; }
  const watch = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    watch.disconnect();
    f();
  });
  for (const el of seen) watch.observe(el);
  return () => watch.disconnect();
}

// What lies between the island's comment and its end, whose nodes may contain such parts too.
const placeOf = (start) => withCursor(start, () => place(null, start));

// Adopt static children wrapped in <!--island-slot:ID-->...<!--/island-slot--> as a passthrough ViewNode block.
function findIslandSlot(start, before, id) {
  const marker = "island-slot:" + id;
  let slotStart = null;
  const walk = document.createTreeWalker(start.parentNode, 128);
  walk.currentNode = start;
  while (walk.nextNode()) {
    if (walk.currentNode === before) break;
    if (walk.currentNode.data === marker) { slotStart = walk.currentNode; break; }
  }
  if (!slotStart) return null;
  let slotEnd = null;
  for (let n = slotStart.nextSibling, depth = 0; n; n = n.nextSibling) {
    if (n.nodeType === 8) {
      if (n.data.startsWith("island-slot:")) depth++;
      else if (n.data === "/island-slot") {
        if (depth === 0) { slotEnd = n; break; }
        depth--;
      }
    }
  }
  if (!slotEnd) return null;
  const nodes = [];
  for (let n = slotStart.nextSibling; n && n !== slotEnd; n = n.nextSibling) nodes.push(n);
  return { slotStart, slotEnd, nodes };
}

function takeIsland(start, view, ctx, now, { id, on, props, data, hasSlot }) {
  const at = placeOf(start), still = standStill(ctx, now);
  const page = { waits: new Map(), read: (key) => data?.[key], sameTime: (f) => f() };
  const slot = hasSlot ? findIslandSlot(start, at.before, id) : null;
  const hydratedProps = slot ? {
    ...props,
    children: (parent, before) => {
      if (nextNode() !== undefined) {
        if (nextNode() === slot.slotStart) {
          withCursor(slot.slotEnd.nextSibling);
        }
        return slot.slotStart;
      }
      for (const n of slot.nodes) parent.insertBefore(n, before);
      return slot.nodes[0] ?? before;
    },
  } : props;
  let made;
  const show = (c) => scope((s) => { made = s; view(c, hydratedProps)(at.parent, at.before); });
  if (on === "client_only") {
    at.empty();
    batch(() => withCursor(undefined, () => withPart(page, id, () => show(ctx), true)));
    return () => { if (made) dispose(made); };
  }
  try {
    batch(() => {
      withCursor(start.nextSibling, () => withPart(page, id, () => {
        show(still.ctx);
        if (nextNode() !== at.before) throw new Error("extra nodes");
      }, true));
      still.first = false;
    });
  } catch (e) {
    console.error("could not take over an island, so it is shown again:", e);
    if (made) dispose(made);
    at.empty();
    // Preserve withPart(page, id, ...) on recovery so build-time island.data is kept.
    batch(() => withCursor(undefined, () => withPart(page, id, () => show(ctx), true)));
  }
  return () => { if (made) dispose(made); };
}
