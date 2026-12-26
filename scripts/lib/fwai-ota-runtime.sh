# shellcheck shell=bash
# fwai_ota_runtime_check <stage> <platform> <runtimeVersion>
# Has the stage's OTA channel (staging: preview, prod: production) an update for
# this runtime? `scripts/fwai-mobile-update.sh publish` makes each one an ota-*
# release of dobig/fwai-releases (FWAI_RELEASE_REPO) whose notes record its
# channel, platform and runtimeVersion, so a store build whose runtime has none
# would take no OTA update until one is published for it. Prints one line saying
# why; returns 0 when there is one, 1 when not, 2 when the releases cannot be read.
fwai_ota_runtime_check() {
  local stage="$1" platform="$2" runtime="$3" channel releases
  case "$stage" in
    prod) channel=production ;;
    staging) channel=preview ;;
    *) echo "unknown stage '$stage'" >&2; return 2 ;;
  esac
  releases="$(gh api --paginate --slurp "repos/${FWAI_RELEASE_REPO:-dobig/fwai-releases}/releases?per_page=100")" ||
    { echo "could not list the releases of ${FWAI_RELEASE_REPO:-dobig/fwai-releases}" >&2; return 2; }
  # shellcheck disable=SC2016 # JavaScript, not shell.
  printf '%s' "$releases" | node -e '
    const [channel, platform, runtime] = process.argv.slice(1);
    let pages;
    try {
      pages = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    } catch {
      console.error("the release list is not JSON");
      process.exit(2);
    }
    // The newest release of each runtime, as scripts/lib/fwai-mobile-update.ts records them.
    const groups = new Map();
    for (const release of pages.flat()) {
      if (release.draft || !String(release.tag_name).startsWith("ota-")) continue;
      const json = /<!-- fwai-ota (\{.*\}) -->/.exec(release.body ?? "")?.[1];
      let record;
      try {
        record = json === undefined ? undefined : JSON.parse(json);
      } catch {}
      if (record?.channel !== channel || record.platform !== platform) continue;
      const newest = groups.get(record.runtimeVersion);
      if (!newest || record.createdAt > newest.record.createdAt) {
        groups.set(record.runtimeVersion, { tag: release.tag_name, record });
      }
    }
    const label = `${channel}/${platform}`;
    const live = groups.get(runtime);
    if (live) {
      console.log(`${label} has updates for runtime ${runtime}: newest ${live.tag} (${live.record.kind}, ${live.record.createdAt})`);
      process.exit(0);
    }
    const known = [...groups.values()]
      .toSorted((a, b) => (a.record.createdAt < b.record.createdAt ? 1 : -1))
      .slice(0, 4)
      .map((each) => `${each.record.runtimeVersion} (${each.record.createdAt})`);
    console.log(
      `no ${label} update was published for runtime ${runtime}; ` +
        (known.length ? `newest runtimes there: ${known.join(", ")}` : "the channel has none"),
    );
    process.exit(1);
  ' "$channel" "$platform" "$runtime"
}
