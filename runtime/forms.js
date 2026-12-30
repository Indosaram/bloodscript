// Event values and inputs bound to signals.
import { str_parse_f64, str_parse_i32 } from "./core.js";
import { nextNode, on, render } from "./ui.js";

export const readStr = (el) => ({ tag: 1, _0: el.value });
export const readI32 = (el) => str_parse_i32(el.value.trim());
export const readF64 = (el) => str_parse_f64(el.value.trim());
export const readBool = (el) => ({ tag: 1, _0: el.checked });
export function bind(el, name, sig, read) {
  on(el, name === "checked" || el.nodeName === "SELECT" ? "change" : "input", () => {
    const v = read(el);
    if (v.tag) sig.set(v._0);
  });
  // What a person typed before the page was ready counts.
  if (nextNode() !== undefined && (name === "checked" ? el.checked !== el.defaultChecked : el.defaultValue !== undefined && el.value !== el.defaultValue)) {
    const v = read(el);
    if (v.tag) sig.set(v._0);
  }
  render(() => {
    const v = sig.get(), shown = read(el);
    // "1." already stands for 1; writing "1" would fight the person typing.
    if (!shown.tag || shown._0 !== v) el[name] = v;
  });
}
export const Event_value = (e) => e.target.value ?? "";
export const Event_checked = (e) => e.target.checked === true;
export const Event_key = (e) => e.key ?? "";
export const Event_prevent_default = (e) => e.preventDefault();
export const Event_stop_propagation = (e) => e.stopPropagation();
