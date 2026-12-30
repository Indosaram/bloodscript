export const shuffled = () => ({ extra: 1, name: "n", y: 2.5, x: 1 });
export const keys_of = (p) => Object.keys(p).join();
export const shapes = (xs) => xs.concat(xs.map((x) => (typeof x === "string" ? x : { ...x }))).reverse();
export function count_args() { return arguments.length; }
export function apply(f) { return f(10, "abc", "ignored"); }
export const adder = (n) => (x) => n + x;
export const later = async (x, f) => (await f(x)) + 1;
export function find(id) {
  if (id === 1) throw "NotFound";
  if (id === 2) throw { tag: "Code", _0: 404 };
  return id;
}
export const find_later = async (id) => find(id);
export function message(kind) { throw kind === 1 ? new Error("four") : "text"; }
class Handle { constructor() { this.name = "handle"; } }
export const open = () => new Handle();
export const close = (h) => "closed " + h.name;
export function tally(m, s) {
  m.set("b", 2n);
  return [m, [...s][0].x + [...s][0].y];
}
const listeners = new Set();
export function on(f) { listeners.add(f); return listeners.has(f); }
export const off = (f) => listeners.delete(f);
export const tree = () => ({ value: 1, kids: [{ kids: [], value: 2 }] });
export const timed = (f) => f() * 2;
export const nothing = () => null;
export const trust = (x, f) => f(x) * 2;
