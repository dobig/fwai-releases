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
  manifestAppId,
  manifestAsset,
  md5Hex,
  MetaFile,
  mobileEnv,
  type OtaFile,
  type OtaRelease,
  opensslConfig,
  parseEnvFile,
  Platform,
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
import {
  decodeMobileSupport,
  encodeMobileSupport,
  groupDecision,
  LINE_KEYS,
  lineKeyOf,
  type MobileSupport,
  type SupportBuild,
  supportPlan,
  tagBuild,
  type UpdateApp,
  updateAppOf,
  updatePromptProblem,
} from "./lib/fwai-mobile-support.ts";
import {
  mobilePackages,
  NATIVE_INPUT_PATHS,
  nativeInputsHash,
} from "./lib/fwai-mobile-native-inputs.ts";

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

interface ExportedUpdate {
  /** The release directory: every file of the update; each group writes its manifest and meta.json. */
  readonly dir: string;
  readonly files: ReadonlyArray<OtaFile>;
  readonly launchAsset: ReturnType<typeof manifestAsset>;
  readonly assets: ReadonlyArray<ReturnType<typeof manifestAsset>>;
  readonly expoClient: unknown;
  readonly contentId: string;
}

/** `expo export` of one platform under the app's variables, as the files of a release. */
const exportUpdate = Effect.fn("exportUpdate")(function* (
  settings: Settings,
  stage: Stage,
  appEnv: Readonly<Record<string, string>>,
  platform: Platform,
  expoClient: unknown,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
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
  return {
    dir: releaseDir,
    files: [...files.values()],
    launchAsset: manifestAsset(bundle.file, bundle.key, undefined),
    assets,
    expoClient,
    contentId: contentIdOf({ bundleFile: path.basename(exported.bundle), assets, expoClient }),
  } satisfies ExportedUpdate;
});

interface Group {
  readonly app: App;
  readonly channel: ReleaseRecord["channel"];
  readonly platform: Platform;
  readonly runtimeVersion: string;
}

/** Publishes an exported update to one group, unless it is live there or was withdrawn. */
const publishGroup = Effect.fn("publishGroup")(function* (
  settings: Settings,
  signer: Signer,
  histories: ReadonlyMap<string, ReadonlyArray<OtaRelease>>,
  exported: ExportedUpdate,
  group: Group,
  force: boolean,
) {
  const label = labelOf(group);
  const history = historyOf(histories, groupOf(group));
  const decision = groupDecision(history, exported.contentId, undefined);
  if (decision !== "publish" && !force) {
    yield* Console.log(
      (settings.inActions ? "::notice::" : "") +
        (decision === "live"
          ? `${label} runtime ${group.runtimeVersion}: unchanged since ${history[0]?.tag}; nothing to publish`
          : `${label} runtime ${group.runtimeVersion}: this content was withdrawn; not publishing it again (--force to override)`),
    );
    return undefined;
  }
  const createdAt = (yield* now).iso;
  const manifest = buildManifest({
    id: yield* newUpdateId,
    createdAt,
    runtimeVersion: group.runtimeVersion,
    launchAsset: exported.launchAsset,
    assets: exported.assets,
    expoClient: exported.expoClient,
    commit: group.channel === "production" ? null : Option.getOrNull(settings.commit),
  });
  return yield* republish(
    settings,
    signer,
    exported.dir,
    { type: "manifest", json: encodeManifest(manifest) },
    exported.files,
    {
      kind: "publish",
      type: "manifest",
      channel: group.channel,
      platform: group.platform,
      runtimeVersion: group.runtimeVersion,
      createdAt,
      contentId: exported.contentId,
      withdrawn: null,
      commit: Option.getOrNull(settings.commit),
      // The JavaScript of every checkout since the prompt was added shows it (fwaiUpdateApp.ts).
      updatePrompt: true,
    },
  );
});

/** Republishes a group's live update, unchanged, asking its apps to install a newer build. */
const askToUpdate = Effect.fn("askToUpdate")(function* (
  settings: Settings,
  signer: Signer,
  histories: ReadonlyMap<string, ReadonlyArray<OtaRelease>>,
  group: Group,
  updateApp: UpdateApp,
) {
  const fs = yield* FileSystem.FileSystem;
  const live = historyOf(histories, groupOf(group))[0];
  const contentId = live?.record.contentId;
  if (!live || !contentId) return yield* fail(`${labelOf(group)}: no live update`);
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-update-app-" });
  const { meta, signed } = yield* downloadRelease(settings, live.tag, dir);
  const createdAt = (yield* now).iso;
  const json = reissueManifest(signed.json, yield* newUpdateId, createdAt, undefined, updateApp);
  if (signed.type !== "manifest" || json === undefined) {
    return yield* fail(`${live.tag}: its manifest part is not an update manifest`);
  }
  yield* Console.log(
    `${labelOf(group)} runtime ${group.runtimeVersion}: asking to install ${updateApp.minVersion} or later, with the content of ${live.tag}`,
  );
  return yield* republish(settings, signer, dir, { type: "manifest", json }, meta.files, {
    ...live.record,
    kind: "publish",
    createdAt,
    withdrawn: null,
    commit: Option.getOrNull(settings.commit),
    updateApp,
  });
}, Effect.scoped);

/** Where the supported builds are recorded: scripts/lib/fwai-mobile-support.json. */
const supportFile = Effect.fn("supportFile")(function* (settings: Settings) {
  const path = yield* Path.Path;
  return yield* Config.String("FWAI_MOBILE_SUPPORT").pipe(
    Config.withDefault(path.join(settings.root, "scripts/lib/fwai-mobile-support.json")),
  );
});

const loadSupport = Effect.fn("loadSupport")(function* (settings: Settings) {
  const file = yield* supportFile(settings);
  const support = decodeMobileSupport(yield* readText(file, `no ${file}`));
  if (Option.isNone(support)) return yield* fail(`${file}: not a valid support file`);
  return support.value;
});

/** Why the recorded native inputs do not vouch for this checkout, or undefined. */
const nativeInputsProblem = Effect.fn("nativeInputsProblem")(function* (
  settings: Settings,
  support: MobileSupport,
) {
  const sha256 = yield* nativeInputsHash(settings.root);
  const minVersions = Object.fromEntries(
    LINE_KEYS.map((key) => [key, support.lines[key].minVersion]),
  );
  const recorded = support.nativeInputs;
  if (
    recorded.sha256 === sha256 &&
    LINE_KEYS.every((key) => recorded.minVersions[key] === minVersions[key])
  ) {
    return undefined;
  }
  return [
    "the mobile app's native inputs (or a minVersion) changed since someone last confirmed that the current JavaScript runs on every supported build.",
    "Either make the new JavaScript check for the native capability so older builds keep working, or raise minVersion in scripts/lib/fwai-mobile-support.json; then record it:",
    '  node scripts/fwai-mobile-update.ts native-inputs --record   (docs/fwai/release.md, "Supported builds")',
  ].join("\n");
});

const TaggedObject = Schema.Struct({
  message: Schema.String,
  object: Schema.Struct({ sha: Schema.String, type: Schema.String }),
});
const RepoFile = Schema.Struct({ content: Schema.String, encoding: Schema.Literal("base64") });

/** Builds tagged <prefix>/<build> in the release repository, each with its runtime and version. */
const taggedBuilds = Effect.fn("taggedBuilds")(function* (settings: Settings, prefix: string) {
  const pages = yield* decodeJson(
    Schema.Array(GitRefs),
    yield* run(
      "gh",
      ["api", "--paginate", "--slurp", `repos/${settings.repo}/git/matching-refs/tags/${prefix}/`],
      { capture: true },
    ),
    `${prefix}/* tags of ${settings.repo}`,
  );
  const builds: Array<SupportBuild> = [];
  const problems: Array<string> = [];
  for (const ref of pages.flat()) {
    const tag = ref.ref.slice("refs/tags/".length);
    if (ref.object.type !== "tag") {
      problems.push(`${tag} is not an annotated tag, so it records no runtime`);
      continue;
    }
    const tagged = yield* decodeJson(
      TaggedObject,
      yield* run("gh", ["api", `repos/${settings.repo}/git/tags/${ref.object.sha}`], {
        capture: true,
      }),
      `tag ${tag}`,
    );
    // The release repository's copy of the source commit carries its release version.
    const desktopPackage =
      tagged.object.type === "commit"
        ? yield* decodeJson(
            RepoFile,
            yield* run(
              "gh",
              [
                "api",
                `repos/${settings.repo}/contents/apps/desktop/package.json?ref=${tagged.object.sha}`,
              ],
              { capture: true },
            ),
            `${tag} apps/desktop/package.json`,
          ).pipe(Effect.map((file) => Buffer.from(file.content, "base64").toString("utf8")))
        : undefined;
    const build = tagBuild(tag, tagged.message, desktopPackage);
    if (typeof build === "string") problems.push(build);
    else builds.push(build);
  }
  if (problems.length > 0) {
    return yield* fail(
      `cannot tell which builds ${settings.repo}'s ${prefix}/* tags are: ${problems.join("; ")}`,
    );
  }
  return builds;
});

/** A prod line's runtimes: those at or above minVersion, and those below it. */
const linePlan = Effect.fn("linePlan")(function* (
  settings: Settings,
  support: MobileSupport,
  app: App,
  platform: Platform,
) {
  const key = lineKeyOf(app, platform);
  if (!key) return yield* fail(`no ${app} app for ${platform}`);
  const line = support.lines[key];
  const builds = [...line.builds, ...(yield* taggedBuilds(settings, line.tagPrefix))];
  const plan = supportPlan(line.minVersion, builds);
  if (typeof plan === "string") return yield* fail(`${key}: ${plan}`);
  return { key, line, ...plan };
});

/** Runs steps that must not stop one another; `report` then fails naming each that failed. */
const collectFailures = () => {
  const failed: Array<string> = [];
  return {
    attempt: <A, E extends { readonly message: string }, R>(
      name: string,
      effect: Effect.Effect<A, E, R>,
    ) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.sync(() => {
            failed.push(`${name}: ${error.message}`);
          }),
        ),
      ),
    report: (rerun: string) =>
      failed.length === 0
        ? Effect.void
        : fail(
            [`not done for ${failed.length} group(s):`, ...failed.map((each) => `  ${each}`), rerun]
              .filter((line) => line !== "")
              .join("\n"),
          ),
  };
};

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
  const support = stage === "prod" ? yield* loadSupport(settings) : undefined;
  if (support) {
    const problem = yield* nativeInputsProblem(settings, support);
    if (problem) return yield* fail(problem);
  }
  // Every runtime first: a line with a problem publishes nothing and fails the command at the end.
  const apps = [];
  const unknown: Array<Group> = [];
  const failures = collectFailures();
  for (const each of new Set(targets.map((target) => target.app))) {
    const appEnv = yield* appEnvOf(settings, each);
    const platforms = [];
    for (const target of targets.filter((target) => target.app === each)) {
      const runtimeVersion = yield* resolveRuntime(settings, stage, appEnv, target.platform);
      const current = { app: each, channel, platform: target.platform, runtimeVersion };
      yield* Console.log(`${labelOf(current)}: runtime ${runtimeVersion}`);
      if (stage === "dev" && !(yield* devBuildMatches(settings, target.platform, runtimeVersion))) {
        continue;
      }
      if (!support) {
        platforms.push({
          platform: target.platform,
          groups: [current],
          ask: [] as Array<Group>,
          updateApp: undefined as UpdateApp | undefined,
        });
        continue;
      }
      // Prod: every released build at or above minVersion, whichever runtime this checkout has.
      const plan = yield* linePlan(settings, support, each, target.platform);
      const groupOfRuntime = (runtime: string): Group => ({ ...current, runtimeVersion: runtime });
      const groups = plan.supported.map((build) => groupOfRuntime(build.runtime));
      yield* Console.log(
        `${labelOf(current)}: builds ${plan.line.minVersion} and later run ${plan.supported.map((build) => `${build.runtime} (${build.version})`).join(", ")}`,
      );
      const refused: Array<string> = [];
      let unreleased = false;
      if (plan.dropped.some((build) => build.runtime === runtimeVersion)) {
        refused.push(
          `runtime ${runtimeVersion}: this checkout builds the runtime of a release below minVersion ${plan.line.minVersion}`,
        );
      } else if (!groups.some((group) => group.runtimeVersion === runtimeVersion)) {
        // A new build of this runtime is not released yet: until it is, nothing runs it.
        if (
          newRuntimes.includes(runtimeVersion) ||
          historyOf(histories, groupOf(current)).length > 0
        ) {
          groups.push(current);
        } else {
          unreleased = true;
        }
      }
      const updateApp = updateAppOf(plan.line);
      const ask = [];
      for (const dropped of plan.dropped) {
        const group = groupOfRuntime(dropped.runtime);
        const history = historyOf(histories, groupOf(group));
        const live = history[0];
        const contentId = live?.record.contentId;
        if (contentId && groupDecision(history, contentId, updateApp) === "live") continue;
        // Someone sent it back to its built-in update on purpose; asking needs live content.
        if (live?.record.type === "directive") {
          const line = `${labelOf(group)} runtime ${dropped.runtime} (${dropped.version}) is below minVersion ${plan.line.minVersion}, but ${live.tag} sent it back to its built-in update, so it is not asked to update the app; to ask it, retarget an update with the prompt to it.`;
          yield* Console.log((settings.inActions ? "::warning::" : "") + line);
          yield* appendStepSummary(line);
          continue;
        }
        const problem = updatePromptProblem(live);
        if (problem) {
          refused.push(
            `runtime ${dropped.runtime} (${dropped.version}) is below minVersion ${plan.line.minVersion}, but ${problem}; publish an update with the prompt to it before raising minVersion`,
          );
        } else {
          ask.push(group);
        }
      }
      if (refused.length > 0) {
        yield* failures.attempt(
          `${labelOf(current)} (nothing published)`,
          fail(refused.join("; ")),
        );
        continue;
      }
      // Only for a line that publishes: its warning says the released builds still get the update.
      if (unreleased) unknown.push(current);
      platforms.push({ platform: target.platform, groups, ask, updateApp });
    }
    apps.push({ app: each, appEnv, platforms });
  }
  // Dev publishes only to the runtime of the newest fwai Dev build (devBuildMatches).
  const unknownGroups =
    stage === "staging"
      ? unknownRuntimeGroups(
          histories,
          apps.flatMap((each) => each.platforms.flatMap((one) => one.groups)),
          newRuntimes,
        )
      : [];
  if (unknownGroups.length > 0) {
    return yield* fail(
      [
        `no update was ever published for ${unknownGroups.map((group) => `${labelOf(group)} runtime ${group.runtimeVersion}`).join(", ")}, so no installed app is known to run it.`,
        'Either this machine computes the fingerprint differently from the app build\'s, or native code changed and only a new build runs it (docs/fwai/release.md, "Runtime check").',
        "Once a build with exactly this runtime exists (its EXUpdates.bundle/fingerprint), publish with --new-runtime <runtime>; in the pipeline, set the repository variable FWAI_OTA_NEW_RUNTIME to it and re-run the job.",
      ].join("\n"),
    );
  }
  for (const group of unknown) {
    const line = `${labelOf(group)} runtime ${group.runtimeVersion}: no released build runs it yet, so it gets no update; the released builds still do. Before its first build, publish with --new-runtime ${group.runtimeVersion} (FWAI_OTA_NEW_RUNTIME_PROD in the pipeline) ("Runtime check" in docs/fwai/release.md).`;
    yield* Console.log((settings.inActions ? "::warning::" : "") + line);
    yield* appendStepSummary(line);
  }
  for (const { app: each, appEnv, platforms } of apps) {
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
    for (const one of platforms) {
      const label = labelOf({ app: each, channel, platform: one.platform });
      // One export per app and platform: the same content for each of its runtimes.
      if (one.groups.length > 0) {
        yield* failures.attempt(
          `${label} export`,
          Effect.scoped(
            Effect.gen(function* () {
              const exported = yield* exportUpdate(
                settings,
                stage,
                appEnv,
                one.platform,
                expoClient,
              );
              for (const group of one.groups) {
                yield* failures.attempt(
                  `${label} runtime ${group.runtimeVersion}`,
                  publishGroup(settings, signer, histories, exported, group, force),
                );
              }
            }),
          ),
        );
      }
      for (const group of one.ask) {
        if (!one.updateApp) continue;
        yield* failures.attempt(
          `${label} runtime ${group.runtimeVersion}`,
          askToUpdate(settings, signer, histories, group, one.updateApp),
        );
      }
    }
  }
  yield* failures.report("Run the same command again: it publishes only what is missing.");
  if (stage === "dev") yield* pruneDevReleases(settings, decodeReleaseNotes);
});

/** The groups a withdraw or rollback acts on: one runtime, or every supported one of an app. */
const groupsToChange = Effect.fn("groupsToChange")(function* (
  settings: Settings,
  stage: Stage,
  platform: Platform,
  target: { readonly runtime: string } | { readonly app: App },
) {
  const channel = channelForStage(stage);
  if ("runtime" in target) {
    return [{ app: "main" as App, channel, platform, runtimeVersion: target.runtime }];
  }
  if (stage !== "prod") {
    return yield* fail("--app covers the supported prod builds; on other stages pass --runtime");
  }
  const plan = yield* linePlan(settings, yield* loadSupport(settings), target.app, platform);
  return plan.supported.map((each) => ({
    app: target.app,
    channel,
    platform,
    runtimeVersion: each.runtime,
  }));
});

const withdrawGroup = Effect.fn("withdrawGroup")(function* (
  settings: Settings,
  signer: Signer,
  histories: ReadonlyMap<string, ReadonlyArray<OtaRelease>>,
  group: Group,
) {
  const fs = yield* FileSystem.FileSystem;
  const history = historyOf(histories, groupOf(group));
  const live = history[0];
  const target = withdrawTarget(history);
  if (!live || !target) {
    return yield* fail(
      `${groupOf(group)}: no earlier update to go back to; use rollback to return to the app's built-in one`,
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
  const { updateApp: _asked, ...record } = target.record;
  return yield* republish(settings, signer, dir, { type: "manifest", json }, meta.files, {
    ...record,
    kind: "withdraw",
    channel: group.channel,
    platform: group.platform,
    runtimeVersion: group.runtimeVersion,
    createdAt,
    withdrawn: live.record.contentId,
    commit: Option.getOrNull(settings.commit),
  });
}, Effect.scoped);

export const withdraw = Effect.fn("withdraw")(function* (
  stage: Stage,
  platform: Platform,
  target: { readonly runtime: string } | { readonly app: App },
) {
  const settings = yield* Settings;
  const signer = yield* loadSigner(settings);
  const groups = yield* groupsToChange(settings, stage, platform, target);
  const histories = yield* listOtaReleases(settings);
  if ("runtime" in target) {
    const tag = yield* withdrawGroup(settings, signer, histories, groups[0]!);
    if (stage === "dev") yield* pruneDevReleases(settings, decodeReleaseNotes);
    return tag;
  }
  const failures = collectFailures();
  for (const group of groups) {
    yield* failures.attempt(groupOf(group), withdrawGroup(settings, signer, histories, group));
  }
  yield* failures.report("Withdraw each of them by its --runtime once the cause is fixed.");
  return undefined;
});

/**
 * Publishes the live update of one runtime to another, byte for byte, for installed builds whose
 * native code differs only in ways its JavaScript does not need. Whether that holds is the caller's
 * to check; this only keeps an update from reaching another app (main and cn are separate groups).
 */
export const retarget = Effect.fn("retarget")(function* (
  stage: Stage,
  platform: Platform,
  from: string,
  to: string,
) {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  const signer = yield* loadSigner(settings);
  const channel = channelForStage(stage);
  const histories = yield* listOtaReleases(settings);
  const history = historyOf(histories, groupOf({ channel, platform, runtimeVersion: to }));
  const source = historyOf(histories, groupOf({ channel, platform, runtimeVersion: from }))[0];
  const known = history.find((release) => release.record.type === "manifest");
  const contentId = source?.record.contentId;
  if (!source || !contentId) return yield* fail(`${channel}/${platform}/${from}: no live update`);
  if (!known) {
    return yield* fail(
      `${channel}/${platform}/${to}: no update was ever published for it, so no installed app is known to run it`,
    );
  }
  const decision = groupDecision(history, contentId, undefined);
  if (decision === "live") {
    yield* Console.log(`${channel}/${platform}/${to}: already has the content of ${source.tag}`);
    return undefined;
  }
  if (decision === "withdrawn") {
    return yield* fail(`${channel}/${platform}/${to}: the content of ${source.tag} was withdrawn`);
  }
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-retarget-" });
  const knownDir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-retarget-known-" });
  const { meta, signed } = yield* downloadRelease(settings, source.tag, dir);
  const target = yield* downloadRelease(settings, known.tag, knownDir);
  const app = manifestAppId(signed.json, platform);
  const targetApp = manifestAppId(target.signed.json, platform);
  if (app === undefined || app !== targetApp) {
    return yield* fail(
      `runtime ${from} is ${app}, runtime ${to} is ${targetApp}: not the same app`,
    );
  }
  const createdAt = (yield* now).iso;
  const json = reissueManifest(signed.json, yield* newUpdateId, createdAt, to);
  if (json === undefined) return yield* fail(`${source.tag}: not an update manifest`);
  yield* Console.log(`${app}: publishing the content of ${source.tag} to runtime ${to}`);
  const { updateApp: _asked, ...record } = source.record;
  const tag = yield* republish(settings, signer, dir, { type: "manifest", json }, meta.files, {
    ...record,
    kind: "publish",
    runtimeVersion: to,
    createdAt,
    withdrawn: null,
  });
  if (stage === "dev") yield* pruneDevReleases(settings, decodeReleaseNotes);
  return tag;
}, Effect.scoped);

const rollbackGroup = Effect.fn("rollbackGroup")(function* (
  settings: Settings,
  signer: Signer,
  histories: ReadonlyMap<string, ReadonlyArray<OtaRelease>>,
  group: Group,
) {
  const fs = yield* FileSystem.FileSystem;
  const live = historyOf(histories, groupOf(group))[0];
  const createdAt = (yield* now).iso;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-rollback-" });
  return yield* republish(
    settings,
    signer,
    dir,
    { type: "directive", json: rollBackToEmbeddedDirective(createdAt) },
    [],
    {
      kind: "rollback",
      type: "directive",
      channel: group.channel,
      platform: group.platform,
      runtimeVersion: group.runtimeVersion,
      createdAt,
      contentId: null,
      withdrawn: live?.record.contentId ?? null,
      commit: Option.getOrNull(settings.commit),
    },
  );
}, Effect.scoped);

export const rollback = Effect.fn("rollback")(function* (
  stage: Stage,
  platform: Platform,
  target: { readonly runtime: string } | { readonly app: App },
) {
  const settings = yield* Settings;
  const signer = yield* loadSigner(settings);
  const groups = yield* groupsToChange(settings, stage, platform, target);
  const histories = yield* listOtaReleases(settings);
  if ("runtime" in target) {
    const tag = yield* rollbackGroup(settings, signer, histories, groups[0]!);
    if (stage === "dev") yield* pruneDevReleases(settings, decodeReleaseNotes);
    return tag;
  }
  const failures = collectFailures();
  for (const group of groups) {
    yield* failures.attempt(groupOf(group), rollbackGroup(settings, signer, histories, group));
  }
  yield* failures.report("Roll back each of them by its --runtime once the cause is fixed.");
  return undefined;
});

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
    const asks = live.record.updateApp
      ? `  asks to install ${live.record.updateApp.minVersion} or later`
      : "";
    yield* Console.log(
      `${group}  ${live.tag}  ${live.record.kind}  ${what}  ${live.record.createdAt}${asks}`,
    );
  }
  if (!any) yield* Console.log(`no mobile updates published on ${channel}`);
  yield* Console.log(SYNC_NOTE);
});

/** Checks, or with `record` writes, the native inputs the support file vouches for. */
export const nativeInputs = Effect.fn("nativeInputs")(function* (record: boolean) {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  const file = yield* supportFile(settings);
  const support = yield* loadSupport(settings);
  if (!record) {
    const problem = yield* nativeInputsProblem(settings, support);
    if (problem) return yield* fail(problem);
    yield* Console.log("the mobile app's native inputs are the ones recorded as compatible");
    return;
  }
  const next: MobileSupport = {
    ...support,
    nativeInputs: {
      sha256: yield* nativeInputsHash(settings.root),
      minVersions: {
        "main/ios": support.lines["main/ios"].minVersion,
        "cn/ios": support.lines["cn/ios"].minVersion,
        "main/android": support.lines["main/android"].minVersion,
      },
    },
  };
  yield* fs.writeFileString(file, encodeMobileSupport(next));
  yield* Console.log(`recorded the native inputs in ${file}`);
});

/**
 * For scripts/fwai-mobile-compat-build.sh: the native input paths, and the JavaScript-only
 * packages the app's code can bundle (its dependencies, not its dev tools).
 */
export const compatInputs = Effect.fn("compatInputs")(function* () {
  const settings = yield* Settings;
  const { javascript } = yield* mobilePackages(settings.root, false);
  yield* Console.log(yield* encodeCompatInputs({ paths: NATIVE_INPUT_PATHS, javascript }));
});
const encodeCompatInputs = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ paths: Schema.Array(Schema.String), javascript: Schema.Array(Schema.String) }),
  ),
);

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
  Flag.optional,
);
const oneAppFlag = Flag.Literals("app", App.literals).pipe(
  Flag.withDescription(
    "Every supported prod build of the app (main or cn) instead of one --runtime.",
  ),
  Flag.optional,
);

/** --runtime, or --app for every supported prod runtime of that app; exactly one of them. */
const groupTarget = (runtime: Option.Option<string>, app: Option.Option<App>) =>
  Option.isSome(runtime) === Option.isSome(app)
    ? fail("pass either --runtime <rv> or --app main|cn")
    : Effect.succeed(
        Option.isSome(runtime) ? { runtime: runtime.value } : { app: Option.getOrThrow(app) },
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
      { stage: stageFlag, platform: platformFlag, runtime: runtimeFlag, app: oneAppFlag },
      ({ stage, platform, runtime, app }) =>
        Effect.flatMap(groupTarget(runtime, app), (target) => withdraw(stage, platform, target)),
    ).pipe(
      Command.withDescription("Send the group (or each of an app's) back to its previous update."),
    ),
    Command.make(
      "rollback",
      { stage: stageFlag, platform: platformFlag, runtime: runtimeFlag, app: oneAppFlag },
      ({ stage, platform, runtime, app }) =>
        Effect.flatMap(groupTarget(runtime, app), (target) => rollback(stage, platform, target)),
    ).pipe(
      Command.withDescription(
        "Send the group (or each of an app's) back to the update built into the app.",
      ),
    ),
    Command.make(
      "retarget",
      {
        stage: stageFlag,
        platform: platformFlag,
        from: Flag.String("from").pipe(
          Flag.withDescription("The runtimeVersion whose live update to publish; see list."),
        ),
        to: Flag.String("to").pipe(
          Flag.withDescription("The runtimeVersion of installed builds that should get it."),
        ),
      },
      ({ stage, platform, from, to }) => retarget(stage, platform, from, to),
    ).pipe(
      Command.withDescription(
        "Publish a runtime's live update to an older runtime of the same app.",
      ),
    ),
    Command.make("list", { stage: stageFlag }, ({ stage }) => list(stage)).pipe(
      Command.withDescription("Show the live release of each group."),
    ),
    Command.make(
      "native-inputs",
      {
        record: Flag.Boolean("record").pipe(
          Flag.withDescription(
            "Record the current native inputs as running the current JavaScript on every supported build.",
          ),
          Flag.withDefault(false),
        ),
      },
      ({ record }) => nativeInputs(record),
    ).pipe(
      Command.withDescription(
        "Check that the mobile app's native inputs are the ones recorded in scripts/lib/fwai-mobile-support.json.",
      ),
    ),
    Command.make("compat-inputs", {}, () => compatInputs()).pipe(
      Command.withDescription(
        "Print the mobile app's native input paths and the JavaScript packages it bundles, as JSON.",
      ),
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
