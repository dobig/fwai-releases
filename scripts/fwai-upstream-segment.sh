#!/usr/bin/env bash
# Print the upstream segment the daily sync merges next, as shell assignments:
#   start=<last upstream commit already in origin/main>
#   end=<newest upstream/main commit before today 00:00, local time>
#   count=<commits in start..end>
# count=0 means there is nothing to sync today (docs/fwai/upstream.md#daily-sync).
#
#   scripts/fwai-upstream-segment.sh [<base>]   # default base: origin/main
set -euo pipefail

base="${1:-origin/main}"
"$(dirname "$0")/fwai-upstream-fetch.sh"
git fetch --quiet origin main
start="$(git merge-base "$base" upstream/main)"
end="$(git rev-list -1 --before="$(date +%Y-%m-%d) 00:00" upstream/main)"
if [ -z "$end" ] || git merge-base --is-ancestor "$end" "$start"; then
  end="$start"
fi
echo "start=$start"
echo "end=$end"
echo "count=$(git rev-list --count "$start..$end")"
