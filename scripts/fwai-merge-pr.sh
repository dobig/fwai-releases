#!/usr/bin/env bash
# Merges a pull request into main once `fwai CI` passed on its current head (dobig/fwai_code#928),
# and checks that a commit on main got there that way.
#
#   scripts/fwai-merge-pr.sh <PR> [--emergency "<reason>"]
#   scripts/fwai-merge-pr.sh --check-merged <sha>      (fwai-main-commit.yml, on a push to main)
#
# It merges only when the PR targets main, is open, not a draft, has no `needs-human`, has
# `agent:approved`, has no conflicts, no check on its head failed or still runs, and `fwai CI` passed
# on its current head, reported by GitHub Actions from .github/workflows/fwai-ci.yml. It merges with
# --match-head-commit, squash (`upstream-sync`: a merge commit). It never waits: on a running check
# it exits 22/27 and the caller waits for GitHub's notification (watch_pull_request), then runs it
# again.
#
# --emergency skips only `agent:approved`, and only when the maintainer asked for it on this PR. Once
# merged, it labels the PR `emergency`, files an issue to review the merge, and comments the reason.
# Nothing skips CI. Self-contained, so it runs from a copy of any commit's version. Write the copy to
# a file and chain each step with &&: `bash <(git show …)` runs an empty script and exits 0 when
# git show fails.
#   f="$(mktemp)" && git fetch origin && git show origin/main:scripts/fwai-merge-pr.sh >"$f" && bash "$f" <PR>
#
# Exit codes (one line on stderr says why):
#   0 merged (--check-merged: the commit's PR passed fwai CI)   1 gh or GitHub error   2 usage
#   10 base is not main (not applicable)   11 not open   12 draft   13 needs-human
#   14 no agent:approved   15 conflicts with main   16 GitHub has not computed mergeability yet
#   20 fwai CI missing on the head   21 a check named fwai CI, but not from fwai-ci.yml
#   22 fwai CI queued or running   23 fwai CI failed   24 fwai CI cancelled   25 fwai CI skipped
#   26 another check failed   27 another check queued or running
#   30 the merge itself failed (e.g. the head moved)   31 merged, but part of the emergency's trail failed
#   40 --check-merged: no merged pull request into main has this commit
set -euo pipefail

repo="dobig/fwai_code"
workflow_path=".github/workflows/fwai-ci.yml"
ci_name="fwai CI"

usage() {
  echo "usage: scripts/fwai-merge-pr.sh <PR> [--emergency \"<reason>\"] | --check-merged <sha>" >&2
  exit 2
}

refuse() {
  echo "fwai-merge-pr: refused (exit $1): $2" >&2
  exit "$1"
}

fail() {
  echo "fwai-merge-pr: $1" >&2
  exit 1
}

command -v jq >/dev/null || fail "jq is required"

# Sets ci_state (missing|wrong-source|pending|success|failure|cancelled|skipped) and ci_url for the
# latest `fwai CI` check run on <sha> that GitHub Actions reported for fwai-ci.yml. A fwai-ci.yml run
# on <sha> still queued or running (a first run, or a re-run) is pending: its `fwai CI` check run
# exists only once every other job is done.
read_ci_state() {
  local sha="$1" runs suites suite workflow_runs ours="[]" active
  workflow_runs="$(gh api "repos/$repo/actions/workflows/${workflow_path##*/}/runs?head_sha=$sha&per_page=100")" ||
    fail "could not read the fwai-ci.yml runs of $sha"
  active="$(jq -r --arg sha "$sha" --arg repo "$repo" '[.workflow_runs[]
    | select(.head_sha == $sha and .repository.full_name == $repo and .status != "completed")]
    | first | .html_url // empty' <<<"$workflow_runs")"
  if [ -n "$active" ]; then
    ci_state=pending
    ci_url="$active"
    return
  fi
  runs="$(gh api "repos/$repo/commits/$sha/check-runs?check_name=fwai%20CI&per_page=100")" ||
    fail "could not read the check runs of $sha"
  runs="$(jq -c --arg sha "$sha" --arg name "$ci_name" \
    '[.check_runs[] | select(.name == $name and .head_sha == $sha)]' <<<"$runs")"
  suites="$(jq -r '.[] | select(.app.slug == "github-actions") | .check_suite.id' <<<"$runs" | sort -u)"
  for suite in $suites; do
    workflow_runs="$(gh api "repos/$repo/actions/runs?check_suite_id=$suite&per_page=100")" ||
      fail "could not read the workflow run of check suite $suite"
    if jq -e --arg path "$workflow_path" --arg repo "$repo" --arg sha "$sha" \
      'any(.workflow_runs[]; (.path | sub("@.*$"; "")) == $path
        and .repository.full_name == $repo and .head_sha == $sha)' <<<"$workflow_runs" >/dev/null; then
      ours="$(jq -c --argjson suite "$suite" --argjson ours "$ours" \
        '$ours + [.[] | select(.app.slug == "github-actions" and .check_suite.id == $suite)]' <<<"$runs")"
    fi
  done
  ci_url=""
  if [ "$(jq length <<<"$ours")" = 0 ]; then
    if [ "$(jq length <<<"$runs")" = 0 ]; then ci_state=missing; else ci_state=wrong-source; fi
    return
  fi
  local latest
  latest="$(jq -c 'max_by(.id)' <<<"$ours")"
  ci_url="$(jq -r '.html_url // .details_url // ""' <<<"$latest")"
  ci_state="$(jq -r 'if .status != "completed" then "pending"
    elif .conclusion == "success" then "success"
    elif .conclusion == "cancelled" then "cancelled"
    elif .conclusion == "skipped" or .conclusion == "neutral" then "skipped"
    else "failure" end' <<<"$latest")"
}

# Refuses unless read_ci_state found a passing fwai CI. <what> names the commit in the message.
require_ci() {
  local what="$1"
  case "$ci_state" in
    success) ;;
    missing) refuse 20 "no $ci_name check on $what" ;;
    wrong-source) refuse 21 "a check named $ci_name is on $what, but not from GitHub Actions $workflow_path" ;;
    pending) refuse 22 "$ci_name is still queued or running on $what ($ci_url); wait for it, do not poll" ;;
    failure) refuse 23 "$ci_name failed on $what ($ci_url)" ;;
    cancelled) refuse 24 "$ci_name was cancelled on $what ($ci_url); re-run it" ;;
    skipped) refuse 25 "$ci_name was skipped on $what ($ci_url)" ;;
    *) fail "unknown fwai CI state: $ci_state" ;;
  esac
}

check_merged() {
  local sha="$1" pulls pr
  pulls="$(gh api "repos/$repo/commits/$sha/pulls?per_page=100")" || fail "could not read the pull requests of $sha"
  pr="$(jq -c --arg sha "$sha" '[.[] | select(.merged_at != null and .base.ref == "main")]
    | (map(select(.merge_commit_sha == $sha)) + .) | first // empty' <<<"$pulls")"
  [ -n "$pr" ] || refuse 40 "commit $sha reached main without a merged pull request"
  local number head
  number="$(jq -r .number <<<"$pr")"
  head="$(jq -r .head.sha <<<"$pr")"
  read_ci_state "$head"
  require_ci "the head $head of #$number, which merged as $sha"
  echo "fwai-merge-pr: #$number merged as $sha after $ci_name passed on its head $head ($ci_url)"
}

[ $# -ge 1 ] || usage
if [ "$1" = --check-merged ]; then
  [ $# -eq 2 ] && [[ "$2" =~ ^[0-9a-f]{7,40}$ ]] || usage
  check_merged "$2"
  exit 0
fi

pr="$1"
shift
[[ "$pr" =~ ^[0-9]+$ ]] || usage
emergency=""
if [ $# -gt 0 ]; then
  [ "$1" = --emergency ] && [ $# -eq 2 ] || usage
  emergency="$2"
  [ -n "${emergency//[[:space:]]/}" ] || refuse 2 "--emergency needs the maintainer's reason"
fi

view="$(gh pr view "$pr" -R "$repo" \
  --json number,title,url,state,isDraft,baseRefName,headRefOid,labels,mergeable,statusCheckRollup)" ||
  fail "could not read pull request #$pr"
field() { jq -r "$1" <<<"$view"; }
has_label() { jq -e --arg name "$1" 'any(.labels[]; .name == $name)' <<<"$view" >/dev/null; }

head="$(field .headRefOid)"
title="$(field .title)"
url="$(field .url)"

base="$(field .baseRefName)"
[ "$base" = main ] || refuse 10 "#$pr targets $base, not main; this script only merges into main"
[ "$(field .state)" = OPEN ] || refuse 11 "#$pr is $(field .state | tr '[:upper:]' '[:lower:]'), not open"
[ "$(field .isDraft)" = false ] || refuse 12 "#$pr is a draft"
! has_label needs-human || refuse 13 "#$pr has needs-human; a maintainer must act first"
if [ -z "$emergency" ] && ! has_label agent:approved; then
  refuse 14 "#$pr has no agent:approved; only a maintainer's --emergency skips the review"
fi
[ "$(field .mergeable)" != CONFLICTING ] || refuse 15 "#$pr conflicts with main; merge origin/main into it"

read_ci_state "$head"
require_ci "the head $head of #$pr"

# Every other check on the head, the latest run of each name.
others="$(jq -c '[.statusCheckRollup[]
  | if .__typename == "StatusContext" then
      {name: .context, at: (.startedAt // .createdAt // ""),
       state: (if .state == "SUCCESS" then "success" elif .state == "PENDING" or .state == "EXPECTED" then "pending" else "failure" end)}
    else
      {name: ((.workflowName // "") + " / " + .name), at: (.startedAt // ""),
       state: (if .status != "COMPLETED" then "pending"
         elif (.conclusion | IN("SUCCESS", "SKIPPED", "NEUTRAL")) then "success" else "failure" end)}
    end]
  | group_by(.name) | map(max_by(.at))' <<<"$view")"
failed="$(jq -r '[.[] | select(.state == "failure") | .name] | join(", ")' <<<"$others")"
[ -z "$failed" ] || refuse 26 "checks failed on the head $head of #$pr: $failed"
pending="$(jq -r '[.[] | select(.state == "pending") | .name] | join(", ")' <<<"$others")"
[ -z "$pending" ] || refuse 27 "checks still running on the head $head of #$pr: $pending; wait for them, do not poll"

[ "$(field .mergeable)" = MERGEABLE ] ||
  refuse 16 "GitHub has not computed whether #$pr merges cleanly yet; reading it started that, run this once more"

method=--squash
! has_label upstream-sync || method=--merge

echo "fwai-merge-pr: merging #$pr ($title) at $head, $ci_name passed ($ci_url)"
gh pr merge "$pr" -R "$repo" "$method" --delete-branch --match-head-commit "$head" ||
  refuse 30 "gh pr merge failed for #$pr at $head; read #$pr and run this again"

echo "fwai-merge-pr: merged #$pr"

# The emergency's trail, once it merged: the label, a review issue, and the reason on the PR. Each
# step runs even when one before it failed, and exit 31 names what is missing.
if [ -n "$emergency" ]; then
  missing=()
  gh label create emergency -R "$repo" --color B60205 \
    --description "Merged without agent review; a follow-up issue reviews it" >/dev/null 2>&1 || true
  gh pr edit "$pr" -R "$repo" --add-label emergency >/dev/null || missing+=("the emergency label")
  issue="$(gh issue create -R "$repo" --label emergency \
    --title "Review the emergency merge of #$pr: $title" \
    --body "$(printf '%s\n\n%s\n\n%s\n' \
      "#$pr ($url) merged at \`$head\` without the agent review. $ci_name passed ($ci_url)." \
      "Reason given: $emergency" \
      "Review the merged change as the reviewer would and file fixes for what it finds.")")" ||
    { issue=""; missing+=("the follow-up review issue"); }
  gh pr comment "$pr" -R "$repo" --body "$(printf '%s\n\n%s\n\n%s\n' \
    "**Emergency merge** without the agent review, at the maintainer's request. $ci_name passed on \`$head\` ($ci_url)." \
    "Reason: $emergency" \
    "Follow-up review: ${issue:-not filed}")" >/dev/null || missing+=("the comment with the reason")
  [ -z "$issue" ] || echo "fwai-merge-pr: follow-up review issue: $issue"
  if [ "${#missing[@]}" -gt 0 ]; then
    refuse 31 "#$pr merged, but $(IFS=,; echo "${missing[*]}" | sed 's/,/, /g') failed; add it by hand"
  fi
fi
