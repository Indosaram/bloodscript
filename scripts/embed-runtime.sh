#!/usr/bin/env bash
# Writes cli/runtime_files.blood: the runtime that `bls build` and `bls test` put beside the compiled code,
# the production subset (`runtime_prod_files`), and apart from it the programs behind `bls dev` and `bls serve`.
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"
embed() {
  printf 'pub fn %s() -> Vec<(str, str)> {\n    [\n' "$1"
  shift
  for f in "$@"; do
    printf '        ("%s", "' "${f#runtime/}"
    sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/$$/g' "$f" | awk '{ printf "%s\\n", $0 }'
    printf '"),\n'
  done
  printf '    ]\n}\n'
}
{
  printf '/// Written by scripts/embed-runtime.sh from runtime/*.js. Run it again after changing them.\nnamespace cli\n\n'
  embed runtime_files $(ls runtime/*.js | grep -vE '\.test\.js$|/(hot|serve|proxy|dev_[a-z_]+)\.js$')
  printf '\n'
  embed tool_files $(ls runtime/*.js | grep -v '\.test\.js$' | grep -E '/(hot|serve|proxy|dev_[a-z_]+)\.js$')
  printf '\n/// Production runtime files (excludes test-only harnesses).\n'
  printf 'pub fn runtime_prod_files() -> Vec<(str, str)> {\n'
  printf '    let out: Vec<(str, str)> = []\n'
  printf '    for (name, text) in runtime_files() {\n'
  printf '        if name == "dom.js" || name == "page.js" || name == "testing.js" || name == "testing_index.js" || name == "testing_dom.js" { continue }\n'
  printf '        out.push((name.clone(), text.clone()))\n'
  printf '    }\n'
  printf '    out\n'
  printf '}\n'
} > cli/runtime_files.blood
