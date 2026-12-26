// oxlint-disable-next-line effecttsgo/node-builtin-import -- Checks X.509 chains and RSA signatures with node:crypto; Effect has neither.
import * as NodeCrypto from "node:crypto";

import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { FwaiDesktopRuntimeFingerprint } from "./fwaiDesktopRuntime.ts";

/**
 * Desktop hot updates as ota.fwaii.com serves them: a signed manifest naming every file of a
 * runtime bundle (web client and local server, see fwaiDesktopRuntime.ts) and the content-addressed
 * assets that hold them. scripts/fwai-desktop-update.ts publishes them; the desktop app checks them
 * against the root certificate it is built with.
 */
export const FWAI_DESKTOP_UPDATE_FORMAT = 1;
const FWAI_DESKTOP_UPDATE_ORIGIN = "https://ota.fwaii.com";
export const FWAI_DESKTOP_UPDATE_ALGORITHM = "rsa-v1_5-sha256";
/**
 * The extended key usage a desktop update signing certificate carries (a UUID OID, X.667). Mobile
 * ones carry codeSigning instead, which a desktop update must not: neither app takes the other's.
 */
export const FWAI_DESKTOP_UPDATE_EKU = "2.25.319299485347006457000459390775621228600";
export const CODE_SIGNING_EKU = "1.3.6.1.5.5.7.3.3";

export const FwaiDesktopUpdateChannel = Schema.Literals(["dev", "preview", "production"]);
export type FwaiDesktopUpdateChannel = typeof FwaiDesktopUpdateChannel.Type;

/**
 * 200 with a signed response, 204 when nothing is published for the runtime. Never cached. Assets
 * are `/assets/<name>` on the same origin, named by content hash and cached forever.
 */
export const fwaiDesktopUpdateManifestUrl = (
  channel: FwaiDesktopUpdateChannel,
  runtimeVersion: string,
  origin: string = FWAI_DESKTOP_UPDATE_ORIGIN,
) => `${origin}/desktop/${channel}/${runtimeVersion}/manifest`;

export const fwaiDesktopUpdateAssetUrl = (
  name: string,
  origin: string = FWAI_DESKTOP_UPDATE_ORIGIN,
) => `${origin}/assets/${name}`;

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const AssetName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));
const Size = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
/** Relative to the bundle root, below apps/server/dist; no `.` or `..` segment. */
export const FwaiDesktopUpdatePath = Schema.String.check(
  Schema.isPattern(/^apps\/server\/dist(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._@+-]+)+$/),
);

export const FwaiDesktopUpdateAsset = Schema.Struct({
  name: AssetName,
  size: Size,
  sha256: Sha256Hex,
});
export type FwaiDesktopUpdateAsset = typeof FwaiDesktopUpdateAsset.Type;

/** One file of the bundle: `size` bytes at `offset` in asset `asset`. */
export const FwaiDesktopUpdateFile = Schema.Struct({
  path: FwaiDesktopUpdatePath,
  size: Size,
  sha256: Sha256Hex,
  asset: AssetName,
  offset: Size,
});
export type FwaiDesktopUpdateFile = typeof FwaiDesktopUpdateFile.Type;

const common = {
  format: Schema.Literal(FWAI_DESKTOP_UPDATE_FORMAT),
  /** A new id for every publish, withdraw and rollback; the app never takes one twice. */
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][\w.-]{0,127}$/)),
  channel: FwaiDesktopUpdateChannel,
  runtimeVersion: FwaiDesktopRuntimeFingerprint,
  /** UTC ISO 8601; the app refuses a manifest older than the one it runs. */
  createdAt: Schema.String,
  /** The dobig/fwai_code commit it was built from. */
  commit: Schema.String,
};

export const FwaiDesktopUpdateBundle = Schema.Struct({
  ...common,
  type: Schema.Literal("update"),
  /** The full release version the runtime belongs to; the local server reports it. */
  version: Schema.String,
  assets: Schema.Array(FwaiDesktopUpdateAsset),
  files: Schema.Array(FwaiDesktopUpdateFile),
});
export type FwaiDesktopUpdateBundle = typeof FwaiDesktopUpdateBundle.Type;

/** Back to the web client and server built into the package, until the next update. */
export const FwaiDesktopUpdateRollback = Schema.Struct({
  ...common,
  type: Schema.Literal("rollBackToBuiltin"),
});
export type FwaiDesktopUpdateRollback = typeof FwaiDesktopUpdateRollback.Type;

export const FwaiDesktopUpdateManifest = Schema.Union([
  FwaiDesktopUpdateBundle,
  FwaiDesktopUpdateRollback,
]);
export type FwaiDesktopUpdateManifest = typeof FwaiDesktopUpdateManifest.Type;

/** The body ota.fwaii.com serves: `signature` covers the exact UTF-8 bytes of `manifest`. */
export const FwaiDesktopUpdateResponse = Schema.Struct({
  format: Schema.Literal(FWAI_DESKTOP_UPDATE_FORMAT),
  alg: Schema.Literal(FWAI_DESKTOP_UPDATE_ALGORITHM),
  manifest: Schema.String,
  /** base64 RSASSA-PKCS1-v1_5 SHA-256. */
  signature: Schema.String,
  /** The signing certificate (PEM), issued by the root the app is built with. */
  certificate: Schema.String,
});
export type FwaiDesktopUpdateResponse = typeof FwaiDesktopUpdateResponse.Type;

const decodeResponse = Schema.decodeUnknownOption(Schema.fromJsonString(FwaiDesktopUpdateResponse));
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(FwaiDesktopUpdateManifest));

/** Why a desktop update signing certificate is not trusted under `rootPem` at `now`, or undefined. */
export function fwaiDesktopUpdateCertificateProblem(
  certificatePem: string,
  rootPem: string,
  now: Date,
): string | undefined {
  let leaf: NodeCrypto.X509Certificate;
  let root: NodeCrypto.X509Certificate;
  try {
    leaf = new NodeCrypto.X509Certificate(certificatePem);
    root = new NodeCrypto.X509Certificate(rootPem);
  } catch {
    return "the certificate cannot be read";
  }
  if (!root.ca || root.subject !== root.issuer || !root.verify(root.publicKey))
    return "the root certificate is not a self-signed CA";
  if (leaf.ca) return "the signing certificate is a CA";
  if (leaf.publicKey.asymmetricKeyType !== "rsa") return "the signing certificate's key is not RSA";
  if (!leaf.checkIssued(root) || !leaf.verify(root.publicKey))
    return "the signing certificate was not issued by the root certificate";
  const usages = leaf.keyUsage ?? [];
  if (!usages.includes(FWAI_DESKTOP_UPDATE_EKU))
    return "the signing certificate is not for desktop updates";
  if (usages.includes(CODE_SIGNING_EKU)) return "the signing certificate is a mobile one";
  if (leaf.validFromDate > now || leaf.validToDate < now)
    return "the signing certificate is not valid now";
  return undefined;
}

/**
 * When a response was signed, as far as its certificate shows: its manifest's `createdAt`, or the
 * leaf's `validFrom` when a rotation re-signed it later. Undefined without a readable `createdAt`.
 */
export function fwaiDesktopUpdateSignedAt(responseText: string): Date | undefined {
  const response = Option.getOrUndefined(decodeResponse(responseText));
  const manifest = response ? Option.getOrUndefined(decodeManifest(response.manifest)) : undefined;
  const createdAt = manifest ? Option.getOrUndefined(DateTime.make(manifest.createdAt)) : undefined;
  if (!response || createdAt === undefined) return undefined;
  let validFrom = Number.NEGATIVE_INFINITY;
  try {
    validFrom = new NodeCrypto.X509Certificate(response.certificate).validFromDate.getTime();
  } catch {
    // verifyFwaiDesktopUpdate names what is wrong with it.
  }
  const at = Math.max(DateTime.toEpochMillis(createdAt), validFrom);
  return DateTime.toDateUtc(DateTime.makeUnsafe(at));
}

export type FwaiDesktopUpdateCheck =
  | { readonly ok: true; readonly manifest: FwaiDesktopUpdateManifest }
  | { readonly ok: false; readonly reason: string };

const refuse = (reason: string): FwaiDesktopUpdateCheck => ({ ok: false, reason });

/** Where each file sits must be inside its asset, and paths and asset names unique. */
function bundleProblem(manifest: FwaiDesktopUpdateBundle): string | undefined {
  const assets = new Map<string, FwaiDesktopUpdateAsset>();
  for (const asset of manifest.assets) {
    if (assets.has(asset.name)) return `asset ${asset.name} is listed twice`;
    assets.set(asset.name, asset);
  }
  const paths = new Set<string>();
  for (const file of manifest.files) {
    const key = file.path.toLowerCase();
    if (paths.has(key)) return `${file.path} is listed twice`;
    paths.add(key);
    const asset = assets.get(file.asset);
    if (!asset) return `${file.path}: no asset ${file.asset}`;
    if (file.offset + file.size > asset.size) return `${file.path} lies outside ${file.asset}`;
  }
  return undefined;
}

/** The group a response was asked for; a signed manifest of another group must not be taken. */
export interface FwaiDesktopUpdateExpected {
  readonly channel: FwaiDesktopUpdateChannel;
  readonly runtimeVersion: string;
}

/**
 * The manifest of a response from ota.fwaii.com, once its certificate chains to `rootPem` for
 * desktop updates, its signature matches and it is for `expected`'s channel and runtime; the files
 * themselves are checked as they arrive.
 */
export function verifyFwaiDesktopUpdate(
  responseText: string,
  rootPem: string,
  now: Date,
  expected?: FwaiDesktopUpdateExpected,
): FwaiDesktopUpdateCheck {
  const response = Option.getOrUndefined(decodeResponse(responseText));
  if (!response) return refuse("the response is not a signed desktop update");
  const problem = fwaiDesktopUpdateCertificateProblem(response.certificate, rootPem, now);
  if (problem) return refuse(problem);
  const signed = NodeCrypto.verify(
    "sha256",
    Buffer.from(response.manifest, "utf8"),
    new NodeCrypto.X509Certificate(response.certificate).publicKey,
    Buffer.from(response.signature, "base64"),
  );
  if (!signed) return refuse("the signature does not match the manifest");
  const manifest = Option.getOrUndefined(decodeManifest(response.manifest));
  if (!manifest) return refuse("the manifest is not a desktop update manifest");
  if (expected && manifest.channel !== expected.channel)
    return refuse(`the manifest is for channel ${manifest.channel}, not ${expected.channel}`);
  if (expected && manifest.runtimeVersion !== expected.runtimeVersion)
    return refuse(`the manifest is for another runtime (${manifest.runtimeVersion})`);
  if (manifest.type === "update") {
    const invalid = bundleProblem(manifest);
    if (invalid) return refuse(invalid);
  }
  return { ok: true, manifest };
}

export const fwaiDesktopUpdateSha256 = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const sha256Hex = fwaiDesktopUpdateSha256;

/**
 * Every file of the bundle, cut out of its asset; undefined when an asset or file is not the one
 * the manifest names. `readAsset` gives the bytes of a downloaded asset.
 */
export function fwaiDesktopUpdateFiles(
  manifest: FwaiDesktopUpdateBundle,
  readAsset: (name: string) => Uint8Array | undefined,
): ReadonlyMap<string, Uint8Array> | undefined {
  const assets = new Map<string, Uint8Array>();
  for (const asset of manifest.assets) {
    const bytes = readAsset(asset.name);
    if (!bytes || bytes.length !== asset.size || sha256Hex(bytes) !== asset.sha256)
      return undefined;
    assets.set(asset.name, bytes);
  }
  const files = new Map<string, Uint8Array>();
  for (const file of manifest.files) {
    const bytes = assets.get(file.asset)?.subarray(file.offset, file.offset + file.size);
    if (!bytes || bytes.length !== file.size || sha256Hex(bytes) !== file.sha256) return undefined;
    files.set(file.path, bytes);
  }
  return files;
}

/** The assets holding a file the app does not have yet (by SHA-256); the rest it copies locally. */
export function fwaiDesktopUpdateDownloads(
  manifest: Pick<FwaiDesktopUpdateBundle, "assets" | "files">,
  have: (sha256: string) => boolean,
): ReadonlyArray<FwaiDesktopUpdateAsset> {
  const needed = new Set(manifest.files.filter((file) => !have(file.sha256)).map((f) => f.asset));
  return manifest.assets.filter((asset) => needed.has(asset.name));
}
