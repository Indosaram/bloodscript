export function expensive(x) {
  globalThis.__expCalls = (globalThis.__expCalls ?? 0) + 1;
  return "E" + x;
}
