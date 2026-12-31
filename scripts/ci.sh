#!/usr/bin/env bash
# Runs one job inside CI: check | test FILTER | build
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
export PATH="$HOME/tools/node/bin:$HOME/tools/bun/bin:$HOME/tools/binaryen/node_modules/.bin:$PATH"
export BLS_PLAYWRIGHT="$HOME/tools/pw/"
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
    # Four runtimes, one after the other, take about 30 seconds on a busy runner, which is the default limit.
    limit=(); if grep -q -F t19_four_runtimes <<<"$listed"; then limit=(--timeout=cli.t19_four_runtimes=60); fi
    [ "$n" -gt 0 ] || { echo "no test matches '$filter'" >&2; exit 1; }
    echo "matched tests: $n"
    blood test -k "$filter" ${limit[@]+"${limit[@]}"} --show-output || { tail -n +1 out/test-*/seen.txt 2>/dev/null; exit 1; } ;;
  build)
    h="$(scripts/source-hash.sh)"
    printf 'namespace cli\n\npub const SOURCE_HASH: str = "%s"\n' "$h" > cli/build_info.blood
    mkdir -p out; blood build cli.main --release -o out/bls; out/bls --version | grep -F "$h" ;;
  *) echo "unknown mode $mode" >&2; exit 2 ;;
esac
