import { adopt, render, signal, untrack } from "./ui.js";

// One watcher turns source() into a signal<bool> per read key, so only the old and new rows run.
export function select(source) {
  const subs = new Map();
  let current, has = false;
  render(() => {
    const next = source();
    untrack(() => {
      if (has && next === current) return;
      if (has) subs.get(current)?.s.set(false);
      current = next;
      has = true;
      subs.get(next)?.s.set(true);
    });
  });
  return (key) => {
    let entry = subs.get(key);
    if (!entry) {
      entry = { s: signal(key === current), n: 0 };
      subs.set(key, entry);
    }
    entry.n++;
    adopt(() => {
      if (!--entry.n) subs.delete(key);
    });
    return entry.s.get();
  };
}
