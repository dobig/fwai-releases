#!/usr/bin/env bash
# List the upstream features a sync range brings in, with the entry points each
# one touches, as a Markdown table to paste into the sync PR. Every feature in a
# sync ships to our users on by default, so each row needs a decision: keep it on,
# or turn it off at its registration point (AGENTS.md, dobig/fwai_code#183).
#
#   scripts/fwai-upstream-features.sh <from> <to> [--feat-only]
#
#   scripts/fwai-upstream-features.sh dd5b5401e1 \
#     "$(git rev-list -1 --before='2026-11-02 23:59' upstream/main)"
#
# Rows are `feat` commits (conventional title) in <from>..<to>, oldest first, plus
# commits with another title that add an entry-point file (marked "非 feat");
# --feat-only drops those. Entry points are matched by path, see classify() below.
set -euo pipefail

usage() { echo "usage: scripts/fwai-upstream-features.sh <from> <to> [--feat-only]" >&2; exit 2; }

feat_only=0
revs=()
for arg in "$@"; do
  case "$arg" in
    --feat-only) feat_only=1 ;;
    -h|--help) usage ;;
    -*) usage ;;
    *) revs+=("$arg") ;;
  esac
done
[ "${#revs[@]}" -eq 2 ] || usage
from="$(git rev-parse --verify "${revs[0]}^{commit}")"
to="$(git rev-parse --verify "${revs[1]}^{commit}")"

# One pass over the log: a header line per commit (\x1e-prefixed), then its
# --name-status lines. Renames count as an add of the new path.
git log --reverse --no-merges --no-renames --format=$'\x1e%h\x1f%s' --name-status "$from..$to" |
awk -v feat_only="$feat_only" -v from="${from:0:10}" -v to="${to:0:10}" '
BEGIN { FS = "\t"; n = 0; nfeat = 0; nother = 0 }

# Prints "<category>\t<label>" for an entry-point path, or nothing.
function classify(st, p) {
  if (p ~ /\.(test|browser\.test)\.[jt]sx?$|\.testkit\.[jt]sx?$/) return ""
  if (p ~ /^apps\/web\/src\/routes\//) return "路由\tweb"
  if (p ~ /^apps\/mobile\/src\/Stack\.tsx$/ || p ~ /^apps\/mobile\/src\/features\/layout\/nested-stacks\.tsx$/ ||
      p ~ /^apps\/mobile\/src\/lib\/appLinking\.ts$/) return "路由\tmobile"

  if (p ~ /^packages\/shared\/src\/FeatureFlags\.ts$/) return "设置\tfeature flag"
  if (p ~ /^packages\/contracts\/src\/settings\.ts$/) return "设置\tcontracts"
  if (p ~ /^apps\/server\/src\/serverSettings\.ts$/) return "设置\tserver"
  if (p ~ /^packages\/client-runtime\/src\/state\/sharedSettings\.ts$/) return "设置\tclient-runtime"
  if (p ~ /^apps\/web\/src\/components\/settings\//) return "设置\tweb"
  if (p ~ /^apps\/mobile\/src\/features\/settings\//) return "设置\tmobile"
  if (p ~ /^apps\/desktop\/src\/settings\//) return "设置\tdesktop"

  if (p ~ /^apps\/server\/src\/provider\/builtInDrivers\.ts$/) return "注册\tprovider"
  if (p ~ /^apps\/(web|mobile)\/src\/.*[cC]ommandPalette[^\/]*$/) return "注册\t命令面板"
  if (p ~ /^apps\/web\/src\/shortcuts\// || p ~ /^packages\/contracts\/src\/keybindings\.ts$/) return "注册\t快捷键"
  if (p ~ /^apps\/server\/src\/mcp\/(McpHttpServer|McpToolExposure)\.ts$/) return "注册\tMCP"
  if (p ~ /^apps\/server\/src\/mcp\/toolkits\/[^\/]+\/tools\.ts$/) return "注册\tMCP"
  if (p ~ /^packages\/contracts\/src\/(rpc|clientRpcPermissions)\.ts$/) return "注册\tRPC"
  if (p ~ /^apps\/server\/src\/binCli\.ts$/) return "注册\tCLI"
  if (st == "A" && p ~ /^apps\/server\/src\/cli\/[^\/]+\.ts$/) return "注册\tCLI"
  if (p ~ /^apps\/desktop\/src\/ipc\/channels\.ts$/) return "注册\tdesktop IPC"
  if (st == "A" && p ~ /^apps\/desktop\/src\/ipc\/methods\/[^\/]+\.ts$/) return "注册\tdesktop IPC"
  return ""
}

function short(p) {
  sub(/^apps\/web\/src\/routes\//, "", p)
  sub(/^apps\/web\/src\/components\/settings\//, "", p)
  sub(/^apps\/mobile\/src\/features\/settings\//, "", p)
  if (sub(/^apps\/server\/src\/mcp\/toolkits\//, "toolkits/", p)) return p
  sub(/^.*\//, "", p)
  return p
}

function flush(    isfeat, i, c, out, pr) {
  if (sha == "") return
  isfeat = (subj ~ /^[Ff]eat(\([^)]*\))?!?:/)
  if (!isfeat && (feat_only || !added_entry)) { reset(); return }
  out = ""
  for (i = 1; i <= ncat; i++) {
    c = catorder[i]
    out = out (out == "" ? "" : "<br>") "**" c "**: " catfiles[c]
  }
  if (out == "") out = "—"
  pr = ""
  if (match(subj, /\(#[0-9]+\)$/)) { pr = substr(subj, RSTART + 1, RLENGTH - 2); subj = substr(subj, 1, RSTART - 1); sub(/ +$/, "", subj) }
  gsub(/\|/, "\\|", subj)
  if (!isfeat) { subj = subj " _(非 feat)_"; nother++ } else nfeat++
  rows[++n] = "| [" sha "](https://github.com/pingdotgg/t3code/commit/" sha ") | " (pr == "" ? "" : "[" pr "](https://github.com/pingdotgg/t3code/pull/" substr(pr, 2) ")") " | " subj " | " out " |  |  |  |"
  reset()
}

function reset() { sha = ""; subj = ""; ncat = 0; added_entry = 0; delete catfiles; delete catcount; delete seen }

/^\x1e/ {
  flush()
  line = substr($0, 2)
  split(line, h, "\x1f")
  sha = h[1]; subj = substr(line, length(h[1]) + 2)
  next
}

NF >= 2 && sha != "" {
  st = substr($1, 1, 1); p = $NF
  if (st == "D") next
  r = classify(st, p)
  if (r == "") next
  split(r, cr, "\t")
  key = cr[1] " " cr[2]
  if (!(key in catcount)) { catorder[++ncat] = key; catcount[key] = 0; catfiles[key] = "" }
  if (st == "A") added_entry = 1
  if ((key SUBSEP p) in seen) next
  seen[key SUBSEP p] = 1
  catcount[key]++
  if (catcount[key] <= 3) catfiles[key] = catfiles[key] (catcount[key] > 1 ? ", " : "") "`" short(p) "`" (st == "A" ? " (新)" : "")
  else if (catcount[key] == 4) catfiles[key] = catfiles[key] " …"
}

END {
  flush()
  printf "### 上游新 feature：`%s..%s`\n\n", from, to
  printf "%d 个 feat commit", nfeat
  if (!feat_only) printf "，%d 个新增入口文件的非 feat commit", nother
  printf "。入口：路由 / 设置 / 注册（provider、命令面板、快捷键、MCP、RPC、CLI、desktop IPC），(新) = 新增文件。\n\n"
  print "| commit | PR | 标题 | 入口 | 开 | 关 | 关闭位置 |"
  print "|---|---|---|---|---|---|---|"
  for (i = 1; i <= n; i++) print rows[i]
}
'
