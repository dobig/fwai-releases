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
last="$(git tag -l "$prefix/*" --sort=-v:refname | head -n 1)"
if [ -z "$last" ]; then
  echo "due: no $prefix/* tag marks a previous $label build"
  exit 0
fi
# The mobile app, every workspace package it may pull in, its patches, the prod
# endpoints baked into it, and the build itself.
paths=(apps/mobile packages patches deploy/stages/prod.env "$build_script")
if git diff --quiet "$last" "$target" -- "${paths[@]}"; then
  echo "not due: nothing the $label app is built from changed since $last"
  exit 1
fi
changes="$(git rev-list --count "$last..$target" -- "${paths[@]}") commit(s) change the $label app since $last"

recorded=""
if [ "$(git cat-file -t "refs/tags/$last")" = tag ]; then
  recorded="$(git for-each-ref --format='%(contents)' "refs/tags/$last" |
    sed -n '1s/^runtime \([0-9A-Za-z.-]\{1,64\}\)$/\1/p')"
fi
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
