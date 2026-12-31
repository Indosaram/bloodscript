export const tick = (tag, v) => {
  globalThis.__ticks = globalThis.__ticks || {};
  globalThis.__ticks[tag] = (globalThis.__ticks[tag] || 0) + 1;
  return v;
};
export const tick_str = (tag, v) => {
  globalThis.__ticks = globalThis.__ticks || {};
  globalThis.__ticks[tag] = (globalThis.__ticks[tag] || 0) + 1;
  return v;
};
export const slow = (name) => globalThis.slow(name);
