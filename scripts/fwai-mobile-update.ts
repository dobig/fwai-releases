#!/usr/bin/env node
// Mobile over-the-air updates: builds, signs and publishes them as ota-*
// releases of dobig/fwai-releases, which ota.fwaii.com mirrors every 10 minutes
// and serves to the app. See docs/fwai/release.md "Mobile updates (OTA)".

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  buildManifest,
  chainProblem,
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
  groupHistories,
  groupOf,
  gzip,
  keyMatchesCertificate,
  LEAF_DAYS,
  LEAF_EXTENSIONS,
  LEAF_SUBJECT,
  leafDaysLeft,
  leafStatus,
  manifestAsset,
  md5Hex,
  MetaFile,
  mobileEnv,
  type OtaFile,
  type OtaRelease,
  opensslConfig,
  otaTag,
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

export class MobileUpdateError extends Schema.TaggedError<MobileUpdateError>()(
  "MobileUpdateError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const fail = (reason: string) => Effect.fail(new MobileUpdateError({ reason }));

const now = DateTime.now.pipe(
  Effect.map((time) => ({ date: DateTime.toDateUtc(time), iso: DateTime.formatIso(time) })),
);

const newUpdateId = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

const randomSerial = Effect.flatMap(SecureRandom.SecureRandom, (random) =>
  random.randomBytes(16),
).pipe(Effect.map((bytes) => `0x${Buffer.from(bytes).toString("hex")}`));

const SYNC_NOTE =
  "ota.fwaii.com syncs every 10 minutes, so this takes effect within about 10 minutes.";

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

export const Settings = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* RepoRoot;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));
  const signingDir = yield* Config.String("FWAI_SIGNING_DIR").pipe(
    Config.withDefault(path.join(home, ".fwai-signing")),
  );
  return {
    root,
    repo: yield* Config.String("FWAI_RELEASE_REPO").pipe(Config.withDefault("dobig/fwai-releases")),
    leafDir: path.join(signingDir, "mobile-updates"),
    rootCert: yield* Config.String("FWAI_OTA_ROOT_CERT").pipe(
      Config.withDefault(path.join(root, "apps/mobile/certs/fwai-updates-root.pem")),
    ),
    inActions: (yield* Config.String("GITHUB_ACTIONS").pipe(Config.withDefault(""))) === "true",
    commit: yield* Config.String("GITHUB_SHA").pipe(Config.option),
  };
});
type Settings = Effect.Success<typeof Settings>;

/**
 * Runs a command; its stderr goes to ours. With `capture` its stdout is
 * returned instead of shown (private keys travel this way, never via disk).
 */
const run = Effect.fn("run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly stdin?: string;
    readonly capture?: boolean;
    readonly tty?: boolean;
  } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.env ? { env: options.env, extendEnv: true } : {}),
          // A detached child leaves our session and cannot open /dev/tty for age's passphrase.
          ...(options.tty ? { detached: false } : {}),
          stdin:
            options.stdin === undefined
              ? "ignore"
              : Stream.make(new TextEncoder().encode(options.stdin)),
          stdout: options.capture ? "pipe" : "inherit",
          stderr: "inherit",
        }),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode.pipe(Effect.map(Number)),
        ],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* fail(`${command} ${args[0] ?? ""} exited with ${exitCode}`);
      }
      return stdout;
    }),
  );
});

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

const decodeJson = <S extends Schema.Top>(schema: S, text: string, what: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError((cause) => new MobileUpdateError({ reason: `${what}: ${cause.message}` })),
  );

const readText = Effect.fn("readText")(function* (file: string, missing: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) return yield* fail(missing);
  return yield* fs.readFileString(file);
});

/** The signing certificate and key, refused when the app would not trust them or they expire soon. */
export const loadSigner = Effect.fn("loadSigner")(function* (settings: Settings) {
  const path = yield* Path.Path;
  const { date } = yield* now;
  const certPem = yield* readText(
    path.join(settings.leafDir, "leaf-cert.pem"),
    `no signing certificate in ${settings.leafDir}: run issue-leaf (docs/fwai/release.md)`,
  );
  const keyPem = yield* readText(
    path.join(settings.leafDir, "leaf-key.pem"),
    `no signing key in ${settings.leafDir}: run issue-leaf (docs/fwai/release.md)`,
  );
  const rootPem = yield* readText(
    settings.rootCert,
    `no root certificate at ${settings.rootCert}: run init-root (docs/fwai/release.md)`,
  );
  if (!keyMatchesCertificate(keyPem, certPem)) {
    return yield* fail(`${settings.leafDir}: leaf-key.pem does not belong to leaf-cert.pem`);
  }
  const problem = chainProblem(certPem, rootPem, date);
  if (problem) return yield* fail(`${problem}; run rotate (docs/fwai/release.md)`);
  const days = leafDaysLeft(certPem, date);
  const status = leafStatus(days);
  if (status === "refuse") {
    return yield* fail(
      `the signing certificate expires in ${days} day(s); run rotate before publishing (docs/fwai/release.md)`,
    );
  }
  if (status === "warn") {
    yield* Console.log(
      `${settings.inActions ? "::warning::" : "warning: "}the mobile update signing certificate expires in ${days} day(s); run rotate (docs/fwai/release.md)`,
    );
  }
  return { keyPem, certPem } satisfies Signer;
});

/** Every page of the release list (`gh api --paginate --slurp`). */
const GitHubReleasePages = Schema.Array(
  Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      tag_name: Schema.String,
      draft: Schema.Boolean,
      body: Schema.NullOr(Schema.String),
    }),
  ),
);

/** Every ota-* release this tool made: an old group's live release can be far down the list. */
const listOtaReleases = Effect.fn("listOtaReleases")(function* (settings: Settings) {
  const pages = yield* decodeJson(
    GitHubReleasePages,
    yield* run(
      "gh",
      ["api", "--paginate", "--slurp", `repos/${settings.repo}/releases?per_page=100`],
      { capture: true },
    ),
    `releases of ${settings.repo}`,
  );
  const ota: Array<OtaRelease> = [];
  for (const release of pages.flat()) {
    if (release.draft || !release.tag_name.startsWith("ota-")) continue;
    const record = decodeReleaseNotes(release.body);
    if (record) {
      ota.push({ tag: release.tag_name, id: release.id, record });
    } else {
      yield* Console.log(`ignoring ${release.tag_name}: not made by this tool`);
    }
  }
  return groupHistories(ota);
});

const historyOf = (histories: ReadonlyMap<string, ReadonlyArray<OtaRelease>>, group: string) =>
  histories.get(group) ?? [];

/** Uploads a release as a draft, then publishes it, so the site never sees it half uploaded. */
const createRelease = Effect.fn("createRelease")(function* (
  settings: Settings,
  dir: string,
  record: ReleaseRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tag = otaTag(record);
  const files = (yield* fs.readDirectory(dir)).toSorted().map((name) => path.join(dir, name));
  yield* run("gh", [
    "release",
    "create",
    tag,
    ...files,
    "-R",
    settings.repo,
    "--draft",
    "--latest=false",
    "--target",
    "prod",
    "--title",
    tag,
    "--notes",
    encodeReleaseNotes(record),
  ]);
  yield* run("gh", [
    "release",
    "edit",
    tag,
    "-R",
    settings.repo,
    "--draft=false",
    "--latest=false",
  ]);
  yield* Console.log(`published ${tag}. ${SYNC_NOTE}`);
  return tag;
});

/** Downloads a published release and checks every file against its meta.json. */
const downloadRelease = Effect.fn("downloadRelease")(function* (
  settings: Settings,
  tag: string,
  dir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* run("gh", ["release", "download", tag, "-R", settings.repo, "-D", dir]);
  const meta = yield* decodeJson(
    MetaFile,
    yield* fs.readFileString(path.join(dir, "meta.json")),
    `${tag} meta.json`,
  );
  for (const file of meta.files) {
    const got = describeFile(yield* fs.readFile(path.join(dir, file.name)));
    if (got.sha256 !== file.sha256 || got.size !== file.size) {
      return yield* fail(`${tag}: ${file.name} does not match its meta.json`);
    }
  }
  const signed = signedBodyOf(yield* fs.readFileString(path.join(dir, "manifest")));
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
  return yield* createRelease(settings, dir, record);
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
      groups.push(group);
    }
    apps.push({ app: each, appEnv, groups });
  }
  const unknown = unknownRuntimeGroups(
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
  return yield* republish(settings, signer, dir, { type: "manifest", json }, meta.files, {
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
  return yield* republish(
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
export const signLeaf = Effect.fn("signLeaf")(function* (
  rootCert: string,
  rootKeyPem: string,
  days: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-leaf-" });
  const config = path.join(dir, "openssl.cnf");
  const csr = path.join(dir, "leaf.csr");
  yield* fs.writeFileString(config, opensslConfig(LEAF_EXTENSIONS));
  const keyPem = generateRsaKeyPem(2048);
  yield* fs.writeFileString(
    csr,
    yield* run(
      "openssl",
      ["req", "-new", "-key", "/dev/stdin", "-subj", LEAF_SUBJECT, "-config", config],
      { stdin: keyPem, capture: true },
    ),
  );
  const certPem = yield* run(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      rootCert,
      "-CAkey",
      "/dev/stdin",
      "-days",
      String(days),
      "-sha256",
      "-set_serial",
      yield* randomSerial,
      "-extfile",
      config,
      "-extensions",
      "ext",
    ],
    { stdin: rootKeyPem, capture: true },
  );
  return { keyPem, certPem } satisfies Signer;
}, Effect.scoped);

/** Replaces the signing key and certificate in the signing directory (700, files 600). */
export const writeLeaf = Effect.fn("writeLeaf")(function* (leafDir: string, signer: Signer) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(leafDir, { recursive: true, mode: 0o700 });
  yield* fs.chmod(leafDir, 0o700);
  for (const [name, pem] of [
    ["leaf-key.pem", signer.keyPem],
    ["leaf-cert.pem", signer.certPem],
  ] as const) {
    const file = path.join(leafDir, name);
    yield* fs.writeFileString(`${file}.new`, pem, { mode: 0o600 });
    yield* fs.chmod(`${file}.new`, 0o600);
    yield* fs.rename(`${file}.new`, file);
  }
});

/** Decrypts the root key into memory and issues a 180-day signing certificate to ~/.fwai-signing. */
export const issueLeaf = Effect.fn("issueLeaf")(function* (
  rootKeyFile: string,
  identity: Option.Option<string>,
) {
  const settings = yield* Settings;
  const rootPem = yield* readText(
    settings.rootCert,
    `no root certificate at ${settings.rootCert}: run init-root first`,
  );
  const rootKeyPem = yield* run(
    "age",
    ["-d", ...(Option.isSome(identity) ? ["-i", identity.value] : []), rootKeyFile],
    { capture: true, tty: true },
  );
  if (!keyMatchesCertificate(rootKeyPem, rootPem)) {
    return yield* fail(`${rootKeyFile} is not the key of ${settings.rootCert}`);
  }
  const signer = yield* signLeaf(settings.rootCert, rootKeyPem, LEAF_DAYS);
  const { date } = yield* now;
  const problem = chainProblem(signer.certPem, rootPem, date);
  if (problem) return yield* fail(`issued a certificate the app would refuse: ${problem}`);
  yield* writeLeaf(settings.leafDir, signer);
  yield* Console.log(
    `signing certificate in ${settings.leafDir}, valid ${leafDaysLeft(signer.certPem, date)} days`,
  );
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
  Flag.withDescription("staging publishes to channel preview, prod to production."),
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
