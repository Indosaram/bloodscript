#!/usr/bin/env bash
# Fallback for scripts/remote.sh when GitHub runners are queued: same snapshot, run on a Daytona sandbox.
# usage: scripts/sandbox.sh check | test FILTER
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"
mode="${1:?mode}"; filter="${2:-}"; box="${BLS_BOX:-bloodscript-builder}"
[[ "$mode" =~ ^(check|test)$ && "$filter" =~ ^[A-Za-z0-9_]*$ ]] || { echo "bad arguments" >&2; exit 2; }
set -a; . "$HOME/.config/compute-secrets.env"; set +a
id="$(date +%s)-$$"; branch="ci/$id"; idx="$(git rev-parse --absolute-git-dir)/ci-index-$id"
cleanup() { rm -f "$idx"; if [ -n "${pushed:-}" ]; then git push -q origin --delete "$branch" || echo "could not delete $branch" >&2; fi; }
trap cleanup EXIT
GIT_INDEX_FILE="$idx" git read-tree HEAD
GIT_INDEX_FILE="$idx" git add -A
commit="$(git commit-tree "$(GIT_INDEX_FILE="$idx" git write-tree)" -p HEAD -m "ci snapshot $id")"
"${GITLEAKS:-$HOME/.cache/bloodscript/tools/gitleaks}" git --no-banner --redact --log-opts="-1 $commit" .
git push -q origin "$commit:refs/heads/$branch" 2>/dev/null; pushed=1
daytona start "$box" >/dev/null 2>&1 || true
script="set -e; d=\$HOME/bls-$mode; [ -d \$d/.git ] || git clone -q https://github.com/Indosaram/bloodscript.git \$d; cd \$d; git fetch -q origin $branch; git checkout -q -f $commit; git clean -fdq; scripts/ci.sh $mode $filter && echo REMOTE_OK_$id"
out="$(daytona exec "$box" --timeout 1800 -- "echo $(printf %s "$script" | base64 | tr -d '\n') | base64 -d | bash" 2>&1)" || true
printf '%s\n' "$out" | grep -v 'level=warning\|^Upgrade using'
grep -q "REMOTE_OK_$id" <<<"$out" || { echo "sandbox $mode failed" >&2; exit 1; }
