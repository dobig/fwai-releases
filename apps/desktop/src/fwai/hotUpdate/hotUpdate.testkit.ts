// oxlint-disable effecttsgo/node-builtin-import -- Throwaway certificates come from openssl and node:crypto, independently of the code under test.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  FWAI_DESKTOP_UPDATE_EKU,
  type FwaiDesktopUpdateAsset,
  type FwaiDesktopUpdateChannel,
  type FwaiDesktopUpdateFile,
  type FwaiDesktopUpdateManifest,
} from "@t3tools/shared/fwaiDesktopUpdate";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { HttpClient, HttpClientResponse } from "effect/http";

export interface TestSigner {
  readonly keyPem: string;
  readonly certPem: string;
}

export interface TestChain {
  readonly rootPem: string;
  readonly desktop: TestSigner;
  /** codeSigning, as the phone app's updates are signed. */
  readonly mobile: TestSigner;
  /** A desktop certificate from another root. */
  readonly foreign: TestSigner;
}

const ROOT_EXTENSIONS = [
  "basicConstraints = critical, CA:true",
  "keyUsage = critical, keyCertSign, cRLSign",
  "subjectKeyIdentifier = hash",
].join("\n");
const leafExtensions = (extendedKeyUsage: string) =>
  [
    "basicConstraints = critical, CA:false",
    "keyUsage = critical, digitalSignature",
    `extendedKeyUsage = critical, ${extendedKeyUsage}`,
    "subjectKeyIdentifier = hash",
    "authorityKeyIdentifier = keyid",
  ].join("\n");
const config = (extensions: string) =>
  `[req]\ndistinguished_name = dn\n[dn]\n[ext]\n${extensions}\n`;

const keyPem = () =>
  NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();

function openssl(dir: string, args: ReadonlyArray<string>) {
  NodeChildProcess.execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
}

function makeRoot(dir: string, name: string) {
  NodeFS.writeFileSync(NodePath.join(dir, `${name}-key.pem`), keyPem());
  NodeFS.writeFileSync(NodePath.join(dir, `${name}.cnf`), config(ROOT_EXTENSIONS));
  openssl(dir, [
    "req",
    "-x509",
    "-new",
    "-key",
    `${name}-key.pem`,
    "-subj",
    `/O=test/CN=${name}`,
    "-days",
    "30",
    "-sha256",
    "-config",
    `${name}.cnf`,
    "-extensions",
    "ext",
    "-out",
    `${name}.pem`,
  ]);
  return name;
}

function makeLeaf(dir: string, root: string, name: string, extendedKeyUsage: string): TestSigner {
  const key = keyPem();
  NodeFS.writeFileSync(NodePath.join(dir, `${name}-key.pem`), key);
  NodeFS.writeFileSync(NodePath.join(dir, `${name}.cnf`), config(leafExtensions(extendedKeyUsage)));
  openssl(dir, [
    "req",
    "-new",
    "-key",
    `${name}-key.pem`,
    "-subj",
    `/O=test/CN=${name}`,
    "-config",
    `${name}.cnf`,
    "-out",
    `${name}.csr`,
  ]);
  openssl(dir, [
    "x509",
    "-req",
    "-in",
    `${name}.csr`,
    "-CA",
    `${root}.pem`,
    "-CAkey",
    `${root}-key.pem`,
    "-days",
    "30",
    "-sha256",
    "-set_serial",
    String(NodeCrypto.randomInt(1, 2 ** 31)),
    "-extfile",
    `${name}.cnf`,
    "-extensions",
    "ext",
    "-out",
    `${name}.pem`,
  ]);
  return { keyPem: key, certPem: NodeFS.readFileSync(NodePath.join(dir, `${name}.pem`), "utf8") };
}

let chain: TestChain | undefined;

/** A throwaway root with desktop, mobile and foreign signing certificates (never the real ones). */
export function testChain(): TestChain {
  if (chain !== undefined) return chain;
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-hot-update-certs-"));
  try {
    const root = makeRoot(dir, "root");
    const other = makeRoot(dir, "other-root");
    chain = {
      rootPem: NodeFS.readFileSync(NodePath.join(dir, "root.pem"), "utf8"),
      desktop: makeLeaf(dir, root, "desktop", FWAI_DESKTOP_UPDATE_EKU),
      mobile: makeLeaf(dir, root, "mobile", "codeSigning"),
      foreign: makeLeaf(dir, other, "foreign", FWAI_DESKTOP_UPDATE_EKU),
    };
    return chain;
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

/** A publish time `seconds` after the test certificates became valid, so they vouch for it. */
export const signedAtTime = (seconds: number) =>
  DateTime.add(
    DateTime.fromDateUnsafe(
      new NodeCrypto.X509Certificate(testChain().desktop.certPem).validFromDate,
    ),
    { seconds },
  );
export const signedAt = (seconds: number) => DateTime.formatIso(signedAtTime(seconds));

export const RUNTIME = "a".repeat(64);
export const text = (value: string) => new TextEncoder().encode(value);
const assetName = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("base64url");
const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export interface TestFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface TestRelease {
  readonly manifest: FwaiDesktopUpdateManifest;
  readonly response: string;
  readonly assets: ReadonlyMap<string, Uint8Array>;
}

export const signResponse = (manifest: FwaiDesktopUpdateManifest | string, signer: TestSigner) => {
  const json = typeof manifest === "string" ? manifest : JSON.stringify(manifest);
  return JSON.stringify({
    format: 1,
    alg: "rsa-v1_5-sha256",
    manifest: json,
    signature: NodeCrypto.sign("sha256", Buffer.from(json, "utf8"), signer.keyPem).toString(
      "base64",
    ),
    certificate: signer.certPem.trim(),
  });
};

/** Client files share one pack; every other file is an asset of its own. */
export function makeRelease(input: {
  readonly id: string;
  readonly createdAt: string;
  readonly files: ReadonlyArray<TestFile>;
  readonly signer: TestSigner;
  readonly version?: string;
  readonly commit?: string;
  readonly channel?: FwaiDesktopUpdateChannel;
  readonly runtimeVersion?: string;
}): TestRelease {
  const assets = new Map<string, Uint8Array>();
  const assetList: Array<FwaiDesktopUpdateAsset> = [];
  const files: Array<FwaiDesktopUpdateFile> = [];
  const add = (bytes: Uint8Array) => {
    const name = assetName(bytes);
    if (!assets.has(name)) {
      assets.set(name, bytes);
      assetList.push({ name, size: bytes.length, sha256: sha256(bytes) });
    }
    return name;
  };
  const packed = input.files.filter((file) => file.path.includes("/client/"));
  const pack = Buffer.concat(packed.map((file) => file.bytes));
  const packName = packed.length > 0 ? add(new Uint8Array(pack)) : undefined;
  let offset = 0;
  for (const file of input.files) {
    const inPack = file.path.includes("/client/") && packName !== undefined;
    files.push({
      path: file.path,
      size: file.bytes.length,
      sha256: sha256(file.bytes),
      asset: inPack ? packName : add(file.bytes),
      offset: inPack ? offset : 0,
    });
    if (inPack) offset += file.bytes.length;
  }
  const manifest: FwaiDesktopUpdateManifest = {
    format: 1,
    type: "update",
    id: input.id,
    channel: input.channel ?? "production",
    runtimeVersion: input.runtimeVersion ?? RUNTIME,
    createdAt: input.createdAt,
    commit: input.commit ?? `commit-${input.id}`,
    version: input.version ?? "1.0.0",
    assets: assetList,
    files,
  };
  return { manifest, response: signResponse(manifest, input.signer), assets };
}

export const rollbackRelease = (input: {
  readonly id: string;
  readonly createdAt: string;
  readonly signer: TestSigner;
}) =>
  signResponse(
    {
      format: 1,
      type: "rollBackToBuiltin",
      id: input.id,
      channel: "production",
      runtimeVersion: RUNTIME,
      createdAt: input.createdAt,
      commit: "rollback",
    },
    input.signer,
  );

export const bundleFiles = (label: string): Array<TestFile> => [
  { path: "apps/server/dist/bin.mjs", bytes: text(`server ${label}\n`) },
  { path: "apps/server/dist/shared.mjs", bytes: text("shared server code\n".repeat(64)) },
  { path: "apps/server/dist/client/index.html", bytes: text(`<html>${label}</html>`) },
  { path: "apps/server/dist/client/assets/app.js", bytes: text(`app(${JSON.stringify(label)});`) },
  { path: "apps/server/dist/client/assets/big.wasm", bytes: text("wasm".repeat(4096)) },
];

/** What the fake site has been asked for. */
export interface SiteRequest {
  readonly path: string;
  readonly range: string | undefined;
}

/**
 * ota.fwaii.com in memory: the manifest (204 when null) and assets, with byte ranges. `cutAfter`
 * makes the next download of an asset break after that many bytes.
 */
export interface FakeSite {
  manifest: string | null;
  readonly assets: Map<string, Uint8Array>;
  readonly cutAfter: Map<string, number>;
  readonly requests: Array<SiteRequest>;
}

export const makeFakeSite = (): FakeSite => ({
  manifest: null,
  assets: new Map(),
  cutAfter: new Map(),
  requests: [],
});

export const publish = (site: FakeSite, release: TestRelease | string) => {
  if (typeof release === "string") {
    site.manifest = release;
    return;
  }
  site.manifest = release.response;
  for (const [name, bytes] of release.assets) site.assets.set(name, bytes);
};

function respond(site: FakeSite, url: URL, range: string | undefined): Response {
  site.requests.push({ path: url.pathname, range });
  if (url.pathname.endsWith("/manifest")) {
    return site.manifest === null
      ? new Response(null, { status: 204 })
      : new Response(site.manifest, { status: 200 });
  }
  const name = url.pathname.replace(/^\/assets\//, "");
  const bytes = site.assets.get(name);
  if (bytes === undefined) return new Response(null, { status: 404 });
  const start = range === undefined ? 0 : Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0);
  const body = new Uint8Array(bytes.subarray(start));
  const cut = site.cutAfter.get(name);
  const headers: Record<string, string> =
    range === undefined
      ? {}
      : { "content-range": `bytes ${start}-${bytes.length - 1}/${bytes.length}` };
  const status = range === undefined ? 200 : 206;
  if (cut === undefined) return new Response(body, { status, headers });
  site.cutAfter.delete(name);
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return controller.error(new Error("connection reset"));
      sent = true;
      controller.enqueue(body.subarray(0, cut));
    },
  });
  return new Response(stream, { status, headers });
}

export const fakeSiteLayer = (site: FakeSite) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(request, respond(site, url, request.headers.range)),
      ),
    ),
  );

/** The real file system, except that writes into a `.staging` bundle fail as on a full disk. */
export const fullDiskLayer = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs) => {
    const full = (path: string) =>
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "writeFile",
        description: "ENOSPC: no space left on device",
        pathOrDescriptor: path,
      });
    return FileSystem.FileSystem.of({
      ...fs,
      writeFile: (path, data, options) =>
        path.includes(".staging") ? Effect.fail(full(path)) : fs.writeFile(path, data, options),
    });
  }),
);
