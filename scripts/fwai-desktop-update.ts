#!/usr/bin/env node
// Desktop hot updates: builds the web client and local server, packs, signs and publishes them as
// ota-* releases of dobig/fwai-releases, which ota.fwaii.com mirrors every 10 minutes and serves
// to the app. See docs/fwai/release.md "Desktop updates".

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { FwaiDesktopRuntimeFingerprint } from "@t3tools/shared/fwaiDesktopRuntime";
import {
  DEV_BUILD_REF,
  DEV_BUILD_WORKFLOW,
  devBuildDecision,
  desktopRuntimeKey,
} from "./lib/fwai-desktop-dev-build.ts";
import { WorkflowRuns } from "./lib/fwai-dev-build-runs.ts";
import {
  computeDesktopRuntimeFingerprint,
  RELEASE_RUNTIME_ASSET,
} from "./lib/fwai-desktop-runtime-fingerprint.ts";
import {
  BUNDLE_DIR,
  buildDesktopManifest,
  changedRuntimeParts,
  commitOf,
  decodeDesktopReleaseNotes,
  DESKTOP_LEAF,
  desktopContentId,
  DesktopMetaFile,
  type DesktopRelease,
  type DesktopReleaseRecord,
  encodeDesktopManifest,
  encodeDesktopReleaseNotes,
  encodeDesktopResponse,
  fullReleaseOf,
  isShippedFile,
  MAX_RELEASE_ASSETS,
  packBundle,
  publishedDesktopResponseProblem,
  reissueDesktopManifest,
  rollBackToBuiltinManifest,
  signedDesktopManifestOf,
} from "./lib/fwai-desktop-update.ts";
import {
  createRelease,
  decodeJson,
  downloadRelease,
  fail,
  type GitHubRelease,
  issueLeaf as issueOtaLeaf,
  listReleases,
  loadSigner,
  newUpdateId,
  now,
  otaHistories,
  otaSettings,
  type OtaSettings,
  pruneDevReleases,
  readText,
  run,
  type Signer,
  SYNC_NOTE,
} from "./lib/fwai-ota-publisher.ts";
import {
  type Channel,
  channelForStage,
  encodeMeta,
  groupOf,
  type OtaFile,
  publishDecision,
  Stage,
  withdrawTarget,
} from "./lib/fwai-ota-release.ts";
import { releasePackageFiles } from "./lib/tagged-source-version.ts";

/** `publish` exits with this when the installed apps' runtime differs: only a full release ships it. */
export const NEEDS_FULL_RELEASE_EXIT_CODE = 3;
/** `due` exits 0 when due, 1 when not, 2 on error, as scripts/fwai-ios-due.sh does. */
const DUE_NOT_DUE_EXIT_CODE = 1;
const DUE_ERROR_EXIT_CODE = 2;

export class DesktopNeedsFullReleaseError extends Schema.TaggedError<DesktopNeedsFullReleaseError>()(
  "DesktopNeedsFullReleaseError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export const Settings = Effect.gen(function* () {
  const settings = yield* otaSettings(DESKTOP_LEAF);
  const path = yield* Path.Path;
  return {
    ...settings,
    /** Where `vp run --filter t3 build` leaves the bundle; tests point it elsewhere. */
    serverDist: yield* Config.String("FWAI_DESKTOP_SERVER_DIST").pipe(
      Config.withDefault(path.join(settings.root, BUNDLE_DIR)),
    ),
    /** The Actions run's summary, where a started fwai Dev build is reported. */
    summary: yield* Config.String("GITHUB_STEP_SUMMARY").pipe(Config.option),
  };
});
type Settings = OtaSettings & {
  readonly serverDist: string;
  readonly summary: Option.Option<string>;
};

/** The commit the manifest names: the pipeline's, or this checkout's. */
const sourceCommit = Effect.fn("sourceCommit")(function* (settings: Settings) {
  if (Option.isSome(settings.commit)) return settings.commit.value;
  return (yield* run("git", ["rev-parse", "HEAD"], { cwd: settings.root, capture: true })).trim();
});

const listDesktopReleases = Effect.fn("listDesktopReleases")(function* (settings: Settings) {
  const releases = yield* listReleases(settings);
  return { releases, histories: yield* otaHistories(releases, decodeDesktopReleaseNotes) };
});

const historyOf = (histories: ReadonlyMap<string, ReadonlyArray<DesktopRelease>>, group: string) =>
  histories.get(group) ?? [];

const labelOf = (channel: string, runtimeVersion: string) =>
  `${channel}/desktop runtime ${runtimeVersion.slice(0, 12)}`;

const isRuntimeFingerprint = Schema.is(FwaiDesktopRuntimeFingerprint);

const RuntimeRecord = Schema.Struct({
  format: Schema.Number,
  fingerprint: FwaiDesktopRuntimeFingerprint,
  version: Schema.String,
  commit: Schema.String,
  parts: Schema.Record(Schema.String, Schema.String),
});

type DesktopRuntimeRecordOf = typeof RuntimeRecord.Type;

/** The runtime record (fwai-desktop-runtime.json) of the channel's newest full release. */
const fullReleaseRuntime = Effect.fn("fullReleaseRuntime")(function* (
  settings: Settings,
  releases: ReadonlyArray<GitHubRelease>,
  channel: ReturnType<typeof channelForStage>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const full = fullReleaseOf(releases, channel);
  if (!full) {
    return yield* new DesktopNeedsFullReleaseError({
      reason: `no full desktop release on ${channel} yet: publish one before any hot update`,
    });
  }
  if (!(full.assets ?? []).some((asset) => asset.name === RELEASE_RUNTIME_ASSET)) {
    return yield* new DesktopNeedsFullReleaseError({
      reason: `${full.tag_name} has no ${RELEASE_RUNTIME_ASSET}: it was built before hot updates, so only a new full release can take them`,
    });
  }
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-desktop-runtime-" });
  yield* run(
    "gh",
    [
      "release",
      "download",
      full.tag_name,
      "-R",
      settings.repo,
      "-p",
      RELEASE_RUNTIME_ASSET,
      "-D",
      dir,
    ],
    { capture: true },
  );
  const record = yield* decodeJson(
    RuntimeRecord,
    yield* fs.readFileString(path.join(dir, RELEASE_RUNTIME_ASSET)),
    `${full.tag_name} ${RELEASE_RUNTIME_ASSET}`,
  );
  return { tag: full.tag_name, record };
}, Effect.scoped);

const DesktopPackage = Schema.Struct({ version: Schema.String });

const desktopPackageVersion = Effect.fn("desktopPackageVersion")(function* (settings: Settings) {
  const path = yield* Path.Path;
  const { version } = yield* decodeJson(
    DesktopPackage,
    yield* readText(path.join(settings.root, "apps/desktop/package.json"), "no apps/desktop"),
    "apps/desktop/package.json",
  );
  return version;
});

/**
 * A line in the log (an annotation in Actions) and in the run's summary. On stderr: `plan`'s
 * stdout is its mode alone.
 */
const report = Effect.fn("report")(function* (
  settings: Settings,
  level: "notice" | "warning",
  text: string,
) {
  yield* Console.error(settings.inActions ? `::${level}::${text}` : `${level}: ${text}`);
  if (Option.isSome(settings.summary)) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(settings.summary.value, `${text}\n\n`, { flag: "a" });
  }
});

/**
 * dev only, once this checkout's runtime is not the newest fwai Dev build's (or there is none): no
 * installed fwai Dev can take a hot update, so this starts one fwai Dev build for the runtime
 * instead, unless one for it is running or failed (docs/fwai/release.md, "Dev").
 */
const startDevBuildIfNeeded = Effect.fn("startDevBuildIfNeeded")(function* (
  settings: Settings,
  local: LocalRuntime,
  newest: DesktopRuntimeRecordOf | undefined,
) {
  const key = desktopRuntimeKey(local);
  const runs = yield* decodeJson(
    WorkflowRuns,
    yield* run(
      "gh",
      [
        "api",
        `repos/${settings.repo}/actions/workflows/${DEV_BUILD_WORKFLOW}/runs?branch=${DEV_BUILD_REF}&event=workflow_dispatch&per_page=100`,
      ],
      { capture: true },
    ),
    `${DEV_BUILD_WORKFLOW} runs of ${settings.repo}`,
  );
  const decision = devBuildDecision({
    key,
    newestBuildKey: newest === undefined ? undefined : desktopRuntimeKey(newest),
    runs: runs.workflow_runs,
  });
  switch (decision.kind) {
    case "unchanged":
      return;
    case "running":
      return yield* report(
        settings,
        "notice",
        `A fwai Dev build for desktop runtime ${key} is already running: ${decision.url}`,
      );
    case "failed":
      return yield* report(
        settings,
        "warning",
        `The fwai Dev build for desktop runtime ${key} failed: ${decision.url}. It is not started again: re-run it there.`,
      );
    case "start":
      yield* run(
        "gh",
        [
          "workflow",
          "run",
          DEV_BUILD_WORKFLOW,
          "-R",
          settings.repo,
          "--ref",
          DEV_BUILD_REF,
          "-f",
          `runtime=${key}`,
        ],
        { capture: true },
      );
      return yield* report(
        settings,
        "notice",
        [
          `Started a fwai Dev build for desktop runtime ${key}: https://github.com/${settings.repo}/actions/workflows/${DEV_BUILD_WORKFLOW}?query=branch%3A${DEV_BUILD_REF}.`,
          `When it finishes, the newest vX.Y.Z-dev.* draft at https://github.com/${settings.repo}/releases has the installers (fwai-devstage-<version>-arm64.dmg and -x64.dmg); installed fwai Dev apps need it installed by hand once.`,
        ].join(" "),
      );
  }
});

type LocalRuntime = Effect.Success<ReturnType<typeof computeDesktopRuntimeFingerprint>>;
type FullReleaseRuntime = Effect.Success<ReturnType<typeof fullReleaseRuntime>>;

const runtimeMismatch = (full: FullReleaseRuntime, local: LocalRuntime) =>
  local.fingerprint === full.record.fingerprint
    ? undefined
    : new DesktopNeedsFullReleaseError({
        reason: [
          `this checkout's desktop runtime ${local.fingerprint} is not ${full.tag}'s ${full.record.fingerprint}: ${changedRuntimeParts(full.record, local).join(", ")} changed.`,
          "Only a full release (a new version) ships that; a hot update would reach no installed app.",
        ].join("\n"),
      });

/** This checkout's desktop runtime at `version` (the package's own when there is no release). */
const localRuntime = Effect.fn("localRuntime")(function* (
  settings: Settings,
  version: string | undefined,
) {
  return yield* computeDesktopRuntimeFingerprint({
    repoRoot: settings.root,
    version: version ?? (yield* desktopPackageVersion(settings)),
  });
});

/**
 * The stage's full release, once this checkout's runtime is the one its apps run. On dev, when it
 * is not, a fwai Dev build for this runtime is started first (startDevBuildIfNeeded).
 */
const installedRuntime = Effect.fn("installedRuntime")(function* (
  settings: Settings,
  releases: ReadonlyArray<GitHubRelease>,
  stage: Stage,
) {
  const full = yield* fullReleaseRuntime(settings, releases, channelForStage(stage)).pipe(
    Effect.catchTags({
      DesktopNeedsFullReleaseError: (error) =>
        (stage === "dev"
          ? localRuntime(settings, undefined).pipe(
              Effect.flatMap((local) => startDevBuildIfNeeded(settings, local, undefined)),
            )
          : Effect.void
        ).pipe(Effect.andThen(Effect.fail(error))),
    }),
  );
  const local = yield* localRuntime(settings, full.record.version);
  const mismatch = runtimeMismatch(full, local);
  if (mismatch === undefined) return full;
  if (stage === "dev") yield* startDevBuildIfNeeded(settings, local, full.record);
  return yield* mismatch;
});

/**
 * Builds the bundle the way release.yml's JS bundle job does: the stage's endpoints, and the
 * release packages at the full release's version, which the local server reports. Those
 * package.json files are put back afterwards. Only the server and its web client: the Electron
 * shell is not in the bundle, and its build needs libsecret headers the Linux runners lack.
 */
const buildBundle = Effect.fn("buildBundle")(function* (
  settings: Settings,
  stage: Stage,
  version: string,
) {
  yield* run(
    "bash",
    [
      "-c",
      [
        "set -euo pipefail",
        '. scripts/lib/fwai-stage.sh && fwai_load_stage "$1"',
        'version="$2"; shift 2',
        'git diff --quiet HEAD -- "$@" || { echo "$*: commit or discard these first; the build sets their version" >&2; exit 1; }',
        "trap 'git checkout -q HEAD -- \"$@\"' EXIT",
        'node scripts/update-release-package-versions.ts "$version"',
        "vp run --filter t3 build",
        'grep -rqF "$T3CODE_RELAY_URL" apps/server/dist/client/assets || { echo "the web client has no relay URL" >&2; exit 1; }',
      ].join("\n"),
      "fwai-desktop-update-build",
      stage,
      version,
      ...releasePackageFiles,
    ],
    { cwd: settings.root },
  );
});

/** Every shipped file of the built bundle, by its path in the bundle. */
const readBundle = Effect.fn("readBundle")(function* (settings: Settings) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(path.join(settings.serverDist, "client", "index.html")))) {
    return yield* fail(`${settings.serverDist} has no client/index.html: the build left no bundle`);
  }
  const files = [];
  for (const name of (yield* fs.readDirectory(settings.serverDist, {
    recursive: true,
  })).toSorted()) {
    const file = path.join(settings.serverDist, name);
    const relative = name.split(path.sep).join("/");
    if ((yield* fs.stat(file)).type !== "File" || !isShippedFile(relative)) continue;
    files.push({ path: `${BUNDLE_DIR}/${relative}`, bytes: yield* fs.readFile(file) });
  }
  return files;
});

/**
 * Downloads a published release into `dir` and returns what it carries once the app would take it
 * for `expected`'s group: only then may it be signed again.
 */
const downloadVerifiedRelease = Effect.fn("downloadVerifiedRelease")(function* (
  settings: Settings,
  tag: string,
  dir: string,
  expected: { readonly channel: Channel; readonly runtimeVersion: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { meta, manifest } = yield* downloadRelease(settings, tag, dir, DesktopMetaFile);
  const rootPem = yield* readText(settings.rootCert, `no root certificate at ${settings.rootCert}`);
  const assets = new Map<string, Uint8Array>();
  for (const file of meta.files)
    assets.set(file.name, yield* fs.readFile(path.join(dir, file.name)));
  const problem = publishedDesktopResponseProblem({
    response: manifest,
    rootPem,
    now: (yield* now).date,
    expected,
    readAsset: (name) => assets.get(name),
  });
  const signed = signedDesktopManifestOf(manifest);
  if (problem !== undefined || signed === undefined) {
    return yield* fail(
      `${tag}: ${problem ?? "no manifest"}; the app would not take it, so it is not signed again`,
    );
  }
  return { meta, signed };
});

/** Writes manifest + meta.json into a release directory and publishes it as a new release. */
const republish = Effect.fn("republish")(function* (
  settings: Settings,
  signer: Signer,
  dir: string,
  manifestJson: string,
  files: ReadonlyArray<OtaFile>,
  record: DesktopReleaseRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(
    path.join(dir, "manifest"),
    encodeDesktopResponse(manifestJson, signer),
  );
  yield* fs.writeFileString(path.join(dir, "meta.json"), encodeMeta({ ...record, files }));
  return yield* createRelease(settings, dir, record, encodeDesktopReleaseNotes(record));
});

const notice = (settings: Settings, text: string) =>
  Console.log(`${settings.inActions ? "::notice::" : ""}${text}`);

export const publish = Effect.fn("publish")(function* (stage: Stage, force: boolean) {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(settings.rootCert))) {
    yield* notice(
      settings,
      `desktop updates are not set up (no ${settings.rootCert}); nothing published. See docs/fwai/release.md.`,
    );
    return undefined;
  }
  const channel = channelForStage(stage);
  const { releases, histories } = yield* listDesktopReleases(settings);

  // The installed apps' runtime first: a bundle for any other one would reach nobody.
  const full = yield* installedRuntime(settings, releases, stage);
  // After the runtime check, so a dev build starts on a machine without the signing key too.
  const signer = yield* loadSigner(settings, DESKTOP_LEAF);
  const runtimeVersion = full.record.fingerprint;
  const label = labelOf(channel, runtimeVersion);
  yield* Console.log(`${label}: ${full.tag} ${full.record.version}`);

  const history = historyOf(histories, groupOf({ channel, platform: "desktop", runtimeVersion }));
  const commit = yield* sourceCommit(settings);
  const appsRunBuiltin = history[0] === undefined || history[0].record.type === "directive";
  if (!force && appsRunBuiltin && commit === commitOf(full.record.commit)) {
    yield* notice(settings, `${label}: ${full.tag} was built from this commit; nothing to publish`);
    return undefined;
  }

  yield* buildBundle(settings, stage, full.record.version);
  const bundle = yield* readBundle(settings);
  const packed = packBundle(bundle);
  if (packed.releaseAssetCount > MAX_RELEASE_ASSETS) {
    return yield* fail(
      `${packed.releaseAssetCount} release assets, over the ${MAX_RELEASE_ASSETS} allowed`,
    );
  }
  const contentId = desktopContentId(bundle);
  const decision = publishDecision(history, contentId);
  if (decision !== "publish" && !force) {
    yield* notice(
      settings,
      decision === "live"
        ? `${label}: unchanged since ${history[0]?.tag}; nothing to publish`
        : `${label}: this content was withdrawn; not publishing it again (--force to override)`,
    );
    return undefined;
  }

  const work = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-desktop-update-" });
  for (const asset of packed.assets) {
    yield* fs.writeFile(path.join(work, asset.file.name), asset.bytes);
    if (asset.gzip) yield* fs.writeFile(path.join(work, `${asset.file.name}.gz`), asset.gzip);
  }
  const createdAt = (yield* now).iso;
  const manifest = buildDesktopManifest({
    id: yield* newUpdateId,
    channel,
    runtimeVersion,
    createdAt,
    commit,
    version: full.record.version,
    packed,
  });
  yield* Console.log(
    `${label}: ${packed.files.length} files in ${packed.assets.length} assets (${packed.releaseAssetCount} uploads)`,
  );
  const tag = yield* republish(
    settings,
    signer,
    work,
    encodeDesktopManifest(manifest),
    packed.assets.map((asset) => asset.file),
    {
      kind: "publish",
      type: "manifest",
      channel,
      platform: "desktop",
      runtimeVersion,
      createdAt,
      contentId,
      withdrawn: null,
      commit,
    },
  );
  if (stage === "dev") yield* pruneDevReleases(settings, decodeDesktopReleaseNotes);
  return tag;
}, Effect.scoped);

export const withdraw = Effect.fn("withdraw")(function* (stage: Stage, runtimeVersion: string) {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  if (!isRuntimeFingerprint(runtimeVersion)) {
    return yield* fail(`${runtimeVersion} is not a desktop runtime fingerprint; see list`);
  }
  const signer = yield* loadSigner(settings, DESKTOP_LEAF);
  const channel = channelForStage(stage);
  const history = historyOf(
    (yield* listDesktopReleases(settings)).histories,
    groupOf({ channel, platform: "desktop", runtimeVersion }),
  );
  const live = history[0];
  const target = withdrawTarget(history);
  if (!live || !target) {
    return yield* fail(
      `${labelOf(channel, runtimeVersion)}: no earlier update to go back to; use rollback to return to the app's built-in one`,
    );
  }
  yield* Console.log(`withdrawing ${live.tag}; going back to the content of ${target.tag}`);
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-desktop-withdraw-" });
  const { meta, signed } = yield* downloadVerifiedRelease(settings, target.tag, dir, {
    channel,
    runtimeVersion,
  });
  const createdAt = (yield* now).iso;
  // A new id and createdAt: the app only moves to an update newer than the one it runs.
  const json = reissueDesktopManifest(signed, yield* newUpdateId, createdAt);
  if (json === undefined) return yield* fail(`${target.tag}: its manifest is not a desktop update`);
  const tag = yield* republish(settings, signer, dir, json, meta.files, {
    kind: "withdraw",
    type: "manifest",
    channel,
    platform: "desktop",
    runtimeVersion,
    createdAt,
    contentId: target.record.contentId,
    withdrawn: live.record.contentId,
    commit: yield* sourceCommit(settings),
  });
  if (stage === "dev") yield* pruneDevReleases(settings, decodeDesktopReleaseNotes);
  return tag;
}, Effect.scoped);

export const rollback = Effect.fn("rollback")(function* (stage: Stage, runtimeVersion: string) {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  if (!isRuntimeFingerprint(runtimeVersion)) {
    return yield* fail(`${runtimeVersion} is not a desktop runtime fingerprint; see list`);
  }
  const signer = yield* loadSigner(settings, DESKTOP_LEAF);
  const channel = channelForStage(stage);
  const live = historyOf(
    (yield* listDesktopReleases(settings)).histories,
    groupOf({ channel, platform: "desktop", runtimeVersion }),
  )[0];
  const createdAt = (yield* now).iso;
  const commit = yield* sourceCommit(settings);
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-desktop-rollback-" });
  const directive = rollBackToBuiltinManifest({
    id: yield* newUpdateId,
    channel,
    runtimeVersion,
    createdAt,
    commit,
  });
  const tag = yield* republish(settings, signer, dir, encodeDesktopManifest(directive), [], {
    kind: "rollback",
    type: "directive",
    channel,
    platform: "desktop",
    runtimeVersion,
    createdAt,
    contentId: null,
    withdrawn: live?.record.contentId ?? null,
    commit,
  });
  if (stage === "dev") yield* pruneDevReleases(settings, decodeDesktopReleaseNotes);
  return tag;
}, Effect.scoped);

/**
 * Whether this checkout needs a full release to reach the channel's installed apps: one line,
 * `due: …` when its runtime is not the newest full release's, `not due: …` when it is.
 */
export const due = Effect.fn("due")(function* (stage: Stage) {
  const settings = yield* Settings;
  const channel = channelForStage(stage);
  const releases = yield* listReleases(settings);
  return yield* fullReleaseRuntime(settings, releases, channel).pipe(
    Effect.flatMap((full) =>
      computeDesktopRuntimeFingerprint({
        repoRoot: settings.root,
        version: full.record.version,
      }).pipe(
        Effect.map((local) =>
          local.fingerprint === full.record.fingerprint
            ? `not due: desktop runtime ${local.fingerprint.slice(0, 12)} is ${full.tag}'s; a hot update can ship the changes`
            : `due: desktop runtime ${local.fingerprint.slice(0, 12)} is not ${full.tag}'s ${full.record.fingerprint.slice(0, 12)}: ${changedRuntimeParts(full.record, local).join(", ")} changed`,
        ),
      ),
    ),
    Effect.catchTags({
      DesktopNeedsFullReleaseError: (error) => Effect.succeed(`due: ${error.reason}`),
    }),
  );
});

export const list = Effect.fn("list")(function* (stage: Stage) {
  const settings = yield* Settings;
  const channel = channelForStage(stage);
  const { releases, histories } = yield* listDesktopReleases(settings);
  const full = fullReleaseOf(releases, channel);
  yield* Console.log(
    full ? `full release on ${channel}: ${full.tag_name}` : `no full release on ${channel}`,
  );
  let any = false;
  for (const [group, history] of histories) {
    const live = history[0];
    if (!live || live.record.channel !== channel) continue;
    any = true;
    const what =
      live.record.type === "directive"
        ? "rollBackToBuiltin"
        : `content ${live.record.contentId?.slice(0, 12)}`;
    yield* Console.log(
      `${group}  ${live.tag}  ${live.record.kind}  ${what}  ${live.record.createdAt}`,
    );
  }
  if (!any) yield* Console.log(`no desktop updates published on ${channel}`);
  yield* Console.log(SYNC_NOTE);
});

/**
 * What a push ships besides its services: `full` (prod's new version: installers, no hot update),
 * `hot` (a hot update for the installed apps) or `skip` (staging apps run another runtime: nothing).
 */
type ReleasePlan = "full" | "hot" | "skip";

/**
 * Decides before anything deploys. prod goes by this checkout's version (apps/desktop/package.json):
 * not released yet is a full release; released with the desktop runtime unchanged is a hot update;
 * released with another runtime fails. staging and dev: a hot update when their apps' runtime is
 * this one, else nothing (on dev, a fwai Dev build).
 */
export const plan = Effect.fn("plan")(function* (stage: Stage) {
  const settings = yield* Settings;
  const path = yield* Path.Path;
  const releases = yield* listReleases(settings);
  const decided = (mode: ReleasePlan, why: string) =>
    Console.error(why).pipe(Effect.andThen(Console.log(mode)), Effect.as(mode));
  if (stage !== "prod") {
    return yield* installedRuntime(settings, releases, stage).pipe(
      Effect.flatMap((full) =>
        decided("hot", `${full.tag}'s desktop runtime is this checkout's: a hot update`),
      ),
      Effect.catchTags({
        DesktopNeedsFullReleaseError: (error) =>
          decided("skip", `no desktop hot update: ${error.reason}`),
      }),
    );
  }
  const { version } = yield* decodeJson(
    DesktopPackage,
    yield* readText(path.join(settings.root, "apps/desktop/package.json"), "no apps/desktop"),
    "apps/desktop/package.json",
  );
  const tag = `v${version}`;
  if (!releases.some((release) => release.tag_name === tag)) {
    return yield* decided("full", `${tag} is not released yet: a full release, no hot update`);
  }
  const full = yield* installedRuntime(settings, releases, "prod").pipe(
    Effect.catchTags({
      DesktopNeedsFullReleaseError: (error) =>
        Effect.fail(
          new DesktopNeedsFullReleaseError({
            reason: `${tag} is already released, and ${error.reason}\nBump the version (node scripts/update-release-package-versions.ts X.Y.Z) in a PR, then promote again.`,
          }),
        ),
    }),
  );
  if (full.tag !== tag) {
    return yield* new DesktopNeedsFullReleaseError({
      reason: `${tag} is released, but the newest full release is ${full.tag}: set apps/desktop/package.json to a new version`,
    });
  }
  return yield* decided(
    "hot",
    `${tag} is released and its desktop runtime is unchanged: a hot update, no installers`,
  );
});

/** Decrypts the root key into memory and issues a 180-day desktop signing certificate. */
export const issueLeaf = Effect.fn("issueLeaf")(function* (
  rootKeyFile: string,
  identity: Option.Option<string>,
) {
  yield* issueOtaLeaf(yield* Settings, DESKTOP_LEAF, rootKeyFile, identity);
});

/**
 * New signing certificate, then every live desktop manifest and directive re-signed with it. Each
 * live release is checked first, so a bad one changes nothing.
 */
export const rotate = Effect.fn("rotate")(function* (
  rootKeyFile: string,
  identity: Option.Option<string>,
) {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  const resign = [];
  for (const [group, history] of (yield* listDesktopReleases(settings)).histories) {
    const live = history[0];
    if (!live) continue;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-desktop-rotate-" });
    const release = yield* downloadVerifiedRelease(settings, live.tag, dir, live.record);
    resign.push({ group, live, dir, ...release });
  }
  yield* issueLeaf(rootKeyFile, identity);
  const signer = yield* loadSigner(settings, DESKTOP_LEAF);
  for (const { group, live, dir, meta, signed } of resign) {
    yield* Console.log(`${group}: re-signing ${live.tag}`);
    yield* republish(settings, signer, dir, signed, meta.files, {
      ...live.record,
      kind: "rotate",
      createdAt: (yield* now).iso,
      withdrawn: null,
      commit: yield* sourceCommit(settings),
    });
  }
}, Effect.scoped);

const stageFlag = Flag.Literals("stage", Stage.literals).pipe(
  Flag.withDescription(
    "dev publishes to channel dev (newest 3 releases kept per group), staging to preview, prod to production.",
  ),
);
const runtimeFlag = Flag.String("runtime").pipe(
  Flag.withDescription("The desktop runtime fingerprint of the group; see list."),
);
const rootKeyFlag = Flag.String("root-key").pipe(
  Flag.withDescription("The age-encrypted root private key (fwai-mobile-update.sh init-root)."),
);
const identityFlag = Flag.String("identity").pipe(
  Flag.withDescription("age identity file; without it age asks for the passphrase."),
  Flag.optional,
);

export const command = Command.make("fwai-desktop-update").pipe(
  Command.withDescription("Build, sign and publish desktop hot updates (docs/fwai/release.md)."),
  Command.withSubcommands([
    Command.make(
      "publish",
      {
        stage: stageFlag,
        force: Flag.Boolean("force").pipe(
          Flag.withDescription(
            "Publish even if the content is live, was withdrawn or is the full release's.",
          ),
          Flag.withDefault(false),
        ),
      },
      ({ stage, force }) => publish(stage, force),
    ).pipe(
      Command.withDescription(
        `Build, sign and publish the current code as an update; exits ${NEEDS_FULL_RELEASE_EXIT_CODE} when only a full release can ship it.`,
      ),
    ),
    Command.make("withdraw", { stage: stageFlag, runtime: runtimeFlag }, ({ stage, runtime }) =>
      withdraw(stage, runtime),
    ).pipe(Command.withDescription("Send the group back to its previous update.")),
    Command.make("rollback", { stage: stageFlag, runtime: runtimeFlag }, ({ stage, runtime }) =>
      rollback(stage, runtime),
    ).pipe(Command.withDescription("Send the group back to the web client and server in the app.")),
    Command.make("due", { stage: stageFlag }, ({ stage }) =>
      due(stage).pipe(
        Effect.flatMap((line) =>
          Console.log(line).pipe(
            Effect.andThen(
              Effect.sync(() => {
                process.exitCode = line.startsWith("due: ") ? 0 : DUE_NOT_DUE_EXIT_CODE;
              }),
            ),
          ),
        ),
        // One line for scripts/fwai-promote-changes.sh, never a trace.
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          const message = error instanceof Error ? error.message : String(error);
          return Console.error(`error: ${message.split("\n")[0]}`).pipe(
            Effect.andThen(
              Effect.sync(() => {
                process.exitCode = DUE_ERROR_EXIT_CODE;
              }),
            ),
          );
        }),
      ),
    ).pipe(
      Command.withDescription(
        "Print whether this checkout needs a full release for the channel's installed apps.",
      ),
    ),
    Command.make("list", { stage: stageFlag }, ({ stage }) => list(stage)).pipe(
      Command.withDescription("Show the channel's full release and each group's live release."),
    ),
    Command.make(
      "issue-leaf",
      { rootKey: rootKeyFlag, identity: identityFlag },
      ({ rootKey, identity }) => issueLeaf(rootKey, identity),
    ).pipe(Command.withDescription("Issue a 180-day desktop signing certificate from the root.")),
    Command.make(
      "rotate",
      { rootKey: rootKeyFlag, identity: identityFlag },
      ({ rootKey, identity }) => rotate(rootKey, identity),
    ).pipe(Command.withDescription("issue-leaf, then re-sign every live desktop update with it.")),
    Command.make("plan", { stage: stageFlag }, ({ stage }) => plan(stage)).pipe(
      Command.withDescription(
        `Print what a push ships: full, hot or skip; exits ${NEEDS_FULL_RELEASE_EXIT_CODE} when prod must bump the version.`,
      ),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.catchTags({
      DesktopNeedsFullReleaseError: (error) =>
        Console.error(`needs a full release: ${error.reason}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = NEEDS_FULL_RELEASE_EXIT_CODE;
            }),
          ),
        ),
    }),
    Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
    NodeRuntime.runMain,
  );
}
