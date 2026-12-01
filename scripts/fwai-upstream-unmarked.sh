#!/usr/bin/env bash
# Lines <head> adds to upstream t3code files without a `fwai:` marker. Upstream
# files are those that exist at the fork point, outside any `fwai/` directory,
# and whose name does not start with `fwai` (any case). Blank lines and lines
# with a `// fwai:`, `# fwai:`, `/* fwai:`, ` * fwai:`, `<!-- fwai:` or
# `-- fwai:` marker are not counted. Reads only commits (git diff, ls-tree), so
# it works in a bare repository.
#
#   scripts/fwai-upstream-unmarked.sh <base> <head> [--files] [--threshold <n>] [--fork-point <rev>]
#
# --files adds "<lines>\t<path>" per file, most lines first. Above the threshold
# (default 30) it prints a WARN line; the exit status stays 0 either way.
set -euo pipefail

usage() { sed -n '9p' "$0" | sed 's/^# *//' >&2; exit 2; }

refs=()
files=0
threshold=30
fork_point=dd5b5401e1
while [ "$#" -gt 0 ]; do
  case "$1" in
    --files) files=1 ;;
    --threshold) [ "$#" -ge 2 ] || usage; threshold="$2"; shift ;;
    --threshold=*) threshold="${1#*=}" ;;
    --fork-point) [ "$#" -ge 2 ] || usage; fork_point="$2"; shift ;;
    --fork-point=*) fork_point="${1#*=}" ;;
    -h | --help) usage ;;
    -*) echo "unknown option: $1" >&2; usage ;;
    *) refs+=("$1") ;;
  esac
  shift
done
[ "${#refs[@]}" -eq 2 ] || usage
case "$threshold" in '' | *[!0-9]*) echo "not a number: $threshold" >&2; exit 2 ;; esac
base="${refs[0]}"
head="${refs[1]}"

commit() { git rev-parse --verify --quiet "$1^{commit}" || { echo "not a commit: $1" >&2; exit 2; }; }
base_sha="$(commit "$base")"
head_sha="$(commit "$head")"
fork_sha="$(commit "$fork_point")"

upstream_files="$(mktemp)"
trap 'rm -f "$upstream_files"' EXIT
git ls-tree -r --name-only "$fork_sha" >"$upstream_files"

# -U0 hunks only; the hunk header counts tell added lines apart from file
# headers, since an added line can itself start with "++ ".
git -c core.quotePath=false diff --no-renames --no-ext-diff --no-color --no-textconv -U0 \
  --src-prefix=a/ --dst-prefix=b/ "$base_sha" "$head_sha" |
  LC_ALL=C awk -v upstream_list="$upstream_files" \
    -v base="$base" -v base_sha="$base_sha" -v head="$head" -v head_sha="$head_sha" \
    -v threshold="$threshold" -v show_files="$files" '
  BEGIN { while ((getline p < upstream_list) > 0) upstream[p] = 1 }
  function counted(p,   name) {
    if (!(p in upstream)) return 0
    if (p ~ /(^|\/)fwai\//) return 0
    name = tolower(p); sub(/.*\//, "", name)
    return name !~ /^fwai/
  }
  old_left > 0 || new_left > 0 {
    c = substr($0, 1, 1)
    if (c == "-") { old_left--; next }
    if (c == " ") { old_left--; new_left--; next }
    if (c == "\\") next
    if (c == "+") {
      new_left--
      if (!track) next
      line = substr($0, 2)
      if (line ~ /^[ \t\r\f\v]*$/) next
      if (line ~ /(\/\/|#|\/\*|<!--|--)[ \t]*fwai:/ || line ~ /^[ \t]*\*[ \t]*fwai:/) { marked++; next }
      if (!(path in n)) order[++nfiles] = path
      n[path]++; total++
      next
    }
  }
  /^diff --git / { path = ""; track = 0; next }
  /^\+\+\+ / {
    path = substr($0, 5)
    if (path == "/dev/null") { track = 0; next }
    sub(/^b\//, "", path)
    track = counted(path)
    next
  }
  /^@@ / {
    split($0, h, " ")
    o = substr(h[2], 2); a = substr(h[3], 2)
    old_left = (index(o, ",") ? substr(o, index(o, ",") + 1) : 1) + 0
    new_left = (index(a, ",") ? substr(a, index(a, ",") + 1) : 1) + 0
    next
  }
  END {
    # Files by line count, then path (insertion sort).
    for (i = 2; i <= nfiles; i++) {
      p = order[i]
      for (j = i - 1; j >= 1 && (n[order[j]] < n[p] || (n[order[j]] == n[p] && order[j] > p)); j--) order[j + 1] = order[j]
      order[j + 1] = p
    }
    printf "%s (%s) -> %s (%s)\n", base, substr(base_sha, 1, 10), head, substr(head_sha, 1, 10)
    printf "unmarked lines: %d\n", total
    printf "upstream files: %d\n", nfiles
    printf "marked lines:   %d\n", marked
    if (total > threshold + 0) printf "WARN: %d unmarked lines in upstream files, above the threshold of %d\n", total, threshold
    if (show_files && nfiles) {
      print "files:"
      for (i = 1; i <= nfiles; i++) printf "%d\t%s\n", n[order[i]], order[i]
    }
  }'
