#!/usr/bin/env node
// Desktop hot updates: builds the web client and local server, packs, signs and publishes them as
// ota-* releases of dobig/fwai-releases, which ota.fwaii.com mirrors every 10 minutes and serves
// to the app. See docs/fwai/release.md "Desktop updates".

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
    /** Where `vp run build:desktop` leaves the bundle; tests point it elsewhere. */
    serverDist: yield* Config.String("FWAI_DESKTOP_SERVER_DIST").pipe(
      Config.withDefault(path.join(settings.root, BUNDLE_DIR)),
    ),
  };
});
type Settings = OtaSettings & { readonly serverDist: string };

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
  yield* run("gh", [
    "release",
    "download",
    full.tag_name,
    "-R",
    settings.repo,
    "-p",
    RELEASE_RUNTIME_ASSET,
    "-D",
    dir,
  ]);
  const record = yield* decodeJson(
    RuntimeRecord,
    yield* fs.readFileString(path.join(dir, RELEASE_RUNTIME_ASSET)),
    `${full.tag_name} ${RELEASE_RUNTIME_ASSET}`,
  );
  return { tag: full.tag_name, record };
}, Effect.scoped);

/**
 * Builds the bundle the way release.yml's JS bundle job does: the stage's endpoints, and the
 * release packages at the full release's version, which the local server reports. Those
 * package.json files are put back afterwards.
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
        "vp run build:desktop",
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
  const signer = yield* loadSigner(settings, DESKTOP_LEAF);
  const channel = channelForStage(stage);
  const { releases, histories } = yield* listDesktopReleases(settings);

  // The installed apps' runtime first: a bundle for any other one would reach nobody.
  const full = yield* fullReleaseRuntime(settings, releases, channel);
  const local = yield* computeDesktopRuntimeFingerprint({
    repoRoot: settings.root,
    version: full.record.version,
  });
  const runtimeVersion = full.record.fingerprint;
  const label = labelOf(channel, runtimeVersion);
  if (local.fingerprint !== runtimeVersion) {
    return yield* new DesktopNeedsFullReleaseError({
      reason: [
        `this checkout's desktop runtime ${local.fingerprint} is not ${full.tag}'s ${runtimeVersion}: ${changedRuntimeParts(full.record, local).join(", ")} changed.`,
        "Only a full release (a new version) ships that; a hot update would reach no installed app.",
      ].join("\n"),
    });
  }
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
  return yield* republish(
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
  return yield* republish(settings, signer, dir, json, meta.files, {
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
  return yield* republish(settings, signer, dir, encodeDesktopManifest(directive), [], {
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
}, Effect.scoped);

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
  Flag.withDescription("staging publishes to channel preview, prod to production."),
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
