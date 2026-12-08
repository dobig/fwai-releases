#!/usr/bin/env bash
# Run during a merge of upstream t3code, after `git merge` stops on conflicts.
# Safe to re-run until it exits 0:
#   1. fwai-owned paths (`merge=ours` in .gitattributes) keep our side, including
#      modify/delete conflicts the merge driver cannot resolve.
#   2. Generated files take upstream's side: routeTree.gen.ts, pnpm-lock.yaml and
#      the provider replay transcripts; transcripts then get our client branding.
#   3. Once no package manifest or route file is still conflicted, `vp i` refreshes
#      the lockfile and the TanStack generator rewrites routeTree.gen.ts.
# Everything it resolves is staged. See docs/fwai/upstream.md.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
git rev-parse -q --verify MERGE_HEAD >/dev/null || {
  echo "fwai-upstream-regen: no merge in progress" >&2
  exit 1
}
git config merge.ours.driver true

ROUTE_TREE=apps/web/src/routeTree.gen.ts
TRANSCRIPTS=apps/server/src/orchestration-v2/testkit/fixtures

has_stage() { git ls-files -u -- "$1" | awk -v s="$2" '$3 == s { f = 1 } END { exit !f }'; }

# $1: 2 = ours, 3 = theirs. A side without the file means that side deleted it.
take() {
  if has_stage "$2" "$1"; then
    if [ "$1" = 2 ]; then git checkout --ours -- "$2"; else git checkout --theirs -- "$2"; fi
    git add -- "$2"
  else
    git rm -q -f -- "$2"
  fi
}

is_generated() {
  case "$1" in
    "$ROUTE_TREE" | pnpm-lock.yaml | "$TRANSCRIPTS"/*_transcript.ndjson) return 0 ;;
  esac
  return 1
}

while IFS= read -r path; do
  [ -n "$path" ] || continue
  if [ "$(git check-attr merge -- "$path" | sed 's/.*: merge: //')" = ours ]; then
    has_stage "$path" 3 || echo "kept ours, upstream deleted it (check it is still wanted): $path"
    take 2 "$path"
  elif is_generated "$path"; then
    take 3 "$path"
  fi
done < <(git diff --name-only --diff-filter=U)

# Upstream records "T3 Code" as the client; ours sends fwai (brand change, see upstream.md).
while IFS= read -r path; do
  [ -f "$path" ] || continue
  perl -pi -e '
    s/"clientInfo":\{"name":"(?:T3 Code|t3_code)"/"clientInfo":{"name":"fwai"/g;
    s/"title":"T3 Code"/"title":"fwai"/g;
    # Kiro and Muse recordings carry the runtime line verbatim; other adapters rebuild it at replay.
    s/you are running in T3 Code through the (Kiro|Muse Code) harness/you are running in fwai through the $1 harness/g;
    s/open it in T3 Code\x27s files viewer/open it in fwai\x27s files viewer/g;
    # The agent-message sender note names the product (ProviderTurnStartService).
    s/\[T3 Code: the agent in T3 thread/[fwai: the agent in T3 thread/g;
    s/\{"action": "t3-code-thread_/{"action": "fwai-code-*", "resource": "*", "effect": "deny"}, {"action": "fwai-code-thread_/g;
    # OpenCode permission rules name the thread\x27s hashed MCP server (t3McpServerName).
    s/\{"action": "t3-code-([0-9a-f]{16})_/{"action": "fwai-code-*", "resource": "*", "effect": "deny"}, {"action": "fwai-code-$1_/g;
  ' "$path"
  git add -- "$path"
done < <(git diff --name-only HEAD -- "$TRANSCRIPTS" | grep '_transcript\.ndjson$' || true)

blocked=$(git diff --name-only --diff-filter=U |
  grep -E '(^|/)package\.json$|^pnpm-workspace\.yaml$|^\.pnpmfile\.cjs$|^patches/|^apps/web/src/routes/' || true)
if [ -n "$blocked" ]; then
  echo "Resolve these first, then re-run to regenerate the lockfile and route tree:"
  echo "$blocked" | sed 's/^/  /'
  exit 1
fi

vp i
git add pnpm-lock.yaml

(cd apps/web && node --input-type=module -e '
import { createRequire } from "node:module";
const fromPlugin = createRequire(createRequire(`${process.cwd()}/package.json`).resolve("@tanstack/router-plugin/package.json"));
const { Generator, getConfig } = await import(fromPlugin.resolve("@tanstack/router-generator"));
const config = getConfig({ autoCodeSplitting: true, target: "react" }, process.cwd());
await new Generator({ config, root: process.cwd() }).run();
')
git add "$ROUTE_TREE"

remaining=$(git diff --name-only --diff-filter=U | wc -l | tr -d ' ')
echo "fwai-upstream-regen: done; $remaining conflicted files left"
