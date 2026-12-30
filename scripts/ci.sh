#!/usr/bin/env bash
# Runs one job inside CI: check | test FILTER | build
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
export PATH="$HOME/tools/node/bin:$HOME/tools/bun/bin:$PATH"
mode="$1"; filter="${2:-}"
case "$mode" in
  check) blood check; blood lint ;;
  test)
    [ -n "$filter" ] || { echo "test needs a filter" >&2; exit 2; }
    blood check
    n="$(blood test --list -k "$filter" --no-color | grep -c -F -- "$filter" || true)"
    [ "$n" -gt 0 ] || { echo "no test matches '$filter'" >&2; exit 1; }
    echo "matched tests: $n"
    blood test -k "$filter" --show-output ;;
  build)
    h="$(scripts/source-hash.sh)"
    printf 'namespace cli\n\npub const SOURCE_HASH: str = "%s"\n' "$h" > cli/build_info.blood
    mkdir -p out; blood build cli.main --release -o out/bs; out/bs --version | grep -F "$h" ;;
  *) echo "unknown mode $mode" >&2; exit 2 ;;
esac
