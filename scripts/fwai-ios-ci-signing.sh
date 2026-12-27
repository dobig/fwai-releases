#!/usr/bin/env bash
# Make the signing files dobig/fwai-releases' iOS workflow builds with: a new Apple
# Distribution certificate and, for each app of the team, App Store profiles for its
# bundle ids (the app, .widgets and .sharing), through the team's Admin App Store
# Connect key (the one scripts/fwai-build-ios.sh uses, from $FWAI_SIGNING_DIR/ios/asc.env,
# ios-cn/ with --cn). The main team has production, preview and dev (fwai Dev), --cn the CN app.
#
#   scripts/fwai-ios-ci-signing.sh [--cn] [--reuse <earlier directory> [--app <name>]...] <new directory>
#
# The directory (mode 700) gets identity.p12 with its private key, its password, and
# base64 files ready for `gh secret set ... < file`; the commands are printed at the
# end. The certificate and profiles last a year: run this again before then, set the
# secrets, and revoke the old certificate (docs/fwai/release.md).
# --reuse keeps the certificate of an earlier run's directory (its identity.cer) and
# makes only profiles, for the apps named with --app (all of the team's without), so
# the P12 secrets stay and nothing is revoked: for a new app of the team, e.g.
# `--reuse ~/.fwai-signing/ios-ci/main --app dev`. The profiles expire with the certificate.
set -euo pipefail

usage="usage: scripts/fwai-ios-ci-signing.sh [--cn] [--reuse <earlier directory> [--app <name>]...] <new directory>"
cn=0
out=""
reuse=""
only=()
while [ $# -gt 0 ]; do
  case "$1" in
    --cn) cn=1 ;;
    --reuse | --app)
      [ $# -ge 2 ] || { echo "$usage" >&2; exit 2; }
      if [ "$1" = --reuse ]; then reuse="$2"; else only+=("$2"); fi
      shift ;;
    -*) echo "$usage" >&2; exit 2 ;;
    *) [ -z "$out" ] || { echo "$usage" >&2; exit 2; }; out="$1" ;;
  esac
  shift
done
[ -n "$out" ] || { echo "$usage" >&2; exit 2; }
[ ! -e "$out" ] || { echo "$out already exists" >&2; exit 1; }
[ ${#only[@]} -eq 0 ] || [ -n "$reuse" ] || { echo "--app makes profiles for the certificate of --reuse" >&2; exit 2; }
[ -z "$reuse" ] || [ -f "$reuse/identity.cer" ] || { echo "no identity.cer in $reuse" >&2; exit 1; }

root="$(git rev-parse --show-toplevel)"
signing=ios team=MAIN apps=(production:com.fwaii.code preview:com.fwaii.code.preview dev:com.fwaii.code.devstage)
if [ "$cn" = 1 ]; then
  bundle="$(sed -n 's/^T3CODE_FWAI_IOS_BUNDLE_ID=//p' "$root/scripts/lib/fwai-ios-cn.env")"
  signing=ios-cn team=CN apps=("cn:$bundle")
fi
if [ ${#only[@]} -gt 0 ]; then
  team_apps=("${apps[@]}") apps=()
  for name in "${only[@]}"; do
    hit=""
    for app in "${team_apps[@]}"; do [ "${app%%:*}" != "$name" ] || hit="$app"; done
    [ -n "$hit" ] || { echo "no app $name on team $team: ${team_apps[*]%%:*}" >&2; exit 2; }
    apps+=("$hit")
  done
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

# altool signs the API token with the key; it finds AuthKey_<id>.p8 in API_PRIVATE_KEYS_DIR.
token="$(API_PRIVATE_KEYS_DIR="$(dirname "$key_path")" xcrun altool --generate-jwt \
  --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID" 2>&1 | grep -o 'eyJ[A-Za-z0-9._-]*' | head -n 1)" || true
[ -n "$token" ] || { echo "altool made no API token for key $ASC_KEY_ID" >&2; exit 1; }
# The token goes to curl in a file, not on its command line.
headers="$(mktemp)"
trap 'rm -f "$headers"' EXIT
printf '%s\n' "Authorization: Bearer $token" "Content-Type: application/json" >"$headers"
api() {
  local method="$1" path="$2" body="${3:-}" args
  args=(-gsS --fail-with-body -X "$method" -H "@$headers")
  [ -z "$body" ] || args+=(--data "$body")
  curl "${args[@]}" "https://api.appstoreconnect.apple.com$path"
}
json() { node -e "const d = JSON.parse(require('node:fs').readFileSync(0, 'utf8')); $1" "${@:2}"; }

umask 077
mkdir -p "$out"
if [ -n "$reuse" ]; then
  cert="$(api GET "/v1/certificates?filter[certificateType]=DISTRIBUTION&limit=200" |
    json 'const want = require("node:fs").readFileSync(process.argv[1]); const hit = d.data.find((c) => Buffer.from(c.attributes.certificateContent, "base64").equals(want)); if (!hit) process.exit(1); process.stdout.write(JSON.stringify({ data: hit }))' "$reuse/identity.cer")" ||
    { echo "$reuse/identity.cer is no distribution certificate of team $team (revoked or expired?)" >&2; exit 1; }
  cert_id="$(json 'process.stdout.write(d.data.id)' <<<"$cert")"
  echo "==> keeping Apple Distribution certificate $cert_id, expires $(json 'process.stdout.write(d.data.attributes.expirationDate)' <<<"$cert")"
else
  openssl genrsa -out "$out/identity.key" 2048 2>/dev/null
  openssl req -new -key "$out/identity.key" -subj "/CN=fwai CI $team/C=US" -out "$out/identity.csr"
  csr="$(sed '/-----/d' "$out/identity.csr" | tr -d '\n')"
  cert="$(api POST /v1/certificates "{\"data\":{\"type\":\"certificates\",\"attributes\":{\"certificateType\":\"DISTRIBUTION\",\"csrContent\":\"$csr\"}}}")"
  cert_id="$(json 'process.stdout.write(d.data.id)' <<<"$cert")"
  json 'process.stdout.write(Buffer.from(d.data.attributes.certificateContent, "base64"))' <<<"$cert" >"$out/identity.cer"
  expires="$(json 'process.stdout.write(d.data.attributes.expirationDate)' <<<"$cert")"
  echo "==> Apple Distribution certificate $cert_id, expires $expires"

  openssl x509 -inform der -in "$out/identity.cer" -out "$out/identity.pem"
  openssl rand -hex 24 | tr -d '\n' >"$out/identity.p12-password"
  # LibreSSL's PKCS#12 defaults are the ones macOS's security import reads.
  /usr/bin/openssl pkcs12 -export -inkey "$out/identity.key" -in "$out/identity.pem" -name "fwai CI $team" \
    -passout "file:$out/identity.p12-password" -out "$out/identity.p12"
  base64 <"$out/identity.p12" | tr -d '\n' >"$out/identity.p12.b64"
fi

for app in "${apps[@]}"; do
  name="${app%%:*}" bundle="${app#*:}"
  mkdir -p "$out/$name"
  for id in "$bundle" "$bundle.widgets" "$bundle.sharing"; do
    bundle_ref="$(api GET "/v1/bundleIds?filter[identifier]=$id&filter[platform]=IOS&limit=20" |
      json 'const hit = d.data.find((b) => b.attributes.identifier === process.argv[1]); if (!hit) process.exit(1); process.stdout.write(hit.id)' "$id")" ||
      { echo "no bundle id $id on this team" >&2; exit 1; }
    profile="$(api POST /v1/profiles "{\"data\":{\"type\":\"profiles\",\"attributes\":{\"name\":\"fwai CI $id $(date -u +%Y%m%d)\",\"profileType\":\"IOS_APP_STORE\"},\"relationships\":{\"bundleId\":{\"data\":{\"type\":\"bundleIds\",\"id\":\"$bundle_ref\"}},\"certificates\":{\"data\":[{\"type\":\"certificates\",\"id\":\"$cert_id\"}]}}}}")"
    json 'process.stdout.write(Buffer.from(d.data.attributes.profileContent, "base64"))' <<<"$profile" >"$out/$name/$id.mobileprovision"
    echo "==> profile $id: $(json 'process.stdout.write(d.data.attributes.name + ", expires " + d.data.attributes.expirationDate)' <<<"$profile")"
  done
  tar -czf "$out/$name-profiles.tgz" -C "$out/$name" .
  base64 <"$out/$name-profiles.tgz" | tr -d '\n' >"$out/$name-profiles.tgz.b64"
  # GitHub keeps secrets up to 48 KB.
  [ "$(wc -c <"$out/$name-profiles.tgz.b64")" -lt 49152 ] || { echo "$name's profiles are too big for one secret" >&2; exit 1; }
done

# fwai Dev builds in mobile-dev, every other app in mobile-release; the main team's identity is in both.
secret() { echo "  gh secret set FWAI_IOS_$1 -R dobig/fwai-releases --env ${3:-mobile-release} < $2"; }
echo "==> set the secrets of dobig/fwai-releases' iOS workflow:"
if [ -z "$reuse" ]; then
  secret "${team}_P12_BASE64" "$out/identity.p12.b64"
  secret "${team}_P12_PASSWORD" "$out/identity.p12-password"
  if [ "$cn" = 0 ]; then
    secret "${team}_P12_BASE64" "$out/identity.p12.b64" mobile-dev
    secret "${team}_P12_PASSWORD" "$out/identity.p12-password" mobile-dev
  fi
fi
for app in "${apps[@]}"; do
  name="${app%%:*}"
  secret "$(tr '[:lower:]' '[:upper:]' <<<"$name")_PROFILES" "$out/$name-profiles.tgz.b64" \
    "$([ "$name" != dev ] || echo mobile-dev)"
done
