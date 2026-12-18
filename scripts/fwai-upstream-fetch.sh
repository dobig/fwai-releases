#!/usr/bin/env bash
# Fetch upstream t3code `main` into `upstream/main` by URL. fwai checkouts keep
# no `upstream` remote: forge tools that pick a repo from the remotes would
# otherwise target pingdotgg/t3code instead of dobig/fwai_code.
#
#   scripts/fwai-upstream-fetch.sh
set -euo pipefail

git fetch --quiet --no-tags https://github.com/pingdotgg/t3code.git +main:refs/remotes/upstream/main
