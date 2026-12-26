// oxlint-disable effecttsgo/node-builtin-import -- Hashes and signs with node:crypto; Effect has no such service.
import * as NodeCrypto from "node:crypto";

import {
  CODE_SIGNING_EKU,
  FWAI_DESKTOP_UPDATE_ALGORITHM,
  FWAI_DESKTOP_UPDATE_EKU,
  FWAI_DESKTOP_UPDATE_FORMAT,
  type FwaiDesktopUpdateBundle,
  type FwaiDesktopUpdateChannel,
  type FwaiDesktopUpdateExpected,
  type FwaiDesktopUpdateFile,
  fwaiDesktopUpdateFiles,
  type FwaiDesktopUpdateManifest,
  FwaiDesktopUpdateResponse,
  type FwaiDesktopUpdateRollback,
  fwaiDesktopUpdateManifestUrl,
  verifyFwaiDesktopUpdate,
} from "@t3tools/shared/fwaiDesktopUpdate";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  type Channel,
  describeFile,
  encodeReleaseNotes,
  gzip,
  leafExtensions,
  type LeafUsage,
  metaFileSchema,
  type OtaFile,
  type OtaRelease,
  releaseNotesDecoder,
  releaseRecordSchema,
} from "./fwai-ota-release.ts";
import type { GitHubRelease, LeafProfile, Signer } from "./fwai-ota-publisher.ts";

// The pure half of scripts/fwai-desktop-update.ts: how a runtime bundle (apps/server/dist, with
// the web client in it) becomes an ota-* release (docs/fwai/release.md "Desktop updates").

export const BUNDLE_DIR = "apps/server/dist";
/** Files at least this big are an asset of their own; smaller ones share a pack. */
export const LARGE_FILE_BYTES = 256 * 1024;
/** A built file, by its path in the bundle (`apps/server/dist/...`). */
export interface BundleFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

const CLIENT_DIR = `${BUNDLE_DIR}/client/`;
const CODE = /\.(m?js|css|html|json)$/;
/** A chunk naming another by its build hash (`./ChatView-WeiDLpDE.js`). */
const IMPORTS_CHUNK = /["'`]\.\/[\w.$-]+-[\w-]{8}\.m?js["'`]/;

/**
 * Small files are packed by kind, so a change to one kind leaves the others' packs alone. One line
 * of UI rewrites every client chunk that imports the changed one (it names its hash), but not the
 * chunks that import none, the fonts and images, or the server. Within a kind, a file's pack is a
 * hash of its name without its build hash, so it stays in that pack from build to build.
 */
const PACK_KINDS: ReadonlyArray<{
  readonly packs: number;
  readonly test: (file: BundleFile) => boolean;
}> = [
  { packs: 8, test: (file) => !file.path.startsWith(CLIENT_DIR) },
  {
    packs: 28,
    test: (file) => CODE.test(file.path) && IMPORTS_CHUNK.test(Buffer.from(file.bytes).toString()),
  },
  { packs: 12, test: (file) => CODE.test(file.path) },
  { packs: 16, test: () => true },
];
export const PACK_COUNT = PACK_KINDS.reduce((total, kind) => total + kind.packs, 0);
/** GitHub takes 1000 assets per release; this keeps far below it, .gz twins included. */
export const MAX_RELEASE_ASSETS = 300;
/** manifest and meta.json. */
const RELEASE_FILES = 2;
/** A .gz twin is uploaded only when it saves at least a tenth. */
const GZIP_MAX_RATIO = 0.9;

export const DesktopPlatform = Schema.Literal("desktop");
export const DesktopReleaseRecord = releaseRecordSchema(DesktopPlatform);
export type DesktopReleaseRecord = typeof DesktopReleaseRecord.Type;
export type DesktopRelease = OtaRelease<DesktopReleaseRecord>;
export const DesktopMetaFile = metaFileSchema(DesktopPlatform);

export const DESKTOP_LEAF_USAGE: LeafUsage = {
  name: "desktop update",
  oid: FWAI_DESKTOP_UPDATE_EKU,
  forbidden: [{ name: "codeSigning", oid: CODE_SIGNING_EKU }],
};
export const DESKTOP_LEAF: LeafProfile = {
  label: "desktop update",
  dir: "desktop-updates",
  subject: "/O=fwai/CN=fwai desktop updates signing",
  extensions: leafExtensions(FWAI_DESKTOP_UPDATE_EKU),
  usage: DESKTOP_LEAF_USAGE,
};

const KIND_TEXT: Record<DesktopReleaseRecord["kind"], string> = {
  publish: "Update",
  withdraw: "Withdrawal (back to the previous update)",
  rollback: "Rollback to the web client and server built into the app",
  rotate: "Re-signed with a new signing certificate",
};

export const encodeDesktopReleaseNotes = (record: DesktopReleaseRecord) =>
  encodeReleaseNotes(record, [
    `${KIND_TEXT[record.kind]} for the fwai desktop app: channel ${record.channel}, runtime ${record.runtimeVersion}.`,
    `Served by ${fwaiDesktopUpdateManifestUrl(record.channel, record.runtimeVersion)} after its next sync (every 10 minutes).`,
  ]);

export const decodeDesktopReleaseNotes = releaseNotesDecoder(DesktopReleaseRecord);

/** Source maps stay out of updates, as they stay out of what users download. */
export const isShippedFile = (path: string) => !path.endsWith(".map");

/** The name without its build hash (`main-GsGumhYo.js` is `main.js`), so a file keeps its pack. */
export const stableKey = (path: string) => path.replace(/-[\w-]{8}(\.[^./]+)$/, "$1");

const packOf = (file: BundleFile) => {
  let first = 0;
  for (const kind of PACK_KINDS) {
    if (kind.test(file)) {
      const hash = NodeCrypto.createHash("sha256").update(stableKey(file.path)).digest();
      return first + (hash.readUInt32BE(0) % kind.packs);
    }
    first += kind.packs;
  }
  return first;
};

export interface ReleaseAsset {
  readonly file: OtaFile;
  readonly bytes: Uint8Array;
  /** Its .gz twin, when that saves enough to be worth an asset. */
  readonly gzip: Uint8Array | undefined;
}

export interface PackedBundle {
  readonly assets: ReadonlyArray<ReleaseAsset>;
  readonly files: ReadonlyArray<FwaiDesktopUpdateFile>;
  /** Everything the release uploads: assets, their .gz twins, manifest and meta.json. */
  readonly releaseAssetCount: number;
}

/**
 * Large files become assets of their own, the rest are concatenated into up to PACK_COUNT packs,
 * each named by its content hash. A file lands in the same pack in every build, so a change
 * replaces only the packs holding changed files; the app copies every file it already has.
 */
export function packBundle(
  input: ReadonlyArray<BundleFile>,
  limits: { readonly maxAssets: number } = { maxAssets: MAX_RELEASE_ASSETS },
): PackedBundle {
  const files = input.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // Each asset may need a .gz twin, so at most half the room after the packs goes to large files.
  const largeRoom = Math.max(0, Math.floor((limits.maxAssets - RELEASE_FILES) / 2) - PACK_COUNT);
  const large = new Set(
    files
      .filter((file) => file.bytes.length >= LARGE_FILE_BYTES)
      .toSorted((a, b) => b.bytes.length - a.bytes.length || (a.path < b.path ? -1 : 1))
      .slice(0, largeRoom)
      .map((file) => file.path),
  );
  const assets = new Map<string, ReleaseAsset>();
  const addAsset = (bytes: Uint8Array) => {
    const file = describeFile(bytes);
    if (!assets.has(file.name)) {
      const packed = gzip(bytes);
      assets.set(file.name, {
        file,
        bytes,
        gzip: packed.length <= bytes.length * GZIP_MAX_RATIO ? packed : undefined,
      });
    }
    return file;
  };
  const entries: Array<FwaiDesktopUpdateFile> = [];
  const entry = (file: BundleFile, asset: OtaFile, offset: number) => {
    entries.push({
      path: file.path,
      size: file.bytes.length,
      sha256: describeFile(file.bytes).sha256,
      asset: asset.name,
      offset,
    });
  };
  const packs = new Map<number, Array<BundleFile>>();
  for (const file of files) {
    if (large.has(file.path)) {
      entry(file, addAsset(file.bytes), 0);
    } else {
      const pack = packOf(file);
      packs.set(pack, [...(packs.get(pack) ?? []), file]);
    }
  }
  for (const [, members] of [...packs].toSorted(([a], [b]) => a - b)) {
    const asset = addAsset(Buffer.concat(members.map((file) => file.bytes)));
    let offset = 0;
    for (const file of members) {
      entry(file, asset, offset);
      offset += file.bytes.length;
    }
  }
  const all = [...assets.values()];
  return {
    assets: all,
    files: entries.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    releaseAssetCount:
      RELEASE_FILES + all.length + all.filter((asset) => asset.gzip !== undefined).length,
  };
}

const sortKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, each]) => [key, sortKeys(each)]),
        )
      : value;

/** Vite writes its build manifest's keys in no fixed order, so two builds of one commit differ. */
const contentOf = (file: BundleFile) => {
  if (file.path.endsWith("/.vite/manifest.json")) {
    try {
      return JSON.stringify(sortKeys(JSON.parse(Buffer.from(file.bytes).toString("utf8"))));
    } catch {
      return file.bytes;
    }
  }
  return file.bytes;
};

/** What an update delivers: each file's path and content, not where it is packed or when. */
export const desktopContentId = (files: ReadonlyArray<BundleFile>) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify(
        files
          .map((file) => [
            file.path,
            NodeCrypto.createHash("sha256").update(contentOf(file)).digest("hex"),
          ])
          .toSorted(([a], [b]) => (a! < b! ? -1 : 1)),
      ),
    )
    .digest("hex");

export const buildDesktopManifest = (input: {
  readonly id: string;
  readonly channel: FwaiDesktopUpdateChannel;
  readonly runtimeVersion: string;
  readonly createdAt: string;
  readonly commit: string;
  readonly version: string;
  readonly packed: PackedBundle;
}): FwaiDesktopUpdateBundle => ({
  format: FWAI_DESKTOP_UPDATE_FORMAT,
  type: "update",
  id: input.id,
  channel: input.channel,
  runtimeVersion: input.runtimeVersion,
  createdAt: input.createdAt,
  commit: input.commit,
  version: input.version,
  assets: input.packed.assets.map(({ file }) => ({
    name: file.name,
    size: file.size,
    sha256: file.sha256,
  })),
  files: input.packed.files,
});

export const rollBackToBuiltinManifest = (input: {
  readonly id: string;
  readonly channel: FwaiDesktopUpdateChannel;
  readonly runtimeVersion: string;
  readonly createdAt: string;
  readonly commit: string;
}): FwaiDesktopUpdateRollback => ({
  format: FWAI_DESKTOP_UPDATE_FORMAT,
  type: "rollBackToBuiltin",
  ...input,
});

export const encodeDesktopManifest = (manifest: FwaiDesktopUpdateManifest) =>
  JSON.stringify(manifest);

/** The body the site serves: the manifest as one string and a signature over its exact bytes. */
export const encodeDesktopResponse = (manifestJson: string, signer: Signer) =>
  `${JSON.stringify({
    format: FWAI_DESKTOP_UPDATE_FORMAT,
    alg: FWAI_DESKTOP_UPDATE_ALGORITHM,
    manifest: manifestJson,
    signature: NodeCrypto.sign("sha256", Buffer.from(manifestJson, "utf8"), signer.keyPem).toString(
      "base64",
    ),
    certificate: signer.certPem.trim(),
  } satisfies FwaiDesktopUpdateResponse)}\n`;

const decodeResponse = Schema.decodeUnknownOption(Schema.fromJsonString(FwaiDesktopUpdateResponse));

/** The manifest a published response carries, byte for byte (rotate re-signs it unchanged). */
export const signedDesktopManifestOf = (response: string) =>
  Option.getOrUndefined(decodeResponse(response))?.manifest;

/**
 * Why a release already published must not be signed again (withdraw, rotate), or undefined: the
 * app's own checks for its group, and for an update every asset and file it names. Write access
 * to the releases is weaker than the signing key, so nothing reaches the key unchecked. The
 * certificate is judged inside its validity: it may have expired since it signed.
 */
export function publishedDesktopResponseProblem(input: {
  readonly response: string;
  readonly rootPem: string;
  readonly now: Date;
  readonly expected: FwaiDesktopUpdateExpected;
  readonly readAsset: (name: string) => Uint8Array | undefined;
}): string | undefined {
  const certificate = Option.getOrUndefined(decodeResponse(input.response))?.certificate;
  let at = input.now;
  try {
    const leaf = new NodeCrypto.X509Certificate(certificate ?? "");
    const time = Math.min(
      Math.max(input.now.getTime(), leaf.validFromDate.getTime()),
      leaf.validToDate.getTime(),
    );
    at = DateTime.toDateUtc(DateTime.makeUnsafe(time));
  } catch {
    // verifyFwaiDesktopUpdate names what is wrong with it.
  }
  const check = verifyFwaiDesktopUpdate(input.response, input.rootPem, at, input.expected);
  if (!check.ok) return check.reason;
  if (check.manifest.type === "update" && !fwaiDesktopUpdateFiles(check.manifest, input.readAsset))
    return "its assets do not hold the files its manifest names";
  return undefined;
}

/** The same update under a new id and time, so the app takes it again. */
export const reissueDesktopManifest = (json: string, id: string, createdAt: string) => {
  try {
    const manifest: unknown = JSON.parse(json);
    return typeof manifest === "object" &&
      manifest !== null &&
      "type" in manifest &&
      manifest.type === "update"
      ? JSON.stringify({ ...manifest, id, createdAt })
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The newest full release the channel's installed apps come from: production's newest released
 * `vX.Y.Z`, preview's newest staging draft (`vX.Y.Z-preview.*`, see release.yml), dev's newest
 * `vX.Y.Z-dev.*` draft.
 */
export const fullReleaseOf = (releases: ReadonlyArray<GitHubRelease>, channel: Channel) =>
  releases.find((release) =>
    channel === "production"
      ? !release.draft && release.prerelease !== true && /^v\d+\.\d+\.\d+$/.test(release.tag_name)
      : release.draft && new RegExp(`^v\\d+\\.\\d+\\.\\d+-${channel}\\.`).test(release.tag_name),
  );

/** release.yml's `Source: dobig/fwai_code@<sha>` names the commit as repo@sha. */
export const commitOf = (source: string) => source.slice(source.lastIndexOf("@") + 1);

/** The fingerprint parts (fwai-desktop-runtime-fingerprint.ts) whose inputs changed. */
export const changedRuntimeParts = (
  released: { readonly format: number; readonly parts: Readonly<Record<string, string>> },
  local: { readonly format: number; readonly parts: Readonly<Record<string, string>> },
) => [
  ...(released.format === local.format ? [] : ["format"]),
  ...[...new Set([...Object.keys(released.parts), ...Object.keys(local.parts)])]
    .filter((part) => released.parts[part] !== local.parts[part])
    .toSorted(),
];
