#!/usr/bin/env bash
# Remove worktrees and local branches whose PR has merged, and idle fwai agent
# worktrees that hold nothing unpushed.
#
# PRs are squash-merged, so `git branch --merged` never recognises them; this
# asks GitHub instead. Something is only removed when
#   - a PR from that branch merged and none from it is still open,
#   - the branch has no commit newer than that merge (a reused branch name
#     carrying new work is left alone), and
#   - for a worktree: nothing uncommitted (it may be another session's work).
# A worktree fwai created (under a `.fwai/.../worktrees/` directory in $HOME, or
# $T3CODE_HOME/worktrees) has a local branch name unrelated to its PR, so it
# also goes, with its branch, when all of these hold:
#   - nothing uncommitted, untracked files included,
#   - every commit is on a remote,
#   - no git activity for --idle-hours (default 6), and
#   - no open PR has its HEAD as head, or its branch name, and
#   - it is not locked (fwai locks a worktree while it creates it).
# A branch on no worktree also goes when it has no PR and no commit missing
# from origin: the scratch branch a reclaimed agent worktree leaves behind.
#
#   scripts/wt-gc.sh                    # dry run: list what would go
#   scripts/wt-gc.sh --apply            # remove it
#   scripts/wt-gc.sh --idle-hours 12    # fwai worktrees must be idle this long
#
# It works on the repository of the current directory, not its own location, so
# a checkout that is behind can run the latest version:
#   git fetch origin && bash <(git show origin/main:scripts/wt-gc.sh) --apply
# Any git or gh command that fails keeps the worktree or branch.
set -euo pipefail

usage() {
  echo "usage: wt-gc.sh [--apply] [--idle-hours N]" >&2
  exit 2
}

APPLY=0
IDLE_HOURS=6
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --idle-hours)
      [ $# -ge 2 ] || usage
      IDLE_HOURS="$2"
      shift
      ;;
    *) usage ;;
  esac
  shift
done
case "$IDLE_HOURS" in '' | *[!0-9]*)
  echo "--idle-hours needs a whole number of hours" >&2
  exit 2
  ;;
esac

self="$(git rev-parse --show-toplevel)"
cd "$self"
main_checkout="$(git worktree list --porcelain | sed -n '1s/^worktree //p')"
# Pin gh to origin: with an `upstream` remote present, gh otherwise queries
# pingdotgg/t3code and finds none of our PRs.
repo="$(git remote get-url origin | sed -E 's#^(https://github\.com/|git@github\.com:)##; s#\.git$##')"

# "<branch>\t<merged-at epoch>", latest merge per branch name.
merged="$(gh pr list -R "$repo" --state merged -L 1000 --json headRefName,mergedAt \
  --jq '.[] | "\(.headRefName)\t\(.mergedAt | fromdate)"' | sort -t$'\t' -k1,1 -k2,2nr | sort -t$'\t' -u -k1,1)" ||
  { echo "gh pr list 失败，什么都不删" >&2; exit 1; }
open_prs="$(gh pr list -R "$repo" --state open -L 1000 --json headRefName,headRefOid \
  --jq '.[] | "\(.headRefName)\t\(.headRefOid)"')" ||
  { echo "gh pr list 失败，什么都不删" >&2; exit 1; }
open="$(cut -f1 <<<"$open_prs")"
open_heads="$(cut -f2 <<<"$open_prs")"

# Prints a reason to keep the branch, or nothing when it is safe to remove.
keep_reason() {
  local b="$1" merged_at tip
  if grep -qxF "$b" <<<"$open"; then echo "有未合并的 PR"; return; fi
  merged_at="$(awk -F'\t' -v b="$b" '$1 == b { print $2 }' <<<"$merged")"
  if [ -z "$merged_at" ]; then echo "没有已合并的 PR"; return; fi
  tip="$(git log -1 --format=%ct "refs/heads/$b")" || { echo "git log 失败"; return; }
  case "$tip" in '' | *[!0-9]*) echo "git log 失败"; return ;; esac
  if [ "$tip" -gt "$merged_at" ]; then echo "合并之后又有新提交"; return; fi
}

# Git may record a worktree under its resolved path (/private/tmp, not /tmp).
t3code_home="${T3CODE_HOME:+${T3CODE_HOME%/}}"
t3code_home_real="$([ -n "$t3code_home" ] && cd "$t3code_home" 2>/dev/null && pwd -P || true)"

is_fwai_worktree() {
  case "$1" in
    "${t3code_home:-/nonexistent}"/worktrees/* | "${t3code_home_real:-/nonexistent}"/worktrees/*) return 0 ;;
  esac
  case "$1" in
    "$HOME"/.fwai/worktrees/* | "$HOME"/.fwai/*/worktrees/* | "$HOME"/*/.fwai/worktrees/* | "$HOME"/*/.fwai/*/worktrees/*) return 0 ;;
  esac
  return 1
}

# GNU stat first: on macOS `stat -c` fails and BSD `stat -f %m` answers.
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }

# Latest git activity in a worktree. Not the gitdir's own mtime: lock files
# any reader creates touch it. `git status` elsewhere may refresh the index,
# which only makes a worktree look busier than it is.
last_activity() {
  local gitdir latest=0 f t
  gitdir="$(git -C "$1" rev-parse --absolute-git-dir)" || return 1
  for f in "$gitdir/index" "$gitdir/HEAD" "$gitdir/logs/HEAD" "$1/.git"; do
    [ -e "$f" ] || continue
    t="$(mtime "$f")" || return 1
    if [ "$t" -gt "$latest" ]; then latest="$t"; fi
  done
  [ "$latest" -gt 0 ] || return 1
  echo "$latest"
}

# Prints a reason to keep a worktree for what it holds uncommitted, or nothing
# when it is clean. Untracked files count; a failed `git status` keeps it.
status_reason() {
  local st
  if [ ! -d "$1" ]; then echo "目录已不存在（用 git worktree prune 清理）"; return; fi
  st="$(git -C "$1" --no-optional-locks status --porcelain 2>/dev/null)" || { echo "git status 失败"; return; }
  if [ -n "$st" ]; then echo "有未提交的改动"; fi
}

# Prints a reason to keep an fwai worktree, or nothing when it is safe to remove.
fwai_keep_reason() {
  local path="$1" branch="$2" reason head unpushed last idle
  reason="$(status_reason "$path")"
  if [ -n "$reason" ]; then echo "$reason"; return; fi
  unpushed="$(git -C "$path" rev-list --count HEAD --not --remotes)" || { echo "git rev-list 失败"; return; }
  if [ "$unpushed" != 0 ]; then echo "有 $unpushed 个未推送的提交"; return; fi
  head="$(git -C "$path" rev-parse HEAD)" || { echo "git rev-parse 失败"; return; }
  if grep -qxF "$head" <<<"$open_heads" || { [ -n "$branch" ] && grep -qxF "$branch" <<<"$open"; }; then
    echo "有 open 的 PR"
    return
  fi
  last="$(last_activity "$path")" || { echo "读不到最近活动时间"; return; }
  idle=$((($(date +%s) - last) / 3600))
  if [ "$idle" -lt "$IDLE_HOURS" ]; then echo "${idle}h 前还有活动（不到 ${IDLE_HOURS}h）"; return; fi
}

run() { if [ "$APPLY" = 1 ]; then "$@"; else echo "  would: $*"; fi; }

echo "== worktrees"
# Branches the worktree pass already decided on. Newline-delimited rather than
# an associative array: macOS ships bash 3.2.
handled=""
# Locked flag first: tab is IFS whitespace, so an empty field in the middle
# would shift the ones after it.
while IFS=$'\t' read -r locked path branch; do
  if [ -n "$branch" ]; then handled="$handled$branch"$'\n'; fi
  [ "$path" = "$main_checkout" ] && continue
  label="${branch:-detached}"
  if [ "$path" = "$self" ]; then
    echo "keep   $path ($label): 当前所在的 worktree"
    continue
  fi
  reason=""
  if [ -n "$branch" ]; then
    reason="$(keep_reason "$branch")"
    if [ -z "$reason" ]; then
      reason="$(status_reason "$path")"
      if [ -n "$reason" ]; then reason="PR 已合并；$reason"; fi
    fi
  fi
  rule=""
  if is_fwai_worktree "$path"; then
    if [ ! -d "$path" ]; then
      reason="目录已不存在（用 git worktree prune 清理）"
    elif [ -n "$reason" ] || [ -z "$branch" ]; then
      reason="$(fwai_keep_reason "$path" "$branch")"
      rule=" [fwai worktree：干净、已推送、空闲]"
    fi
  elif [ -z "$branch" ]; then
    continue
  fi
  if [ -z "$reason" ] && [ "$locked" = 1 ]; then reason="已锁定（git worktree unlock 之后才会删）"; fi
  if [ -n "$reason" ]; then
    echo "keep   $path ($label): $reason"
    continue
  fi
  echo "remove $path ($label)$rule"
  run git worktree remove "$path" || { echo "  跳过：git worktree remove 失败"; continue; }
  if [ -n "$branch" ] && [ "$branch" != main ]; then
    run git branch -D "$branch" || echo "  跳过：git branch -D $branch 失败"
  fi
done < <(git worktree list --porcelain | awk '
  function out() { if (p != "") print l "\t" p "\t" b; p = "" }
  /^worktree /{out(); p=substr($0,10); b=""; l=0} /^branch /{b=$2; sub("refs/heads/","",b)}
  /^locked/{l=1} /^$/{out()} END{out()}')

echo
echo "== 本地分支（没有挂在 worktree 上的）"
n=0
while IFS= read -r b; do
  grep -qxF "$b" <<<"$handled" && continue
  case "$b" in main) continue ;; esac
  if [ -n "$(keep_reason "$b")" ]; then
    grep -qxF "$b" <<<"$open" && continue
    awk -F'\t' -v b="$b" '$1 == b { f = 1 } END { exit !f }' <<<"$merged" && continue
    [ "$(git rev-list --count "refs/heads/$b" --not --remotes=origin)" = 0 ] || continue
  fi
  if run git branch -D "$b"; then n=$((n + 1)); else echo "  跳过：git branch -D $b 失败"; fi
done < <(git for-each-ref --format='%(refname:short)' refs/heads)
echo "$n 个已合并或无独有提交的分支$([ "$APPLY" = 1 ] && echo " 已删除" || echo " 可删除")"

current="$(git -C "$main_checkout" branch --show-current)"
if [ "$current" != main ]; then
  echo
  echo "注意：主 checkout ($main_checkout) 在 '$current' 上，不在 main。"
fi
