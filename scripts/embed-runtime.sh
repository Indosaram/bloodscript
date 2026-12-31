#!/usr/bin/env bash
# Writes cli/runtime_files.blood, which holds the runtime that `bls build` puts beside the compiled code.
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"
{
  printf '/// Written by scripts/embed-runtime.sh from runtime/*.js. Run it again after changing them.\nnamespace cli\n\n'
  printf 'pub fn runtime_files() -> Vec<(str, str)> {\n    [\n'
  for f in runtime/*.js; do
    case "$f" in *.test.js) continue ;; esac
    printf '        ("%s", "' "${f#runtime/}"
    sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/$$/g' "$f" | awk '{ printf "%s\\n", $0 }'
    printf '"),\n'
  done
  printf '    ]\n}\n'
} > cli/runtime_files.blood
