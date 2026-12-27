// oxlint-disable effecttsgo/node-builtin-import -- Signs and hashes with node:crypto; Effect has no such service.
import * as NodeCrypto from "node:crypto";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  encodeReleaseNotes as encodeOtaReleaseNotes,
  groupOf,
  leafChainProblem,
  leafExtensions,
  metaFileSchema,
  type OtaFile,
  type OtaRelease as SharedOtaRelease,
  releaseNotesDecoder,
  releaseRecordSchema,
  type Stage,
  channelForStage,
} from "./fwai-ota-release.ts";
import { UpdateApp, withUpdateApp } from "./fwai-mobile-support.ts";

export {
  Channel,
  channelForStage,
  describeFile,
  devReleasesToPrune,
  encodeMeta,
  generateRsaKeyPem,
  groupHistories,
  gzip,
  keyMatchesCertificate,
  LEAF_DAYS,
  LEAF_REFUSE_DAYS,
  LEAF_WARN_DAYS,
  leafDaysLeft,
  leafStatus,
  type LeafStatus,
  newestFirst,
  opensslConfig,
  type OtaFile,
  otaTag,
  publishDecision,
  type PublishDecision,
  ReleaseKind,
  ROOT_DAYS,
  ROOT_EXTENSIONS,
  ROOT_SUBJECT,
  Stage,
  groupOf,
  withdrawTarget,
} from "./fwai-ota-release.ts";

// The pure half of scripts/fwai-mobile-update.ts: the release format the OTA site
// serves (docs/fwai/release.md "Mobile updates (OTA)") and expo-updates reads.

/** Fixed by contract with the OTA site (docs/fwai/release.md). */
export const OTA_BOUNDARY = "fwai-ota-boundary-v1";
export const OTA_ASSET_URL = "https://ota.fwaii.com/assets/";
export const OTA_KEY_ID = "main";
export const OTA_ALGORITHM = "rsa-v1_5-sha256";
export const CODE_SIGNING_EKU = "1.3.6.1.5.5.7.3.3";
export const Platform = Schema.Literals(["ios", "android"]);
export type Platform = typeof Platform.Type;

/** The APP_VARIANT the stage's store build uses, so the runtime fingerprint matches it. */
export const appVariantForStage = (stage: Stage) => channelForStage(stage);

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

/**
 * The variables of an apps/mobile command; the app's own cannot change the variant. The build
 * commit stays out: the runtime and the update's config would change with every commit
 * (scripts/lib/fwai-mobile-build-commit.sh); an update carries its commit in the manifest instead.
 */
export const mobileEnv = (stage: Stage, appEnv: Readonly<Record<string, string>>) => ({
  ...appEnv,
  APP_VARIANT: appVariantForStage(stage),
  EXPO_NO_GIT_STATUS: "1",
  T3CODE_FWAI_MOBILE_COMMIT: "",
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

/** expo export names assets by their md5, which expo-updates uses as the asset key. */
export const md5Hex = (bytes: Uint8Array) =>
  NodeCrypto.createHash("md5").update(bytes).digest("hex");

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
  readonly extra: { readonly expoClient: unknown; readonly fwai?: { readonly commit: string } };
}

export const buildManifest = (input: {
  readonly id: string;
  readonly createdAt: string;
  readonly runtimeVersion: string;
  readonly launchAsset: ManifestAsset;
  readonly assets: ReadonlyArray<ManifestAsset>;
  readonly expoClient: unknown;
  /** Settings > About shows it (dev and preview); contentIdOf never sees it. */
  readonly commit: string | null;
}): UpdateManifest => ({
  id: input.id,
  createdAt: input.createdAt,
  runtimeVersion: input.runtimeVersion,
  launchAsset: input.launchAsset,
  assets: input.assets,
  metadata: {},
  extra: {
    expoClient: input.expoClient,
    ...(input.commit === null ? {} : { fwai: { commit: input.commit } }),
  },
});

export const encodeManifest = (manifest: UpdateManifest) => JSON.stringify(manifest);

/**
 * The same update under a new id and time, so the app takes it again; `runtimeVersion` moves it to
 * that runtime. It asks for an app update only when given `updateApp`.
 */
export const reissueManifest = (
  json: string,
  id: string,
  createdAt: string,
  runtimeVersion?: string,
  updateApp?: UpdateApp,
) => {
  try {
    const manifest: unknown = JSON.parse(json);
    if (typeof manifest !== "object" || manifest === null || !("launchAsset" in manifest)) {
      return undefined;
    }
    return withUpdateApp(
      JSON.stringify({
        ...manifest,
        id,
        createdAt,
        ...(runtimeVersion === undefined ? {} : { runtimeVersion }),
      }),
      updateApp,
    );
  } catch {
    return undefined;
  }
};

const AppIdentity = Schema.fromJsonString(
  Schema.Struct({
    extra: Schema.Struct({
      expoClient: Schema.Struct({
        ios: Schema.optional(Schema.Struct({ bundleIdentifier: Schema.String })),
        android: Schema.optional(Schema.Struct({ package: Schema.String })),
      }),
    }),
  }),
);
const decodeAppIdentity = Schema.decodeUnknownOption(AppIdentity);

/** The bundle id (iOS) or package (Android) of the app an update manifest was built for. */
export const manifestAppId = (json: string, platform: Platform): string | undefined => {
  const client = Option.getOrUndefined(decodeAppIdentity(json))?.extra.expoClient;
  return platform === "ios" ? client?.ios?.bundleIdentifier : client?.android?.package;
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

export const MetaFile = metaFileSchema(Platform);

export const ReleaseRecord = Schema.Struct({
  ...releaseRecordSchema(Platform).fields,
  /** Published from JavaScript that shows the update-app prompt (fwai-mobile-support.ts). */
  updatePrompt: Schema.optional(Schema.Boolean),
  /** Asks this runtime's apps, below the line's minVersion, to install a newer build. */
  updateApp: Schema.optional(UpdateApp),
});
export type ReleaseRecord = typeof ReleaseRecord.Type;

const KIND_TEXT: Record<ReleaseRecord["kind"], string> = {
  publish: "Update",
  withdraw: "Withdrawal (back to the previous update)",
  rollback: "Rollback to the update built into the app",
  rotate: "Re-signed with a new signing certificate",
};

export const encodeReleaseNotes = (record: ReleaseRecord) =>
  encodeOtaReleaseNotes(record, [
    `${KIND_TEXT[record.kind]} for the fwai mobile app: channel ${record.channel}, ${record.platform}, runtime ${record.runtimeVersion}.`,
    "Served by https://ota.fwaii.com/manifest after its next sync (every 10 minutes).",
  ]);

export const decodeReleaseNotes = releaseNotesDecoder(ReleaseRecord);

export type OtaRelease = SharedOtaRelease<ReleaseRecord>;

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

export const LEAF_EXTENSIONS = leafExtensions("codeSigning");
export const LEAF_SUBJECT = "/O=fwai/CN=fwai mobile updates signing";
export const LEAF_USAGE = { name: "codeSigning", oid: CODE_SIGNING_EKU, forbidden: [] };

/** Why the app would refuse this signing certificate under this root, or undefined. */
export const chainProblem = (leafPem: string, rootPem: string, now: Date) =>
  leafChainProblem(leafPem, rootPem, now, LEAF_USAGE);
