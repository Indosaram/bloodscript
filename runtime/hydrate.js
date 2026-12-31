// Take over what the server or the build rendered: a whole page, or the islands of a static one.
import { withPart } from "./async.js";
import { onTaskError } from "./core.js";
import { stateIn } from "./html.js";
import { batch, dispose, hydrateIn, nextNode, place, renderTo, scope, withCursor } from "./ui.js";

// Services whose clock shows the time of rendering while `still.first` is set.
function standStill(ctx, now) {
  const real = ctx.std$Clock, still = { first: true };
  still.ctx = Object.freeze({ ...ctx, std$Clock: { ...real, now_ms: () => (still.first ? now : real.now_ms()) } });
  return still;
}

export function hydrate(view, ctx, { id = "app" } = {}) {
  const el = document.getElementById(id);
  const state = document.getElementById(id + "-state");
  if (!state) throw new Error(`hydrate: #${id}-state is missing (a static view renders without state unless a script option is given)`);
  const { now, props, stream } = stateIn(state.textContent);
  const still = standStill(ctx, now);
  const waits = new Map();
  const arrive = (key) => {
    const f = waits.get(key);
    waits.delete(key);
    f?.();
  };
  const page = stream && {
    waits,
    // Resources whose data was here first. What they show outside every boundary changes once the page is taken over.
    late: [],
    // Data for "r" keys, a template for "b" keys, undefined for what has not come.
    read(key) {
      const sent = document.getElementById(id + "-" + key);
      // Without a next sibling the parser may still be inside it. The script after it says when it is complete.
      if (sent && !sent.nextSibling && document.readyState === "loading") return undefined;
      return sent && key[0] === "r" ? stateIn(sent.textContent) : sent;
    },
    sameTime(f) {
      still.first = true;
      try { f(); } finally { still.first = false; }
    },
  };
  // What the server did not send by the end of the page is loaded here.
  const end = () => { for (const key of [...waits.keys()]) arrive(key); };
  el.$arrive = arrive;
  try {
    const stop = withPart(page, "0", () => hydrateIn(el, view, still.ctx, props, () => { still.first = false; }));
    if (page) batch(() => { for (const early of page.late) early.set(false); });
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", end, { once: true }); else end();
    return () => { waits.clear(); stop(); };
  } catch (e) {
    // The page is not what this view makes: the server ran another version, or something changed the page.
    console.error("could not take over the page, so it is shown again:", e);
    still.first = false;
    waits.clear();
    el.textContent = "";
    return renderTo(el, view, ctx, props);
  }
}

// `views` loads the view of each island by name. A view is not loaded before its island asks for it.
export function takeIslands(views, ctx) {
  const { now, islands } = stateIn(document.getElementById("bls-islands").textContent);
  const starts = new Map(), walk = document.createTreeWalker(document.documentElement, 128);
  while (walk.nextNode()) if (walk.currentNode.data.startsWith("island:")) starts.set(walk.currentNode.data.slice(7), walk.currentNode);
  for (const island of islands) {
    const start = starts.get(island.id);
    whenReady(island.on, start, () => { views[island.name]().then((view) => takeIsland(start, view, ctx, now, island)).catch((e) => onTaskError(e)); });
  }
}
function whenReady(on, start, f) {
  if (on === "idle") {
    // Safari has no requestIdleCallback.
    if (globalThis.requestIdleCallback) requestIdleCallback(f); else setTimeout(f, 200);
    return;
  }
  const seen = [];
  if (on === "visible") {
    const { before } = placeOf(start);
    for (let n = start.nextSibling; n !== before; n = n.nextSibling) if (n.nodeType === 1) seen.push(n);
  }
  // Without an element there is nothing to watch.
  if (!seen.length) return f();
  const watch = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    watch.disconnect();
    f();
  });
  for (const el of seen) watch.observe(el);
}
// What lies between the island's comment and its end, whose nodes may contain such parts too.
const placeOf = (start) => withCursor(start, () => place(null, start));
function takeIsland(start, view, ctx, now, { id, props, data }) {
  const at = placeOf(start), still = standStill(ctx, now);
  const page = { waits: new Map(), read: (key) => data[key], sameTime: (f) => f() };
  let made;
  const show = (ctx) => scope((s) => { made = s; view(ctx, props)(at.parent, at.before); });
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
    batch(() => show(ctx));
  }
}
