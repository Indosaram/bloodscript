# Views in the small page that "bls test" has, on Node and Bun. The tests named FAILS show what a wrong step says.
cp "$root/fixtures/tests/views/app.blsx" .
"$bls" test > one; echo "exit $?"; grep -v '^    at' one
"$bls" test --all --engine bun > two; diff <(grep -v '^    at' one) <(grep -v '^    at' two) && echo "the same on Bun"
"$bls" build >/dev/null && grep -c 'pointerdown' out/app.js
