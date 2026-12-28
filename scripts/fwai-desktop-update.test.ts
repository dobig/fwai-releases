// oxlint-disable effecttsgo/node-builtin-import -- Reads certificates and makes random bytes with node:crypto, and reads release assets synchronously, independently of the code under test.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type FwaiDesktopUpdateBundle,
  fwaiDesktopUpdateCertificateProblem,
  fwaiDesktopUpdateDownloads,
  fwaiDesktopUpdateFiles,
  type FwaiDesktopUpdateManifest,
  verifyFwaiDesktopUpdate,
} from "@t3tools/shared/fwaiDesktopUpdate";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Command } from "effect/cli";

import { command, due, NEEDS_FULL_RELEASE_EXIT_CODE, plan } from "./fwai-desktop-update.ts";
import { desktopRuntimeKey, devBuildRunTitle } from "./lib/fwai-desktop-dev-build.ts";
import { computeDesktopRuntimeFingerprint } from "./lib/fwai-desktop-runtime-fingerprint.ts";
import {
  type BundleFile,
  decodeDesktopReleaseNotes,
  DESKTOP_LEAF,
  desktopContentId,
  encodeDesktopResponse,
  fullReleaseOf,
  MAX_RELEASE_ASSETS,
  packBundle,
  PACK_COUNT,
  rollBackToBuiltinManifest,
} from "./lib/fwai-desktop-update.ts";
import { chainProblem, LEAF_EXTENSIONS, LEAF_SUBJECT } from "./lib/fwai-mobile-update.ts";
import { signLeaf, writeLeaf } from "./lib/fwai-ota-publisher.ts";
import {
  generateRsaKeyPem,
  groupHistories,
  opensslConfig,
  ROOT_EXTENSIONS,
} from "./lib/fwai-ota-release.ts";

const TestLayer = Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto);
const text = (value: string) => new TextEncoder().encode(value);
const random = (size: number) => new Uint8Array(NodeCrypto.randomBytes(size));
const CREATED_AT = "2026-12-24T00:00:00.000Z";

const json = (value: unknown) => JSON.stringify(value);
/** When a response's signing certificate became valid: a moment it must be trusted at. */
const validFromOf = (certificatePem: string) =>
  new NodeCrypto.X509Certificate(certificatePem).validFromDate;
const dayAfterExpiry = (certificatePem: string) =>
  DateTime.toDateUtc(
    DateTime.add(
      DateTime.fromDateUnsafe(new NodeCrypto.X509Certificate(certificatePem).validToDate),
      { days: 1 },
    ),
  );
const certificateOf = (response: string): string => JSON.parse(response).certificate;

/** A throwaway root CA (never the real one) and a key, made with openssl like init-root. */
const makeRoot = Effect.fn("test.makeRoot")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const keyPem = generateRsaKeyPem(2048);
  const keyFile = path.join(dir, "root-key.pem");
  const config = path.join(dir, "root.cnf");
  yield* fs.writeFileString(keyFile, keyPem);
  yield* fs.writeFileString(config, opensslConfig(ROOT_EXTENSIONS));
  const certFile = path.join(dir, "root.pem");
  yield* spawner.string(
    ChildProcess.make("openssl", [
      "req",
      "-x509",
      "-new",
      "-key",
      keyFile,
      "-subj",
      "/O=test/CN=test updates root",
      "-days",
      "30",
      "-sha256",
      "-config",
      config,
      "-extensions",
      "ext",
      "-out",
      certFile,
    ]),
  );
  return { keyPem, certFile, certPem: yield* fs.readFileString(certFile) };
});

const MOBILE_PROFILE = { subject: LEAF_SUBJECT, extensions: LEAF_EXTENSIONS };

const sampleBundle = (): Array<BundleFile> => [
  { path: "apps/server/dist/bin.mjs", bytes: text("server entry\n".repeat(100)) },
  { path: "apps/server/dist/server-AbCd1234.mjs", bytes: random(300 * 1024) },
  { path: "apps/server/dist/client/index.html", bytes: text("<html></html>") },
  { path: "apps/server/dist/client/assets/main-GsGumhYo.js", bytes: text("main();".repeat(5000)) },
  { path: "apps/server/dist/client/assets/empty-00000000.css", bytes: new Uint8Array() },
  { path: "apps/server/dist/client/.vite/manifest.json", bytes: text("{}") },
];

const assetsOf = (packed: ReturnType<typeof packBundle>) =>
  new Map(packed.assets.map((asset) => [asset.file.name, asset.bytes]));

describe("desktop update bundles", () => {
  it("packs small files, keeps large ones whole, and every file comes back out", () => {
    const files = sampleBundle();
    const packed = packBundle(files);
    const large = packed.files.find((file) => file.path.endsWith("server-AbCd1234.mjs"));
    assert(large);
    expect(large.offset).toBe(0);
    expect(packed.assets.find((asset) => asset.file.name === large.asset)?.file.size).toBe(
      300 * 1024,
    );
    // Incompressible: no .gz twin; text packs get one.
    expect(packed.assets.find((asset) => asset.file.name === large.asset)?.gzip).toBeUndefined();
    expect(packed.assets.some((asset) => asset.gzip !== undefined)).toBe(true);

    const manifest: FwaiDesktopUpdateBundle = {
      format: 1,
      type: "update",
      id: "u1",
      channel: "preview",
      runtimeVersion: "a".repeat(64),
      createdAt: CREATED_AT,
      commit: "c",
      version: "1.0.34",
      assets: packed.assets.map(({ file }) => ({
        name: file.name,
        size: file.size,
        sha256: file.sha256,
      })),
      files: packed.files,
    };
    const out = fwaiDesktopUpdateFiles(manifest, (name) => assetsOf(packed).get(name));
    assert(out, "files do not come back out");
    for (const file of files) expect(new Uint8Array(out.get(file.path)!)).toEqual(file.bytes);

    // A changed byte in any asset fails the check, so the app keeps what it runs.
    const tampered = assetsOf(packed);
    const victim = packed.files.find((file) => file.path.endsWith("index.html"));
    assert(victim);
    const bytes = new Uint8Array(tampered.get(victim.asset)!);
    bytes[victim.offset] = (bytes[victim.offset] ?? 0) ^ 1;
    tampered.set(victim.asset, bytes);
    expect(fwaiDesktopUpdateFiles(manifest, (name) => tampered.get(name))).toBeUndefined();
    expect(fwaiDesktopUpdateFiles(manifest, () => undefined)).toBeUndefined();
  });

  it("keeps a file in the same pack across builds, so a small change replaces one pack", () => {
    const small = Array.from({ length: 400 }, (_, i) => ({
      path: `apps/server/dist/client/assets/chunk${i}-${NodeCrypto.randomBytes(6).toString("base64url")}.js`,
      bytes: text(`chunk ${i};\n`.repeat(50)),
    }));
    const before = packBundle(small);
    // Rebuilt with one chunk changed: its content hash, and so its name, changes too.
    const changed = small.map((file, i) =>
      i === 7
        ? { path: file.path.replace(/-[\w-]{8}\.js$/, "-ZZZZZZZZ.js"), bytes: text("new;") }
        : file,
    );
    const after = packBundle(changed);
    const names = (packed: ReturnType<typeof packBundle>) =>
      new Set(packed.assets.map((asset) => asset.file.name));
    const added = [...names(after)].filter((name) => !names(before).has(name));
    expect(added).toHaveLength(1);
    expect(before.assets.length).toBeLessThanOrEqual(PACK_COUNT);

    const manifest = { assets: after.assets.map(({ file }) => file), files: after.files };
    const had = new Set(before.files.map((file) => file.sha256));
    const downloads = fwaiDesktopUpdateDownloads(manifest, (sha) => had.has(sha));
    expect(downloads.map((asset) => asset.name)).toEqual(added);
  });

  it("names content by what it is: Vite's manifest key order does not count", () => {
    const build = (manifest: string, main: string) => [
      { path: "apps/server/dist/client/.vite/manifest.json", bytes: text(manifest) },
      { path: "apps/server/dist/client/assets/main-AAAAAAAA.js", bytes: text(main) },
    ];
    const id = desktopContentId(build('{"a":{"file":"x"},"b":{"file":"y"}}', "main"));
    expect(desktopContentId(build('{"b":{"file":"y"},"a":{"file":"x"}}', "main"))).toBe(id);
    expect(desktopContentId(build('{"a":{"file":"x"},"b":{"file":"z"}}', "main"))).not.toBe(id);
    expect(desktopContentId(build('{"a":{"file":"x"},"b":{"file":"y"}}', "main2"))).not.toBe(id);
  });

  it("stays within the release asset limit however many large files there are", () => {
    const files = [
      ...Array.from({ length: 200 }, (_, i) => ({
        path: `apps/server/dist/client/assets/big${i}.wasm`,
        bytes: random(256 * 1024 + i),
      })),
      ...Array.from({ length: 1200 }, (_, i) => ({
        path: `apps/server/dist/client/assets/small${i}.js`,
        bytes: text(`export const n = ${i};\n`.repeat(20)),
      })),
    ];
    const packed = packBundle(files);
    expect(packed.releaseAssetCount).toBeLessThanOrEqual(MAX_RELEASE_ASSETS);
    expect(packed.files).toHaveLength(files.length);
    // With less room, large files go into the packs too.
    const tight = packBundle(files, { maxAssets: 100 });
    expect(tight.assets.length).toBeLessThanOrEqual(PACK_COUNT);
    expect(tight.releaseAssetCount).toBeLessThanOrEqual(2 + 2 * PACK_COUNT);
  });

  it("bases each channel on its own full release: dev on the newest vX.Y.Z-dev.* draft", () => {
    const releases = [
      { tag_name: "ota-dev-desktop-abc-20261225T000000Z", draft: false },
      { tag_name: "v1.0.36-dev.20261225.9", draft: true },
      { tag_name: "v1.0.36-preview.20261225.8", draft: true },
      { tag_name: "v1.0.35-dev.20261224.7", draft: true },
      { tag_name: "v1.0.35", draft: false },
    ].map((release, i) => ({ id: i, body: null, ...release }));
    expect(fullReleaseOf(releases, "dev")?.tag_name).toBe("v1.0.36-dev.20261225.9");
    expect(fullReleaseOf(releases, "preview")?.tag_name).toBe("v1.0.36-preview.20261225.8");
    expect(fullReleaseOf(releases, "production")?.tag_name).toBe("v1.0.35");
  });
});

describe("desktop update signing", () => {
  it.live("the app takes only manifests signed by a desktop certificate of its root", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-desktop-sign-test-" });
        const root = yield* makeRoot(dir);
        const desktop = yield* signLeaf(root.certFile, root.keyPem, 180, DESKTOP_LEAF);
        const mobile = yield* signLeaf(root.certFile, root.keyPem, 180, MOBILE_PROFILE);
        const otherRoot = yield* makeRoot(yield* fs.makeTempDirectoryScoped({ prefix: "other-" }));
        const stranger = yield* signLeaf(otherRoot.certFile, otherRoot.keyPem, 180, DESKTOP_LEAF);

        const at = validFromOf(desktop.certPem);
        const manifest = json(
          rollBackToBuiltinManifest({
            id: "r1",
            channel: "production",
            runtimeVersion: "b".repeat(64),
            createdAt: CREATED_AT,
            commit: "c",
          }),
        );
        const check = (response: string) => verifyFwaiDesktopUpdate(response, root.certPem, at);
        const ok = check(encodeDesktopResponse(manifest, desktop));
        expect(ok).toMatchObject({ ok: true, manifest: { type: "rollBackToBuiltin", id: "r1" } });

        // A signed manifest of one group is no answer for another.
        const signedRollback = encodeDesktopResponse(manifest, desktop);
        const runtimeB = "b".repeat(64);
        expect(
          verifyFwaiDesktopUpdate(signedRollback, root.certPem, at, {
            channel: "production",
            runtimeVersion: runtimeB,
          }),
        ).toMatchObject({ ok: true });
        expect(
          verifyFwaiDesktopUpdate(signedRollback, root.certPem, at, {
            channel: "preview",
            runtimeVersion: runtimeB,
          }),
        ).toEqual({ ok: false, reason: "the manifest is for channel production, not preview" });
        expect(
          verifyFwaiDesktopUpdate(signedRollback, root.certPem, at, {
            channel: "production",
            runtimeVersion: "c".repeat(64),
          }),
        ).toMatchObject({ ok: false });

        // A leaf with a key that is not RSA is refused, not thrown on.
        const ecKeyPem = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString();
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const ecKey = path.join(dir, "ec-key.pem");
        const ecConfig = path.join(dir, "ec.cnf");
        const ecCsr = path.join(dir, "ec.csr");
        yield* fs.writeFileString(ecKey, ecKeyPem);
        yield* fs.writeFileString(ecConfig, opensslConfig(DESKTOP_LEAF.extensions));
        yield* spawner.string(
          ChildProcess.make("openssl", [
            "req",
            "-new",
            "-key",
            ecKey,
            "-subj",
            DESKTOP_LEAF.subject,
            "-config",
            ecConfig,
            "-out",
            ecCsr,
          ]),
        );
        const ecCertPem = yield* spawner.string(
          ChildProcess.make("openssl", [
            "x509",
            "-req",
            "-in",
            ecCsr,
            "-CA",
            root.certFile,
            "-CAkey",
            path.join(dir, "root-key.pem"),
            "-days",
            "30",
            "-sha256",
            "-set_serial",
            "0x01",
            "-extfile",
            ecConfig,
            "-extensions",
            "ext",
          ]),
        );
        expect(
          verifyFwaiDesktopUpdate(
            encodeDesktopResponse(manifest, { keyPem: ecKeyPem, certPem: ecCertPem }),
            root.certPem,
            validFromOf(ecCertPem),
          ),
        ).toEqual({ ok: false, reason: "the signing certificate's key is not RSA" });

        // Mobile and desktop certificates are not interchangeable, in either direction.
        expect(check(encodeDesktopResponse(manifest, mobile))).toEqual({
          ok: false,
          reason: "the signing certificate is not for desktop updates",
        });
        expect(chainProblem(desktop.certPem, root.certPem, at)).toBe(
          "the signing certificate has no codeSigning extended key usage",
        );
        expect(
          chainProblem(mobile.certPem, root.certPem, validFromOf(mobile.certPem)),
        ).toBeUndefined();

        expect(check(encodeDesktopResponse(manifest, stranger))).toEqual({
          ok: false,
          reason: "the signing certificate was not issued by the root certificate",
        });
        expect(
          fwaiDesktopUpdateCertificateProblem(
            desktop.certPem,
            root.certPem,
            dayAfterExpiry(desktop.certPem),
          ),
        ).toBe("the signing certificate is not valid now");

        // Any change to the signed bytes, even one the JSON reads the same, fails.
        const response = JSON.parse(encodeDesktopResponse(manifest, desktop));
        for (const altered of [manifest.replace('"r1"', '"r2"'), `${manifest} `]) {
          expect(check(json({ ...response, manifest: altered }))).toEqual({
            ok: false,
            reason: "the signature does not match the manifest",
          });
        }
        const swapped = json({
          ...response,
          certificate: (yield* signLeaf(root.certFile, root.keyPem, 180, DESKTOP_LEAF)).certPem,
        });
        expect(check(swapped)).toMatchObject({ ok: false });
        expect(check("not json")).toMatchObject({ ok: false });
      }),
    ).pipe(Effect.provide(TestLayer)),
  );
});

/** A stand-in `gh` keeping releases in $FAKE_GH_DIR; only the calls the tool makes. */
const FAKE_GH = String.raw`#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const root = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};
const releaseDir = (tag) => NodePath.join(root, "releases", tag);
const readRelease = (tag) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(releaseDir(tag), "release.json"), "utf8"));
const writeRelease = (release) =>
  NodeFS.writeFileSync(NodePath.join(releaseDir(release.tag_name), "release.json"), JSON.stringify(release));
const allReleases = () =>
  NodeFS.existsSync(NodePath.join(root, "releases"))
    ? NodeFS.readdirSync(NodePath.join(root, "releases")).map(readRelease).toSorted((a, b) => b.id - a.id)
    : [];
const withAssets = (release) => ({
  ...release,
  assets: NodeFS.readdirSync(NodePath.join(releaseDir(release.tag_name), "assets")).map((name) => ({ name })),
});

const runsFile = NodePath.join(root, "runs.json");
const readRuns = () => (NodeFS.existsSync(runsFile) ? JSON.parse(NodeFS.readFileSync(runsFile, "utf8")) : []);

if (args[0] === "api" && args[1].includes("/actions/workflows/release.yml/runs?")) {
  process.stdout.write(JSON.stringify({ workflow_runs: readRuns() }));
} else if (args[0] === "workflow" && args[1] === "run") {
  // Recorded, and listed as a queued run named as release.yml's run-name names it.
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.appendFileSync(NodePath.join(root, "dispatches.log"), JSON.stringify(args.slice(2)) + "\n");
  const runtime = flag("-f").replace(/^runtime=/, "");
  const runs = readRuns();
  NodeFS.writeFileSync(runsFile, JSON.stringify([
    { display_title: "fwai Dev build, runtime " + runtime, status: "queued", conclusion: null, html_url: "https://example.test/runs/" + (runs.length + 1) },
    ...runs,
  ]));
  process.stdout.write("Created workflow_dispatch event for release.yml at main\n");
} else if (args[0] === "api") {
  const pages = [];
  const releases = allReleases().map(withAssets);
  for (let at = 0; at < releases.length; at += 2) pages.push(releases.slice(at, at + 2));
  process.stdout.write(JSON.stringify(pages));
} else if (args[0] === "release" && args[1] === "create") {
  const tag = args[2];
  if (NodeFS.existsSync(NodePath.join(releaseDir(tag), "release.json"))) {
    process.stderr.write("fake gh: a release with the same tag name already exists: " + tag + "\n");
    process.exit(1);
  }
  const id = Math.max(0, ...allReleases().map((release) => release.id)) + 1;
  const files = [];
  for (let i = 3; i < args.length && !args[i].startsWith("-"); i++) files.push(args[i]);
  NodeFS.mkdirSync(NodePath.join(releaseDir(tag), "assets"), { recursive: true });
  for (const file of files) {
    NodeFS.copyFileSync(file, NodePath.join(releaseDir(tag), "assets", NodePath.basename(file)));
  }
  writeRelease({
    id,
    tag_name: tag,
    draft: args.includes("--draft"),
    prerelease: false,
    body: flag("--notes"),
    target: flag("--target"),
    latest: args.includes("--latest=false") ? false : undefined,
    uploads: files.length,
  });
} else if (args[0] === "release" && args[1] === "edit") {
  const release = readRelease(args[2]);
  writeRelease({ ...release, draft: args.includes("--draft=false") ? false : release.draft });
} else if (args[0] === "release" && args[1] === "download") {
  const dir = flag("-D");
  const pattern = flag("-p");
  NodeFS.mkdirSync(dir, { recursive: true });
  const assets = NodePath.join(releaseDir(args[2]), "assets");
  for (const name of NodeFS.readdirSync(assets)) {
    if (pattern === undefined || name === pattern) {
      NodeFS.copyFileSync(NodePath.join(assets, name), NodePath.join(dir, name));
    }
  }
} else {
  process.stderr.write("fake gh: unsupported " + args.join(" ") + "\n");
  process.exit(2);
}
`;

/** Stands in for the build: copies $FAKE_BUILD_SOURCE into the dist and logs its arguments. */
const FAKE_BUILD = String.raw`import * as NodeFS from "node:fs";
const [source, dist, log, ...args] = process.argv.slice(2);
NodeFS.appendFileSync(log, JSON.stringify(args) + "\n");
NodeFS.rmSync(dist, { recursive: true, force: true });
NodeFS.cpSync(source, dist, { recursive: true });
`;

const HOST_PATH = process.env.PATH ?? "";

describe("desktop update releases", () => {
  const sandbox = Effect.fn("test.sandbox")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-desktop-update-test-" });
    const root = yield* makeRoot(dir);
    const env = {
      HOME: dir,
      FWAI_SIGNING_DIR: path.join(dir, "signing"),
      FWAI_OTA_ROOT_CERT: root.certFile,
      FWAI_RELEASE_REPO: "test/fwai-releases",
      FWAI_DESKTOP_SERVER_DIST: path.join(dir, "dist"),
      GITHUB_SHA: "1111111111111111111111111111111111111111",
      GITHUB_STEP_SUMMARY: path.join(dir, "summary.md"),
    };
    const signer = yield* signLeaf(root.certFile, root.keyPem, 180, DESKTOP_LEAF);
    yield* writeLeaf(path.join(env.FWAI_SIGNING_DIR, "desktop-updates"), signer);
    const ghDir = path.join(dir, "gh");
    const ghScript = path.join(dir, "gh.mjs");
    yield* fs.writeFileString(ghScript, FAKE_GH);
    const buildScript = path.join(dir, "build.mjs");
    yield* fs.writeFileString(buildScript, FAKE_BUILD);
    const source = path.join(dir, "next-build");
    const buildLog = path.join(dir, "build.log");
    yield* fs.writeFileString(buildLog, "");
    const real = yield* ChildProcessSpawner.ChildProcessSpawner;
    /** Commands whose output went straight to this process's stdout. */
    const inheritedStdout: Array<string> = [];
    const spawner = ChildProcessSpawner.make((child) => {
      if (!ChildProcess.isStandardCommand(child)) return real.spawn(child);
      const args = child.args.map(String);
      if (child.options.stdout === "inherit")
        inheritedStdout.push([child.command, ...args].join(" "));
      if (child.command === "bash" && args[2] === "fwai-desktop-update-build") {
        return real.spawn(
          ChildProcess.make(
            "node",
            [buildScript, source, env.FWAI_DESKTOP_SERVER_DIST, buildLog, ...args.slice(3)],
            child.options,
          ),
        );
      }
      return real.spawn(
        child.command === "gh"
          ? ChildProcess.make("node", [ghScript, ...args], {
              ...child.options,
              env: { FAKE_GH_DIR: ghDir },
              extendEnv: true,
            })
          : child,
      );
    });
    // Tags carry createdAt to the second: every read is a second after the last, never behind the
    // real time the signing certificates are issued at.
    const realClock = yield* Clock.Clock;
    let last = 0;
    const tick = () => (last = Math.max(realClock.currentTimeMillisUnsafe(), last + 1000));
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: tick,
      currentTimeMillis: Effect.sync(tick),
      currentTimeNanosUnsafe: () => realClock.currentTimeNanosUnsafe(),
      currentTimeNanos: realClock.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => realClock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: realClock.monotonicTimeNanos,
      sleep: (duration) => realClock.sleep(duration),
    };
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      );

    /** What the next build leaves in apps/server/dist (relative paths). */
    const setBuild = Effect.fn("test.setBuild")(function* (files: Record<string, Uint8Array>) {
      yield* fs.remove(source, { recursive: true, force: true });
      for (const [name, bytes] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true });
        yield* fs.writeFile(path.join(source, name), bytes);
      }
    });
    let nextId = 100;
    /** A full desktop release as release.yml publishes it. */
    const seedFullRelease = Effect.fn("test.seedFullRelease")(function* (
      tag: string,
      draft: boolean,
      runtime: object | undefined,
    ) {
      const assets = path.join(ghDir, "releases", tag, "assets");
      yield* fs.makeDirectory(assets, { recursive: true });
      yield* fs.writeFileString(path.join(assets, "SHA256SUMS"), "");
      if (runtime) {
        yield* fs.writeFileString(path.join(assets, "fwai-desktop-runtime.json"), json(runtime));
      }
      yield* fs.writeFileString(
        path.join(ghDir, "releases", tag, "release.json"),
        json({ id: ++nextId, tag_name: tag, draft, prerelease: false, body: "" }),
      );
    });
    const releases = Effect.gen(function* () {
      const base = path.join(ghDir, "releases");
      if (!(yield* fs.exists(base))) return [];
      const all = [];
      for (const tag of yield* fs.readDirectory(base)) {
        const release = JSON.parse(yield* fs.readFileString(path.join(base, tag, "release.json")));
        all.push({ ...release, dir: path.join(base, tag, "assets") });
      }
      return all.toSorted((a, b) => a.id - b.id);
    });
    /** The newest desktop release of a group, with its response checked as the app would. */
    const live = Effect.fn("test.live")(function* (group: string) {
      const ota = [];
      for (const release of yield* releases) {
        const record = decodeDesktopReleaseNotes(release.body);
        if (record && !release.draft) ota.push({ tag: release.tag_name, id: release.id, record });
      }
      const newest = groupHistories(ota).get(group)?.[0];
      assert(newest, `nothing live for ${group}`);
      const release = (yield* releases).find((each) => each.tag_name === newest.tag);
      const response = yield* fs.readFileString(path.join(release.dir, "manifest"));
      const checked = verifyFwaiDesktopUpdate(
        response,
        root.certPem,
        validFromOf(certificateOf(response)),
      );
      assert(checked.ok, checked.ok ? "" : checked.reason);
      const names = (yield* fs.readDirectory(release.dir)).toSorted();
      const meta = JSON.parse(yield* fs.readFileString(path.join(release.dir, "meta.json")));
      return { ...newest, release, response, manifest: checked.manifest, names, meta };
    });
    const readAsset = (dir: string) => (name: string) => {
      try {
        return new Uint8Array(NodeFS.readFileSync(path.join(dir, name)));
      } catch {
        return undefined;
      }
    };
    /** The fwai Dev builds the tool started (`gh workflow run` arguments). */
    const dispatches = Effect.gen(function* () {
      const log = path.join(ghDir, "dispatches.log");
      if (!(yield* fs.exists(log))) return [];
      return (yield* fs.readFileString(log))
        .trim()
        .split("\n")
        .map((line): Array<string> => JSON.parse(line));
    });
    /** Ends every listed fwai Dev build the way `conclusion` says. */
    const finishRuns = Effect.fn("test.finishRuns")(function* (conclusion: string) {
      const file = path.join(ghDir, "runs.json");
      const runs: Array<object> = JSON.parse(yield* fs.readFileString(file));
      yield* fs.writeFileString(
        file,
        json(runs.map((run) => ({ ...run, status: "completed", conclusion }))),
      );
    });
    const summary = fs.readFileString(env.GITHUB_STEP_SUMMARY).pipe(Effect.orElseSucceed(() => ""));
    return {
      dir,
      env,
      root,
      signer,
      ghDir,
      dispatches,
      finishRuns,
      inheritedStdout,
      summary,
      buildLog,
      provide,
      setBuild,
      seedFullRelease,
      releases,
      live,
      readAsset,
    };
  });

  const runCli = Command.runWith(command, { version: "0.0.0" });
  /** rotate's flags: the sandbox's root key, age-encrypted to a throwaway identity. */
  const rootKeyFlags = Effect.fn("test.rootKeyFlags")(function* (dir: string) {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const identity = path.join(dir, "age.txt");
    yield* spawner.string(ChildProcess.make("age-keygen", ["-o", identity]));
    const recipient = (yield* spawner.string(
      ChildProcess.make("age-keygen", ["-y", identity]),
    )).trim();
    const keyFile = path.join(dir, "root-key.age");
    yield* spawner.string(
      ChildProcess.make("age", ["-r", recipient, "-o", keyFile, path.join(dir, "root-key.pem")]),
    );
    return ["--root-key", keyFile, "--identity", identity];
  });
  const fingerprint = (version: string) =>
    computeDesktopRuntimeFingerprint({
      repoRoot: new URL("..", import.meta.url).pathname,
      version,
    });

  it.live("publishes the bundle for the installed runtime, then withdraws and rolls back", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = yield* sandbox();
        const runtime = yield* fingerprint("1.0.34");
        const group = `preview/desktop/${runtime.fingerprint}`;
        yield* box.seedFullRelease("v1.0.34-preview.20261224.7", true, {
          ...runtime,
          commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
        });
        yield* box.seedFullRelease("v1.0.33", false, undefined);
        const first = {
          "bin.mjs": text("server 1"),
          "client/index.html": text("<html>1</html>"),
          "client/assets/main-AAAAAAAA.js": text("main 1;".repeat(2000)),
          "client/assets/main-AAAAAAAA.js.map": text("{}"),
          "client/assets/big-BBBBBBBB.wasm": random(400 * 1024),
        };
        yield* box.setBuild(first);
        yield* box.provide(runCli(["publish", "--stage", "staging"]));

        const one = yield* box.live(group);
        assert(one.manifest.type === "update");
        expect(one.manifest).toMatchObject({
          channel: "preview",
          runtimeVersion: runtime.fingerprint,
          version: "1.0.34",
          commit: box.env.GITHUB_SHA,
        });
        expect(one.manifest.files.map((file) => file.path)).toEqual([
          "apps/server/dist/bin.mjs",
          "apps/server/dist/client/assets/big-BBBBBBBB.wasm",
          "apps/server/dist/client/assets/main-AAAAAAAA.js",
          "apps/server/dist/client/index.html",
        ]);
        const files = fwaiDesktopUpdateFiles(one.manifest, box.readAsset(one.release.dir));
        assert(files, "the published assets do not hold the files");
        expect(files.get("apps/server/dist/bin.mjs")).toEqual(first["bin.mjs"]);
        expect(one.release).toMatchObject({ draft: false, latest: false, target: "prod" });
        expect(one.tag).toMatch(/^ota-preview-desktop-[0-9a-f]{12}-\d{8}T\d{6}Z$/);
        expect(one.meta).toMatchObject({ channel: "preview", platform: "desktop" });
        expect(one.meta.files.map((file: { name: string }) => file.name).toSorted()).toEqual(
          one.manifest.assets.map((asset) => asset.name).toSorted(),
        );
        expect(one.release.uploads).toBe(one.names.length);
        // The build ran for the full release's stage and version.
        expect(
          yield* FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) => fs.readFileString(box.buildLog)),
          ),
        ).toContain('["staging","1.0.34",');

        // Unchanged content publishes nothing.
        const count = (yield* box.releases).length;
        yield* box.provide(runCli(["publish", "--stage", "staging"]));
        expect((yield* box.releases).length).toBe(count);

        yield* box.setBuild({ ...first, "client/index.html": text("<html>2</html>") });
        yield* box.provide(runCli(["publish", "--stage", "staging"]));
        const two = yield* box.live(group);
        assert(two.manifest.type === "update");
        expect(two.manifest.id).not.toBe(one.manifest.id);

        yield* box.provide(
          runCli(["withdraw", "--stage", "staging", "--runtime", runtime.fingerprint]),
        );
        const back = yield* box.live(group);
        assert(back.manifest.type === "update");
        expect(back.record).toMatchObject({ kind: "withdraw", contentId: one.record.contentId });
        expect(back.manifest.id).not.toBe(one.manifest.id);
        expect(back.manifest.createdAt > two.manifest.createdAt).toBe(true);
        expect(back.manifest.files).toEqual(one.manifest.files);
        expect(
          fwaiDesktopUpdateFiles(back.manifest, box.readAsset(back.release.dir)),
        ).toBeDefined();

        // The withdrawn content is not published again.
        const afterWithdraw = (yield* box.releases).length;
        yield* box.provide(runCli(["publish", "--stage", "staging"]));
        expect((yield* box.releases).length).toBe(afterWithdraw);

        yield* box.provide(
          runCli(["rollback", "--stage", "staging", "--runtime", runtime.fingerprint]),
        );
        const rolledBack = yield* box.live(group);
        expect(rolledBack.manifest).toMatchObject({
          type: "rollBackToBuiltin",
          channel: "preview",
        });
        expect(rolledBack.meta.files).toEqual([]);
        expect(rolledBack.record.withdrawn).toBe(one.record.contentId);
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it.live(
    "refuses to publish when the runtime differs from the full release's, and names what changed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const box = yield* sandbox();
          const runtime = yield* fingerprint("1.0.34");
          yield* box.seedFullRelease("v1.0.34", false, {
            ...runtime,
            fingerprint: "c".repeat(64),
            parts: { ...runtime.parts, shell: "0".repeat(64), migrations: "1".repeat(64) },
            commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
          });
          const refused = yield* box
            .provide(runCli(["publish", "--stage", "prod"]))
            .pipe(Effect.flip);
          expect(refused).toMatchObject({ _tag: "DesktopNeedsFullReleaseError" });
          expect(refused.message).toContain("migrations, shell changed");
          expect(
            (yield* box.releases).filter((release) => release.tag_name.startsWith("ota-")),
          ).toEqual([]);
          expect(
            yield* FileSystem.FileSystem.pipe(
              Effect.flatMap((fs) => fs.readFileString(box.buildLog)),
            ),
          ).toBe("");

          // A release from before hot updates has no runtime record: also a full release.
          yield* box.seedFullRelease("v1.0.35", false, undefined);
          const old = yield* box.provide(runCli(["publish", "--stage", "prod"])).pipe(Effect.flip);
          expect(old.message).toContain("v1.0.35 has no fwai-desktop-runtime.json");

          // Exit code 3 for the pipeline, from the real command line.
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const bin = path.join(box.dir, "bin");
          yield* fs.makeDirectory(bin);
          yield* fs.writeFileString(
            path.join(bin, "gh"),
            `#!/bin/sh\nexec node ${json(path.join(box.dir, "gh.mjs"))} "$@"\n`,
          );
          yield* fs.chmod(path.join(bin, "gh"), 0o755);
          const exit = yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
            Effect.flatMap((spawner) =>
              spawner.exitCode(
                ChildProcess.make(
                  "bash",
                  [
                    path.resolve(import.meta.dirname, "fwai-desktop-update.sh"),
                    "publish",
                    "--stage",
                    "prod",
                  ],
                  {
                    env: {
                      ...box.env,
                      FAKE_GH_DIR: box.ghDir,
                      PATH: `${bin}:${process.env.PATH ?? ""}`,
                    },
                    extendEnv: true,
                    stdout: "ignore",
                    stderr: "ignore",
                  },
                ),
              ),
            ),
          );
          expect(Number(exit)).toBe(NEEDS_FULL_RELEASE_EXIT_CODE);
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  it.live("due says whether only a full release reaches the channel's installed apps", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = yield* sandbox();
        const runtime = yield* fingerprint("1.0.34");
        const short = runtime.fingerprint.slice(0, 12);
        expect(yield* box.provide(due("prod"))).toBe(
          "due: no full desktop release on production yet: publish one before any hot update",
        );
        yield* box.seedFullRelease("v1.0.34", false, {
          ...runtime,
          commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
        });
        expect(yield* box.provide(due("prod"))).toBe(
          `not due: desktop runtime ${short} is v1.0.34's; a hot update can ship the changes`,
        );
        yield* box.seedFullRelease("v1.0.35", false, {
          ...runtime,
          fingerprint: "c".repeat(64),
          parts: { ...runtime.parts, shell: "0".repeat(64) },
          commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
        });
        expect(yield* box.provide(due("prod"))).toBe(
          `due: desktop runtime ${short} is not v1.0.35's ${"c".repeat(12)}: shell changed`,
        );
        expect((yield* box.releases).length).toBe(2);
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it.live("due exits 0 when due, 1 when not, and 2 with one line on an error", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = yield* sandbox();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const bin = path.join(box.dir, "bin");
        yield* fs.makeDirectory(bin);
        const setGh = (script: string) =>
          fs
            .writeFileString(path.join(bin, "gh"), script)
            .pipe(Effect.andThen(fs.chmod(path.join(bin, "gh"), 0o755)));
        const cli = Effect.fn("test.dueCli")(function* () {
          const out = path.join(box.dir, "due.out");
          const err = path.join(box.dir, "due.err");
          const exit = yield* spawner.exitCode(
            ChildProcess.make(
              "bash",
              [
                "-c",
                'bash "$0" due --stage prod >"$1" 2>"$2"',
                path.resolve(import.meta.dirname, "fwai-desktop-update.sh"),
                out,
                err,
              ],
              {
                env: { ...box.env, FAKE_GH_DIR: box.ghDir, PATH: `${bin}:${HOST_PATH}` },
                extendEnv: true,
              },
            ),
          );
          return {
            exit: Number(exit),
            out: yield* fs.readFileString(out),
            err: yield* fs.readFileString(err),
          };
        });
        yield* setGh(`#!/bin/sh\nexec node ${json(path.join(box.dir, "gh.mjs"))} "$@"\n`);
        expect(yield* cli()).toMatchObject({ exit: 0, out: expect.stringMatching(/^due: /) });
        const runtime = yield* fingerprint("1.0.34");
        yield* box.seedFullRelease("v1.0.34", false, {
          ...runtime,
          commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
        });
        expect(yield* cli()).toMatchObject({ exit: 1, out: expect.stringMatching(/^not due: /) });

        yield* setGh("#!/bin/sh\necho 'HTTP 404: Not Found' >&2\nexit 1\n");
        const failed = yield* cli();
        expect(failed).toMatchObject({ exit: 2, out: "" });
        expect(failed.err).toBe("HTTP 404: Not Found\nerror: gh api exited with 1\n");
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it.live("skips the full release's own commit, and rotate re-signs without changing a byte", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = yield* sandbox();
        const runtime = yield* fingerprint("1.0.34");
        const group = `production/desktop/${runtime.fingerprint}`;
        yield* box.seedFullRelease("v1.0.34", false, {
          ...runtime,
          commit: `dobig/fwai_code@${box.env.GITHUB_SHA}`,
        });
        yield* box.setBuild({ "bin.mjs": text("s"), "client/index.html": text("<html/>") });
        yield* box.provide(runCli(["publish", "--stage", "prod"]));
        expect((yield* box.releases).length).toBe(1);

        yield* box.provide(runCli(["publish", "--stage", "prod", "--force"]));
        const before = yield* box.live(group);
        const signedBefore = JSON.parse(before.response);

        // rotate: a new certificate for every live release, manifests byte for byte the same.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* box.provide(runCli(["rotate", ...(yield* rootKeyFlags(box.dir))]));
        const after = yield* box.live(group);
        const signedAfter = JSON.parse(after.response);
        expect(after.record.kind).toBe("rotate");
        expect(signedAfter.manifest).toBe(signedBefore.manifest);
        expect(signedAfter.certificate).not.toBe(signedBefore.certificate);
        const leaf = new NodeCrypto.X509Certificate(signedAfter.certificate);
        expect((leaf.validToDate.getTime() - leaf.validFromDate.getTime()) / 86_400_000).toBe(180);
        expect(chainProblem(signedAfter.certificate, box.root.certPem, leaf.validFromDate)).toBe(
          "the signing certificate has no codeSigning extended key usage",
        );
        expect(after.names).toEqual(before.names);
        const manifest: FwaiDesktopUpdateManifest = after.manifest;
        expect(manifest.type).toBe("update");
        expect(yield* fs.exists(path.join(box.env.FWAI_SIGNING_DIR, "mobile-updates"))).toBe(false);
      }),
    ).pipe(Effect.provide(TestLayer)),
  );
  it.live("withdraw and rotate sign nothing the app would not take", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const box = yield* sandbox();
        const runtime = yield* fingerprint("1.0.34");
        const group = `preview/desktop/${runtime.fingerprint}`;
        yield* box.seedFullRelease("v1.0.34-preview.20261224.7", true, {
          ...runtime,
          commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
        });
        const build = { "bin.mjs": text("server 1"), "client/index.html": text("<html>1</html>") };
        yield* box.setBuild(build);
        yield* box.provide(runCli(["publish", "--stage", "staging"]));
        const one = yield* box.live(group);
        yield* box.setBuild({ ...build, "client/index.html": text("<html>2</html>") });
        yield* box.provide(runCli(["publish", "--stage", "staging"]));
        const two = yield* box.live(group);

        const signed: string = JSON.parse(one.response).manifest;
        const otherDir = yield* fs.makeTempDirectoryScoped({ prefix: "other-root-" });
        const otherRoot = yield* makeRoot(otherDir);
        const foreign = yield* signLeaf(otherRoot.certFile, otherRoot.keyPem, 180, DESKTOP_LEAF);
        const refused = (args: ReadonlyArray<string>) =>
          box.provide(runCli([...args])).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
        const withdrawArgs = ["withdraw", "--stage", "staging", "--runtime", runtime.fingerprint];
        const count = (yield* box.releases).length;

        // The withdraw target as planted by someone with only write access to the releases.
        const oneManifest = path.join(one.release.dir, "manifest");
        yield* fs.writeFileString(oneManifest, encodeDesktopResponse(signed, foreign));
        expect(yield* refused(withdrawArgs)).toContain(
          "the signing certificate was not issued by the root certificate",
        );
        // Validly signed, but for another group.
        yield* fs.writeFileString(
          oneManifest,
          encodeDesktopResponse(
            signed.replace('"channel":"preview"', '"channel":"production"'),
            box.signer,
          ),
        );
        expect(yield* refused(withdrawArgs)).toContain("channel production, not preview");
        // Validly signed, with an asset swapped (and meta.json made to match it).
        yield* fs.writeFileString(oneManifest, one.response);
        const victim = one.meta.files[0];
        const swapped = new Uint8Array(yield* fs.readFile(path.join(one.release.dir, victim.name)));
        swapped[0] = (swapped[0] ?? 0) ^ 1;
        yield* fs.writeFile(path.join(one.release.dir, victim.name), swapped);
        yield* fs.writeFileString(
          path.join(one.release.dir, "meta.json"),
          json({
            ...one.meta,
            files: one.meta.files.map((file: { name: string }) =>
              file.name === victim.name
                ? { ...file, sha256: NodeCrypto.createHash("sha256").update(swapped).digest("hex") }
                : file,
            ),
          }),
        );
        expect(yield* refused(withdrawArgs)).toContain("its assets do not hold the files");
        expect((yield* box.releases).length).toBe(count);

        // rotate checks every live release before it issues a certificate or signs anything.
        const leafCert = path.join(box.env.FWAI_SIGNING_DIR, "desktop-updates", "leaf-cert.pem");
        const leafBefore = yield* fs.readFileString(leafCert);
        yield* fs.writeFileString(
          path.join(two.release.dir, "manifest"),
          encodeDesktopResponse(JSON.parse(two.response).manifest, foreign),
        );
        expect(yield* refused(["rotate", ...(yield* rootKeyFlags(box.dir))])).toContain(
          "the signing certificate was not issued by the root certificate",
        );
        expect(yield* fs.readFileString(leafCert)).toBe(leafBefore);
        expect((yield* box.releases).length).toBe(count);
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it.live(
    "plans prod: a new version is a full release, a released one with its runtime a hot update, any other stops",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const box = yield* sandbox();
          const version: string = JSON.parse(
            NodeFS.readFileSync(new URL("../apps/desktop/package.json", import.meta.url), "utf8"),
          ).version;
          const runtime = yield* fingerprint(version);
          const record = {
            ...runtime,
            commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
          };

          yield* box.seedFullRelease("v0.9.0", false, { ...record, version: "0.9.0" });
          expect(yield* box.provide(plan("prod"))).toBe("full");

          yield* box.seedFullRelease(`v${version}`, false, record);
          expect(yield* box.provide(plan("prod"))).toBe("hot");

          yield* fs.writeFileString(
            path.join(box.ghDir, "releases", `v${version}`, "assets", "fwai-desktop-runtime.json"),
            json({
              ...record,
              fingerprint: "c".repeat(64),
              parts: { ...runtime.parts, migrations: "1".repeat(64) },
            }),
          );
          const stopped = yield* box.provide(plan("prod")).pipe(Effect.flip);
          expect(stopped).toMatchObject({ _tag: "DesktopNeedsFullReleaseError" });
          expect(stopped.message).toContain(`v${version} is already released`);
          expect(stopped.message).toContain("migrations changed");
          expect(stopped.message).toContain("Bump the version");

          // Planning builds, signs and publishes nothing.
          expect(yield* fs.readFileString(box.buildLog)).toBe("");
          expect(
            (yield* box.releases).filter((release) => release.tag_name.startsWith("ota-")),
          ).toEqual([]);
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  it.live(
    "plans staging: a hot update for its apps' runtime, otherwise nothing and no failure",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const box = yield* sandbox();
          const runtime = yield* fingerprint("1.0.34");
          const record = {
            ...runtime,
            commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
          };
          expect(yield* box.provide(plan("staging"))).toBe("skip");

          yield* box.seedFullRelease("v1.0.34-preview.20261224.7", true, {
            ...record,
            fingerprint: "c".repeat(64),
          });
          expect(yield* box.provide(plan("staging"))).toBe("skip");

          yield* box.seedFullRelease("v1.0.34-preview.20261225.8", true, record);
          expect(yield* box.provide(plan("staging"))).toBe("hot");
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  describe("fwai Dev builds", () => {
    const DEV_DRAFT = "v1.0.35-dev.20261226.3";
    const otaReleases = (box: Effect.Success<ReturnType<typeof sandbox>>) =>
      box.releases.pipe(
        Effect.map((all) => all.filter((release) => release.tag_name.startsWith("ota-"))),
      );

    it.live(
      "dev: another runtime publishes no hot update and starts one build for it, not twice",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const box = yield* sandbox();
            const runtime = yield* fingerprint("1.0.35-dev.20261226.3");
            const key = desktopRuntimeKey(runtime);
            yield* box.seedFullRelease(DEV_DRAFT, true, {
              ...runtime,
              fingerprint: "c".repeat(64),
              parts: { ...runtime.parts, migrations: "1".repeat(64) },
              commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
            });
            yield* box.setBuild({ "bin.mjs": text("s"), "client/index.html": text("<html/>") });

            const refused = yield* box
              .provide(runCli(["publish", "--stage", "dev"]))
              .pipe(Effect.flip);
            expect(refused).toMatchObject({ _tag: "DesktopNeedsFullReleaseError" });
            expect(refused.message).toContain("migrations changed");
            expect(yield* box.dispatches).toEqual([
              ["release.yml", "-R", "test/fwai-releases", "--ref", "main", "-f", `runtime=${key}`],
            ]);
            expect(yield* otaReleases(box)).toEqual([]);
            expect(yield* box.summary).toContain(
              `Started a fwai Dev build for desktop runtime ${key}`,
            );
            expect(yield* box.summary).toContain("installed by hand once");

            // While it runs, neither the next merge's publish nor plan starts another.
            yield* box.provide(runCli(["publish", "--stage", "dev"])).pipe(Effect.flip);
            expect(yield* box.provide(plan("dev"))).toBe("skip");
            expect(yield* box.dispatches).toHaveLength(1);

            // Failed: reported for a person to re-run, never started again.
            yield* box.finishRuns("failure");
            yield* box.provide(runCli(["publish", "--stage", "dev"])).pipe(Effect.flip);
            expect(yield* box.dispatches).toHaveLength(1);
            expect(yield* box.summary).toContain(
              `The fwai Dev build for desktop runtime ${key} failed: https://example.test/runs/1`,
            );

            // Cancelled because a newer build replaced it: that one counts for nothing.
            yield* box.finishRuns("cancelled");
            yield* box.provide(runCli(["publish", "--stage", "dev"])).pipe(Effect.flip);
            expect(yield* box.dispatches).toHaveLength(2);

            // No dev build at all yet: one is started too.
            const fresh = yield* sandbox();
            yield* fresh.provide(runCli(["publish", "--stage", "dev"])).pipe(Effect.flip);
            expect(yield* fresh.dispatches).toHaveLength(1);
          }),
        ).pipe(Effect.provide(TestLayer)),
    );

    it.live(
      "dev: plan's stdout is its mode alone when it starts, waits on or reports a build",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const box = yield* sandbox();
            Object.assign(box.env, { GITHUB_ACTIONS: "true" });
            const runtime = yield* fingerprint("1.0.35-dev.20261226.3");
            yield* box.seedFullRelease(DEV_DRAFT, true, {
              ...runtime,
              fingerprint: "c".repeat(64),
              parts: { ...runtime.parts, shell: "0".repeat(64) },
              commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
            });
            // What the pipeline's `mode="$(… plan --stage dev)"` reads.
            const planned = Effect.gen(function* () {
              box.inheritedStdout.length = 0;
              const mode = yield* box.provide(plan("dev"));
              return {
                mode,
                stdout: yield* TestConsole.logLines,
                inherited: [...box.inheritedStdout],
              };
            }).pipe(Effect.provide(TestConsole.layer));
            const skip = { mode: "skip", stdout: ["skip"], inherited: [] };

            expect(yield* planned).toEqual(skip);
            expect(yield* box.dispatches).toHaveLength(1);
            expect(yield* planned).toEqual(skip);
            yield* box.finishRuns("failure");
            expect(yield* planned).toEqual(skip);
            expect(yield* box.dispatches).toHaveLength(1);
            expect(yield* box.summary).toContain("failed: https://example.test/runs/1");
          }),
        ).pipe(Effect.provide(TestLayer)),
    );

    it("names a build the way release.yml's run-name does", () => {
      const workflow = NodeFS.readFileSync(
        new URL("../deploy/release-repo/overlay/.github/workflows/release.yml", import.meta.url),
        "utf8",
      );
      const runName =
        /^run-name: \$\{\{ inputs\.runtime && format\('([^']*)', inputs\.runtime\) \|\| '' \}\}$/m.exec(
          workflow,
        );
      assert(runName, "release.yml's run-name is not the one devBuildRunTitle mirrors");
      const key = "a".repeat(16);
      expect(runName[1]?.replace("{0}", key)).toBe(devBuildRunTitle(key));
    });

    it.live(
      "dev: the newest build's runtime gets a hot update and no build; a new commit alone publishes nothing",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const box = yield* sandbox();
            const runtime = yield* fingerprint("1.0.35-dev.20261226.3");
            const group = `dev/desktop/${runtime.fingerprint}`;
            yield* box.seedFullRelease(DEV_DRAFT, true, {
              ...runtime,
              commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
            });
            yield* box.setBuild({ "bin.mjs": text("s"), "client/index.html": text("<html/>") });
            expect(yield* box.provide(plan("dev"))).toBe("hot");
            yield* box.provide(runCli(["publish", "--stage", "dev"]));
            const one = yield* box.live(group);
            expect(one.manifest).toMatchObject({
              channel: "dev",
              version: "1.0.35-dev.20261226.3",
              commit: "1111111111111111111111111111111111111111",
            });

            // The next merge changed nothing the bundle holds: its commit alone is no new content.
            box.env.GITHUB_SHA = "3333333333333333333333333333333333333333";
            const count = (yield* box.releases).length;
            yield* box.provide(runCli(["publish", "--stage", "dev"]));
            expect((yield* box.releases).length).toBe(count);
            expect((yield* box.live(group)).tag).toBe(one.tag);
            expect(yield* box.dispatches).toEqual([]);
          }),
        ).pipe(Effect.provide(TestLayer)),
    );

    it.live("staging and prod never start a fwai Dev build", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const box = yield* sandbox();
          const runtime = yield* fingerprint("1.0.34");
          const changed = {
            ...runtime,
            fingerprint: "c".repeat(64),
            parts: { ...runtime.parts, shell: "0".repeat(64) },
            commit: "dobig/fwai_code@2222222222222222222222222222222222222222",
          };
          yield* box.seedFullRelease("v1.0.34-preview.20261224.7", true, changed);
          yield* box.seedFullRelease("v1.0.34", false, changed);
          for (const stage of ["staging", "prod"]) {
            yield* box.provide(runCli(["publish", "--stage", stage])).pipe(Effect.flip);
          }
          expect(yield* box.provide(plan("staging"))).toBe("skip");
          expect(yield* box.dispatches).toEqual([]);
          expect(yield* box.summary).toBe("");
        }),
      ).pipe(Effect.provide(TestLayer)),
    );
  });
});
