#!/usr/bin/env bash
# How far a ref is from merging upstream t3code: simulates the merge in memory
# with `git merge-tree --write-tree` (git >= 2.38) and counts conflicted files
# and conflict blocks. The index and working tree are never touched; the merge
# only writes unreferenced objects that `git gc` drops.
#
#   scripts/fwai-upstream-conflicts.sh [<ref>] [<upstream-ref>] [--files] [--json]
#
# <ref> defaults to HEAD, <upstream-ref> to upstream/main. A block is one
# `<<<<<<<` marker; a conflict without markers (modify/delete, binary, ...)
# counts as one block. --files adds every conflicted file with its block count
# ("<blocks>\t<path>", most blocks first). --json prints one JSON object
# instead, always with the per-file list.
set -euo pipefail

usage() { sed -n '7p' "$0" | sed 's/^# *//' >&2; exit 2; }

refs=()
files=0
json=0
for arg in "$@"; do
  case "$arg" in
    --files) files=1 ;;
    --json) json=1 ;;
    -h | --help) usage ;;
    -*) echo "unknown option: $arg" >&2; usage ;;
    *) refs+=("$arg") ;;
  esac
done
[ "${#refs[@]}" -le 2 ] || usage
ref="${refs[0]:-HEAD}"
upstream="${refs[1]:-upstream/main}"

ref_sha="$(git rev-parse --verify --quiet "$ref^{commit}")" || { echo "not a commit: $ref" >&2; exit 2; }
up_sha="$(git rev-parse --verify --quiet "$upstream^{commit}")" || { echo "not a commit: $upstream" >&2; exit 2; }

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
# Exit status 1 means "conflicts"; anything else above 0 is a real failure.
status=0
# merge=ours paths (.gitattributes) count as resolved whether or not this clone registered the driver.
git -c merge.ours.driver=true merge-tree --write-tree -z "$ref_sha" "$up_sha" >"$out" || status=$?
[ "$status" -le 1 ] || exit "$status"

# Output: <tree> NUL, then "<mode> <oid> <stage>\t<path>" NUL per conflicted
# stage, ended by an empty entry (the informational messages follow).
tree=""
paths=()
while IFS= read -r -d '' entry; do
  if [ -z "$tree" ]; then tree="$entry"; continue; fi
  [ -n "$entry" ] || break
  path="${entry#*$'\t'}"
  [ "${#paths[@]}" -gt 0 ] && [ "${paths[${#paths[@]}-1]}" = "$path" ] || paths+=("$path")
done <"$out"

# "<tree>:<path>:<markers>" for each conflicted file with markers, in one pass.
markers=""
if [ "${#paths[@]}" -gt 0 ]; then
  markers="$(GIT_LITERAL_PATHSPECS=1 git grep -a -c -e '^<<<<<<< ' "$tree" -- "${paths[@]}" || true)"
fi

# "<blocks>\t<path>" per conflicted file.
counts=""
if [ "${#paths[@]}" -gt 0 ]; then
  counts="$(
    { printf '%s\n' "$markers"; printf '\t%s\n' "${paths[@]}"; } | LC_ALL=C awk -v prefix="$tree:" '
      index($0, prefix) == 1 {
        rest = substr($0, length(prefix) + 1)
        colon = match(rest, /:[0-9]+$/)
        if (colon) n[substr(rest, 1, colon - 1)] = substr(rest, colon + 1)
        next
      }
      /^\t/ { p = substr($0, 2); printf "%d\t%s\n", (p in n ? n[p] : 1), p }
    ' | LC_ALL=C sort -t$'\t' -k1,1nr -k2,2
  )"
fi

LC_ALL=C awk -F'\t' \
  -v ref="$ref" -v ref_sha="$ref_sha" -v upstream="$upstream" -v up_sha="$up_sha" \
  -v show_files="$files" -v json="$json" '
  function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); gsub(/\t/, "\\t", s); return s }
  # The first two path components: apps/server, docs/fwai, scripts; "." for the root.
  function dir_of(p,   n, parts) {
    n = split(p, parts, "/")
    if (n == 1) return "."
    if (n == 2) return parts[1]
    return parts[1] "/" parts[2]
  }
  NF == 2 {
    nfiles++; nblocks += $1
    path[nfiles] = $2; blocks[nfiles] = $1
    d = dir_of($2)
    if (!(d in dfiles)) dirs[++ndirs] = d
    dfiles[d]++; dblocks[d] += $1
  }
  END {
    # Directories by block count, then name (insertion sort: a few dozen at most).
    for (i = 2; i <= ndirs; i++) {
      d = dirs[i]
      for (j = i - 1; j >= 1 && (dblocks[dirs[j]] < dblocks[d] || (dblocks[dirs[j]] == dblocks[d] && dirs[j] > d)); j--) dirs[j + 1] = dirs[j]
      dirs[j + 1] = d
    }
    if (json) {
      printf "{\"ref\":\"%s\",\"refSha\":\"%s\",\"upstream\":\"%s\",\"upstreamSha\":\"%s\",\"files\":%d,\"blocks\":%d,\"directories\":[", esc(ref), ref_sha, esc(upstream), up_sha, nfiles, nblocks
      for (i = 1; i <= ndirs; i++) printf "%s{\"dir\":\"%s\",\"files\":%d,\"blocks\":%d}", (i > 1 ? "," : ""), esc(dirs[i]), dfiles[dirs[i]], dblocks[dirs[i]]
      printf "],\"conflicts\":["
      for (i = 1; i <= nfiles; i++) printf "%s{\"path\":\"%s\",\"blocks\":%d}", (i > 1 ? "," : ""), esc(path[i]), blocks[i]
      print "]}"
      exit
    }
    printf "%s (%s) merged into %s (%s)\n", upstream, substr(up_sha, 1, 10), ref, substr(ref_sha, 1, 10)
    printf "conflicted files: %d\n", nfiles
    printf "conflict blocks:  %d\n", nblocks
    if (ndirs) {
      print "by directory:"
      printf "  %6s %6s  %s\n", "files", "blocks", "directory"
      for (i = 1; i <= ndirs; i++) printf "  %6d %6d  %s\n", dfiles[dirs[i]], dblocks[dirs[i]], dirs[i]
    }
    if (show_files && nfiles) {
      print "files:"
      for (i = 1; i <= nfiles; i++) printf "%d\t%s\n", blocks[i], path[i]
    }
  }' <<<"$counts"
