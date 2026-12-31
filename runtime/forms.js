import { None, str_parse_f64, str_parse_i32 } from "./core.js";
import { effect, nextNode, on, render, untrack } from "./ui.js";

const opt = (fn) => Object.assign((el) => {
  const s = el.value.trim();
  if (!s) return { tag: 1, _0: None };
  const n = fn(s);
  return n.tag ? { tag: 1, _0: n } : { tag: 0 };
}, { _o: 1 });
const fmtOpt = (v) => (v?.tag ? v._0 : "");
const sameOpt = (a, b) => Object.is(a, b) || (a?.tag === b?.tag && (!a?.tag || Object.is(a._0, b._0)));

const wrapFile = (f) => (f && typeof f === "object" && "raw" in f && typeof f.size === "bigint" && typeof f.mime === "string"
  ? f
  : {
      name: String(f?.name ?? ""),
      size: BigInt(f?.size ?? 0),
      mime: String(f?.type ?? ""),
      raw: f,
    });

export const readStr = (el) => ({ tag: 1, _0: el.value });
export const readI32 = (el) => str_parse_i32(el.value.trim());
export const readF64 = (el) => str_parse_f64(el.value.trim());
export const readBool = (el) => ({ tag: 1, _0: el.checked });
export const readOptI32 = /*#__PURE__*/ opt(str_parse_i32);
export const readOptF64 = /*#__PURE__*/ opt(str_parse_f64);

export function bind(el, name, sig, read) {
  const isOpt = !!read._o, same = isOpt ? sameOpt : Object.is, fmt = isOpt ? fmtOpt : (v) => v;
  let prev = untrack(() => sig.get()), empty = false;
  const set = (v) => { if (v.tag) { prev = v._0; sig.set(v._0); } };
  on(el, name === "checked" || el.nodeName === "SELECT" ? "change" : "input", () => {
    const v = read(el);
    if (!v.tag && el.value === "") empty = true;
    else { empty = false; set(v); }
  });
  on(el, "blur", () => { if (empty) { empty = false; el[name] = fmt(untrack(() => sig.get())); } });
  const dirty = el.nodeName === "SELECT" ? [...el.options].some((o) => o.selected !== o.defaultSelected)
    : name === "checked" ? el.checked !== el.defaultChecked
    : el.defaultValue !== undefined && el.value !== el.defaultValue;
  if (nextNode() !== undefined && dirty) set(read(el));
  render(() => {
    const v = sig.get();
    if (!same(v, prev)) { empty = false; prev = v; el[name] = fmt(v); return; }
    if (empty && globalThis.document?.activeElement === el) return;
    const shown = read(el);
    if (!shown.tag || !same(shown._0, v)) el[name] = fmt(v);
  });
}

export function bindValues(el, sig) {
  const getOptions = () => (el.options ? Array.from(el.options) : Array.from(el.querySelectorAll?.("option") ?? []));
  const readValues = () => (el.selectedOptions
    ? Array.from(el.selectedOptions, (o) => o.value)
    : getOptions().filter((o) => o.selected).map((o) => o.value));
  const applyValues = (vals) => {
    const selected = new Set(vals);
    for (const o of getOptions()) {
      const want = selected.has(o.value);
      if (Boolean(o.selected) !== want) o.selected = want;
    }
  };
  on(el, "change", () => sig.set(readValues()));
  if (nextNode() !== undefined && getOptions().some((o) => o.defaultSelected !== undefined && o.selected !== o.defaultSelected)) {
    sig.set(readValues());
  }
  render(() => {
    applyValues(sig.get());
  });
  effect(() => {
    applyValues(untrack(() => sig.get()));
  });
}

export function bindGroup(el, sig, isCheckbox = (el.type ?? el.getAttribute?.("type")) === "checkbox") {
  const syncCheckbox = () => {
    const cur = untrack(() => sig.get());
    const next = el.checked
      ? (cur.includes(el.value) ? cur : [...cur, el.value])
      : cur.filter((x) => x !== el.value);
    sig.set(next);
  };
  on(el, "change", () => {
    if (isCheckbox) syncCheckbox();
    else if (el.checked) sig.set(el.value);
  });
  if (nextNode() !== undefined && el.checked !== el.defaultChecked) {
    if (isCheckbox) syncCheckbox();
    else if (el.checked) sig.set(el.value);
  }
  render(() => {
    const v = sig.get();
    const want = isCheckbox ? v.includes(el.value) : v === el.value;
    if (el.checked !== want) el.checked = want;
  });
}

export function bindFiles(el, sig) {
  const sync = () => sig.set(Array.from(el.files ?? [], wrapFile));
  on(el, "change", sync);
  if (nextNode() !== undefined && el.files && el.files.length > 0) sync();
}

export function bindOpen(el, sig) {
  const isDialog = (el.localName ?? el.tagName ?? "").toLowerCase() === "dialog";
  const isOpen = () => (typeof el.open === "boolean" ? el.open : Boolean(el.hasAttribute?.("open")));
  const sync = () => {
    const open = isOpen();
    if (untrack(() => sig.get()) !== open) sig.set(open);
  };
  const applyOpen = (want) => {
    if (isDialog) {
      if (want) {
        if (isOpen()) return;
        if (typeof el.showModal === "function" && el.isConnected !== false) {
          try {
            el.showModal();
            if (!isOpen()) {
              el.open = true;
              if (!el.hasAttribute?.("open")) el.setAttribute?.("open", "");
            }
            return;
          } catch {}
        }
        el.open = true;
        if (!el.hasAttribute?.("open")) el.setAttribute?.("open", "");
      } else {
        if (!isOpen()) return;
        if (typeof el.close === "function") {
          try { el.close(); } catch {}
        }
        if (isOpen()) el.open = false;
        if (el.hasAttribute?.("open")) el.removeAttribute?.("open");
      }
      return;
    }
    if (isOpen() !== want) {
      el.open = want;
      if (want) {
        if (!el.hasAttribute?.("open")) el.setAttribute?.("open", "");
      } else if (el.hasAttribute?.("open")) {
        el.removeAttribute?.("open");
      }
    }
  };
  on(el, "toggle", sync);
  on(el, "close", sync);
  render(() => {
    const want = Boolean(sig.get());
    if (isDialog && want && typeof el.showModal === "function" && el.isConnected === false) return;
    applyOpen(want);
  });
  if (isDialog && typeof el.showModal === "function") {
    effect(() => {
      applyOpen(Boolean(untrack(() => sig.get())));
    });
  }
}

export const Event_value = (e) => e.target.value ?? "";
export const Event_checked = (e) => e.target.checked === true;
export const Event_key = (e) => e.key ?? "";
export const Event_prevent_default = (e) => e.preventDefault();
export const Event_stop_propagation = (e) => e.stopPropagation();
