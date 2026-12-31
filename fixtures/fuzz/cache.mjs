// Random edits of a small project: `bls check` and `bls test` say the same with a warm cache as without one.
// node cache.mjs BLS FROM TO, in an empty directory.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const [bls, from, to] = [process.argv[2], +process.argv[3], +process.argv[4]];
const base = {
  "m/types.bls": `export struct P { x: i32, y: str = "d" }
export enum E { A, B(i32), C { z: str } }
export trait Area { fn area(self: Self) -> i32 }
impl Area for P { fn area(self: P) -> i32 { self.x } }
impl Show for E { fn show(self: E) -> str { "e" } }
export let LIMIT: i32 = 5
export struct W<T> { v: T }
impl<T: Show> Area for W<T> { fn area(self: W<T>) -> i32 { "\${self.v}".len() } }
`,
  "m/lib.bls": `import { P, E, Area, LIMIT, W } from "./types.bls"
import { Clock } from "std/shared"
export fn mk(n: i32) -> P { P { x: n + LIMIT } }
export fn cls(e: E) -> i32 { match e { A => 1, B(n) => n, C { z } => z.len() } }
export fn tot<T: Area>(xs: List<T>) -> i32 { xs.fold(0, fn(a, x) { a + x.area() }) }
export fn now() -> f64 needs { Clock } { Clock.now_ms() }
export fn risky(n: i32) -> i32 fails str { if n > 3 { fail "big" }
n }
export fn wr(e: E) -> i32 { tot([W { v: e }]) }
`,
  "m/mid.bls": `import { mk, cls, tot, risky, wr } from "./lib.bls"
import { P, E } from "./types.bls"
export fn go(n: i32) -> str { let p = mk(n)
"\${p.x} \${p.y} \${cls(E.B(n))} \${tot([p, p])} \${risky(n) ?? -1} \${wr(E.A)}" }
export fn eq(a: P, b: P) -> bool { a == b }
`,
  "main.bls": `import { go, eq } from "./m/mid.bls"
import { mk } from "./m/lib.bls"
export fn main() { print(go(2))
print("\${eq(mk(1), mk(1))}") }
test "go" { assert_eq(go(2), "7 d 2 14 2 1") }
test "eq" { assert(eq(mk(1), mk(1))) }
test "cls" { assert_eq(go(9).len() > 3, true) }
`,
};
const words = [
  "i32",
  "str",
  "i64",
  "bool",
  "P",
  "E",
  "1",
  '"d"',
  "fails str",
  "needs { Clock }",
  "Area",
  "Show",
  "Eq",
  "T",
  "x",
  "n",
  "mk",
  "cls",
  "A",
  "B",
  "export ",
  "",
  " + 1",
  "List<i32>",
  "true",
];

const run = (dir, ...args) => {
  const r = spawnSync(bls, args, { cwd: dir, encoding: "utf8" });
  return r.stdout + r.stderr + "exit " + (r.signal ?? r.status);
};
const write = (dir, files) => {
  for (const name in files) {
    mkdirSync(dirname(dir + "/" + name), { recursive: true });
    writeFileSync(dir + "/" + name, files[name]);
  }
};
// How many definitions were reused may differ, and so may the order of the mistakes.
const plain = (text) =>
  text
    .replace(/\(\d+ unchanged\)/, "")
    .split("\n")
    .sort()
    .join("\n");
let steps = 0,
  bad = 0;
for (let seed = from; seed < to; seed++) {
  let state = seed * 7919 + 3,
    files = { ...base };
  const r = (k) => (state = (state * 48271) % 2147483647) % k;
  const warm = "warm" + seed,
    cold = "cold" + seed;
  write(warm, files);
  run(warm, "test");
  for (let step = 0; step < 10; step++) {
    const name = Object.keys(base)[r(4)];
    if (r(4) === 0) files = { ...base };
    else {
      const tokens = files[name].match(/\w+|\s+|"[^"\n]*"|./gsu);
      let at;
      do at = r(tokens.length);
      while (/^\s+$/.test(tokens[at]));
      const word = words[r(words.length)];
      tokens.splice(at, r(3) ? 1 : 0, ...[[word], [], [word + " "]][r(3)]);
      files = { ...files, [name]: tokens.join("") };
    }
    write(warm, files);
    rmSync(cold, { recursive: true, force: true });
    write(cold, files);
    const got = plain(run(warm, "check")),
      want = plain(run(cold, "check"));
    const same = got === want && (!want.includes("no mistakes") || run(warm, "test").slice(-6) === run(cold, "test").slice(-6));
    steps++;
    if (!same && bad++ < 3) console.log("seed " + seed + " step " + step + "\nwarm:\n" + got + "\ncold:\n" + want);
  }
}
console.log(steps + " edits, " + bad + " differences");
