# shellcheck shell=bash
# fwai_ios_tag <tag> <commit> <fingerprint file> [<platform label>] [<source>]
# Tags a mobile build's commit with an annotated tag whose first line is
# "runtime <runtimeVersion>", read from the fingerprint file (the iOS archive's
# EXUpdates.bundle/fingerprint, or the APK's assets/fingerprint);
# scripts/fwai-ios-due.sh compares it with later commits. The label (default iOS)
# names the platform in the tag message. A source (dobig/fwai_code@<sha>, for a
# build of dobig/fwai-releases' copy) adds a "Source: <source>" paragraph, which
# scripts/fwai-ios-due.sh compares from. Without a readable
# fingerprint it warns and tags without a runtime. A machine with no git
# identity gets a default one, so the annotated tag is always made.
fwai_ios_tag() {
  local tag="$1" commit="$2" fingerprint="$3" label="${4:-iOS}" source="${5:-}" runtime="" summary
  if [ -r "$fingerprint" ]; then
    runtime="$(tr -d '[:space:]' <"$fingerprint")"
  fi
  if [ -n "$runtime" ]; then
    summary="runtime $runtime"
  else
    echo "warning: no runtime in $fingerprint; $tag records none, so fwai-ios-due.sh falls back to comparing paths" >&2
    summary="no runtime recorded"
  fi
  local ident=()
  if ! git var GIT_COMMITTER_IDENT >/dev/null 2>&1; then
    ident=(-c "user.name=fwai release" -c "user.email=fwai-release@localhost")
  fi
  local messages=(-m "$summary" -m "$label build ${tag##*/}")
  [ -z "$source" ] || messages+=(-m "Source: $source")
  git ${ident[@]+"${ident[@]}"} tag -a "$tag" "${messages[@]}" "$commit"
}

# fwai_release_source <commit>: the dobig/fwai_code@<sha> a dobig/fwai-releases
# commit was published from (scripts/fwai-sync-release-repo.sh ends each one with
# "Source: dobig/fwai_code@<sha>"); empty for a commit of dobig/fwai_code itself.
fwai_release_source() {
  git log -1 --format=%b "$1" | sed -n 's/^Source: \(dobig\/fwai_code@[0-9a-f]\{40\}\)$/\1/p' | head -n 1
}
