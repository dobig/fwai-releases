# shellcheck shell=bash
# The commit a dev or preview build shows in Settings > About on its built-in bundle (#858).
#
# app.config.ts puts T3CODE_FWAI_MOBILE_COMMIT into the config's extra.fwai.commit, and the
# runtime fingerprint hashes the whole config, so a build that only set it would get a new runtime
# on every commit and take no update. The build therefore resolves its runtime first, without the
# commit, exactly as `scripts/fwai-mobile-update.sh publish` does, and hands it to expo-updates as
# EXPO_UPDATES_FINGERPRINT_OVERRIDE; only then is the commit set.

# fwai_mobile_build_runtime <platform>: the runtime of the app about to be built. Run it in
# apps/mobile with the stage's variables and APP_VARIANT exported.
fwai_mobile_build_runtime() {
  local resolved
  resolved="$(env -u T3CODE_FWAI_MOBILE_COMMIT -u EXPO_UPDATES_FINGERPRINT_OVERRIDE \
    node_modules/.bin/expo-updates runtimeversion:resolve --platform "$1")" || return 1
  # shellcheck disable=SC2016 # JavaScript, not shell.
  printf '%s' "$resolved" | node -e '
    const { runtimeVersion } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (typeof runtimeVersion !== "string" || !/^[0-9A-Za-z.-]{1,64}$/.test(runtimeVersion)) process.exit(1);
    process.stdout.write(runtimeVersion);
  '
}

# fwai_mobile_source_commit <commit>: the dobig/fwai_code commit a checkout was published from
# (scripts/lib/fwai-ios-tag.sh, fwai_release_source), or the commit itself in dobig/fwai_code.
fwai_mobile_source_commit() {
  local source
  source="$(fwai_release_source "$1")"
  if [ -n "$source" ]; then printf '%s' "${source##*@}"; else printf '%s' "$1"; fi
}

# fwai_mobile_embed_commit <runtime> <commit>: builds from here on record <runtime> and show <commit>.
fwai_mobile_embed_commit() {
  export EXPO_UPDATES_FINGERPRINT_OVERRIDE="$1" T3CODE_FWAI_MOBILE_COMMIT="$2"
}
