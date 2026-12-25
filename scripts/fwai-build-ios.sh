#!/usr/bin/env bash
# Build the iOS app and upload it to App Store Connect for TestFlight.
#
#   ASC_KEY_ID=... ASC_ISSUER_ID=... scripts/fwai-build-ios.sh [--cn] [--tag] [--variant production|preview]
#
# production (the default) is "fwai" (com.fwaii.code) against prod
# (deploy/stages/prod.env). preview is the separate "fwai Preview" app
# (com.fwaii.code.preview, its own App Store Connect record and TestFlight)
# against staging, with the same variables as
# `scripts/fwai-mobile-update.sh publish --stage staging`, so it takes staging's
# preview-channel updates; its builds go to ../build/testflight-preview. It
# takes neither --cn nor --tag.
# --cn: the China mainland app, com.fwaii.code-cn on Apple team J5684F7M8G (the
# id our ICP filing names), signed with that team's key from
# $FWAI_SIGNING_DIR/ios-cn/asc.env; its builds go to ../build/testflight-cn.
# --tag: after the upload, tag the built commit ios/<build number> (ios-cn/ with
# --cn), recording the build's runtime (expo-updates fingerprint), and push the
# tag; scripts/fwai-ios-due.sh compares against the newest one. Needs a clean
# checkout. Without ASC_KEY_ID, the key id and issuer
# come from $FWAI_SIGNING_DIR/ios/asc.env (default ~/.fwai-signing).
#
# Signing goes through an App Store Connect API key (Admin, team key) at
# ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8 (or ASC_KEY_PATH):
# xcodebuild registers the App Group and profiles, archives with development
# signing and re-signs for distribution on export. The bundle ids and the app
# record (Apple ID in apps/mobile/eas.json) must already exist.
set -euo pipefail

usage="usage: scripts/fwai-build-ios.sh [--cn] [--tag] [--variant production|preview]"
tag=0
cn=0
variant=production
while [ $# -gt 0 ]; do
  case "$1" in
    --tag) tag=1 ;;
    --cn) cn=1 ;;
    --variant)
      [ $# -ge 2 ] || { echo "$usage" >&2; exit 2; }
      variant="$2"; shift ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
  shift
done
case "$variant" in
  production) stage=prod ;;
  preview) stage=staging ;;
  *) echo "--variant must be production or preview, not '$variant'" >&2; exit 2 ;;
esac
# ios/<build> tags mark production builds (scripts/fwai-ios-due.sh reads them),
# and the CN app has no preview.
if [ "$variant" = preview ] && [ "$tag" = 1 ]; then
  echo "--tag is for production builds, not --variant preview" >&2; exit 2
fi
if [ "$variant" = preview ] && [ "$cn" = 1 ]; then
  echo "--cn has no preview app: drop --variant preview" >&2; exit 2
fi
signing="ios"
tag_prefix="ios"
if [ "$cn" = 1 ]; then
  set -a; . "$(dirname "$0")/lib/fwai-ios-cn.env"; set +a
  signing="ios-cn"
  tag_prefix="ios-cn"
fi
asc_env="${FWAI_SIGNING_DIR:-$HOME/.fwai-signing}/$signing/asc.env"
if [ -z "${ASC_KEY_ID:-}" ] && [ -f "$asc_env" ]; then
  while IFS= read -r line; do
    case "$line" in ASC_KEY_ID=* | ASC_ISSUER_ID=*) export "${line%%=*}=${line#*=}" ;; esac
  done <"$asc_env"
fi
: "${ASC_KEY_ID:?set ASC_KEY_ID}"
: "${ASC_ISSUER_ID:?set ASC_ISSUER_ID}"
key_path="${ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8}"
[ -f "$key_path" ] || { echo "no API key at $key_path" >&2; exit 1; }
auth=(-allowProvisioningUpdates -authenticationKeyPath "$key_path"
      -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")

# Archives sign with an Apple Development identity. Over SSH or in the Actions
# runner the login keychain is locked, so the identity lives in its own keychain,
# named with its password in $FWAI_SIGNING_DIR/ios/keychain.env
# (FWAI_IOS_KEYCHAIN, FWAI_IOS_KEYCHAIN_PASSWORD); without that file the
# default keychains are used.
keychain_env="${FWAI_SIGNING_DIR:-$HOME/.fwai-signing}/ios/keychain.env"
if [ -f "$keychain_env" ]; then
  # shellcheck disable=SC1090
  . "$keychain_env"
  security unlock-keychain -p "$FWAI_IOS_KEYCHAIN_PASSWORD" "$FWAI_IOS_KEYCHAIN"
  # Electron builds swap the search list for temporary keychains; put ours back.
  keychains=()
  while IFS= read -r line; do
    line="${line//\"/}"
    line="${line#"${line%%[![:space:]]*}"}"
    [ -n "$line" ] && [ "$line" != "$FWAI_IOS_KEYCHAIN" ] && keychains+=("$line")
  done < <(security list-keychains -d user)
  security list-keychains -d user -s "$FWAI_IOS_KEYCHAIN" "${keychains[@]}"
fi

root="$(git rev-parse --show-toplevel)"
cd "$root"
commit="$(git rev-parse HEAD)"
if [ "$tag" = 1 ] && [ -n "$(git status --porcelain)" ]; then
  echo "--tag needs a clean checkout" >&2; exit 1
fi
. scripts/lib/fwai-stage.sh
fwai_load_stage "$stage"
export APP_VARIANT="$variant" EXPO_NO_GIT_STATUS=1
team_id="${T3CODE_FWAI_IOS_TEAM_ID:-3MYY669SXY}"

# Upload time as build number: App Store Connect rejects a number it has seen.
build="${FWAI_IOS_BUILD_NUMBER:-$(date -u +%y%m%d%H%M)}"
suffix=""
[ "$cn" = 0 ] || suffix=-cn
[ "$variant" = production ] || suffix=-preview
out="${FWAI_IOS_OUT:-$root/apps/mobile/build/testflight$suffix}"
rm -rf "$out"
mkdir -p "$out"

echo "==> iOS $variant build $build, stage $stage (gateway $T3CODE_FWAI_GATEWAY_URL, relay $T3CODE_RELAY_URL)"
cd apps/mobile
pnpm exec expo prebuild --clean --platform ios
# Prebuild writes CFBundleVersion 1 into the app and widget plists, which would
# make every upload after the first a duplicate; extensions must match the app.
for plist in ios/*/Info.plist; do
  if /usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "$plist" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $build" "$plist"
  fi
done

# Prebuild names the workspace and scheme after the app (fwaiPreview for preview).
workspaces=(ios/*.xcworkspace)
[ ${#workspaces[@]} -eq 1 ] && [ -d "${workspaces[0]}" ] ||
  { echo "expected one workspace in apps/mobile/ios, got: ${workspaces[*]}" >&2; exit 1; }
scheme="$(basename "${workspaces[0]}" .xcworkspace)"

# This build's own DerivedData, removed on exit; the default one keeps a copy per checkout path.
derived="$(mktemp -d "${TMPDIR:-/tmp}/fwai-ios-derived.XXXXXX")"
trap 'rm -rf "$derived"' EXIT
xcodebuild archive -workspace "${workspaces[0]}" -scheme "$scheme" -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$out/fwai.xcarchive" -derivedDataPath "$derived" \
  DEVELOPMENT_TEAM="$team_id" CURRENT_PROJECT_VERSION="$build" "${auth[@]}"

cat >"$out/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>signingStyle</key><string>automatic</string>
  <key>teamID</key><string>${team_id}</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict></plist>
PLIST

xcodebuild -exportArchive -archivePath "$out/fwai.xcarchive" \
  -exportOptionsPlist "$out/ExportOptions.plist" -exportPath "$out/export" "${auth[@]}"
echo "==> uploaded build $build; it shows in TestFlight once App Store Connect has processed it"
if [ "$tag" = 1 ]; then
  . "$root/scripts/lib/fwai-ios-tag.sh"
  fwai_ios_tag "$tag_prefix/$build" "$commit" \
    "$out/fwai.xcarchive/Products/Applications/fwai.app/EXUpdates.bundle/fingerprint"
  git push --quiet origin "refs/tags/$tag_prefix/$build"
  echo "==> tagged ${commit:0:10} as $tag_prefix/$build"
fi
