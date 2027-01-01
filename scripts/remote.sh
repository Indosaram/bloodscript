#!/usr/bin/env bash
# Snapshot the working tree, run it on GitHub Actions, and return the real result.
# usage: scripts/remote.sh check | test FILTER | build | smoke | pack
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"
mode="${1:?mode}"; filter="${2:-}"; repo="${BLS_REPO:-Indosaram/bloodscript}"
[[ "$mode" =~ ^(check|test|build|smoke|pack)$ && "$filter" =~ ^[A-Za-z0-9_]*$ ]] || { echo "bad arguments" >&2; exit 2; }
id="$(date +%s)-$$"; branch="ci/$id"; idx="$(git rev-parse --absolute-git-dir)/ci-index-$id"
cleanup() { rm -f "$idx"; if [ -n "${pushed:-}" ]; then git push -q origin --delete "$branch" || echo "could not delete $branch" >&2; fi; }
trap cleanup EXIT
GIT_INDEX_FILE="$idx" git read-tree HEAD
GIT_INDEX_FILE="$idx" git add -A
tree="$(GIT_INDEX_FILE="$idx" git write-tree)"
commit="$(git commit-tree "$tree" -p HEAD -m "ci snapshot $id")"
"${GITLEAKS:-$HOME/.cache/bloodscript/tools/gitleaks}" git --no-banner --redact --log-opts="-1 $commit" .
git push -q origin "$commit:refs/heads/$branch"; pushed=1
gh workflow run blood.yml -R "$repo" --ref "$branch" -f mode="$mode" -f filter="$filter"
run=""
for _ in $(seq 1 60); do
  run="$(gh run list -R "$repo" --workflow blood.yml --branch "$branch" --limit 1 --json databaseId --jq '.[0].databaseId // empty')"
  [ -n "$run" ] && break; sleep 2
done
[ -n "$run" ] || { echo "no run appeared for $branch" >&2; exit 1; }
echo "run: https://github.com/$repo/actions/runs/$run"
rc=0; gh run watch "$run" -R "$repo" --exit-status --interval 5 >/dev/null || rc=$?
gh run view "$run" -R "$repo" --log | cut -f3- | sed 's/^[0-9TZ:.-]* //'
[ "$(gh run view "$run" -R "$repo" --json conclusion --jq .conclusion)" = success ] || { echo "remote $mode failed" >&2; exit 1; }
[ "$rc" = 0 ]
if [ "$mode" = build ]; then rm -rf out; mkdir -p out; gh run download "$run" -R "$repo" -n bls-macos -D out; gh run download "$run" -R "$repo" -n bls-windows -D out; chmod +x out/bls; scripts/check-fresh.sh; fi
if [ "$mode" = pack ]; then rm -rf out/npm; mkdir -p out/npm; gh run download "$run" -R "$repo" -n bls-npm -D out/npm; ls out/npm; fi
