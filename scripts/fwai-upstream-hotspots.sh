#!/usr/bin/env bash
# The upstream files changed by the most commits lately, and which of them we
# have changed too. Check before editing an upstream file: on a hot one, add a
# `// fwai:` hook and put the logic in our own file (dobig/fwai_code#183).
#
#   scripts/fwai-upstream-hotspots.sh [--since 30.days] [--ref upstream/main] [--top 50]
#
# "Ours" is our net diff from the last upstream commit we merged
# (merge-base of origin/main and --ref) to origin/main, as +added/-removed lines.
# Lockfiles, translation catalogs, generated files, tests and .repos/ are left
# out: none of them is a place to put fwai code.
set -euo pipefail

usage() { echo "usage: scripts/fwai-upstream-hotspots.sh [--since 30.days] [--ref upstream/main] [--top 50]" >&2; exit 2; }

since=30.days
ref=upstream/main
top=50
while [ $# -gt 0 ]; do
  case "$1" in
    --since) since="${2:?}"; shift 2 ;;
    --ref) ref="${2:?}"; shift 2 ;;
    --top) top="${2:?}"; shift 2 ;;
    *) usage ;;
  esac
done
case "$top" in ''|*[!0-9]*) usage ;; esac

ref_sha="$(git rev-parse --verify "$ref^{commit}")"
ours_head="$(git rev-parse --verify origin/main^{commit})"
base="$(git merge-base "$ours_head" "$ref_sha")"

excludes=(
  ':(exclude).repos'
  ':(exclude,glob)**/pnpm-lock.yaml'
  ':(exclude,glob)**/i18n/translations/**'
  ':(exclude,glob)**/*.gen.ts'
  ':(exclude,glob)**/drizzle/meta/**'
  ':(exclude,glob)**/*.test.*'
  ':(exclude,glob)**/*.testkit.*'
)

ours="$(mktemp)"
trap 'rm -f "$ours"' EXIT
git diff --numstat --no-renames "$base" "$ours_head" -- . "${excludes[@]}" >"$ours"

total="$(git rev-list --count --no-merges --since="$since" "$ref_sha")"

git log --no-merges --no-renames --since="$since" --format= --name-only "$ref_sha" -- . "${excludes[@]}" |
  awk 'NF' | sort | uniq -c | sort -k1,1nr -k2 |
  awk -v top="$top" -v ours="$ours" -v since="$since" -v ref="$ref" -v total="$total" -v base="${base:0:10}" '
BEGIN {
  while ((getline line < ours) > 0) {
    split(line, f, "\t")
    mine[f[3]] = (f[1] == "-" ? "binary" : "+" f[1] "/-" f[2])
  }
  printf "### 上游热点文件：`%s`，--since %s（%d 个 commit）\n\n", ref, since, total
  printf "我们改过 = `%s..origin/main` 的净改动行数。\n\n", base
  print "| # | commit 数 | 我们改过 | 文件 |"
  print "|---|---|---|---|"
}
NR > top { next }
{
  n = $1; sub(/^ *[0-9]+ /, ""); p = $0
  printf "| %d | %d | %s | `%s` |\n", NR, n, (p in mine ? mine[p] : ""), p
}
'
