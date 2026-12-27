#!/usr/bin/env bash
# Builds what an older installed app runs once it takes this commit's hot update: the native
# inputs of a released build with the JavaScript of HEAD, as a prod (production) app. It stops when
# that build's runtime is not the released one's, since the store build would not take the update.
# The build is the oldest released one at or above its line's minVersion
# (scripts/lib/fwai-mobile-support.json), or --version's; its source commit comes from its tag here
# or, for builds made in dobig/fwai-releases' runners, the tag's "Source:". iOS builds a Release app
# for the iOS Simulator (signed to run locally), Android a release APK signed with the debug key. Nothing is signed for
# distribution, uploaded or published. See docs/fwai/release.md, "Supported builds".
#
# It takes the old build's apps/mobile/package.json and lockfile, and stops when they resolve other
# JavaScript libraries for apps/mobile than HEAD's, since the hot update bundles HEAD's.
# --head-packages keeps HEAD's package.json, lockfile and patches instead: the runtime check then
# shows whether the native code is still the old build's.
# --no-gateway builds the same native code without a fwai gateway, relay or sign-in, to pair with a
# local dev server; its runtime then differs from the store build's only by that config.
#
# The checkout goes beside this one (<repo>-compat-<app>-<platform>-<version>, reused when it is
# there); the script ends with the command that removes it.
#
#   scripts/fwai-mobile-compat-build.sh [--app main|cn] [--platform ios|android] [--version X.Y.Z]
#     [--runtime-only] [--no-gateway] [--head-packages]
set -euo pipefail

app=main
platform=ios
version=""
runtime_only=0
no_gateway=0
head_packages=0
usage() {
  echo "usage: scripts/fwai-mobile-compat-build.sh [--app main|cn] [--platform ios|android] [--version X.Y.Z] [--runtime-only] [--no-gateway] [--head-packages]" >&2
  exit 2
}
while [ $# -gt 0 ]; do
  case "$1" in
    --app) [ $# -ge 2 ] || usage; app="$2"; shift ;;
    --platform) [ $# -ge 2 ] || usage; platform="$2"; shift ;;
    --version) [ $# -ge 2 ] || usage; version="$2"; shift ;;
    --runtime-only) runtime_only=1 ;;
    --no-gateway) no_gateway=1 ;;
    --head-packages) head_packages=1 ;;
    *) usage ;;
  esac
  shift
done
case "$app/$platform" in
  main/ios | cn/ios | main/android) ;;
  *) echo "error: no $app app for $platform" >&2; exit 2 ;;
esac

root="$(git rev-parse --show-toplevel)"
cd "$root"
support="scripts/lib/fwai-mobile-support.json"
# The build: "<version> <runtime> <tag>" of the line's recorded builds.
read -r version runtime tag < <(node -e '
  const [file, line, wanted] = process.argv.slice(1);
  const { minVersion, builds } = JSON.parse(require("node:fs").readFileSync(file, "utf8")).lines[line];
  const key = (v) => v.split(".").map(Number).reduce((sum, part) => sum * 1000 + part, 0);
  const build = builds
    .filter((each) => (wanted ? each.version === wanted : key(each.version) >= key(minVersion)))
    .sort((a, b) => key(a.version) - key(b.version))[0];
  if (!build) { console.error(`no ${line} build ${wanted || "at or above " + minVersion} in ${file}`); process.exit(1); }
  console.log(build.version, build.runtime, build.tag);
' "$support" "$app/$platform" "$version")

# Only this tag, into a ref of its own: local tags stay as they are.
ref="refs/fwai-compat/tags/$tag"
if git fetch --quiet origin "+refs/tags/$tag:$ref" 2>/dev/null &&
  base="$(git rev-parse --verify --quiet "$ref^{commit}")"; then
  git update-ref -d "$ref"
else
  repo="${FWAI_RELEASE_REPO:-dobig/fwai-releases}"
  sha="$(gh api "repos/$repo/git/refs/tags/$tag" --jq .object.sha)"
  base="$(gh api "repos/$repo/git/tags/$sha" --jq .message | sed -n 's/^Source: [^@ ]*@\([0-9a-f]\{40\}\)$/\1/p' | head -n 1)"
  [ -n "$base" ] || { echo "error: $tag names no source commit" >&2; exit 1; }
  git cat-file -e "$base^{commit}" 2>/dev/null || git fetch --quiet origin "$base"
fi
echo "$app/$platform $version (runtime $runtime, $tag): native inputs of ${base:0:12}, JavaScript of $(git rev-parse --short HEAD)"

dir="$(dirname "$root")/$(basename "$root")-compat-$app-$platform-$version"
if [ -d "$dir" ]; then
  git -C "$dir" checkout --quiet --detach --force HEAD
  git -C "$dir" reset --quiet --hard "$(git rev-parse HEAD)"
else
  git worktree add --quiet --detach "$dir" HEAD
fi
# The native inputs (scripts/lib/fwai-mobile-native-inputs.ts) and HEAD's JavaScript packages,
# read from this checkout's node_modules, so they must be its lockfile's.
vp install --frozen-lockfile
inputs="$(node scripts/fwai-mobile-update.ts compat-inputs)"
cd "$dir"
# What the fingerprint hashes besides the app's JavaScript: the native inputs and the lockfile.
paths=()
while IFS= read -r each; do paths+=("$each"); done < <(
  node -e 'for (const each of JSON.parse(process.argv[1]).paths) console.log(each)' "$inputs"
)
restore=()
for each in "${paths[@]}"; do
  case "$each" in
    patches) ;;
    apps/mobile/package.json) [ "$head_packages" = 1 ] || restore+=("$each") ;;
    *) restore+=("$each") ;;
  esac
done
if [ "$head_packages" = 1 ]; then
  git restore --source="$base" --staged --worktree -- "${restore[@]}"
  vp install --frozen-lockfile
else
  git restore --source="$base" --staged --worktree -- "${restore[@]}" pnpm-lock.yaml
  # The old patches, keeping those added since: HEAD's pnpm-workspace.yaml still names them.
  git checkout "$base" -- patches
  # The old lockfile pins the native packages; packages other apps added since are resolved anew.
  vp install --no-frozen-lockfile
fi
scripts/fwai-mobile-mac-compat.sh
# The hot update bundles HEAD's JavaScript packages; this build bundles the old lockfile's.
if [ "$head_packages" = 0 ] && ! node -e '
  const [head, here] = process.argv.slice(1).map((each) => new Set(JSON.parse(each).javascript));
  const only = (a, b) => [...a].filter((each) => !b.has(each));
  const [newer, older] = [only(head, here), only(here, head)];
  if (newer.length + older.length === 0) process.exit(0);
  console.error("the old lockfile resolves other JavaScript packages for apps/mobile than HEAD does:");
  for (const each of newer) console.error(`  HEAD: ${each}`);
  for (const each of older) console.error(`  this build: ${each}`);
  process.exit(1);
' "$inputs" "$(node scripts/fwai-mobile-update.ts compat-inputs)"; then
  echo "error: this build would not run the JavaScript the hot update ships; run again with --head-packages" >&2
  exit 1
fi

if [ "$app" = cn ]; then
  set -a; . scripts/lib/fwai-ios-cn.env; set +a
fi
cd apps/mobile
. ../../scripts/lib/fwai-stage.sh
fwai_load_stage prod
# The build's own version, so the app reports what is installed; only the major is fingerprinted.
export APP_VARIANT=production EXPO_NO_GIT_STATUS=1 T3CODE_FWAI_MOBILE_COMMIT="" T3CODE_MOBILE_VERSION="$version"
resolved="$(node_modules/.bin/expo-updates runtimeversion:resolve --platform "$platform" |
  node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0, "utf8")).runtimeVersion)')"
if [ "$resolved" != "$runtime" ]; then
  echo "error: these native inputs and this JavaScript resolve runtime $resolved, not $version's $runtime;" >&2
  echo "the store build would not take this update. Compare the fingerprint sources of the two commits." >&2
  if [ "$head_packages" = 1 ]; then
    echo "With --head-packages, HEAD's packages changed native code since $version." >&2
  fi
  exit 1
fi
echo "runtime $resolved is $version's"
[ "$runtime_only" = 0 ] || exit 0
if [ "$no_gateway" = 1 ]; then
  # Older app configs fall back to prod's gateway when it is empty (scripts/lib/public-config.ts),
  # so it gets a value that is no URL, which the app reads as no gateway (normalizeFwaiGatewayUrl).
  for key in T3CODE_FWAI_GATEWAY_URL VITE_T3CODE_FWAI_GATEWAY_URL EXPO_PUBLIC_T3CODE_FWAI_GATEWAY_URL; do
    export "$key=none"
  done
  for key in T3CODE_RELAY_URL VITE_T3CODE_RELAY_URL T3CODE_FWAI_CLOUD_URL VITE_T3CODE_FWAI_CLOUD_URL \
    EXPO_PUBLIC_T3CODE_FWAI_CLOUD_URL; do
    export "$key="
  done
  runtime="$(node_modules/.bin/expo-updates runtimeversion:resolve --platform "$platform" |
    node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0, "utf8")).runtimeVersion)')"
  echo "without a gateway: runtime $runtime"
fi

pnpm exec expo prebuild --clean --platform "$platform"
if [ "$platform" = ios ]; then
  # Signed to run locally: the simulator's keychain needs the app's entitlements, which an
  # unsigned build lacks (pairing then fails with MobileSecureStorageError).
  workspaces=(ios/*.xcworkspace)
  scheme="$(basename "${workspaces[0]}" .xcworkspace)"
  xcodebuild build -workspace "${workspaces[0]}" -scheme "$scheme" -configuration Release \
    -sdk iphonesimulator -destination "generic/platform=iOS Simulator" \
    -derivedDataPath "$dir/build/ios" CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO -quiet
  built=("$dir"/build/ios/Build/Products/Release-iphonesimulator/*.app)
  embedded="$(tr -d '[:space:]' <"${built[0]}/EXUpdates.bundle/fingerprint")"
  config="$(cat "${built[0]}/EXConstants.bundle/app.config")"
else
  export JAVA_HOME="${JAVA_HOME:-$(brew --prefix openjdk@17)/libexec/openjdk.jdk/Contents/Home}"
  export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
  # As scripts/fwai-build-android.sh builds it, signed with prebuild's debug key instead of the
  # release key; the versionCode is the build's from its tag.
  gradle_args=(--quiet --init-script "$dir/scripts/lib/fwai-android-release.init.gradle"
    -Pandroid.kotlinVersion=2.4.0 -PreactNativeArchitectures=arm64-v8a
    -PfwaiAndroidVersionCode="${tag##*/}" -PfwaiAndroidKeystore="$PWD/android/app/debug.keystore"
    -PfwaiAndroidKeystorePassword=android -PfwaiAndroidKeyAlias=androiddebugkey
    -PfwaiAndroidKeyPassword=android)
  (cd android && ./gradlew "${gradle_args[@]}" :expo-widgets:generateExpoWidgetsResources &&
    ./gradlew "${gradle_args[@]}" :app:assembleRelease -x lintVitalAnalyzeRelease -x lintVitalRelease)
  built=(android/app/build/outputs/apk/release/*.apk)
  built=("$PWD/${built[0]}")
  embedded="$(unzip -p "${built[0]}" assets/fingerprint | tr -d '[:space:]')"
  config="$(unzip -p "${built[0]}" assets/app.config)"
fi
[ "$embedded" = "$runtime" ] ||
  { echo "error: ${built[0]} records runtime $embedded, not $runtime" >&2; exit 1; }
gateway="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).extra?.fwai?.gatewayUrl))' "$config")"
if [ "$no_gateway" = 1 ] && [ "$gateway" != none ]; then
  echo "error: ${built[0]} has gateway $gateway" >&2
  exit 1
fi
echo "built ${built[0]} (runtime $embedded, gateway $gateway)"
echo "when done: git worktree remove --force \"$dir\""
