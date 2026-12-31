// `Page` in tests: shows a view in the small DOM of dom.js and does what a person would do.
import { None, onTaskError, trap } from "./core.js";
import { document, install, PageEvent } from "./dom.js";
import { renderTo } from "./hydrate.js";

let close, broken;
export function Page_open(view) {
  install();
  // An error in a click handler goes here in a browser. The step that caused it fails instead.
  globalThis.reportError = (e) => { broken ??= { e }; };
  close?.();
  close = undefined;
  document.body.textContent = "";
  document.title = "";
  broken = undefined;
  const el = document.createElement("div");
  document.body.append(el);
  close = renderTo(el, () => view, null);
  return {};
}

const quote = JSON.stringify;
const fail = (message) => trap("page", message);
function find(target) {
  let all;
  try { all = document.body.querySelectorAll(target); } catch (e) { fail(e.message); }
  if (all.length > 1) fail(all.length + " elements match " + quote(target) + "; it must be one");
  if (!all.length) {
    const ids = document.body.querySelectorAll("[id]").map((e) => "#" + e.id);
    fail("nothing matches " + quote(target) + (ids.length ? "; the page has " + ids.slice(0, 20).join(" ") + (ids.length > 20 ? " .." : "") : ""));
  }
  return all[0];
}
function usable(target) {
  const el = find(target);
  if (el.disabled) fail(quote(target) + " is disabled");
  return el;
}
function send(el, type, options) {
  const goOn = el.dispatchEvent(new PageEvent(type, options));
  if (broken) { const { e } = broken; broken = undefined; throw e; }
  return goOn;
}
const changed = (el) => { send(el, "input"); send(el, "change"); };

const CONTROLS = "input, select, textarea, button";
function press(el) {
  const box = el.localName === "input" && (el.type === "checkbox" || el.type === "radio") ? el : null;
  const before = box?.checked, others = box?.type === "radio" ? document.querySelectorAll("input").filter((o) => o.type === "radio" && o.checked) : [];
  if (box) box.checked = box.type === "radio" || !before;
  if (!send(el, "click", { button: 0 })) {
    if (box) { box.checked = before; for (const o of others) o.checked = true; }
    return;
  }
  if (box) { if (box.checked !== before && box.isConnected) changed(box); return; }
  if (!el.isConnected) return;
  const label = el.closest("label"), control = el.closest(CONTROLS + ", a");
  if (label && !control) {
    const to = label.getAttribute("for"), other = to ? document.getElementById(to) : label.querySelector(CONTROLS);
    if (other && !other.disabled) press(other);
  } else if (control && (control.localName === "button" || control.localName === "input") && control.type === "submit" && !control.disabled) {
    const form = control.closest("form");
    if (form) send(form, "submit");
  }
}
export function Page_click(page, target) {
  const el = usable(target);
  send(el, "pointerdown", { button: 0 });
  send(el, "mousedown", { button: 0 });
  el.focus();
  send(el, "pointerup", { button: 0 });
  send(el, "mouseup", { button: 0 });
  press(el);
}
export function Page_fill(page, target, text) {
  const el = usable(target), kind = el.localName;
  if (kind === "select") {
    if (!el.options.some((o) => o.value === text && !o.disabled)) fail(quote(target) + " has no option " + quote(text) + "; it has " + el.options.map((o) => quote(o.value)).join(", "));
  } else if (kind !== "textarea" && (kind !== "input" || ["checkbox", "radio", "button", "submit", "reset", "file"].includes(el.type))) {
    fail(quote(target) + " is not a text field or a select; use `click`");
  }
  if (el.hasAttribute("readonly")) fail(quote(target) + " is read-only");
  el.focus();
  el.value = text;
  changed(el);
}
export function Page_press(page, target, key) {
  const el = usable(target);
  el.focus();
  const goOn = send(el, "keydown", { key });
  if (goOn && key === "Enter") {
    const form = el.closest("form");
    if (el.localName === "input" && form) {
      const button = form.querySelectorAll("button, input").find((b) => b.type === "submit");
      if (!button) send(form, "submit"); else if (!button.disabled) press(button);
    } else if (el.localName === "button") press(el);
  } else if (goOn && key === " " && (el.localName === "button" || el.type === "checkbox" || el.type === "radio")) press(el);
  send(el, "keyup", { key });
}
const shown = (el) => el.textContent.trim();
export const Page_text = (page, target) => shown(find(target));
export function Page_texts(page, target) {
  try { return document.body.querySelectorAll(target).map(shown); } catch (e) { return fail(e.message); }
}
export const Page_value = (page, target) => find(target).value ?? fail(quote(target) + " has no value");
export const Page_is_checked = (page, target) => find(target).checked ?? fail(quote(target) + " is not a checkbox");
export const Page_is_disabled = (page, target) => find(target).disabled === true;
export function Page_attr(page, target, name) {
  const v = find(target).getAttribute(name);
  return v === null ? None : { tag: 1, _0: v };
}
// Everything that does not wait for a clock or the network is done after a few turns.
export async function Page_settle() {
  for (let i = 0; i < 4; i++) await new Promise((done) => setImmediate(done));
  if (broken) { const { e } = broken; broken = undefined; onTaskError(e); }
}
