#!/usr/bin/env bash
# Build the production Android APK (com.fwaii.code against prod, arm64-v8a only),
# signed with fwai's release key.
#
#   scripts/fwai-build-android.sh [--tag]
#
# The APK lands in apps/mobile/build/android-release/fwai-<version>-arm64.apk
# (FWAI_ANDROID_OUT overrides the directory). Its versionCode is the build time,
# yyMMddHH in UTC, unless FWAI_ANDROID_VERSION_CODE is set: Android installs an
# update only over a lower code.
# Signing reads $FWAI_SIGNING_DIR/android/keystore.env (default ~/.fwai-signing):
# FWAI_ANDROID_KEYSTORE, FWAI_ANDROID_KEYSTORE_PASSWORD, FWAI_ANDROID_KEY_ALIAS and
# FWAI_ANDROID_KEY_PASSWORD. Every update must be signed with that same key;
# FWAI_ANDROID_CERT_SHA256 (its certificate's digest) makes the build refuse any other.
# --tag: after the build, check that prod's OTA channel has an update for the APK's
# runtime (scripts/lib/fwai-ota-runtime.sh; an APK without one would take no OTA
# update), upload it to the existing release v<version> in dobig/fwai-releases, tag
# the built commit android/<versionCode> recording that runtime (expo-updates
# fingerprint) and push the tag;
# `scripts/fwai-ios-due.sh --platform android` compares against the newest one.
# In dobig/fwai-releases (its Android workflow) the tag goes to that repository and
# also names the dobig/fwai_code commit it was published from.
# Needs a clean checkout.
set -euo pipefail

tag=0
while [ $# -gt 0 ]; do
  case "$1" in
    --tag) tag=1 ;;
    *) echo "usage: scripts/fwai-build-android.sh [--tag]" >&2; exit 2 ;;
  esac
  shift
done

keystore_env="${FWAI_SIGNING_DIR:-$HOME/.fwai-signing}/android/keystore.env"
[ -f "$keystore_env" ] || { echo "no release keystore settings at $keystore_env" >&2; exit 1; }
while IFS= read -r line; do
  case "$line" in
    FWAI_ANDROID_KEYSTORE=* | FWAI_ANDROID_KEYSTORE_PASSWORD=* | FWAI_ANDROID_KEY_ALIAS=* | FWAI_ANDROID_KEY_PASSWORD=*)
      export "${line%%=*}=${line#*=}" ;;
  esac
done <"$keystore_env"
: "${FWAI_ANDROID_KEYSTORE:?set FWAI_ANDROID_KEYSTORE in $keystore_env}"
: "${FWAI_ANDROID_KEYSTORE_PASSWORD:?set FWAI_ANDROID_KEYSTORE_PASSWORD in $keystore_env}"
: "${FWAI_ANDROID_KEY_ALIAS:?set FWAI_ANDROID_KEY_ALIAS in $keystore_env}"
: "${FWAI_ANDROID_KEY_PASSWORD:?set FWAI_ANDROID_KEY_PASSWORD in $keystore_env}"
[ -f "$FWAI_ANDROID_KEYSTORE" ] || { echo "no keystore at $FWAI_ANDROID_KEYSTORE" >&2; exit 1; }
# Gradle reads ORG_GRADLE_PROJECT_* as project properties, which
# scripts/lib/fwai-android-release.init.gradle wires into the release signingConfig;
# the passwords stay out of the command line.
export ORG_GRADLE_PROJECT_fwaiAndroidKeystore="$FWAI_ANDROID_KEYSTORE"
export ORG_GRADLE_PROJECT_fwaiAndroidKeystorePassword="$FWAI_ANDROID_KEYSTORE_PASSWORD"
export ORG_GRADLE_PROJECT_fwaiAndroidKeyAlias="$FWAI_ANDROID_KEY_ALIAS"
export ORG_GRADLE_PROJECT_fwaiAndroidKeyPassword="$FWAI_ANDROID_KEY_PASSWORD"

if [ -z "${JAVA_HOME:-}" ]; then
  JAVA_HOME="$(brew --prefix openjdk@17)/libexec/openjdk.jdk/Contents/Home"
  export JAVA_HOME
fi
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
[ -d "$ANDROID_HOME" ] || { echo "no Android SDK at $ANDROID_HOME" >&2; exit 1; }

root="$(git rev-parse --show-toplevel)"
cd "$root"
commit="$(git rev-parse HEAD)"
if [ "$tag" = 1 ] && [ -n "$(git status --porcelain)" ]; then
  echo "--tag needs a clean checkout" >&2; exit 1
fi
. scripts/lib/fwai-stage.sh
fwai_load_stage prod
export APP_VARIANT=production EXPO_NO_GIT_STATUS=1

version="$(cd apps/mobile && node -e '
  import("./fwaiAppVersion.ts").then((m) => process.stdout.write(m.fwaiAppVersion(process.env)));
')"
release_repo=dobig/fwai-releases
if [ "$tag" = 1 ] && ! gh release view "v$version" -R "$release_repo" >/dev/null 2>&1; then
  echo "no release v$version in $release_repo; release the desktop app first" >&2; exit 1
fi
version_code="${FWAI_ANDROID_VERSION_CODE:-$(date -u +%y%m%d%H)}"
export ORG_GRADLE_PROJECT_fwaiAndroidVersionCode="$version_code"
out="${FWAI_ANDROID_OUT:-$root/apps/mobile/build/android-release}"
apk="$out/fwai-$version-arm64.apk"
rm -rf "$out"
mkdir -p "$out"

echo "==> Android production build $version ($version_code), stage prod (gateway $T3CODE_FWAI_GATEWAY_URL, relay $T3CODE_RELAY_URL)"
cd apps/mobile
pnpm exec expo prebuild --clean --platform android
# The release JS bundle runs Metro with --reset-cache, which wipes $TMPDIR/metro-cache
# under expo-widgets' bundles if they run in parallel: build those first, and keep
# the cache away from other checkouts' Metro.
TMPDIR="$(mktemp -d)"
export TMPDIR
trap 'rm -rf "$TMPDIR"' EXIT
# Android-only build settings live here and in the init script, never in app.config.ts,
# apps/mobile/plugins or a pnpm patch: those all enter the iOS runtime fingerprint.
# ML Kit's genai-speech-recognition ships Kotlin 2.4 metadata; RN 0.88 defaults to 2.2.
gradle_args=(--init-script "$root/scripts/lib/fwai-android-release.init.gradle"
  -Pandroid.kotlinVersion=2.4.0)
(cd android && ./gradlew "${gradle_args[@]}" :expo-widgets:generateExpoWidgetsResources &&
  ./gradlew "${gradle_args[@]}" :app:assembleRelease -x lintVitalAnalyzeRelease -x lintVitalRelease \
    -PreactNativeArchitectures=arm64-v8a)
cp android/app/build/outputs/apk/release/app-release.apk "$apk"
echo "==> built $apk"
if [ -n "${FWAI_ANDROID_CERT_SHA256:-}" ]; then
  apksigner="$(printf '%s\n' "$ANDROID_HOME"/build-tools/*/apksigner | sort -V | tail -n 1)"
  certs="$(PATH="$JAVA_HOME/bin:$PATH" "$apksigner" verify --print-certs "$apk")"
  grep -qix ".*certificate SHA-256 digest: $FWAI_ANDROID_CERT_SHA256" <<<"$certs" ||
    { echo "$apk is not signed with the certificate FWAI_ANDROID_CERT_SHA256 names; installed apps would refuse it" >&2; exit 1; }
fi

if [ "$tag" = 1 ]; then
  # expo-updates embeds the build's runtime (its fingerprint) in the APK.
  runtime_file="$out/fingerprint"
  unzip -p "$apk" assets/fingerprint >"$runtime_file" || true
  runtime="$(tr -d '[:space:]' <"$runtime_file")"
  [ -n "$runtime" ] || { echo "error: $apk records no runtime; not uploading it" >&2; exit 1; }
  echo "==> runtime $runtime"
  . "$root/scripts/lib/fwai-ota-runtime.sh"
  fwai_ota_runtime_check prod android "$runtime" ||
    { echo "error: stopping before the upload: installed copies of this APK would take no OTA update. For a native change, publish its first update with --new-runtime (docs/fwai/release.md, \"Runtime check\"), then build again" >&2; exit 1; }
  gh release upload "v$version" "$apk" -R "$release_repo" --clobber
  echo "==> uploaded $(basename "$apk") to $release_repo v$version"
  cd "$root"
  . scripts/lib/fwai-ios-tag.sh
  source_commit="$(fwai_release_source "$commit")"
  fwai_ios_tag "android/$version_code" "$commit" "$runtime_file" Android "$source_commit"
  git push --quiet origin "refs/tags/android/$version_code"
  echo "==> tagged ${commit:0:10} as android/$version_code"
fi
