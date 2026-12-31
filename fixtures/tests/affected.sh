# Ten functions with a test each, and others that depend on impls, constants, imported JavaScript, and services.
for i in 0 1 2 3 4 5 6 7 8 9; do echo "export fn f$i(n: i32) -> i32 { n + $i }"; done > lib.bls
{ echo 'import { f0, f1, f2, f3, f4, f5, f6, f7, f8, f9 } from "./lib.bls"'
  for i in 0 1 2 3 4 5 6 7 8 9; do echo "test \"f$i\" { assert_eq(f$i(1), $((i + 1))) }"; done; } > lib_test.bls
cat > shape.bls <<'E'
import { Clock } from "std/shared"
extern module "./tool.js" { fn twice(n: i32) -> i32 }
export trait Shape { fn area(self: Self) -> i32 }
export struct Square { side: i32 }
impl Shape for Square { fn area(self: Square) -> i32 { self.side * self.side } }
fn area_of(s: Shape) -> i32 { s.area() }
provide Noon for Clock {
    fn now_ms() -> f64 { 12.0 }
    async fn sleep_ms(ms: i32) {}
}
fn hour() -> f64 needs { Clock } { Clock.now_ms() }
test "dynamic" { assert_eq(area_of(Square { side: 3 }), 9) }
test "javascript" { assert_eq(twice(2), 4) }
test "mock" { provide Noon { assert_eq(hour(), 12.0) } }
test "real clock" needs { Clock } { assert(hour() > 12.0) }
test "plain" { assert(true) }
E
echo 'import { two } from "./deep.js"; export const twice = (n) => n * two;' > tool.js
echo 'export const two = 2;' > deep.js
t() { echo "== $1"; shift; "$bls" test "$@"; echo "exit $?"; }
t first
t "nothing changed"
sed -i.x 's/n + 4/4 + n/' lib.bls; t "f4 changed, still right"
sed -i.x 's/self.side \* self.side/self.side * 2/' shape.bls; t "an impl behind a trait value broke"
t "a failure runs again"
sed -i.x 's/self.side \* 2/self.side * self.side/' shape.bls; t fixed
echo 'export const two = 3;' > deep.js; t "JavaScript two imports away"
echo 'export const two = 2;' > deep.js; t "and back" --engine bun
t "one file" lib_test.bls --all --format json 2>/dev/null
ls -A .bls | grep -v cache.db
