#!/usr/bin/env bash
# Fails unless the given bls binary was built from the current sources.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"; bin="${1:-$root/out/bls}"
want="$(cd "$root" && scripts/source-hash.sh)"; got="$("$bin" --version | awk '{print $3}')"
[ "$want" = "$got" ] || { echo "stale bls: built from $got, sources are $want" >&2; exit 1; }
echo "fresh: $got"
