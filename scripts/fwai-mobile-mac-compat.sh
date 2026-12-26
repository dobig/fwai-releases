#!/usr/bin/env bash
# Makes a clean install compute the same expo-updates runtimes as the build Mac, before a mobile
# update is published from the Linux runners, or an iOS app is built in dobig/fwai-releases' runners
# (docs/fwai/release.md, "Runtime check").
#
# Every iOS and Android binary shipped so far was built on the Mac, whose pnpm store carries the
# keyboardDidShow hunk of patches/react-native-keyboard-controller@1.23.0.patch twice in three
# files; a clean install applies it once. Those files are part of the fingerprint, so a clean
# install resolves runtimes no installed app has, and the hunk cannot be changed in the patch
# without changing every runtime. This rewrites the three files of a clean install to the Mac's
# bytes, each checked by SHA-256 before and after; any other content fails. Remove it once the
# installed binaries come from clean installs.
#
#   scripts/fwai-mobile-mac-compat.sh
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
pkg="$root/node_modules/.pnpm/react-native-keyboard-controller@1.23.0_patch_hash=2ed70ef8fcad54320fc4028dc81b1a4f9df8_5b9ccb38da37e6fccdfec2da7aecde13/node_modules/react-native-keyboard-controller"
if [ ! -d "$pkg" ]; then
  echo "::warning::react-native-keyboard-controller is no longer this install (patch or version changed); scripts/fwai-mobile-mac-compat.sh has nothing to match and can go"
  exit 0
fi

# file, clean sha256, Mac sha256
files="
lib/commonjs/module.js ec9fc1e2111cde28b453acb1745e6a3b2cf4097c02b39dace2bf151360f21556 427840b0769b98cc4a2cc6f3cad7c71596fab4d0ed26440ad564a13e573569f8
lib/module/module.js d56e8763f9619b8a0cb60480cd58a0f4756aabc3e96a8e107ff58367739c3303 5fb72fb0513c20dadd0d9a19ee5e94c84e1361aca1db2205d734f5544d9c63af
src/module.ts d7234c1042029ae74cfa6cae1422ae093b218b8f2d5c2c11ed3dbbd52b5184f5 42f976b45bc965b04fdaf7539954fa22c035c5c49bba2f74b7518730d86bdce9
"
sha() { sha256sum "$pkg/$1" | cut -d' ' -f1; }

# The clean files' diff to the Mac's: the hunk once more. Not "$(cat <<...)": macOS's bash 3.2
# drops quotes and parentheses from a heredoc inside a quoted command substitution.
IFS= read -r -d '' hunks <<'PATCH' || true
--- a/lib/commonjs/module.js
+++ b/lib/commonjs/module.js
@@ -28,6 +28,12 @@
   isClosed = false;
   lastState = e;
 });
+// Android re-syncs an IME inset that changes without an animation with keyboardDidShow
+// alone. Drop with kirillzyusko/react-native-keyboard-controller#1698.
+_bindings.KeyboardEvents.addListener("keyboardDidShow", e => {
+  isClosed = false;
+  lastState = e;
+});
 const dismiss = async options => {
   const keepFocus = (options === null || options === void 0 ? void 0 : options.keepFocus) ?? false;
   const animated = (options === null || options === void 0 ? void 0 : options.animated) ?? true;
--- a/lib/module/module.js
+++ b/lib/module/module.js
@@ -22,6 +22,12 @@
   isClosed = false;
   lastState = e;
 });
+// Android re-syncs an IME inset that changes without an animation with keyboardDidShow
+// alone. Drop with kirillzyusko/react-native-keyboard-controller#1698.
+KeyboardEvents.addListener("keyboardDidShow", e => {
+  isClosed = false;
+  lastState = e;
+});
 const dismiss = async options => {
   const keepFocus = (options === null || options === void 0 ? void 0 : options.keepFocus) ?? false;
   const animated = (options === null || options === void 0 ? void 0 : options.animated) ?? true;
--- a/src/module.ts
+++ b/src/module.ts
@@ -33,6 +33,13 @@
   lastState = e;
 });
 
+// Android re-syncs an IME inset that changes without an animation with keyboardDidShow
+// alone. Drop with kirillzyusko/react-native-keyboard-controller#1698.
+KeyboardEvents.addListener("keyboardDidShow", (e) => {
+  isClosed = false;
+  lastState = e;
+});
+
 const dismiss = async (options?: Partial<DismissOptions>): Promise<void> => {
   const keepFocus = options?.keepFocus ?? false;
   const animated = options?.animated ?? true;
PATCH

todo=0
while read -r file clean mac; do
  [ -n "$file" ] || continue
  case "$(sha "$file")" in
    "$mac") ;;
    "$clean") todo=1 ;;
    *) echo "!! $file of react-native-keyboard-controller is neither the clean nor the Mac content" >&2; exit 1 ;;
  esac
done <<<"$files"
if [ "$todo" = 0 ]; then
  echo "react-native-keyboard-controller already matches the Mac"
  exit 0
fi

while read -r file clean mac; do
  [ -n "$file" ] && [ "$(sha "$file")" = "$clean" ] || continue
  # A copy first: node_modules hard-links the pnpm store, which stays clean.
  cp -p "$pkg/$file" "$pkg/$file.fwai-tmp"
  mv -f "$pkg/$file.fwai-tmp" "$pkg/$file"
  printf '%s\n' "$hunks" | awk -v f="a/$file" '/^--- /{keep = ($2 == f)} keep' |
    patch -p1 --no-backup-if-mismatch --fuzz=0 -s -d "$pkg"
  [ "$(sha "$file")" = "$mac" ] || { echo "!! $file did not come out as the Mac's" >&2; exit 1; }
done <<<"$files"
echo "react-native-keyboard-controller now matches the Mac"
