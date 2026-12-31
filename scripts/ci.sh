#!/usr/bin/env bash
# Runs one job inside CI: check | test FILTER | build. `test t` runs every test, then the random ones below.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
export PATH="$HOME/tools/node/bin:$HOME/tools/bun/bin:$HOME/tools/binaryen/node_modules/.bin:$PATH"
export BLS_PLAYWRIGHT="$HOME/tools/pw/"
# Random programs, edits, and pages, one after the other: together they would slow the tests above past their time limit.
# What goes wrong is printed with its seed.
random() {
  local root="$PWD" dir=out/test-fuzz browser
  rm -rf "$dir"; mkdir -p "$dir/backends" "$dir/cache" "$dir/stream"
  expect() { local last; last="$(tee /dev/stderr | tail -n 1)"; [[ "$last" == *", 0 "* ]] || { echo "random test failed" >&2; exit 1; }; }
  (cd "$dir/backends" && node "$root/fixtures/fuzz/backends.mjs" "$root/out/test-bls" 1 41 2>&1) | expect
  (cd "$dir/cache" && node "$root/fixtures/fuzz/cache.mjs" "$root/out/test-bls" 1 13 2>&1) | expect
  cp fixtures/fuzz/{page.blsx,load.js,stream.mjs} "$dir/stream"
  (cd "$dir/stream" && "$root/out/test-bls" build page.blsx)
  for browser in chromium webkit firefox; do
    (cd "$dir/stream" && BLS_BROWSER=$browser node stream.mjs 1 121 2>&1) | expect
    for seed in 8 9 10; do BLS_BROWSER=$browser node scripts/dom.mjs "out/test-random-$browser/run.js?n=1000&seed=$seed" 2>&1 | expect; done
  done
}
mode="$1"; filter="${2:-}"
case "$mode" in
  check) blood check; blood lint ;;
  test)
    [ -n "$filter" ] || { echo "test needs a filter" >&2; exit 2; }
    blood check
    if [ ! -d "$BLS_PLAYWRIGHT/node_modules/playwright-core" ]; then
      npm install --silent --no-save --prefix "$BLS_PLAYWRIGHT" playwright-core@1.66.1
      timeout 300 node "$BLS_PLAYWRIGHT/node_modules/playwright-core/cli.js" install --with-deps --only-shell chromium webkit firefox >/dev/null
    fi
    [ -d "$HOME/tools/binaryen/node_modules/binaryen" ] || npm install --silent --no-save --prefix "$HOME/tools/binaryen" binaryen@134.0.0
    case "$filter" in t[3-9]_*) ;; *) blood build cli.main -o out/test-bls ;; esac
    listed="$(blood test --list -k "$filter" --no-color)"
    n="$(grep -c -F -- "$filter" <<<"$listed" || true)"
    # These can take more than 30 seconds on a busy runner, which is the default limit.
    limit=(); for slow in t19_four_runtimes t24_dev_app_server_in_firefox; do
      if grep -q -F "$slow" <<<"$listed"; then limit+=("--timeout=cli.$slow=60"); fi
    done
    [ "$n" -gt 0 ] || { echo "no test matches '$filter'" >&2; exit 1; }
    echo "matched tests: $n"
    blood test -k "$filter" ${limit[@]+"${limit[@]}"} --show-output || { tail -n +1 out/test-*/seen.txt 2>/dev/null; exit 1; }
    [ "$filter" != t ] || random ;;
  build)
    h="$(scripts/source-hash.sh)"
    printf 'namespace cli\n\npub const SOURCE_HASH: str = "%s"\n' "$h" > cli/build_info.blood
    mkdir -p out; blood build cli.main --release -o out/bls; out/bls --version | grep -F "$h" ;;
  *) echo "unknown mode $mode" >&2; exit 2 ;;
esac
