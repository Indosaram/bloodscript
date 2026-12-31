#!/usr/bin/env bash
# Writes cli/runtime_files.blood, which holds the runtime that `bls build` and `bls test` put beside compiled code.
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
  printf '    ]\n}\n\n'
  printf '/// Production runtime files (excludes test/dev-only harnesses).\n'
  printf 'pub fn runtime_prod_files() -> Vec<(str, str)> {\n    let out: Vec<(str, str)> = []\n    for (name, text) in runtime_files() {\n'
  printf '        if name == "dom.js" || name == "page.js" || name == "testing.js" || name == "testing_index.js" || name == "testing_dom.js" || name == "dev_server.js" || name == "dev_client.js" { continue }\n'
  printf '        out.push((name.clone(), text.clone()))\n    }\n    out\n}\n'
} > cli/runtime_files.blood
