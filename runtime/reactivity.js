import { adopt, batch, derived, signal, untrack } from "./ui.js";

export function on_cleanup(ctx, fn) {
  return adopt(() => fn(ctx));
}

export function batchRun(ctx, fn) {
  return batch(() => fn(ctx));
}

export function untrackRun(ctx, fn) {
  return untrack(() => fn(ctx));
}

export function Signal_new(v) {
  return signal(v);
}

export function Signal_new_eq(dEq, v) {
  const s = signal(v);
  s.$eq = dEq;
  const baseSet = s.set;
  s.set = function (next) {
    if (dEq.eq(untrack(() => s.get()), next)) return;
    baseSet.call(s, next);
  };
  return s;
}

export function Signal_get(s) {
  return s.get();
}

export function Signal_peek(s) {
  return untrack(() => s.get());
}

export function Signal_set(s, v) {
  if (s.$eq && !Object.hasOwn(s, "set") && s.$eq.eq(untrack(() => s.get()), v)) return;
  s.set(v);
}

export function Signal_update(ctx, s, fn) {
  const cur = untrack(() => s.get());
  Signal_set(s, fn(ctx, cur));
}

export function Derived_new(ctx, fn) {
  return derived(() => fn(ctx));
}

export function Derived_new_eq(ctx, dEq, fn) {
  let has = false;
  let prev;
  return derived(() => {
    const next = fn(ctx);
    if (has && dEq.eq(prev, next)) return prev;
    has = true;
    return (prev = next);
  });
}

export function Derived_get(d) {
  return d.get();
}

export function Derived_peek(d) {
  return untrack(() => d.get());
}

let storesByCtx = new WeakMap();
const defaultStores = new Map();

function getStoreMap(ctx) {
  if (ctx == null || (typeof ctx !== "object" && typeof ctx !== "function")) {
    return defaultStores;
  }
  let stores = storesByCtx.get(ctx);
  if (!stores) {
    stores = new Map();
    storesByCtx.set(ctx, stores);
  }
  return stores;
}

export function Dom_store(a, b, c) {
  const keyFirst = typeof a === "string";
  const key = keyFirst ? a : b;
  const ctx = keyFirst ? b : a;
  const init = c;
  const stores = getStoreMap(ctx);
  if (stores.has(key)) return stores.get(key);
  const s = signal(init(ctx));
  stores.set(key, s);
  return s;
}

export function resetDomStores(ctx) {
  if (ctx !== undefined) {
    if (ctx == null) defaultStores.clear();
    else storesByCtx.delete(ctx);
    return;
  }
  defaultStores.clear();
  storesByCtx = new WeakMap();
}
