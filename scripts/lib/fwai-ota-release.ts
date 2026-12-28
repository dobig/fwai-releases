// oxlint-disable effecttsgo/node-builtin-import -- Signs, hashes and checks certificates with node:crypto and gzips with node:zlib; Effect has neither.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// What the mobile and desktop update publishers share (scripts/fwai-mobile-update.ts,
// scripts/fwai-desktop-update.ts): ota-* releases of dobig/fwai-releases, their meta.json
// and notes, and the signing certificates under the one root (docs/fwai/release.md).

export const LEAF_WARN_DAYS = 30;
export const LEAF_REFUSE_DAYS = 14;

export const Stage = Schema.Literals(["dev", "staging", "prod"]);
export type Stage = typeof Stage.Type;
export const Channel = Schema.Literals(["dev", "preview", "production"]);
export type Channel = typeof Channel.Type;

const STAGE_CHANNELS: Record<Stage, Channel> = {
  dev: "dev",
  staging: "preview",
  prod: "production",
};

export const channelForStage = (stage: Stage): Channel => STAGE_CHANNELS[stage];

export interface OtaFile {
  /** base64url SHA-256: the asset's name on the OTA site. */
  readonly name: string;
  readonly sha256: string;
  readonly size: number;
}

export const describeFile = (bytes: Uint8Array): OtaFile => {
  const digest = NodeCrypto.createHash("sha256").update(bytes).digest();
  return { name: digest.toString("base64url"), sha256: digest.toString("hex"), size: bytes.length };
};

export const gzip = (bytes: Uint8Array) => new Uint8Array(NodeZlib.gzipSync(bytes, { level: 9 }));

/** The site's meta.json: what it downloads and checks before it serves the manifest. */
export const encodeMeta = (meta: {
  readonly channel: Channel;
  readonly platform: string;
  readonly runtimeVersion: string;
  readonly createdAt: string;
  readonly files: ReadonlyArray<OtaFile>;
}) =>
  `${JSON.stringify(
    {
      channel: meta.channel,
      platform: meta.platform,
      runtimeVersion: meta.runtimeVersion,
      createdAt: meta.createdAt,
      files: meta.files.map(({ name, sha256, size }) => ({ name, sha256, size })),
    },
    null,
    2,
  )}\n`;

export const metaFileSchema = <P extends Schema.Top>(platform: P) =>
  Schema.Struct({
    channel: Channel,
    platform,
    runtimeVersion: Schema.String,
    createdAt: Schema.String,
    files: Schema.Array(
      Schema.Struct({ name: Schema.String, sha256: Schema.String, size: Schema.Number }),
    ),
  });

/** ota-<channel>-<platform>-<runtimeVersion, 12 chars>-<UTC timestamp> */
export const otaTag = (input: {
  readonly channel: Channel;
  readonly platform: string;
  readonly runtimeVersion: string;
  readonly createdAt: string;
}) =>
  `ota-${input.channel}-${input.platform}-${input.runtimeVersion.slice(0, 12)}-${input.createdAt
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "")}`;

export const ReleaseKind = Schema.Literals(["publish", "withdraw", "rollback", "rotate"]);
export type ReleaseKind = typeof ReleaseKind.Type;

/**
 * What a release is, kept in its notes: the site reads only meta.json, so this
 * is for the publisher (live content, what was withdrawn) and for people.
 */
export const releaseRecordSchema = <P extends Schema.Top>(platform: P) =>
  Schema.Struct({
    kind: ReleaseKind,
    type: Schema.Literals(["manifest", "directive"]),
    channel: Channel,
    platform,
    runtimeVersion: Schema.String,
    createdAt: Schema.String,
    /** The content id of the manifest; null for a directive. */
    contentId: Schema.NullOr(Schema.String),
    /** Content this release took off the air (withdraw, rollback). */
    withdrawn: Schema.NullOr(Schema.String),
    commit: Schema.NullOr(Schema.String),
  });

export interface OtaRecord {
  readonly kind: ReleaseKind;
  readonly type: "manifest" | "directive";
  readonly channel: Channel;
  readonly platform: string;
  readonly runtimeVersion: string;
  readonly createdAt: string;
  readonly contentId: string | null;
  readonly withdrawn: string | null;
  readonly commit: string | null;
}

const RECORD_PATTERN = /<!-- fwai-ota (\{.*\}) -->/;

export const encodeReleaseNotes = (record: OtaRecord, lines: ReadonlyArray<string>) =>
  [...lines, "", `<!-- fwai-ota ${JSON.stringify(record)} -->`, ""].join("\n");

/** The record a tool's notes carry, when it is one of that tool's (its platforms). */
export const releaseNotesDecoder = <S extends Schema.Codec<unknown, unknown, never, never>>(
  schema: S,
) => {
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(schema));
  return (body: string | null | undefined): S["Type"] | undefined => {
    const json = RECORD_PATTERN.exec(body ?? "")?.[1];
    return json === undefined ? undefined : Option.getOrUndefined(decode(json));
  };
};

export interface OtaRelease<R extends OtaRecord> {
  readonly tag: string;
  readonly id: number;
  readonly record: R;
}

export const groupOf = (record: {
  readonly channel: string;
  readonly platform: string;
  readonly runtimeVersion: string;
}) => `${record.channel}/${record.platform}/${record.runtimeVersion}`;

/** The site's order: newest createdAt wins, then the higher release id. */
export const newestFirst = <R extends OtaRecord>(releases: ReadonlyArray<OtaRelease<R>>) =>
  releases.toSorted((a, b) =>
    a.record.createdAt === b.record.createdAt
      ? b.id - a.id
      : a.record.createdAt < b.record.createdAt
        ? 1
        : -1,
  );

/** Each group's releases, newest (live) first. */
export const groupHistories = <R extends OtaRecord>(releases: ReadonlyArray<OtaRelease<R>>) => {
  const groups = new Map<string, Array<OtaRelease<R>>>();
  for (const release of newestFirst(releases)) {
    const key = groupOf(release.record);
    groups.set(key, [...(groups.get(key) ?? []), release]);
  }
  return groups;
};

const pulledContent = (history: ReadonlyArray<OtaRelease<OtaRecord>>) => {
  const pulled = new Set<string>();
  for (const release of history) {
    if (release.record.withdrawn !== null) pulled.add(release.record.withdrawn);
  }
  return pulled;
};

export type PublishDecision = "publish" | "live" | "withdrawn";

/** Same content as the live update, or content someone withdrew, is not published again. */
export const publishDecision = (
  history: ReadonlyArray<OtaRelease<OtaRecord>>,
  contentId: string,
): PublishDecision => {
  const live = history[0];
  if (live?.record.type === "manifest" && live.record.contentId === contentId) return "live";
  return pulledContent(history).has(contentId) ? "withdrawn" : "publish";
};

/** The newest earlier update whose content is neither live nor withdrawn. */
export const withdrawTarget = <R extends OtaRecord>(history: ReadonlyArray<OtaRelease<R>>) => {
  const [live, ...older] = history;
  if (!live) return undefined;
  const pulled = pulledContent(history);
  if (live.record.contentId !== null) pulled.add(live.record.contentId);
  return older.find(
    (release) =>
      release.record.type === "manifest" &&
      release.record.contentId !== null &&
      !pulled.has(release.record.contentId),
  );
};

/** How many releases each dev group keeps: the site reads only the newest 100 of the repository. */
export const DEV_KEEP = 3;

/**
 * The dev releases to delete: each dev group's beyond its newest DEV_KEEP, except the one a
 * withdraw would go back to. Only `ota-dev-*` tags whose record says channel dev; the caller
 * checks meta.json too.
 */
export const devReleasesToPrune = <R extends OtaRecord>(
  releases: ReadonlyArray<OtaRelease<R>>,
  keep: number = DEV_KEEP,
) =>
  [...groupHistories(releases).values()].flatMap((history) => {
    const target = withdrawTarget(history);
    return history
      .slice(keep)
      .filter(
        (release) =>
          release !== target &&
          release.tag.startsWith("ota-dev-") &&
          release.record.channel === "dev",
      );
  });

/** OpenSSL extension sections; expo-updates checks exactly these bits on the mobile leaf. */
export const ROOT_EXTENSIONS = [
  "basicConstraints = critical, CA:true",
  "keyUsage = critical, keyCertSign, cRLSign",
  "subjectKeyIdentifier = hash",
].join("\n");
export const leafExtensions = (extendedKeyUsage: string) =>
  [
    "basicConstraints = critical, CA:false",
    "keyUsage = critical, digitalSignature",
    `extendedKeyUsage = critical, ${extendedKeyUsage}`,
    "subjectKeyIdentifier = hash",
    "authorityKeyIdentifier = keyid",
  ].join("\n");
export const ROOT_SUBJECT = "/O=fwai/CN=fwai mobile updates root";
export const ROOT_DAYS = 7305;
export const LEAF_DAYS = 180;

export const opensslConfig = (extensions: string) =>
  `[req]\ndistinguished_name = dn\n[dn]\n[ext]\n${extensions}\n`;

export const generateRsaKeyPem = (modulusLength: number) =>
  NodeCrypto.generateKeyPairSync("rsa", { modulusLength }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;

export const keyMatchesCertificate = (keyPem: string, certPem: string) =>
  new NodeCrypto.X509Certificate(certPem).checkPrivateKey(NodeCrypto.createPrivateKey(keyPem));

/**
 * What a signing certificate is for: the extended key usage the app requires, and the ones it
 * refuses, so a mobile certificate never signs a desktop update and the other way round.
 */
export interface LeafUsage {
  readonly name: string;
  readonly oid: string;
  readonly forbidden: ReadonlyArray<{ readonly name: string; readonly oid: string }>;
}

/** Why the app would refuse this signing certificate under this root, or undefined. */
export const leafChainProblem = (leafPem: string, rootPem: string, now: Date, usage: LeafUsage) => {
  const leaf = new NodeCrypto.X509Certificate(leafPem);
  const root = new NodeCrypto.X509Certificate(rootPem);
  if (!root.ca) return "the root certificate is not a CA";
  if (root.subject !== root.issuer || !root.verify(root.publicKey))
    return "the root certificate is not self-signed";
  if (leaf.ca) return "the signing certificate is a CA";
  if (!leaf.checkIssued(root) || !leaf.verify(root.publicKey))
    return "the signing certificate was not issued by the root certificate";
  const usages = leaf.keyUsage ?? [];
  if (!usages.includes(usage.oid))
    return `the signing certificate has no ${usage.name} extended key usage`;
  const other = usage.forbidden.find((each) => usages.includes(each.oid));
  if (other) return `the signing certificate has the ${other.name} extended key usage`;
  if (leaf.validFromDate > now) return "the signing certificate is not valid yet";
  return undefined;
};

export const leafDaysLeft = (certPem: string, now: Date) =>
  Math.floor(
    (new NodeCrypto.X509Certificate(certPem).validToDate.getTime() - now.getTime()) / 86_400_000,
  );

export type LeafStatus = "ok" | "warn" | "refuse";

export const leafStatus = (daysLeft: number): LeafStatus =>
  daysLeft < LEAF_REFUSE_DAYS ? "refuse" : daysLeft < LEAF_WARN_DAYS ? "warn" : "ok";
