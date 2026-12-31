// Take over a page the server rendered.
import { withPart } from "./async.js";
import { stateIn } from "./html.js";
import { hydrateIn, renderTo } from "./ui.js";

export function hydrate(view, ctx, { id = "app" } = {}) {
  const el = document.getElementById(id);
  const state = document.getElementById(id + "-state");
  if (!state) throw new Error(`hydrate: #${id}-state is missing (a static view renders without state unless a script option is given)`);
  const { now, props, stream } = stateIn(state.textContent);
  const real = ctx.std$Clock;
  let first = true;
  const same = Object.freeze({ ...ctx, std$Clock: { ...real, now_ms: () => (first ? now : real.now_ms()) } });
  const waits = new Map();
  const arrive = (key) => {
    const f = waits.get(key);
    waits.delete(key);
    f?.();
  };
  const page = stream && {
    waits,
    // Data for "r" keys, a template for "b" keys, undefined for what has not come.
    read(key) {
      const sent = document.getElementById(id + "-" + key);
      return sent && key[0] === "r" ? stateIn(sent.textContent) : sent;
    },
    sameTime(f) {
      first = true;
      try { f(); } finally { first = false; }
    },
  };
  // What the server did not send by the end of the page is loaded here.
  const end = () => { for (const key of [...waits.keys()]) arrive(key); };
  el.$arrive = arrive;
  try {
    const stop = withPart(page, "0", () => hydrateIn(el, view, same, props, () => { first = false; }));
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", end, { once: true }); else end();
    return () => { waits.clear(); stop(); };
  } catch (e) {
    // The page is not what this view makes: the server ran another version, or something changed the page.
    console.error("could not take over the page, so it is shown again:", e);
    first = false;
    waits.clear();
    el.textContent = "";
    return renderTo(el, view, ctx, props);
  }
}
