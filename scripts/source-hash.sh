#!/usr/bin/env bash
# Hash of every tracked or new Blood source except the generated build_info file.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
if command -v sha256sum >/dev/null; then sum=(sha256sum); else sum=(shasum -a 256); fi
git ls-files -co --exclude-standard -- '*.blood' | grep -v '^cli/build_info\.blood$' | LC_ALL=C sort \
  | while IFS= read -r f; do if [ -f "$f" ]; then "${sum[@]}" "$f" | sed 's/^\([0-9a-f]\{64\}\) \*/\1  /' | tr -d '\r'; fi; done | "${sum[@]}" | cut -c1-16
