#!/usr/bin/env bash
# Builds Mutagen for the desktop app being packaged (cloud file sync, dobig/fwai_code#376) with
# native/mutagen/build.sh, the same pinned source as the cloud image's mutagen-agent, and prints
# the directory that becomes Resources/mutagen. fwai-build-desktop.sh and fwai-releases'
# release-target.yml run it for every stage. Arguments are build-desktop-artifact's; it reads
# --platform and --arch.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
builder="$root/native/mutagen/build.sh"

platform="${T3CODE_DESKTOP_PLATFORM:-}"
arch="${T3CODE_DESKTOP_ARCH:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --platform) platform="${2:-}"; shift 2 || shift ;;
    --platform=*) platform="${1#*=}"; shift ;;
    --arch) arch="${2:-}"; shift 2 || shift ;;
    --arch=*) arch="${1#*=}"; shift ;;
    *) shift ;;
  esac
done
if [ -z "$platform" ]; then
  case "$(uname -s)" in Darwin) platform=mac ;; Linux) platform=linux ;; *) platform=win ;; esac
fi
if [ -z "$arch" ]; then
  case "$(uname -m)" in arm64 | aarch64) arch=arm64 ;; *) arch=x64 ;; esac
fi
case "$platform" in mac) os=darwin ;; linux) os=linux ;; win) os=win32 ;; *) echo "unknown platform $platform" >&2; exit 2 ;; esac

out="$(mktemp -d "${TMPDIR:-/tmp}/fwai-mutagen.XXXXXX")"
if [ "$arch" = universal ]; then
  [ "$os" = darwin ] || { echo "universal is macOS only" >&2; exit 2; }
  "$builder" --out "$out/build" darwin-arm64 darwin-x64 >&2
  mkdir -p "$out/mutagen"
  for bin in mutagen mutagen-agent; do
    lipo -create "$out/build/darwin-arm64/$bin" "$out/build/darwin-x64/$bin" -output "$out/mutagen/$bin"
  done
  cp "$out/build/darwin-arm64/LICENSE" "$out/build/darwin-arm64/THIRD_PARTY_NOTICES.txt" "$out/mutagen/"
else
  "$builder" --out "$out/build" "$os-$arch" >&2
  mv "$out/build/$os-$arch" "$out/mutagen"
fi
rm -rf "$out/build"
echo "$out/mutagen"
