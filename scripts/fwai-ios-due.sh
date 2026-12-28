#!/usr/bin/env bash
# Does a release need a new iOS build? It does when <rev> (default origin/prod)
# changes what the iOS app is built from since the commit of the last iOS
# upload, tagged ios/<build number> (ios-cn/ with --cn) by
# `scripts/fwai-build-ios.sh --tag`, and, when that tag records the build's
# runtime, the runtime (expo-updates fingerprint) changed too: with the same
# runtime, prod's OTA update carries the change to installed apps.
# Comparing runtimes needs this checkout at <rev>, clean, with its
# dependencies installed (scripts/setup-worktree.ts).
# --platform android asks the same of the Android APK, tagged android/<versionCode>
# by `scripts/fwai-build-android.sh --tag`.
# Builds made in dobig/fwai-releases' GitHub runners tag that repository's commit
# instead, and name the commit here it was published from ("Source:
# dobig/fwai_code@<sha>"); the newest tag of either repository counts.
# Prints one line saying why; exits 0 when due, 1 when not, 2 on error.
#
#   scripts/fwai-ios-due.sh [--cn | --platform android] [<rev>]
set -Eeuo pipefail
trap 'exit 2' ERR

fail() {
  echo "error: $*" >&2
  exit 2
}
usage() { fail "usage: scripts/fwai-ios-due.sh [--cn | --platform android] [<rev>]"; }

cn=0
platform=ios
rev=""
while [ $# -gt 0 ]; do
  case "$1" in
    --cn) cn=1 ;;
    --platform)
      [ $# -ge 2 ] || usage
      platform="$2"; shift ;;
    -*) usage ;;
    *) [ -z "$rev" ] || usage; rev="$1" ;;
  esac
  shift
done
rev="${rev:-origin/prod}"
case "$platform" in
  ios) prefix="ios" label="iOS" build_script=scripts/fwai-build-ios.sh ;;
  android) prefix="android" label="Android" build_script=scripts/fwai-build-android.sh ;;
  *) usage ;;
esac
if [ "$cn" = 1 ]; then
  [ "$platform" = ios ] || usage
  prefix="ios-cn"
fi

cd "$(git rev-parse --show-toplevel)"
# --force: a tag rewritten on origin (a plain tag made annotated) replaces the local copy.
git fetch --quiet --force origin --tags
target="$(git rev-parse --verify --quiet "$rev^{commit}")" || fail "unknown revision $rev"

# Only the tags and the commits they name, without trees: the published history shares
# no commit with this one, so a plain fetch would download the whole tree.
releases_repo="${FWAI_RELEASE_REPO:-dobig/fwai-releases}"
releases_url="${FWAI_RELEASES_GIT_URL:-https://github.com/$releases_repo.git}"
releases="$(mktemp -d "${TMPDIR:-/tmp}/fwai-ios-due.XXXXXX")"
trap 'rm -rf "$releases"' EXIT
git init --quiet --bare "$releases"
git -C "$releases" remote add origin "$releases_url"
git -C "$releases" config remote.origin.promisor true
git -C "$releases" config remote.origin.partialclonefilter tree:0
export GIT_TERMINAL_PROMPT=0
listed="$(git -C "$releases" ls-remote --tags origin "refs/tags/$prefix/*")" ||
  fail "could not read the tags of $releases_url"
# A refspec that matches no tag fails the fetch.
if [ -n "$listed" ]; then
  git -C "$releases" fetch --quiet --no-tags --depth=1 --filter=tree:0 origin \
    "+refs/tags/$prefix/*:refs/tags/$prefix/*" || fail "could not fetch the $prefix/* tags of $releases_url"
fi

ours="$(git tag -l "$prefix/*" --sort=-v:refname | head -n 1)"
published="$(git -C "$releases" tag -l "$prefix/*" --sort=-v:refname | head -n 1)"
if [ -z "$ours$published" ]; then
  echo "due: no $prefix/* tag marks a previous $label build"
  exit 0
fi
# An annotation's first line records the runtime; a published build's also names its source.
if [ -n "$published" ] && [ "$(printf '%s\n' "$ours" "$published" | sort -V -r | head -n 1)" != "$ours" ]; then
  last="$published in $releases_repo"
  annotation=""
  if [ "$(git -C "$releases" cat-file -t "refs/tags/$published")" = tag ]; then
    annotation="$(git -C "$releases" for-each-ref --format='%(contents)' "refs/tags/$published")"
  fi
  base="$(printf '%s\n' "$annotation" | sed -n 's/^Source: [^@ ]*@\([0-9a-f]\{40\}\)$/\1/p' | head -n 1)"
  if [ -z "$base" ]; then
    echo "due: $last names no commit here it was built from"
    exit 0
  fi
  git cat-file -e "$base^{commit}" 2>/dev/null || git fetch --quiet origin "$base" 2>/dev/null ||
    fail "$last was built from $base, which is not in origin"
else
  last="$ours"
  base="refs/tags/$ours"
  annotation=""
  if [ "$(git cat-file -t "refs/tags/$ours")" = tag ]; then
    annotation="$(git for-each-ref --format='%(contents)' "refs/tags/$ours")"
  fi
fi
# Everything the app's native part and runtime may depend on, so that a change
# elsewhere is safely not due. Unchanged paths only skip resolving the runtime: list
# too much rather than too little. The mobile app, every workspace package it may
# pull in, its patches, the prod endpoints baked into it, and the build itself;
# what app.config.ts and fingerprint.config.js read from outside apps/mobile (the
# Apple Speech engine, behind a symlink git diff does not follow; the app icons;
# scripts/lib; the release version); and the root pnpm files autolinking follows.
paths=(apps/mobile packages patches deploy/stages/prod.env "$build_script"
  native/apple-speech assets scripts/lib apps/desktop/package.json
  package.json pnpm-workspace.yaml pnpm-lock.yaml .pnpmfile.cjs)
if git diff --quiet "$base" "$target" -- "${paths[@]}"; then
  echo "not due: nothing the $label app is built from changed since $last"
  exit 1
fi
changes="$(git rev-list --count "$base..$target" -- "${paths[@]}") commit(s) change the $label app since $last"

recorded="$(printf '%s\n' "$annotation" | sed -n '1s/^runtime \([0-9A-Za-z.-]\{1,64\}\)$/\1/p')"
if [ -z "$recorded" ]; then
  echo "due: $changes, and $last records no runtime to compare"
  exit 0
fi

[ "$(git rev-parse HEAD)" = "$target" ] ||
  fail "this checkout is at $(git rev-parse --short HEAD), not $rev; run it in a worktree at $rev"
[ -z "$(git status --porcelain -- "${paths[@]}")" ] ||
  fail "uncommitted changes to what the $label app is built from; the runtime would not be $rev's"
[ -x apps/mobile/node_modules/.bin/expo-updates ] ||
  fail "no apps/mobile/node_modules/.bin/expo-updates; install dependencies first (scripts/setup-worktree.ts)"

# The same variables as the build script and fwai-mobile-update.sh publish --stage prod.
if [ "$cn" = 1 ]; then
  export T3CODE_FWAI_IOS_TEAM_ID=J5684F7M8G T3CODE_FWAI_IOS_BUNDLE_ID=com.fwaii.code-cn
fi
resolved="$(cd apps/mobile && APP_VARIANT=production EXPO_NO_GIT_STATUS=1 bash -c \
  '. ../../scripts/lib/fwai-stage.sh && fwai_load_stage prod && exec node_modules/.bin/expo-updates runtimeversion:resolve --platform "$1"' bash "$platform")" ||
  fail "expo-updates could not resolve the runtime"
current="$(printf '%s' "$resolved" | node -e '
  const { runtimeVersion } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (typeof runtimeVersion !== "string" || runtimeVersion === "") process.exit(1);
  process.stdout.write(runtimeVersion);
')" || fail "no runtimeVersion in expo-updates output: $resolved"

if [ "$current" = "$recorded" ]; then
  echo "not due: $changes, but runtime $current is the one $last records; the changes reach users through prod's OTA update"
  exit 1
fi
echo "due: $changes, and runtime $current differs from $last's $recorded"
