#!/usr/bin/env bash
# Builds Mutagen's `mutagen` and `mutagen-agent` from the source pinned in ./version, without the
# SSPL-licensed enhancements, and checks each binary for SSPL code (dobig/fwai_code#376).
#
#   native/mutagen/build.sh [--out DIR] [--no-verify] [TARGET...]
#
# TARGET is darwin-arm64, darwin-x64, linux-arm64, linux-x64, win32-x64 or win32-arm64 (default:
# all). Each lands in DIR/TARGET (default ./dist) with LICENSE and THIRD_PARTY_NOTICES.txt; win32
# targets also get ssh.exe, fwai's ssh shim from ./ssh-shim (dobig/fwai_code#417). darwin
# needs a macOS host (cgo for FSEvents). Targets listed in binaries.sha256 must match it unless
# --no-verify. Used by the cloud image's Dockerfile and scripts/fwai-desktop-mutagen.sh.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=version
. "$here/version"
out="$here/dist"
verify=1
targets=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --no-verify) verify=0; shift ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    -*) echo "unknown argument: $1" >&2; exit 2 ;;
    *) targets+=("$1"); shift ;;
  esac
done
[ "${#targets[@]}" -gt 0 ] || targets=(darwin-arm64 darwin-x64 linux-arm64 linux-x64 win32-x64 win32-arm64)

command -v go >/dev/null || {
  echo "Building Mutagen needs Go (any version >= 1.21; it fetches $GO_TOOLCHAIN itself). Install it, e.g. 'brew install go'." >&2
  exit 1
}
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

src="$work/src"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "v$MUTAGEN_VERSION" \
  https://github.com/mutagen-io/mutagen.git "$src"
actual="$(git -C "$src" rev-parse HEAD)"
[ "$actual" = "$MUTAGEN_COMMIT" ] || { echo "v$MUTAGEN_VERSION is $actual, expected $MUTAGEN_COMMIT" >&2; exit 1; }

# Fixed toolchain and target levels, so the same source gives the same bytes on any host.
export GOTOOLCHAIN="$GO_TOOLCHAIN" GOFLAGS=-mod=readonly GOAMD64=v1 GOARM64=v8.0 GOCACHE="$work/gocache"
cd "$src"
go version | grep -q " $GO_TOOLCHAIN " || { echo "expected $GO_TOOLCHAIN, got $(go version)" >&2; exit 1; }

# Fails when a binary's build tags, its package graph or its bytes contain Mutagen's sspl/ tree.
check_no_sspl() {
  local bin="$1" tags="$2" goos="$3" goarch="$4" info
  info="$(go version -m "$bin")"
  grep -Eq "^[[:space:]]+build[[:space:]]+-tags=$tags\$" <<<"$info" || { echo "$bin: expected build tags '$tags'" >&2; return 1; }
  if grep -q mutagensspl <<<"$info"; then echo "$bin: built with mutagensspl" >&2; return 1; fi
  if GOOS="$goos" GOARCH="$goarch" go list -deps -tags "$tags" "./cmd/$(basename "${bin%.exe}")" | grep -q '^github.com/mutagen-io/mutagen/sspl'; then
    echo "$bin: package graph includes sspl/" >&2; return 1
  fi
  if LC_ALL=C grep -aq -e 'mutagen-io/mutagen/sspl' -e 'Server Side Public License' "$bin"; then
    echo "$bin: contains SSPL code or notices" >&2; return 1
  fi
}

for target in "${targets[@]}"; do
  os="${target%-*}"; arch="${target#*-}"
  case "$os" in darwin|linux) goos="$os" ;; win32) goos=windows ;; *) echo "unknown target $target" >&2; exit 2 ;; esac
  case "$arch" in arm64) goarch=arm64 ;; x64) goarch=amd64 ;; *) echo "unknown target $target" >&2; exit 2 ;; esac
  ext=""; [ "$goos" = windows ] && ext=.exe
  if [ "$goos" = darwin ]; then
    [ "$(uname -s)" = Darwin ] || { echo "$target needs a macOS host" >&2; exit 1; }
    # Go passes the matching -arch to clang, so one Mac builds both architectures.
    cgo=(CGO_ENABLED=1 "CGO_CFLAGS=-mmacosx-version-min=$MACOS_MIN" "CGO_LDFLAGS=-mmacosx-version-min=$MACOS_MIN")
  else
    cgo=(CGO_ENABLED=0)
  fi

  dir="$out/$target"
  rm -rf "$dir"; mkdir -p "$dir"
  for cmd in mutagen mutagen-agent; do
    tags=mutagencli; [ "$cmd" = mutagen-agent ] && tags=mutagenagent
    echo "building $target/$cmd" >&2
    env GOOS="$goos" GOARCH="$goarch" "${cgo[@]}" \
      go build -trimpath -ldflags='-s -w' -tags "$tags" -o "$dir/$cmd$ext" "./cmd/$cmd"
    check_no_sspl "$dir/$cmd$ext" "$tags" "$goos" "$goarch"
  done
  if [ "$goos" = windows ]; then
    # Mutagen runs it as ssh (MUTAGEN_SSH_PATH); no VCS stamp, so the bytes do not follow our commits.
    echo "building $target/ssh.exe" >&2
    (cd "$here/ssh-shim" && env GOOS="$goos" GOARCH="$goarch" CGO_ENABLED=0 \
      go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$dir/ssh.exe" .)
  fi
  cp LICENSE "$dir/LICENSE"
  # `mutagen legal` prints Mutagen's and every dependency's notice (a constant in the source).
  go run -tags mutagencli ./cmd/mutagen legal >"$dir/THIRD_PARTY_NOTICES.txt"
  if LC_ALL=C grep -q 'Server Side Public License' "$dir/THIRD_PARTY_NOTICES.txt"; then
    echo "$target: notices mention the SSPL" >&2; exit 1
  fi
done

if [ "$verify" = 1 ]; then
  for target in "${targets[@]}"; do
    expected="$(grep " $target/" "$here/binaries.sha256" || true)"
    if [ -z "$expected" ]; then
      echo "$target: no pinned checksum (cgo links the host's SDK); skipped" >&2
    else
      (cd "$out" && sha256 -c - <<<"$expected") >&2
    fi
  done
fi

echo "built ${targets[*]} into $out (Mutagen $MUTAGEN_VERSION @ ${MUTAGEN_COMMIT:0:12}, $GO_TOOLCHAIN)" >&2
