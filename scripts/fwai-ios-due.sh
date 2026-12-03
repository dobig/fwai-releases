#!/usr/bin/env bash
# Does a release need a new iOS build? It does when <rev> (default origin/prod)
# changes what the iOS app is built from since the commit of the last iOS
# upload, tagged ios/<build number> by `scripts/fwai-build-ios.sh --tag`.
# Prints one line saying why; exits 0 when due, 1 when not.
#
#   scripts/fwai-ios-due.sh [<rev>]
set -euo pipefail

rev="${1:-origin/prod}"
git fetch --quiet origin --tags
last="$(git tag -l 'ios/*' --sort=-v:refname | head -n 1)"
if [ -z "$last" ]; then
  echo "due: no ios/* tag marks a previous iOS build"
  exit 0
fi
# The mobile app, every workspace package it may pull in, its patches, the prod
# endpoints baked into it, and the build itself.
paths=(apps/mobile packages patches deploy/stages/prod.env scripts/fwai-build-ios.sh)
if git diff --quiet "$last" "$rev" -- "${paths[@]}"; then
  echo "not due: nothing the iOS app is built from changed since $last"
  exit 1
fi
echo "due: $(git rev-list --count "$last..$rev" -- "${paths[@]}") commit(s) change the iOS app since $last"
