#!/usr/bin/env bash
# Build the iOS app and upload it to App Store Connect for TestFlight.
#
#   ASC_KEY_ID=... ASC_ISSUER_ID=... scripts/fwai-build-ios.sh [--cn] [--tag] [--variant production|preview|dev]
#     [--no-upload] [--new-native-version] [--expect-runtime <rv>]
#
# production (the default) is "fwai" (com.fwaii.code) against prod
# (deploy/stages/prod.env). preview is the separate "fwai Preview" app
# (com.fwaii.code.preview, its own App Store Connect record and TestFlight)
# against staging, with the same variables as
# `scripts/fwai-mobile-update.sh publish --stage staging`, so it takes staging's
# preview-channel updates; its builds go to ../build/testflight-preview. It
# takes neither --cn nor --tag.
# dev is "fwai Dev" (com.fwaii.code.devstage) against dev (deploy/stages/dev.env),
# taking the dev channel's updates; its builds go to ../build/testflight-dev. Its
# --tag is ios-dev/<build>: `scripts/fwai-mobile-update.sh publish --stage dev`
# publishes only to the runtime the newest one records, and starts a build when
# the runtime moved on (docs/fwai/release.md, "fwai Dev"). It takes no --cn.
# preview and dev builds also show their commit in Settings > About
# (scripts/lib/fwai-mobile-build-commit.sh).
# --expect-runtime: stop before building unless the app's runtime is this one
# (the runtime a dev publish asked a build for).
# --cn: the China mainland app, com.fwaii.code-cn on Apple team J5684F7M8G (the
# id our ICP filing names), signed with that team's key from
# $FWAI_SIGNING_DIR/ios-cn/asc.env; its builds go to ../build/testflight-cn.
# --tag: after the upload, tag the built commit ios/<build number> (ios-cn/ with
# --cn), recording the build's runtime (expo-updates fingerprint), and push the
# tag; scripts/fwai-ios-due.sh compares against the newest one. In
# dobig/fwai-releases (its iOS workflow) the tag also names the dobig/fwai_code
# commit it was published from. Needs a clean checkout. Without ASC_KEY_ID, the key id and issuer
# come from $FWAI_SIGNING_DIR/ios/asc.env (default ~/.fwai-signing).
#
# Between the archive and the upload it checks the archive's runtime against the
# stage's OTA channel (scripts/lib/fwai-ota-runtime.sh): a build whose runtime no
# update was published for would take none, so it stops there. dev skips it: its
# updates follow its builds.
# --new-native-version uploads it anyway, for a new native version whose updates
# come after it. --no-upload exports the signed .ipa to <out>/export and checks
# its signature instead of uploading (and fails at the end on a runtime mismatch).
#
# Signing goes through an App Store Connect API key (Admin, team key) at
# ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8 (or ASC_KEY_PATH):
# xcodebuild registers the App Group and profiles, archives with development
# signing and re-signs for distribution on export. The bundle ids and the app
# record (Apple ID in apps/mobile/eas.json) must already exist.
# With FWAI_IOS_PROFILES_DIR (dobig/fwai-releases' iOS workflow) it signs by hand
# instead: the Apple Distribution identity in the keychain search list and that
# directory's App Store profiles (*.mobileprovision, one per bundle id: the app,
# .widgets and .sharing), installed for the build and removed after it. It then
# needs no key to build, and uploads the checked .ipa with altool, for which an
# App Manager key is enough.
set -euo pipefail

usage="usage: scripts/fwai-build-ios.sh [--cn] [--tag] [--variant production|preview|dev] [--no-upload] [--new-native-version] [--expect-runtime <rv>]"
tag=0
cn=0
upload=1
new_native=0
variant=production
expect_runtime=""
while [ $# -gt 0 ]; do
  case "$1" in
    --tag) tag=1 ;;
    --cn) cn=1 ;;
    --no-upload) upload=0 ;;
    --new-native-version) new_native=1 ;;
    --variant)
      [ $# -ge 2 ] || { echo "$usage" >&2; exit 2; }
      variant="$2"; shift ;;
    --expect-runtime)
      [ $# -ge 2 ] || { echo "$usage" >&2; exit 2; }
      expect_runtime="$2"; shift ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
  shift
done
case "$variant" in
  production) stage=prod ;;
  preview) stage=staging ;;
  dev) stage=dev ;;
  *) echo "--variant must be production, preview or dev, not '$variant'" >&2; exit 2 ;;
esac
# ios/<build> tags mark production builds (scripts/fwai-ios-due.sh reads them),
# ios-dev/<build> fwai Dev's, and the CN app has no preview.
if [ "$variant" = preview ] && [ "$tag" = 1 ]; then
  echo "--tag is for production and dev builds, not --variant preview" >&2; exit 2
fi
if [ "$variant" != production ] && [ "$cn" = 1 ]; then
  echo "--cn has no $variant app: drop --variant $variant" >&2; exit 2
fi
if [ "$upload" = 0 ] && [ "$tag" = 1 ]; then
  echo "--tag marks an uploaded build: drop --no-upload or --tag" >&2; exit 2
fi
# In GitHub Actions the branch is the stage the build is made against; fwai Dev
# follows main, the branch dev deploys from (ios.yml's branch check).
branch="$stage"
[ "$variant" != dev ] || branch=main
if [ "${GITHUB_ACTIONS:-}" = true ] && [ "${GITHUB_REF:-}" != "refs/heads/$branch" ]; then
  echo "a $variant build runs only from $branch, not ${GITHUB_REF:-an unknown ref}" >&2; exit 2
fi
signing="ios"
tag_prefix="ios"
if [ "$cn" = 1 ]; then
  set -a; . "$(dirname "$0")/lib/fwai-ios-cn.env"; set +a
  signing="ios-cn"
  tag_prefix="ios-cn"
fi
[ "$variant" != dev ] || tag_prefix="ios-dev"
team_id="${T3CODE_FWAI_IOS_TEAM_ID:-3MYY669SXY}"
profiles_dir="${FWAI_IOS_PROFILES_DIR:-}"
asc_env="${FWAI_SIGNING_DIR:-$HOME/.fwai-signing}/$signing/asc.env"
if [ -z "${ASC_KEY_ID:-}" ] && [ -f "$asc_env" ]; then
  while IFS= read -r line; do
    case "$line" in ASC_KEY_ID=* | ASC_ISSUER_ID=*) export "${line%%=*}=${line#*=}" ;; esac
  done <"$asc_env"
fi
# Automatic signing always talks to App Store Connect; manual signing only to upload.
auth=()
if [ -z "$profiles_dir" ] || [ "$upload" = 1 ]; then
  : "${ASC_KEY_ID:?set ASC_KEY_ID}"
  : "${ASC_ISSUER_ID:?set ASC_ISSUER_ID}"
  key_path="${ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8}"
  [ -f "$key_path" ] || { echo "no API key at $key_path" >&2; exit 1; }
  auth=(-allowProvisioningUpdates -authenticationKeyPath "$key_path"
        -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
fi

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
. scripts/lib/fwai-ota-runtime.sh
. scripts/lib/fwai-ios-tag.sh
. scripts/lib/fwai-mobile-build-commit.sh
fwai_load_stage "$stage"
export APP_VARIANT="$variant" EXPO_NO_GIT_STATUS=1

# Upload time as build number: App Store Connect rejects a number it has seen.
build="${FWAI_IOS_BUILD_NUMBER:-$(date -u +%y%m%d%H%M)}"
suffix=""
[ "$cn" = 0 ] || suffix=-cn
[ "$variant" = production ] || suffix="-$variant"
out="${FWAI_IOS_OUT:-$root/apps/mobile/build/testflight$suffix}"
rm -rf "$out"
mkdir -p "$out"

# This build's own DerivedData and installed profiles, removed on exit; the
# default DerivedData keeps a copy per checkout path.
derived="$(mktemp -d "${TMPDIR:-/tmp}/fwai-ios-derived.XXXXXX")"
installed_profiles=()
cleanup() {
  rm -rf "$derived"
  [ ${#installed_profiles[@]} -eq 0 ] || rm -f "${installed_profiles[@]}"
}
trap cleanup EXIT

# Manual signing: each target's PROVISIONING_PROFILE_SPECIFIER resolves, through its
# own bundle id, to FWAI_PROFILE_<bundle id as a C identifier>, set here per profile.
export_profiles=""
if [ -z "$profiles_dir" ]; then
  sign=(DEVELOPMENT_TEAM="$team_id" "${auth[@]}")
  export_auth=("${auth[@]}")
else
  export_auth=()
  profiles_home="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
  mkdir -p "$profiles_home"
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # shellcheck disable=SC2016 # Xcode expands it, per target.
  sign=(DEVELOPMENT_TEAM="$team_id" CODE_SIGN_STYLE=Manual "CODE_SIGN_IDENTITY=Apple Distribution"
    'PROVISIONING_PROFILE_SPECIFIER=$(FWAI_PROFILE_$(PRODUCT_BUNDLE_IDENTIFIER:c99extidentifier))')
  for file in "$profiles_dir"/*.mobileprovision; do
    [ -f "$file" ] || { echo "no *.mobileprovision in $profiles_dir" >&2; exit 1; }
    plist="$derived/profile.plist"
    security cms -D -i "$file" >"$plist"
    field() { plutil -extract "$1" raw -o - "$plist"; }
    uuid="$(field UUID)"
    app_id="$(field Entitlements.application-identifier)"
    bundle_id="${app_id#"$team_id".}"
    [ "$(field TeamIdentifier.0)" = "$team_id" ] && [ "$bundle_id" != "$app_id" ] ||
      { echo "$file is not a profile of team $team_id" >&2; exit 1; }
    if plutil -extract ProvisionedDevices raw -o - "$plist" >/dev/null 2>&1 ||
      [ "$(field Entitlements.get-task-allow)" != false ]; then
      echo "$file is not an App Store profile" >&2; exit 1
    fi
    expires="$(field ExpirationDate)"
    [[ "$expires" > "$now" ]] || { echo "$file ($bundle_id) expired on $expires" >&2; exit 1; }
    echo "==> profile $bundle_id: $(field Name), expires $expires"
    cp "$file" "$profiles_home/$uuid.mobileprovision"
    installed_profiles+=("$profiles_home/$uuid.mobileprovision")
    sign+=("FWAI_PROFILE_$(printf '%s' "$bundle_id" | tr -c '[:alnum:]' _)=$uuid")
    export_profiles+="<key>$bundle_id</key><string>$uuid</string>"
  done
fi

# The exported app and every extension in it: signed for distribution by this
# team, with an App Store profile for its own bundle id.
verify_ipa() {
  local ipa="$1" dir bundle id info plist
  dir="$derived/verify"
  rm -rf "$dir"
  mkdir -p "$dir"
  unzip -q "$ipa" -d "$dir"
  plist="$dir/profile.plist"
  for bundle in "$dir"/Payload/*.app "$dir"/Payload/*.app/PlugIns/*.appex "$dir"/Payload/*.app/Extensions/*.appex; do
    [ -d "$bundle" ] || continue
    id="$(plutil -extract CFBundleIdentifier raw -o - "$bundle/Info.plist")"
    codesign --verify --strict --deep "$bundle" || { echo "$id: the signature does not verify" >&2; return 1; }
    info="$(codesign -dvv "$bundle" 2>&1)"
    grep -qx "Authority=Apple Distribution: .* ($team_id)" <<<"$info" ||
      { echo "$id is not signed with an Apple Distribution certificate of team $team_id" >&2; return 1; }
    security cms -D -i "$bundle/embedded.mobileprovision" >"$plist"
    if plutil -extract ProvisionedDevices raw -o - "$plist" >/dev/null 2>&1 ||
      [ "$(plutil -extract Entitlements.get-task-allow raw -o - "$plist")" != false ] ||
      [ "$(plutil -extract Entitlements.application-identifier raw -o - "$plist")" != "$team_id.$id" ]; then
      echo "$id does not carry an App Store profile for $team_id.$id" >&2; return 1
    fi
    echo "==> signed $id: $(grep -m 1 '^Authority=' <<<"$info" | cut -d= -f2-), profile $(plutil -extract Name raw -o - "$plist")"
  done
}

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
if [ -n "$expect_runtime" ] || [ "$variant" != production ]; then
  planned="$(fwai_mobile_build_runtime ios)" || { echo "error: expo-updates could not resolve the runtime" >&2; exit 1; }
  if [ -n "$expect_runtime" ] && [ "$planned" != "$expect_runtime" ]; then
    echo "error: this checkout's runtime is $planned, not the expected $expect_runtime; not building" >&2
    exit 1
  fi
  if [ "$variant" != production ]; then
    shown="$(fwai_mobile_source_commit "$commit")"
    fwai_mobile_embed_commit "$planned" "$shown"
    echo "==> runtime $planned, showing commit ${shown:0:10} in About"
  fi
fi

# Prebuild names the workspace and scheme after the app (fwaiPreview for preview).
workspaces=(ios/*.xcworkspace)
[ ${#workspaces[@]} -eq 1 ] && [ -d "${workspaces[0]}" ] ||
  { echo "expected one workspace in apps/mobile/ios, got: ${workspaces[*]}" >&2; exit 1; }
scheme="$(basename "${workspaces[0]}" .xcworkspace)"

xcodebuild archive -workspace "${workspaces[0]}" -scheme "$scheme" -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$out/fwai.xcarchive" -derivedDataPath "$derived" \
  CURRENT_PROJECT_VERSION="$build" "${sign[@]}"

apps=("$out"/fwai.xcarchive/Products/Applications/*.app)
[ ${#apps[@]} -eq 1 ] && [ -d "${apps[0]}" ] || { echo "expected one app in the archive, got: ${apps[*]}" >&2; exit 1; }
fingerprint="${apps[0]}/EXUpdates.bundle/fingerprint"
runtime="$(tr -d '[:space:]' <"$fingerprint" 2>/dev/null || true)"
runtime_ok=1
if [ -z "$runtime" ]; then
  echo "error: the archive records no runtime ($fingerprint), so it can take no OTA update" >&2
  runtime_ok=0
else
  echo "==> runtime $runtime"
  if [ "$variant" = dev ]; then
    echo "==> fwai Dev: dev updates follow this build's ios-dev tag"
  else
    result="$(fwai_ota_runtime_check "$stage" ios "$runtime")" || runtime_ok=0
    echo "==> $result"
  fi
fi
if [ "$runtime_ok" = 0 ] && [ "$new_native" = 1 ]; then
  echo "==> --new-native-version: going on; publish its OTA update (scripts/fwai-mobile-update.sh publish --stage $stage) so installed builds get updates"
elif [ "$runtime_ok" = 0 ] && [ "$upload" = 1 ]; then
  echo "error: stopping before the upload: no OTA update of this stage matches the build's runtime (above). For a new native version, run again with --new-native-version" >&2
  exit 1
fi

destination=upload
[ -z "$profiles_dir" ] && [ "$upload" = 1 ] || destination="export"
style="<key>signingStyle</key><string>automatic</string>"
[ -z "$profiles_dir" ] || style="<key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>provisioningProfiles</key><dict>$export_profiles</dict>"
cat >"$out/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>${destination}</string>
  ${style}
  <key>teamID</key><string>${team_id}</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict></plist>
PLIST

xcodebuild -exportArchive -archivePath "$out/fwai.xcarchive" \
  -exportOptionsPlist "$out/ExportOptions.plist" -exportPath "$out/export" ${export_auth[@]+"${export_auth[@]}"}
if [ "$destination" = export ]; then
  ipas=("$out"/export/*.ipa)
  [ ${#ipas[@]} -eq 1 ] && [ -f "${ipas[0]}" ] || { echo "expected one .ipa in $out/export" >&2; exit 1; }
  verify_ipa "${ipas[0]}"
  if [ "$upload" = 0 ]; then
    echo "==> exported ${ipas[0]} without uploading"
    [ "$runtime_ok" = 1 ] || [ "$new_native" = 1 ] ||
      { echo "error: the runtime matches no update of the channel; an upload would have stopped" >&2; exit 1; }
    exit 0
  fi
  # altool finds the key as AuthKey_<id>.p8 in API_PRIVATE_KEYS_DIR.
  [ "$(basename "$key_path")" = "AuthKey_$ASC_KEY_ID.p8" ] ||
    { echo "altool needs the key file named AuthKey_$ASC_KEY_ID.p8, not $(basename "$key_path")" >&2; exit 1; }
  API_PRIVATE_KEYS_DIR="$(dirname "$key_path")" xcrun altool --upload-package "${ipas[0]}" \
    --api-key "$ASC_KEY_ID" --api-issuer "$ASC_ISSUER_ID"
fi
echo "==> uploaded build $build; it shows in TestFlight once App Store Connect has processed it"
if [ "$tag" = 1 ]; then
  cd "$root"
  fwai_ios_tag "$tag_prefix/$build" "$commit" "$fingerprint" iOS "$(fwai_release_source "$commit")"
  git push --quiet origin "refs/tags/$tag_prefix/$build"
  echo "==> tagged ${commit:0:10} as $tag_prefix/$build"
fi
