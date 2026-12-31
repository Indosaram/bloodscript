cat > p.bls <<'E'
property "adding is symmetric"(a: i32, b: i32) { assert(a.wrapping_add(b) == b.wrapping_add(a)) }
property "small"(n: i32) { assert(n < 1000) }
property "short lists"(items: List<i32>, name: str) { assert(items.len() < 3) }
property "all kinds"(a: u64, b: i64, c: Option<(bool, str)>, d: f64, e: u32) { assert(c.is_none()) }
test "stops" {
    let x: List<i32> = []
    print("${x.remove(0)}")
}
test "background" { spawn(late()) }
async fn late() { panic("too late") }
E
"$bls" test --seed 7 > one; echo "exit $?"; cat one
"$bls" test --seed 7 --all > two; cmp one two && echo "the same again"
"$bls" test --seed 7 --all --engine bun > three; diff <(grep -v '^    at' one) <(grep -v '^    at' three) && echo "the same on Bun"
# The seed that failed is tried first, so the failure comes back without naming it.
"$bls" test > four; diff <(grep 'with\|again' one) <(grep 'with\|again' four) && echo "remembered"
sed -i.x 's/n < 1000/n < 2147483647 || n == 2147483647/' p.bls; "$bls" test | grep small
"$bls" test --engine deno 2>&1; echo "exit $?"
