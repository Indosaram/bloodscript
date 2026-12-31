# WebAssembly from the command line: a program, a page in Chromium, `bls test`, and what is refused.
cat > main.bls <<'E'
struct Stat { word: str, count: i32 }
@wasm(mode = "linear")
fn count(text: str) -> List<Stat> {
    let all: Map<str, i32> = Map.new()
    for w in text.split(" ") { all.set(w, (all.get(w) ?? 0) + 1) }
    all.entries().map(fn(e) { Stat { word: e.0, count: e.1 } })
}
@wasm
fn pick(xs: List<i32>, at: i32) -> i32 {
    xs[at] * 2
}
export fn main() {
    print("${count("a b a")}")
    print("${pick([1, 2], 1)}")
    print("${pick([1, 2], 2)}")
}
property "counts add up"(text: str) { assert_eq(count(text).fold(0, fn(a, s) { a + s.count }), text.split(" ").len()) }
E
cat > page.blsx <<'E'
@wasm
fn fib(n: i32) -> i32 { if n < 2 { n } else { fib(n - 1) + fib(n - 2) } }
export view App() {
    signal n = 10
    <button on:click={fn() { n += 5 }}>{fib(n)}</button>
}
E
"$bls" build main.bls --target server --out a; "$bls" build page.blsx --target browser --out b; ls b
for tool in node bun; do $tool a/main.js 2>&1 | grep -v 'runtime/\|modules/\|wasm-function\|a/main.js\|at unknown'; done
cat > page.js <<'E'
export default async () => {
  document.body.innerHTML = '<div id="app"></div>';
  await import("./b/page.js");
  const b = document.querySelector("button"), before = b.textContent;
  b.click();
  await new Promise(requestAnimationFrame);
  return [before + " " + b.textContent];
};
E
(cd "$root" && node scripts/dom.mjs out/test-cli/wasm/page.js)
"$bls" test main.bls; "$bls" test main.bls
cat > bad.bls <<'E'
import { Clock } from "std/shared"
extern module "./x.js" { fn outside() -> i32 }
fn now() -> f64 needs { Clock } { Clock.now_ms() }
fn helper() -> i32 { outside() }
@wasm fn a() -> f64 needs { Clock } { now() }
@wasm fn b() -> i32 { helper() }
E
cat > worse.bls <<'E'
extern module "./x.js" { fn outside() -> i32 }
let TABLE: List<i32> = [1, 2]
fn helper() -> i32 { outside() }
fn forever<T>(x: T, n: i32) -> i32 { if n == 0 { 0 } else { forever([x], n - 1) } }
@wasm fn b() -> i32 { helper() }
@wasm fn c(f: Fn(i32) -> i32) -> i32 { f(1) }
@wasm fn d<T>(x: T) -> T { x }
@wasm async fn e() {}
@wasm fn f() -> i32 { TABLE[0] }
E
echo 'fn forever<T>(x: T, n: i32) -> i32 { if n == 0 { 0 } else { forever([x], n - 1) } }
@wasm fn g() -> i32 { forever(1, 3) }' > endless.bls
echo '@fast fn a() {}
@wasm(mode = "quick") fn b() {}' > marks.bls
cat > loops.bls <<'E'
import { Clock } from "std/shared"
extern module "./x.js" { fn outside() -> i32 }
struct Row { cells: List<i32> }
@wasm fn f(n: i32) -> i32 { n + 1 }
fn show(n: i32) { print("${n}") }
fn clear_it(xs: List<i32>) { xs.clear() }
fn prints(n: i32) { for i in 0..n { show(f(i)) } }
fn service(n: i32) -> f64 needs { Clock } {
    var t = 0.0
    for i in 0..n { t += Clock.now_ms() * f(i).to_f64() }
    t
}
fn imported(n: i32) -> i32 {
    var t = 0
    for i in 0..n { t += f(outside()) }
    t
}
fn early(xs: List<i32>) -> i32 {
    for x in xs { if f(x) > 3 { return x } }
    0
}
fn open_ended(n: i32) -> i32 {
    var i = n
    while i < 100 { i = f(i) }
    i
}
fn changes(xs: List<i32>) -> i32 {
    var t = 0
    for i in 0..10 { t += f(i)
        clear_it(xs) }
    t
}
fn hidden(row: Row) { for i in 0..10 { row.cells.push(f(i) + row.cells.len()) } }
fn aliased(row: Row, out: List<i32>) { for i in 0..10 { out.push(f(i) + row.cells.len()) } }
fn generic<T: Show>(xs: List<T>) -> List<i32> { xs.map(fn(x) { f("${x}".len()) }) }
fn later(xs: List<i32>) -> List<Fn() -> i32> {
    let out: List<Fn() -> i32> = []
    for x in xs { out.push(fn() { f(x) }) }
    out
}
@allow_wasm_in_loop fn allowed(n: i32) { for i in 0..n { show(f(i)) } }
E
echo 'export const outside = () => 1;' > x.js
for f in bad worse endless marks loops; do "$bls" check $f.bls 2>&1; echo "exit $?"; done
