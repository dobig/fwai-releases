#!/usr/bin/env node
// Mobile over-the-air updates: builds, signs and publishes them as ota-*
// releases of dobig/fwai-releases, which ota.fwaii.com mirrors every 10 minutes
// and serves to the app. See docs/fwai/release.md "Mobile updates (OTA)".

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import {
  buildManifest,
  channelForStage,
  APP_ENV_FILES,
  App,
  contentIdOf,
  describeFile,
  encodeManifest,
  encodeMeta,
  encodeReleaseNotes,
  encodeSignedResponse,
  generateRsaKeyPem,
  groupOf,
  gzip,
  LEAF_EXTENSIONS,
  LEAF_SUBJECT,
  LEAF_USAGE,
  manifestAsset,
  md5Hex,
  MetaFile,
  mobileEnv,
  type OtaFile,
  type OtaRelease,
  opensslConfig,
  parseEnvFile,
  Platform,
  publishDecision,
  publishTargets,
  type ReleaseRecord,
  ROOT_DAYS,
  ROOT_EXTENSIONS,
  ROOT_SUBJECT,
  reissueManifest,
  rollBackToEmbeddedDirective,
  type SignedBody,
  signedBodyOf,
  type Signer,
  Stage,
  unknownRuntimeGroups,
  withdrawTarget,
  decodeReleaseNotes,
} from "./lib/fwai-mobile-update.ts";
import {
  createRelease,
  decodeJson,
  downloadRelease as downloadOtaRelease,
  issueLeaf as issueOtaLeaf,
  type LeafProfile,
  listReleases,
  loadSigner as loadOtaSigner,
  newUpdateId,
  now,
  otaHistories,
  otaSettings,
  type OtaSettings,
  pruneDevReleases,
  randomSerial,
  readText,
  run,
  signLeaf as signOtaLeaf,
  SYNC_NOTE,
  writeLeaf,
} from "./lib/fwai-ota-publisher.ts";
import {
  devBuildDecision,
  devBuildDispatchArgs,
  devBuildReport,
  devBuildTagPrefix,
  devBuildWorkflow,
  GitRefs,
  newestDevBuildTag,
  runtimeOfTagMessage,
} from "./lib/fwai-mobile-dev-build.ts";
import { WorkflowRuns } from "./lib/fwai-dev-build-runs.ts";

export { writeLeaf };

export class MobileUpdateError extends Schema.TaggedError<MobileUpdateError>()(
  "MobileUpdateError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const fail = (reason: string) => Effect.fail(new MobileUpdateError({ reason }));

const MOBILE_LEAF: LeafProfile = {
  label: "mobile update",
  dir: "mobile-updates",
  subject: LEAF_SUBJECT,
  extensions: LEAF_EXTENSIONS,
  usage: LEAF_USAGE,
};

export const Settings = otaSettings(MOBILE_LEAF);
type Settings = OtaSettings;

/** The app's identity variables (APP_ENV_FILES), the same ones its store build uses. */
const appEnvOf = Effect.fn("appEnvOf")(function* (settings: Settings, app: App) {
  const relative = APP_ENV_FILES[app];
  if (relative === undefined) return {};
  const file = (yield* Path.Path).join(settings.root, relative);
  const env = parseEnvFile(yield* readText(file, `no ${file}`));
  if (!env) return yield* fail(`${file}: every line must be a plain KEY=VALUE`);
  return env;
});

/** Runs an apps/mobile binary with the stage's build variables (scripts/lib/fwai-stage.sh) and the app's. */
const runMobile = Effect.fn("runMobile")(function* (
  settings: Settings,
  stage: Stage,
  appEnv: Readonly<Record<string, string>>,
  bin: string,
  args: ReadonlyArray<string>,
  capture: boolean,
) {
  const path = yield* Path.Path;
  return yield* run(
    "bash",
    [
      "-c",
      '. "$1" && fwai_load_stage "$2" && shift 2 && exec "$@"',
      "bash",
      path.join(settings.root, "scripts/lib/fwai-stage.sh"),
      stage,
      `node_modules/.bin/${bin}`,
      ...args,
    ],
    {
      cwd: path.join(settings.root, "apps/mobile"),
      env: mobileEnv(stage, appEnv),
      capture,
    },
  );
});

/** The signing certificate and key, refused when the app would not trust them or they expire soon. */
export const loadSigner = (settings: Settings) => loadOtaSigner(settings, MOBILE_LEAF);

/** Every ota-* release this tool made: an old group's live release can be far down the list. */
const listOtaReleases = Effect.fn("listOtaReleases")(function* (settings: Settings) {
  return yield* otaHistories(yield* listReleases(settings), decodeReleaseNotes);
});

const historyOf = (histories: ReadonlyMap<string, ReadonlyArray<OtaRelease>>, group: string) =>
  histories.get(group) ?? [];

/** Downloads a published release and checks every file against its meta.json. */
const downloadRelease = Effect.fn("downloadRelease")(function* (
  settings: Settings,
  tag: string,
  dir: string,
) {
  const { meta, manifest } = yield* downloadOtaRelease(settings, tag, dir, MetaFile);
  const signed = signedBodyOf(manifest);
  if (!signed) return yield* fail(`${tag}: manifest is not a signed update response`);
  return { meta, signed };
});

/** Writes manifest + meta.json over a downloaded release and publishes it as a new one. */
const republish = Effect.fn("republish")(function* (
  settings: Settings,
  signer: Signer,
  dir: string,
  signed: SignedBody,
  files: ReadonlyArray<OtaFile>,
  record: ReleaseRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(path.join(dir, "manifest"), encodeSignedResponse(signed, signer));
  yield* fs.writeFileString(path.join(dir, "meta.json"), encodeMeta({ ...record, files }));
  return yield* createRelease(settings, dir, record, encodeReleaseNotes(record));
});

const ExportMetadata = Schema.Struct({
  fileMetadata: Schema.Record(
    Schema.String,
    Schema.Struct({
      bundle: Schema.String,
      assets: Schema.Array(Schema.Struct({ path: Schema.String, ext: Schema.String })),
    }),
  ),
});

const RuntimeVersion = Schema.Struct({
  runtimeVersion: Schema.String.check(Schema.isPattern(/^[0-9A-Za-z.-]{1,64}$/)),
});

/** The group's name in messages: channel/platform, plus the app when it is not the main one. */
const labelOf = (target: { channel: string; platform: Platform; app: App }) =>
  `${target.channel}/${target.platform}${target.app === "main" ? "" : ` (${target.app})`}`;

/** The runtimeVersion (expo-updates fingerprint) the matching installed app reports. */
const resolveRuntime = Effect.fn("resolveRuntime")(function* (
  settings: Settings,
  stage: Stage,
  appEnv: Readonly<Record<string, string>>,
  platform: Platform,
) {
  const { runtimeVersion } = yield* decodeJson(
    RuntimeVersion,
    yield* runMobile(
      settings,
      stage,
      appEnv,
      "expo-updates",
      ["runtimeversion:resolve", "--platform", platform],
      true,
    ),
    "expo-updates runtimeversion:resolve",
  );
  return runtimeVersion;
});

const publishPlatform = Effect.fn("publishPlatform")(function* (
  settings: Settings,
  signer: Signer,
  histories: ReadonlyMap<string, ReadonlyArray<OtaRelease>>,
  stage: Stage,
  app: App,
  appEnv: Readonly<Record<string, string>>,
  platform: Platform,
  runtimeVersion: string,
  expoClient: unknown,
  force: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const channel = channelForStage(stage);
  const label = labelOf({ channel, platform, app });

  const work = yield* fs.makeTempDirectoryScoped({ prefix: `fwai-ota-${platform}-` });
  const exportDir = path.join(work, "export");
  const releaseDir = path.join(work, "release");
  yield* runMobile(
    settings,
    stage,
    appEnv,
    "expo",
    ["export", "--platform", platform, "--output-dir", exportDir],
    false,
  );
  const exported = (yield* decodeJson(
    ExportMetadata,
    yield* fs.readFileString(path.join(exportDir, "metadata.json")),
    "expo export metadata.json",
  )).fileMetadata[platform];
  if (!exported) return yield* fail(`expo export wrote no ${platform} bundle`);

  yield* fs.makeDirectory(releaseDir);
  const files = new Map<string, OtaFile>();
  const addFile = Effect.fn("addFile")(function* (relative: string) {
    const bytes = yield* fs.readFile(path.join(exportDir, relative));
    const file = describeFile(bytes);
    if (!files.has(file.name)) {
      files.set(file.name, file);
      yield* fs.writeFile(path.join(releaseDir, file.name), bytes);
      yield* fs.writeFile(path.join(releaseDir, `${file.name}.gz`), gzip(bytes));
    }
    return { file, key: md5Hex(bytes) };
  });
  const bundle = yield* addFile(exported.bundle);
  const assets = [];
  for (const asset of exported.assets) {
    const { file, key } = yield* addFile(asset.path);
    assets.push(manifestAsset(file, key, asset.ext));
  }

  const createdAt = (yield* now).iso;
  const manifest = buildManifest({
    id: yield* newUpdateId,
    createdAt,
    runtimeVersion,
    launchAsset: manifestAsset(bundle.file, bundle.key, undefined),
    assets,
    expoClient,
    commit: channel === "production" ? null : Option.getOrNull(settings.commit),
  });
  const contentId = contentIdOf({ bundleFile: path.basename(exported.bundle), assets, expoClient });
  const history = historyOf(histories, groupOf({ channel, platform, runtimeVersion }));
  const decision = publishDecision(history, contentId);
  if (decision !== "publish" && !force) {
    yield* Console.log(
      (settings.inActions ? "::notice::" : "") +
        (decision === "live"
          ? `${label}: unchanged since ${history[0]?.tag}; nothing to publish`
          : `${label}: this content was withdrawn; not publishing it again (--force to override)`),
    );
    return undefined;
  }
  return yield* republish(
    settings,
    signer,
    releaseDir,
    { type: "manifest", json: encodeManifest(manifest) },
    [...files.values()],
    {
      kind: "publish",
      type: "manifest",
      channel,
      platform,
      runtimeVersion,
      createdAt,
      contentId,
      withdrawn: null,
      commit: Option.getOrNull(settings.commit),
    },
  );
});

const TagObject = Schema.Struct({ message: Schema.String });

/** The newest fwai Dev build of a platform (its ios-dev/ or android-dev/ tag) and its runtime. */
const newestDevBuild = Effect.fn("newestDevBuild")(function* (
  settings: Settings,
  platform: Platform,
) {
  const prefix = devBuildTagPrefix(platform);
  const pages = yield* decodeJson(
    Schema.Array(GitRefs),
    yield* run(
      "gh",
      ["api", "--paginate", "--slurp", `repos/${settings.repo}/git/matching-refs/tags/${prefix}/`],
      { capture: true },
    ),
    `${prefix}/* tags of ${settings.repo}`,
  );
  const ref = newestDevBuildTag(pages.flat(), platform);
  if (!ref) return undefined;
  const tag = ref.ref.slice("refs/tags/".length);
  if (ref.object.type !== "tag") return { tag, runtime: undefined };
  const { message } = yield* decodeJson(
    TagObject,
    yield* run("gh", ["api", `repos/${settings.repo}/git/tags/${ref.object.sha}`], {
      capture: true,
    }),
    `tag ${tag}`,
  );
  return { tag, runtime: runtimeOfTagMessage(message) };
});

const appendStepSummary = Effect.fn("appendStepSummary")(function* (line: string) {
  const file = yield* Config.String("GITHUB_STEP_SUMMARY").pipe(Config.option);
  if (Option.isNone(file) || file.value === "") return;
  yield* (yield* FileSystem.FileSystem).writeFileString(file.value, `${line}\n`, { flag: "a" });
});

/**
 * Dev only: true when the platform's runtime is the one the newest fwai Dev build runs. Otherwise
 * native code changed, so the update is skipped (not a failure) and, unless a build of this
 * runtime is already running, waiting or failed, one build is started.
 */
const devBuildMatches = Effect.fn("devBuildMatches")(function* (
  settings: Settings,
  platform: Platform,
  runtime: string,
) {
  const built = yield* newestDevBuild(settings, platform);
  const workflow = devBuildWorkflow(platform);
  const runs =
    built?.runtime === runtime
      ? []
      : (yield* decodeJson(
          WorkflowRuns,
          yield* run(
            "gh",
            [
              "api",
              `repos/${settings.repo}/actions/workflows/${workflow}/runs?branch=main&event=workflow_dispatch&per_page=100`,
            ],
            { capture: true },
          ),
          `${workflow} runs of ${settings.repo}`,
        )).workflow_runs;
  const decision = devBuildDecision({ platform, runtime, builtRuntime: built?.runtime, runs });
  // A build that cannot be started (token, environment) must not hold back the other platform.
  const notStarted =
    decision.kind === "start"
      ? yield* run("gh", devBuildDispatchArgs(settings.repo, platform, runtime)).pipe(
          Effect.as(undefined),
          Effect.catchTags({ OtaUpdateError: (error) => Effect.succeed(error.reason) }),
        )
      : undefined;
  const report = devBuildReport({
    platform,
    runtime,
    built,
    decision,
    workflowUrl: `https://github.com/${settings.repo}/actions/workflows/${workflow}`,
  });
  const line =
    notStarted === undefined
      ? report
      : `${report.slice(0, report.indexOf("; started"))}; could not start a fwai Dev build (${notStarted}); start it by hand: ${devBuildDispatchArgs(settings.repo, platform, runtime).join(" ")}`;
  const annotation =
    decision.kind === "failed" || notStarted !== undefined ? "::warning::" : "::notice::";
  yield* Console.log((settings.inActions && decision.kind !== "current" ? annotation : "") + line);
  yield* appendStepSummary(line);
  return decision.kind === "current";
});

export const publish = Effect.fn("publish")(function* (
  stage: Stage,
  platform: Platform | "all",
  app: App | "all",
  force: boolean,
  newRuntimes: ReadonlyArray<string>,
) {
  const targets = publishTargets(stage, platform, app);
  if (targets.length === 0) {
    return yield* fail("the cn app has only an iOS prod build: use --platform ios --stage prod");
  }
  const settings = yield* Settings;
  // Until init-root's certificate is committed no app can trust an update, so
  // the pipeline step passes instead of failing every promotion.
  if (!(yield* (yield* FileSystem.FileSystem).exists(settings.rootCert))) {
    yield* Console.log(
      `${settings.inActions ? "::notice::" : ""}mobile updates are not set up (no ${settings.rootCert}); nothing published. See docs/fwai/release.md.`,
    );
    return;
  }
  const signer = yield* loadSigner(settings);
  const histories = yield* listOtaReleases(settings);
  const channel = channelForStage(stage);
  // Every runtime first: one that no installed app runs stops the publish before anything goes out.
  const apps = [];
  for (const each of new Set(targets.map((target) => target.app))) {
    const appEnv = yield* appEnvOf(settings, each);
    const groups = [];
    for (const target of targets.filter((target) => target.app === each)) {
      const runtimeVersion = yield* resolveRuntime(settings, stage, appEnv, target.platform);
      const group = { app: each, channel, platform: target.platform, runtimeVersion };
      yield* Console.log(`${labelOf(group)}: runtime ${runtimeVersion}`);
      if (stage === "dev" && !(yield* devBuildMatches(settings, target.platform, runtimeVersion))) {
        continue;
      }
      groups.push(group);
    }
    apps.push({ app: each, appEnv, groups });
  }
  // Dev publishes only to the runtime of the newest fwai Dev build (devBuildMatches).
  const unknown =
    stage === "dev"
      ? []
      : unknownRuntimeGroups(
          histories,
          apps.flatMap((each) => each.groups),
          newRuntimes,
        );
  if (unknown.length > 0) {
    return yield* fail(
      [
        `no update was ever published for ${unknown.map((group) => `${labelOf(group)} runtime ${group.runtimeVersion}`).join(", ")}, so no installed app is known to run it.`,
        'Either this machine computes the fingerprint differently from the app build\'s, or native code changed and only a new build runs it (docs/fwai/release.md, "Runtime check").',
        "Once a build with exactly this runtime exists (its EXUpdates.bundle/fingerprint), publish with --new-runtime <runtime>; in the pipeline, set the repository variable FWAI_OTA_NEW_RUNTIME to it and re-run the job.",
      ].join("\n"),
    );
  }
  for (const { app: each, appEnv, groups } of apps) {
    // config, export and runtime all run under one app's variables, so the manifest matches its group.
    const expoClient = yield* decodeJson(
      Schema.Unknown,
      yield* runMobile(
        settings,
        stage,
        appEnv,
        "expo",
        ["config", "--type", "public", "--json"],
        true,
      ),
      "expo config",
    );
    for (const group of groups) {
      yield* Effect.scoped(
        publishPlatform(
          settings,
          signer,
          histories,
          stage,
          each,
          appEnv,
          group.platform,
          group.runtimeVersion,
          expoClient,
          force,
        ),
      );
    }
  }
  if (stage === "dev") yield* pruneDevReleases(settings, decodeReleaseNotes);
});

export const withdraw = Effect.fn("withdraw")(function* (
  stage: Stage,
  platform: Platform,
  runtimeVersion: string,
) {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  const signer = yield* loadSigner(settings);
  const channel = channelForStage(stage);
  const history = historyOf(
    yield* listOtaReleases(settings),
    groupOf({ channel, platform, runtimeVersion }),
  );
  const live = history[0];
  const target = withdrawTarget(history);
  if (!live || !target) {
    return yield* fail(
      `${channel}/${platform}/${runtimeVersion}: no earlier update to go back to; use rollback to return to the app's built-in one`,
    );
  }
  yield* Console.log(`withdrawing ${live.tag}; going back to the content of ${target.tag}`);
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-withdraw-" });
  const { meta, signed } = yield* downloadRelease(settings, target.tag, dir);
  const createdAt = (yield* now).iso;
  // A new id and createdAt: the app only moves to an update newer than the one it runs.
  const json = reissueManifest(signed.json, yield* newUpdateId, createdAt);
  if (signed.type !== "manifest" || json === undefined) {
    return yield* fail(`${target.tag}: its manifest part is not an update manifest`);
  }
  const tag = yield* republish(settings, signer, dir, { type: "manifest", json }, meta.files, {
    kind: "withdraw",
    type: "manifest",
    channel,
    platform,
    runtimeVersion,
    createdAt,
    contentId: target.record.contentId,
    withdrawn: live.record.contentId,
    commit: Option.getOrNull(settings.commit),
  });
  if (stage === "dev") yield* pruneDevReleases(settings, decodeReleaseNotes);
  return tag;
}, Effect.scoped);

export const rollback = Effect.fn("rollback")(function* (
  stage: Stage,
  platform: Platform,
  runtimeVersion: string,
) {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  const signer = yield* loadSigner(settings);
  const channel = channelForStage(stage);
  const live = historyOf(
    yield* listOtaReleases(settings),
    groupOf({ channel, platform, runtimeVersion }),
  )[0];
  const createdAt = (yield* now).iso;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-rollback-" });
  const tag = yield* republish(
    settings,
    signer,
    dir,
    { type: "directive", json: rollBackToEmbeddedDirective(createdAt) },
    [],
    {
      kind: "rollback",
      type: "directive",
      channel,
      platform,
      runtimeVersion,
      createdAt,
      contentId: null,
      withdrawn: live?.record.contentId ?? null,
      commit: Option.getOrNull(settings.commit),
    },
  );
  if (stage === "dev") yield* pruneDevReleases(settings, decodeReleaseNotes);
  return tag;
}, Effect.scoped);

export const list = Effect.fn("list")(function* (stage: Stage) {
  const settings = yield* Settings;
  const channel = channelForStage(stage);
  const histories = yield* listOtaReleases(settings);
  let any = false;
  for (const [group, history] of histories) {
    const live = history[0];
    if (!live || live.record.channel !== channel) continue;
    any = true;
    const what =
      live.record.type === "directive"
        ? "rollBackToEmbedded"
        : `content ${live.record.contentId?.slice(0, 12)}`;
    yield* Console.log(
      `${group}  ${live.tag}  ${live.record.kind}  ${what}  ${live.record.createdAt}`,
    );
  }
  if (!any) yield* Console.log(`no mobile updates published on ${channel}`);
  yield* Console.log(SYNC_NOTE);
});

const isInside = (parent: string, child: string) =>
  child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

/**
 * Creates the root CA. Its private key exists only in memory and in the age
 * file it is encrypted to; the public certificate goes to the repository.
 */
export const initRoot = Effect.fn("initRoot")(function* (
  out: string,
  recipient: Option.Option<string>,
) {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.resolve(out);
  if (yield* fs.exists(settings.rootCert)) {
    return yield* fail(
      `${settings.rootCert} already exists; replacing the root breaks every installed app's updates`,
    );
  }
  if (isInside(settings.root, target) || isInside(path.dirname(settings.leafDir), target)) {
    return yield* fail(
      `${target}: keep the encrypted root key outside the repository and ~/.fwai-signing`,
    );
  }
  if (yield* fs.exists(target)) return yield* fail(`${target} already exists`);

  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-root-" });
  const config = path.join(dir, "openssl.cnf");
  yield* fs.writeFileString(config, opensslConfig(ROOT_EXTENSIONS));
  const keyPem = generateRsaKeyPem(4096);
  const certPem = yield* run(
    "openssl",
    [
      "req",
      "-x509",
      "-new",
      "-key",
      "/dev/stdin",
      "-subj",
      ROOT_SUBJECT,
      "-days",
      String(ROOT_DAYS),
      "-sha256",
      "-set_serial",
      yield* randomSerial,
      "-config",
      config,
      "-extensions",
      "ext",
    ],
    { stdin: keyPem, capture: true },
  );
  yield* run(
    "age",
    [...(Option.isSome(recipient) ? ["-r", recipient.value] : ["-p"]), "-o", target],
    { stdin: keyPem, tty: true },
  );
  const encrypted = yield* fs.readFileString(target);
  if (encrypted.length === 0 || encrypted.includes("PRIVATE KEY")) {
    yield* fs.remove(target);
    return yield* fail("age did not encrypt the root key");
  }
  yield* fs.makeDirectory(path.dirname(settings.rootCert), { recursive: true });
  yield* fs.writeFileString(settings.rootCert, certPem);
  yield* Console.log(
    [
      `root certificate: ${settings.rootCert} (commit it; #494 builds it into the app)`,
      `encrypted root key: ${target}`,
      "Store the encrypted key in the password manager, then delete this file. No plaintext copy was written.",
      "Next: issue-leaf --root-key <that file>.",
    ].join("\n"),
  );
}, Effect.scoped);

/** A signing certificate issued by the root; the root key arrives in memory only. */
export const signLeaf = (rootCert: string, rootKeyPem: string, days: number) =>
  signOtaLeaf(rootCert, rootKeyPem, days, MOBILE_LEAF);

/** Decrypts the root key into memory and issues a 180-day signing certificate to ~/.fwai-signing. */
export const issueLeaf = Effect.fn("issueLeaf")(function* (
  rootKeyFile: string,
  identity: Option.Option<string>,
) {
  yield* issueOtaLeaf(yield* Settings, MOBILE_LEAF, rootKeyFile, identity);
});

/** New signing certificate, then every live manifest and directive re-signed with it. */
export const rotate = Effect.fn("rotate")(function* (
  rootKeyFile: string,
  identity: Option.Option<string>,
) {
  yield* issueLeaf(rootKeyFile, identity);
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  const signer = yield* loadSigner(settings);
  for (const [group, history] of yield* listOtaReleases(settings)) {
    const live = history[0];
    if (!live) continue;
    yield* Console.log(`${group}: re-signing ${live.tag}`);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-rotate-" });
        const { meta, signed } = yield* downloadRelease(settings, live.tag, dir);
        yield* republish(settings, signer, dir, signed, meta.files, {
          ...live.record,
          kind: "rotate",
          createdAt: (yield* now).iso,
          withdrawn: null,
          commit: Option.getOrNull(settings.commit),
        });
      }),
    );
  }
});

const stageFlag = Flag.Literals("stage", Stage.literals).pipe(
  Flag.withDescription(
    "dev publishes to channel dev (newest 3 releases kept per group) for the newest fwai Dev build's runtime, staging to preview, prod to production.",
  ),
);
const platformFlag = Flag.Literals("platform", Platform.literals);
const appFlag = Flag.Literals("app", [...App.literals, "all"] as const).pipe(
  Flag.withDescription("main is the store app, cn the China mainland iOS app (prod only)."),
  Flag.withDefault("all" as const),
);
const runtimeFlag = Flag.String("runtime").pipe(
  Flag.withDescription("The runtimeVersion (fingerprint) of the group; see list."),
);
const rootKeyFlag = Flag.String("root-key").pipe(
  Flag.withDescription("The age-encrypted root private key from init-root."),
);
const identityFlag = Flag.String("identity").pipe(
  Flag.withDescription("age identity file; without it age asks for the passphrase."),
  Flag.optional,
);

export const command = Command.make("fwai-mobile-update").pipe(
  Command.withDescription("Build, sign and publish mobile OTA updates (docs/fwai/release.md)."),
  Command.withSubcommands([
    Command.make(
      "publish",
      {
        stage: stageFlag,
        platform: Flag.Literals("platform", [...Platform.literals, "all"] as const).pipe(
          Flag.withDefault("all" as const),
        ),
        app: appFlag,
        force: Flag.Boolean("force").pipe(
          Flag.withDescription("Publish even if the content is live or was withdrawn."),
          Flag.withDefault(false),
        ),
        newRuntime: Flag.String("new-runtime").pipe(
          Flag.withDescription(
            "Runtimes (comma-separated) of a new build that have no update yet; others are refused.",
          ),
          Flag.optional,
        ),
      },
      ({ stage, platform, app, force, newRuntime }) =>
        publish(
          stage,
          platform,
          app,
          force,
          Option.match(newRuntime, {
            onNone: () => [],
            onSome: (list) =>
              list
                .split(",")
                .map((each) => each.trim())
                .filter((each) => each !== ""),
          }),
        ),
    ).pipe(Command.withDescription("Export, sign and publish the current code as an update.")),
    Command.make(
      "withdraw",
      { stage: stageFlag, platform: platformFlag, runtime: runtimeFlag },
      ({ stage, platform, runtime }) => withdraw(stage, platform, runtime),
    ).pipe(Command.withDescription("Send the group back to its previous update.")),
    Command.make(
      "rollback",
      { stage: stageFlag, platform: platformFlag, runtime: runtimeFlag },
      ({ stage, platform, runtime }) => rollback(stage, platform, runtime),
    ).pipe(Command.withDescription("Send the group back to the update built into the app.")),
    Command.make("list", { stage: stageFlag }, ({ stage }) => list(stage)).pipe(
      Command.withDescription("Show the live release of each group."),
    ),
    Command.make(
      "init-root",
      {
        out: Flag.String("out").pipe(
          Flag.withDescription("Where to write the age-encrypted root key (outside the repo)."),
        ),
        recipient: Flag.String("recipient").pipe(
          Flag.withDescription("age recipient; without it age asks for a passphrase."),
          Flag.optional,
        ),
      },
      ({ out, recipient }) => initRoot(out, recipient),
    ).pipe(Command.withDescription("Create the root certificate once (maintainer).")),
    Command.make(
      "issue-leaf",
      { rootKey: rootKeyFlag, identity: identityFlag },
      ({ rootKey, identity }) => issueLeaf(rootKey, identity),
    ).pipe(Command.withDescription("Issue a 180-day signing certificate from the root.")),
    Command.make(
      "rotate",
      { rootKey: rootKeyFlag, identity: identityFlag },
      ({ rootKey, identity }) => rotate(rootKey, identity),
    ).pipe(Command.withDescription("issue-leaf, then re-sign every live update with it.")),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
    NodeRuntime.runMain,
  );
}
