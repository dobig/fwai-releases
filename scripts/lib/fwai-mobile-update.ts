// oxlint-disable effecttsgo/node-builtin-import -- Signs, hashes and checks certificates with node:crypto and gzips with node:zlib; Effect has neither.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// The pure half of scripts/fwai-mobile-update.ts: the release format the OTA site
// serves (docs/fwai/release.md "Mobile updates (OTA)") and expo-updates reads.

/** Fixed by contract with the OTA site (docs/fwai/release.md). */
export const OTA_BOUNDARY = "fwai-ota-boundary-v1";
export const OTA_ASSET_URL = "https://ota.fwaii.com/assets/";
export const OTA_KEY_ID = "main";
export const OTA_ALGORITHM = "rsa-v1_5-sha256";
export const CODE_SIGNING_EKU = "1.3.6.1.5.5.7.3.3";
export const LEAF_WARN_DAYS = 30;
export const LEAF_REFUSE_DAYS = 14;

export const Stage = Schema.Literals(["staging", "prod"]);
export type Stage = typeof Stage.Type;
export const Platform = Schema.Literals(["ios", "android"]);
export type Platform = typeof Platform.Type;
export const Channel = Schema.Literals(["preview", "production"]);
export type Channel = typeof Channel.Type;

export const channelForStage = (stage: Stage): Channel =>
  stage === "prod" ? "production" : "preview";
/** The APP_VARIANT the stage's store build uses, so the runtime fingerprint matches it. */
export const appVariantForStage = (stage: Stage) => (stage === "prod" ? "production" : "preview");

/**
 * `main` is the store app; `cn` the China mainland app (scripts/fwai-build-ios.sh --cn),
 * iOS and prod only. Its bundle id and team are part of the fingerprint, so it is its own group.
 */
export const App = Schema.Literals(["main", "cn"]);
export type App = typeof App.Type;

/** Relative to the repository; fwai-build-ios.sh --cn sources the same file. */
export const APP_ENV_FILES: Record<App, string | undefined> = {
  main: undefined,
  cn: "scripts/lib/fwai-ios-cn.env",
};

/** The KEY=VALUE lines of a shell env file, or undefined when a line is anything else. */
export const parseEnvFile = (text: string): Record<string, string> | undefined => {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=([^\s"'`$\\;&|<>()]*)$/.exec(line);
    if (!match) return undefined;
    env[match[1]!] = match[2]!;
  }
  return env;
};

/** The variables of an apps/mobile command; the app's own cannot change the variant. */
export const mobileEnv = (stage: Stage, appEnv: Readonly<Record<string, string>>) => ({
  ...appEnv,
  APP_VARIANT: appVariantForStage(stage),
  EXPO_NO_GIT_STATUS: "1",
});

/** The groups one publish makes. Staging has no CN build, so it never gets CN updates. */
export const publishTargets = (
  stage: Stage,
  platform: Platform | "all",
  app: App | "all",
): ReadonlyArray<{ readonly app: App; readonly platform: Platform }> => {
  const platforms: ReadonlyArray<Platform> = platform === "all" ? ["ios", "android"] : [platform];
  const apps: ReadonlyArray<App> = app === "all" ? ["main", "cn"] : [app];
  return apps.flatMap((each) =>
    platforms
      .filter((p) => each === "main" || (p === "ios" && stage === "prod"))
      .map((p) => ({ app: each, platform: p })),
  );
};

export interface OtaFile {
  /** base64url SHA-256: the manifest's `hash` and the asset's name on the OTA site. */
  readonly name: string;
  readonly sha256: string;
  readonly size: number;
}

export const describeFile = (bytes: Uint8Array): OtaFile => {
  const digest = NodeCrypto.createHash("sha256").update(bytes).digest();
  return { name: digest.toString("base64url"), sha256: digest.toString("hex"), size: bytes.length };
};

/** expo export names assets by their md5, which expo-updates uses as the asset key. */
export const md5Hex = (bytes: Uint8Array) =>
  NodeCrypto.createHash("md5").update(bytes).digest("hex");

export const gzip = (bytes: Uint8Array) => new Uint8Array(NodeZlib.gzipSync(bytes, { level: 9 }));

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ttf: "font/ttf",
  otf: "font/otf",
  json: "application/json",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
};

export const contentTypeForExtension = (ext: string) =>
  CONTENT_TYPES[ext.toLowerCase()] ?? "application/octet-stream";

export interface ManifestAsset {
  readonly hash: string;
  readonly key: string;
  readonly contentType: string;
  readonly fileExtension?: string;
  readonly url: string;
}

/** One file of `expo export`, as a manifest entry. The key is the export's md5 file name. */
export const manifestAsset = (
  file: OtaFile,
  key: string,
  ext: string | undefined,
): ManifestAsset => ({
  hash: file.name,
  key,
  contentType: ext === undefined ? "application/javascript" : contentTypeForExtension(ext),
  ...(ext === undefined ? {} : { fileExtension: `.${ext}` }),
  url: `${OTA_ASSET_URL}${file.name}`,
});

export interface UpdateManifest {
  readonly id: string;
  readonly createdAt: string;
  readonly runtimeVersion: string;
  readonly launchAsset: ManifestAsset;
  readonly assets: ReadonlyArray<ManifestAsset>;
  readonly metadata: Record<string, never>;
  readonly extra: { readonly expoClient: unknown };
}

export const buildManifest = (input: {
  readonly id: string;
  readonly createdAt: string;
  readonly runtimeVersion: string;
  readonly launchAsset: ManifestAsset;
  readonly assets: ReadonlyArray<ManifestAsset>;
  readonly expoClient: unknown;
}): UpdateManifest => ({
  id: input.id,
  createdAt: input.createdAt,
  runtimeVersion: input.runtimeVersion,
  launchAsset: input.launchAsset,
  assets: input.assets,
  metadata: {},
  extra: { expoClient: input.expoClient },
});

export const encodeManifest = (manifest: UpdateManifest) => JSON.stringify(manifest);

/** The same update under a new id and time, so the app takes it again. */
export const reissueManifest = (json: string, id: string, createdAt: string) => {
  try {
    const manifest: unknown = JSON.parse(json);
    return typeof manifest === "object" && manifest !== null && "launchAsset" in manifest
      ? JSON.stringify({ ...manifest, id, createdAt })
      : undefined;
  } catch {
    return undefined;
  }
};

/** Without `version`, which every release bumps: a release that changes nothing else publishes nothing. */
const configContent = (expoClient: unknown) =>
  typeof expoClient === "object" && expoClient !== null && !Array.isArray(expoClient)
    ? Object.fromEntries(Object.entries(expoClient).filter(([key]) => key !== "version"))
    : expoClient;

/**
 * Identifies what an update delivers (code, assets, config), not when it was
 * published. The code is named by the export's bundle file name, a hash of the
 * JavaScript: Hermes bytecode differs byte for byte between identical builds.
 */
export const contentIdOf = (content: {
  readonly bundleFile: string;
  readonly assets: ReadonlyArray<{ readonly hash: string }>;
  readonly expoClient: unknown;
}) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        content.bundleFile,
        content.assets.map((asset) => asset.hash).toSorted(),
        configContent(content.expoClient),
      ]),
    )
    .digest("hex");

export const rollBackToEmbeddedDirective = (commitTime: string) =>
  JSON.stringify({ type: "rollBackToEmbedded", parameters: { commitTime } });

/** Expo code signing: RSASSA-PKCS1-v1_5 SHA-256 over the exact part body. */
export const signatureHeader = (body: string, privateKeyPem: string) => {
  const sig = NodeCrypto.sign("sha256", Buffer.from(body, "utf8"), privateKeyPem).toString(
    "base64",
  );
  return `sig="${sig}", keyid="${OTA_KEY_ID}", alg="${OTA_ALGORITHM}"`;
};

export interface MultipartPart {
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

// expo-updates reads part header names case-sensitively, so they stay lowercase.
export const encodeMultipart = (parts: ReadonlyArray<MultipartPart>) =>
  parts
    .map(
      (part) =>
        `--${OTA_BOUNDARY}\r\n${Object.entries(part.headers)
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join("")}\r\n${part.body}\r\n`,
    )
    .join("") + `--${OTA_BOUNDARY}--\r\n`;

export const decodeMultipart = (text: string): ReadonlyArray<MultipartPart> | undefined => {
  const open = `--${OTA_BOUNDARY}\r\n`;
  const close = `\r\n--${OTA_BOUNDARY}--\r\n`;
  if (!text.startsWith(open) || !text.endsWith(close)) return undefined;
  const parts: Array<MultipartPart> = [];
  for (const chunk of text
    .slice(open.length, text.length - close.length)
    .split(`\r\n--${OTA_BOUNDARY}\r\n`)) {
    const split = chunk.indexOf("\r\n\r\n");
    if (split < 0) return undefined;
    const headers: Record<string, string> = {};
    for (const line of chunk.slice(0, split).split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon < 0) return undefined;
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    parts.push({ headers, body: chunk.slice(split + 4) });
  }
  return parts;
};

export const partName = (part: MultipartPart) =>
  /name="([^"]*)"/.exec(part.headers["content-disposition"] ?? "")?.[1];

export interface Signer {
  readonly keyPem: string;
  readonly certPem: string;
}

const signedPart = (name: string, body: string, signer: Signer): MultipartPart => ({
  headers: {
    "content-disposition": `form-data; name="${name}"`,
    "content-type": "application/json; charset=utf-8",
    "expo-signature": signatureHeader(body, signer.keyPem),
  },
  body,
});

// The app appends its embedded root certificate to this chain (expo-updates
// CodeSigningConfiguration), so it carries only the signing certificate.
const certificateChainPart = (signer: Signer): MultipartPart => ({
  headers: {
    "content-disposition": 'form-data; name="certificate_chain"',
    "content-type": "application/x-pem-file",
  },
  body: signer.certPem.trim(),
});

export type SignedBody =
  | { readonly type: "manifest"; readonly json: string }
  | { readonly type: "directive"; readonly json: string };

/** The complete multipart response body the site serves for /ota/manifest. */
export const encodeSignedResponse = (signed: SignedBody, signer: Signer) =>
  encodeMultipart(
    signed.type === "manifest"
      ? [
          signedPart("manifest", signed.json, signer),
          {
            headers: {
              "content-disposition": 'form-data; name="extensions"',
              "content-type": "application/json",
            },
            body: JSON.stringify({ assetRequestHeaders: {} }),
          },
          certificateChainPart(signer),
        ]
      : [signedPart("directive", signed.json, signer), certificateChainPart(signer)],
  );

/** The manifest or directive a published response body carries, byte for byte. */
export const signedBodyOf = (response: string): SignedBody | undefined => {
  const parts = decodeMultipart(response);
  const manifest = parts?.find((part) => partName(part) === "manifest");
  if (manifest) return { type: "manifest", json: manifest.body };
  const directive = parts?.find((part) => partName(part) === "directive");
  return directive ? { type: "directive", json: directive.body } : undefined;
};

export const encodeMeta = (meta: {
  readonly channel: Channel;
  readonly platform: Platform;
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

export const MetaFile = Schema.Struct({
  channel: Channel,
  platform: Platform,
  runtimeVersion: Schema.String,
  createdAt: Schema.String,
  files: Schema.Array(
    Schema.Struct({ name: Schema.String, sha256: Schema.String, size: Schema.Number }),
  ),
});

/** ota-<channel>-<platform>-<runtimeVersion, 12 chars>-<UTC timestamp> */
export const otaTag = (input: {
  readonly channel: Channel;
  readonly platform: Platform;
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
export const ReleaseRecord = Schema.Struct({
  kind: ReleaseKind,
  type: Schema.Literals(["manifest", "directive"]),
  channel: Channel,
  platform: Platform,
  runtimeVersion: Schema.String,
  createdAt: Schema.String,
  /** contentIdOf the manifest; null for a directive. */
  contentId: Schema.NullOr(Schema.String),
  /** Content this release took off the air (withdraw, rollback). */
  withdrawn: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String),
});
export type ReleaseRecord = typeof ReleaseRecord.Type;

const RECORD_PATTERN = /<!-- fwai-ota (\{.*\}) -->/;
const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(ReleaseRecord));

const KIND_TEXT: Record<ReleaseKind, string> = {
  publish: "Update",
  withdraw: "Withdrawal (back to the previous update)",
  rollback: "Rollback to the update built into the app",
  rotate: "Re-signed with a new signing certificate",
};

export const encodeReleaseNotes = (record: ReleaseRecord) =>
  [
    `${KIND_TEXT[record.kind]} for the fwai mobile app: channel ${record.channel}, ${record.platform}, runtime ${record.runtimeVersion}.`,
    "Served by https://ota.fwaii.com/manifest after its next sync (every 10 minutes).",
    "",
    `<!-- fwai-ota ${JSON.stringify(record)} -->`,
    "",
  ].join("\n");

export const decodeReleaseNotes = (body: string | null | undefined) => {
  const json = RECORD_PATTERN.exec(body ?? "")?.[1];
  return json === undefined ? undefined : Option.getOrUndefined(decodeRecord(json));
};

export interface OtaRelease {
  readonly tag: string;
  readonly id: number;
  readonly record: ReleaseRecord;
}

export const groupOf = (record: {
  readonly channel: string;
  readonly platform: string;
  readonly runtimeVersion: string;
}) => `${record.channel}/${record.platform}/${record.runtimeVersion}`;

/** The site's order: newest createdAt wins, then the higher release id. */
export const newestFirst = (releases: ReadonlyArray<OtaRelease>) =>
  releases.toSorted((a, b) =>
    a.record.createdAt === b.record.createdAt
      ? b.id - a.id
      : a.record.createdAt < b.record.createdAt
        ? 1
        : -1,
  );

/** Each group's releases, newest (live) first. */
export const groupHistories = (releases: ReadonlyArray<OtaRelease>) => {
  const groups = new Map<string, Array<OtaRelease>>();
  for (const release of newestFirst(releases)) {
    const key = groupOf(release.record);
    groups.set(key, [...(groups.get(key) ?? []), release]);
  }
  return groups;
};

const pulledContent = (history: ReadonlyArray<OtaRelease>) => {
  const pulled = new Set<string>();
  for (const release of history) {
    if (release.record.withdrawn !== null) pulled.add(release.record.withdrawn);
  }
  return pulled;
};

export type PublishDecision = "publish" | "live" | "withdrawn";

/** Same content as the live update, or content someone withdrew, is not published again. */
export const publishDecision = (
  history: ReadonlyArray<OtaRelease>,
  contentId: string,
): PublishDecision => {
  const live = history[0];
  if (live?.record.type === "manifest" && live.record.contentId === contentId) return "live";
  return pulledContent(history).has(contentId) ? "withdrawn" : "publish";
};

/**
 * The groups about to be published whose runtime has never had a release on its channel, apart
 * from the runtimes named as new. No installed app is known to run such a runtime, so an update
 * there reaches nobody: either this machine computes the fingerprint differently from the build's,
 * or native code changed and only a new build will run it.
 */
export const unknownRuntimeGroups = <Group extends Parameters<typeof groupOf>[0]>(
  histories: ReadonlyMap<string, ReadonlyArray<OtaRelease>>,
  groups: ReadonlyArray<Group>,
  newRuntimes: ReadonlyArray<string>,
) =>
  groups.filter(
    (group) =>
      !newRuntimes.includes(group.runtimeVersion) &&
      (histories.get(groupOf(group))?.length ?? 0) === 0,
  );

/** The newest earlier update whose content is neither live nor withdrawn. */
export const withdrawTarget = (history: ReadonlyArray<OtaRelease>) => {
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

/** OpenSSL extension sections; expo-updates checks exactly these bits. */
export const ROOT_EXTENSIONS = [
  "basicConstraints = critical, CA:true",
  "keyUsage = critical, keyCertSign, cRLSign",
  "subjectKeyIdentifier = hash",
].join("\n");
export const LEAF_EXTENSIONS = [
  "basicConstraints = critical, CA:false",
  "keyUsage = critical, digitalSignature",
  "extendedKeyUsage = critical, codeSigning",
  "subjectKeyIdentifier = hash",
  "authorityKeyIdentifier = keyid",
].join("\n");
export const ROOT_SUBJECT = "/O=fwai/CN=fwai mobile updates root";
export const LEAF_SUBJECT = "/O=fwai/CN=fwai mobile updates signing";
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

/** Why the app would refuse this signing certificate under this root, or undefined. */
export const chainProblem = (leafPem: string, rootPem: string, now: Date) => {
  const leaf = new NodeCrypto.X509Certificate(leafPem);
  const root = new NodeCrypto.X509Certificate(rootPem);
  if (!root.ca) return "the root certificate is not a CA";
  if (root.subject !== root.issuer || !root.verify(root.publicKey))
    return "the root certificate is not self-signed";
  if (leaf.ca) return "the signing certificate is a CA";
  if (!leaf.checkIssued(root) || !leaf.verify(root.publicKey))
    return "the signing certificate was not issued by the root certificate";
  if (!(leaf.keyUsage ?? []).includes(CODE_SIGNING_EKU))
    return "the signing certificate has no codeSigning extended key usage";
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
