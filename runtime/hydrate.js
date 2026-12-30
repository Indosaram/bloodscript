// Take over a page the server rendered.
import { stateIn } from "./html.js";
import { hydrateIn, renderTo } from "./ui.js";

export function hydrate(view, ctx, { id = "app" } = {}) {
  const el = document.getElementById(id);
  const { now, props } = stateIn(document.getElementById(id + "-state").textContent);
  const real = ctx.std$Clock;
  let first = true;
  const same = Object.freeze({ ...ctx, std$Clock: { ...real, now_ms: () => (first ? now : real.now_ms()) } });
  try {
    return hydrateIn(el, view, same, props, () => { first = false; });
  } catch (e) {
    // The page is not what this view makes: the server ran another version, or something changed the page.
    console.error("could not take over the page, so it is shown again:", e);
    first = false;
    el.textContent = "";
    return renderTo(el, view, ctx, props);
  }
}
