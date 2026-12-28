// The effectful half shared by scripts/fwai-mobile-update.ts and scripts/fwai-desktop-update.ts:
// commands, signing certificates and ota-* releases of dobig/fwai-releases (docs/fwai/release.md).
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  describeFile,
  devReleasesToPrune,
  groupHistories,
  keyMatchesCertificate,
  LEAF_DAYS,
  leafChainProblem,
  leafDaysLeft,
  leafStatus,
  type LeafUsage,
  generateRsaKeyPem,
  opensslConfig,
  type OtaFile,
  type OtaRecord,
  type OtaRelease,
  otaTag,
  releaseNotesDecoder,
  releaseRecordSchema,
} from "./fwai-ota-release.ts";

export class OtaUpdateError extends Schema.TaggedError<OtaUpdateError>()("OtaUpdateError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export const fail = (reason: string) => Effect.fail(new OtaUpdateError({ reason }));

export const now = DateTime.now.pipe(
  Effect.map((time) => ({ date: DateTime.toDateUtc(time), iso: DateTime.formatIso(time) })),
);

export const newUpdateId = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

export const randomSerial = Effect.flatMap(SecureRandom.SecureRandom, (random) =>
  random.randomBytes(16),
).pipe(Effect.map((bytes) => `0x${Buffer.from(bytes).toString("hex")}`));

export const SYNC_NOTE =
  "ota.fwaii.com syncs every 10 minutes, so this takes effect within about 10 minutes.";

export interface Signer {
  readonly keyPem: string;
  readonly certPem: string;
}

/** One kind of signing certificate: where it lives, what it is for, how it is named. */
export interface LeafProfile {
  /** In messages: "mobile update", "desktop update". */
  readonly label: string;
  /** Under the signing directory (~/.fwai-signing). */
  readonly dir: string;
  readonly subject: string;
  readonly extensions: string;
  readonly usage: LeafUsage;
}

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("../..", import.meta.url))),
);

export const otaSettings = Effect.fn("otaSettings")(function* (profile: LeafProfile) {
  const path = yield* Path.Path;
  const root = yield* RepoRoot;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));
  const signingDir = yield* Config.String("FWAI_SIGNING_DIR").pipe(
    Config.withDefault(path.join(home, ".fwai-signing")),
  );
  return {
    root,
    repo: yield* Config.String("FWAI_RELEASE_REPO").pipe(Config.withDefault("dobig/fwai-releases")),
    leafDir: path.join(signingDir, profile.dir),
    rootCert: yield* Config.String("FWAI_OTA_ROOT_CERT").pipe(
      Config.withDefault(path.join(root, "apps/mobile/certs/fwai-updates-root.pem")),
    ),
    inActions: (yield* Config.String("GITHUB_ACTIONS").pipe(Config.withDefault(""))) === "true",
    // FWAI_OTA_COMMIT: a workflow_run job's GITHUB_SHA is main's head, not the commit it publishes.
    commit: yield* Config.String("FWAI_OTA_COMMIT").pipe(
      Config.orElse(() => Config.String("GITHUB_SHA")),
      Config.option,
    ),
  };
});
export type OtaSettings = Effect.Success<ReturnType<typeof otaSettings>>;

/**
 * Runs a command; its stderr goes to ours. With `capture` its stdout is
 * returned instead of shown (private keys travel this way, never via disk).
 */
export const run = Effect.fn("run")(function* (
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

/**
 * openssl reading a private key from its stdin as `/dev/stdin`. On Linux a child's stdin from
 * Node is a socket, which openssl cannot open by that name; through `cat` it is a pipe, which it
 * can. The key still never touches the disk.
 */
export const opensslWithKey = (args: ReadonlyArray<string>, keyPem: string) =>
  run("sh", ["-c", 'cat | openssl "$@"', "openssl", ...args], {
    stdin: keyPem,
    capture: true,
  }).pipe(
    Effect.catchTags({
      OtaUpdateError: (error) =>
        fail(`openssl ${args[0] ?? ""} ${error.reason.replace(/^sh -c /, "")}`),
    }),
  );

export const decodeJson = <S extends Schema.Top>(schema: S, text: string, what: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError((cause) => new OtaUpdateError({ reason: `${what}: ${cause.message}` })),
  );

export const readText = Effect.fn("readText")(function* (file: string, missing: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) return yield* fail(missing);
  return yield* fs.readFileString(file);
});

/** The signing certificate and key, refused when the app would not trust them or they expire soon. */
export const loadSigner = Effect.fn("loadSigner")(function* (
  settings: OtaSettings,
  profile: LeafProfile,
) {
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
  const problem = leafChainProblem(certPem, rootPem, date, profile.usage);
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
      `${settings.inActions ? "::warning::" : "warning: "}the ${profile.label} signing certificate expires in ${days} day(s); run rotate (docs/fwai/release.md)`,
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
      prerelease: Schema.optional(Schema.Boolean),
      body: Schema.NullOr(Schema.String),
      assets: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String }))),
    }),
  ),
);
export type GitHubRelease = (typeof GitHubReleasePages.Type)[number][number];

/** Every release of the repository, newest first as GitHub lists them, drafts included. */
export const listReleases = Effect.fn("listReleases")(function* (settings: OtaSettings) {
  const pages = yield* decodeJson(
    GitHubReleasePages,
    yield* run(
      "gh",
      ["api", "--paginate", "--slurp", `repos/${settings.repo}/releases?per_page=100`],
      { capture: true },
    ),
    `releases of ${settings.repo}`,
  );
  return pages.flat();
});

const decodeAnyRecord = releaseNotesDecoder(releaseRecordSchema(Schema.String));

/**
 * Each group's ota-* releases (newest, the live one, first) whose record `decode` accepts. A
 * record of another tool (the other platforms) is passed over; one no tool made is logged.
 */
export const otaHistories = Effect.fn("otaHistories")(function* <R extends OtaRecord>(
  releases: ReadonlyArray<GitHubRelease>,
  decode: (body: string | null | undefined) => R | undefined,
) {
  const ota: Array<OtaRelease<R>> = [];
  for (const release of releases) {
    if (release.draft || !release.tag_name.startsWith("ota-")) continue;
    const record = decode(release.body);
    if (record) {
      ota.push({ tag: release.tag_name, id: release.id, record });
    } else if (decodeAnyRecord(release.body) === undefined) {
      yield* Console.log(`ignoring ${release.tag_name}: not made by this tool`);
    }
  }
  return groupHistories(ota);
});

const isDevMeta = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ channel: Schema.Literal("dev") })),
);

/**
 * Deletes each dev group's releases beyond the newest few (devReleasesToPrune), so dev's many
 * publishes never push staging and prod out of the newest 100 releases the site reads. A release
 * is deleted only when its meta.json, what the site goes by, also says channel dev.
 */
export const pruneDevReleases = Effect.fn("pruneDevReleases")(function* <R extends OtaRecord>(
  settings: OtaSettings,
  decode: (body: string | null | undefined) => R | undefined,
) {
  const histories = yield* otaHistories(yield* listReleases(settings), decode);
  for (const release of devReleasesToPrune([...histories.values()].flat())) {
    const meta = yield* run(
      "gh",
      ["release", "download", release.tag, "-R", settings.repo, "-p", "meta.json", "-O", "-"],
      { capture: true },
    );
    if (Option.isNone(isDevMeta(meta))) {
      yield* Console.log(`keeping ${release.tag}: its meta.json is not channel dev`);
      continue;
    }
    yield* run("gh", [
      "release",
      "delete",
      release.tag,
      "-R",
      settings.repo,
      "--yes",
      "--cleanup-tag",
    ]);
    yield* Console.log(`deleted ${release.tag} (dev keeps the newest releases of each group)`);
  }
});

/** Uploads a release as a draft, then publishes it, so the site never sees it half uploaded. */
export const createRelease = Effect.fn("createRelease")(function* (
  settings: OtaSettings,
  dir: string,
  record: OtaRecord,
  notes: string,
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
    notes,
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
export const downloadRelease = Effect.fn("downloadRelease")(function* <
  S extends Schema.Top & { readonly Type: { readonly files: ReadonlyArray<OtaFile> } },
>(settings: OtaSettings, tag: string, dir: string, metaSchema: S) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* run("gh", ["release", "download", tag, "-R", settings.repo, "-D", dir]);
  const meta: S["Type"] = yield* decodeJson(
    metaSchema,
    yield* fs.readFileString(path.join(dir, "meta.json")),
    `${tag} meta.json`,
  );
  for (const file of meta.files) {
    const got = describeFile(yield* fs.readFile(path.join(dir, file.name)));
    if (got.sha256 !== file.sha256 || got.size !== file.size) {
      return yield* fail(`${tag}: ${file.name} does not match its meta.json`);
    }
  }
  return { meta, manifest: yield* fs.readFileString(path.join(dir, "manifest")) };
});

/** A signing certificate issued by the root; the root key arrives in memory only. */
export const signLeaf = Effect.fn("signLeaf")(function* (
  rootCert: string,
  rootKeyPem: string,
  days: number,
  profile: Pick<LeafProfile, "subject" | "extensions">,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-ota-leaf-" });
  const config = path.join(dir, "openssl.cnf");
  const csr = path.join(dir, "leaf.csr");
  yield* fs.writeFileString(config, opensslConfig(profile.extensions));
  const keyPem = generateRsaKeyPem(2048);
  yield* fs.writeFileString(
    csr,
    yield* opensslWithKey(
      ["req", "-new", "-key", "/dev/stdin", "-subj", profile.subject, "-config", config],
      keyPem,
    ),
  );
  const certPem = yield* opensslWithKey(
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
    rootKeyPem,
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
  settings: OtaSettings,
  profile: LeafProfile,
  rootKeyFile: string,
  identity: Option.Option<string>,
) {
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
  const signer = yield* signLeaf(settings.rootCert, rootKeyPem, LEAF_DAYS, profile);
  const { date } = yield* now;
  const problem = leafChainProblem(signer.certPem, rootPem, date, profile.usage);
  if (problem) return yield* fail(`issued a certificate the app would refuse: ${problem}`);
  yield* writeLeaf(settings.leafDir, signer);
  yield* Console.log(
    `signing certificate in ${settings.leafDir}, valid ${leafDaysLeft(signer.certPem, date)} days`,
  );
});
