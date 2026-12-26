// oxlint-disable effecttsgo/node-builtin-import -- Checks signatures and certificates with node:crypto, independently of the code under test.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Command } from "effect/cli";

import {
  devBuildDecision,
  newestDevBuildTag,
  runtimeOfTagMessage,
} from "./lib/fwai-mobile-dev-build.ts";

import {
  command,
  initRoot,
  issueLeaf,
  loadSigner,
  rollback,
  rotate,
  Settings,
  signLeaf,
  withdraw,
  writeLeaf,
} from "./fwai-mobile-update.ts";
import {
  buildManifest,
  chainProblem,
  channelForStage,
  CODE_SIGNING_EKU,
  contentIdOf,
  decodeMultipart,
  decodeReleaseNotes,
  describeFile,
  devReleasesToPrune,
  encodeManifest,
  encodeMeta,
  encodeReleaseNotes,
  encodeSignedResponse,
  groupHistories,
  keyMatchesCertificate,
  leafStatus,
  manifestAsset,
  mobileEnv,
  OTA_BOUNDARY,
  otaTag,
  type OtaRelease,
  parseEnvFile,
  partName,
  publishDecision,
  publishTargets,
  type ReleaseRecord,
  type Signer,
  signedBodyOf,
  withdrawTarget,
} from "./lib/fwai-mobile-update.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("mobile update release format", () => {
  it("builds a manifest whose files point at ota.fwaii.com by content hash", () => {
    const bundle = describeFile(bytes("bundle"));
    const icon = describeFile(bytes("icon"));
    const manifest = buildManifest({
      id: "8f3c7a1e-0000-4000-8000-000000000000",
      createdAt: "2026-12-16T10:00:00.000Z",
      runtimeVersion: "abc123",
      launchAsset: manifestAsset(bundle, "bundlemd5", undefined),
      assets: [manifestAsset(icon, "iconmd5", "png")],
      expoClient: { name: "fwai", extra: { fwai: { cnEdge: null } } },
      commit: null,
    });

    expect(bundle.name).toBe(NodeCrypto.createHash("sha256").update("bundle").digest("base64url"));
    expect(manifest).toEqual({
      id: "8f3c7a1e-0000-4000-8000-000000000000",
      createdAt: "2026-12-16T10:00:00.000Z",
      runtimeVersion: "abc123",
      launchAsset: {
        hash: bundle.name,
        key: "bundlemd5",
        contentType: "application/javascript",
        url: `https://ota.fwaii.com/assets/${bundle.name}`,
      },
      assets: [
        {
          hash: icon.name,
          key: "iconmd5",
          contentType: "image/png",
          fileExtension: ".png",
          url: `https://ota.fwaii.com/assets/${icon.name}`,
        },
      ],
      metadata: {},
      extra: { expoClient: { name: "fwai", extra: { fwai: { cnEdge: null } } } },
    });
  });

  it("writes meta.json with each file's sha256 and size", () => {
    const content = bytes("x".repeat(1000));
    const file = describeFile(content);
    const meta = JSON.parse(
      encodeMeta({
        channel: "preview",
        platform: "ios",
        runtimeVersion: "abc123",
        createdAt: "2026-12-16T10:00:00.000Z",
        files: [file],
      }),
    );
    expect(meta).toEqual({
      channel: "preview",
      platform: "ios",
      runtimeVersion: "abc123",
      createdAt: "2026-12-16T10:00:00.000Z",
      files: [
        {
          name: NodeCrypto.createHash("sha256").update(content).digest("base64url"),
          sha256: NodeCrypto.createHash("sha256").update(content).digest("hex"),
          size: 1000,
        },
      ],
    });
    expect(file.name).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  });

  it("tags a release ota-<channel>-<platform>-<runtime, 12>-<UTC time>", () => {
    expect(
      otaTag({
        channel: "production",
        platform: "android",
        runtimeVersion: "bdd5c5fa6ef6c4c5223b28e19181aa394a16a86f",
        createdAt: "2026-12-16T09:05:03.042Z",
      }),
    ).toBe("ota-production-android-bdd5c5fa6ef6-20261216T090503Z");
  });

  it("--stage dev publishes channel dev as ota-dev-*, built as the dev app", () => {
    expect(["dev", "staging", "prod"].map((stage) => channelForStage(stage as never))).toEqual([
      "dev",
      "preview",
      "production",
    ]);
    expect(
      otaTag({
        channel: channelForStage("dev"),
        platform: "ios",
        runtimeVersion: "bdd5c5fa6ef6c4c5223b28e19181aa394a16a86f",
        createdAt: "2026-12-25T09:05:03.042Z",
      }),
    ).toBe("ota-dev-ios-bdd5c5fa6ef6-20261225T090503Z");
    expect(mobileEnv("dev", {})).toEqual({
      APP_VARIANT: "dev",
      EXPO_NO_GIT_STATUS: "1",
      T3CODE_FWAI_MOBILE_COMMIT: "",
    });
    expect(
      publishTargets("dev", "all", "all").map((each) => `${each.app}/${each.platform}`),
    ).toEqual(["main/ios", "main/android"]);
  });

  it("prunes each dev group to its newest 3, keeping a withdraw's target and every other release", () => {
    let id = 0;
    const release = (
      tag: string,
      record: Partial<ReleaseRecord> & Pick<ReleaseRecord, "channel">,
    ): OtaRelease => {
      id += 1;
      return {
        tag,
        id,
        record: {
          kind: "publish",
          type: "manifest",
          platform: "ios",
          runtimeVersion: "rv",
          createdAt: `2026-12-${String(id).padStart(2, "0")}T00:00:00.000Z`,
          contentId: `c${id}`,
          withdrawn: null,
          commit: null,
          ...record,
        },
      };
    };
    const dev = (n: number, record: Partial<ReleaseRecord> = {}) =>
      release(`ota-dev-ios-rv-${n}`, { channel: "dev", ...record });
    const tags = (releases: ReadonlyArray<OtaRelease>) =>
      releases.map((each) => each.tag).toSorted();

    const published = [1, 2, 3, 4, 5].map((n) => dev(n));
    expect(tags(devReleasesToPrune(published))).toEqual(["ota-dev-ios-rv-1", "ota-dev-ios-rv-2"]);
    expect(devReleasesToPrune(published.slice(0, 3))).toEqual([]);

    // Withdrawn d4 back to c3: d4 and c3 are both out, so a second withdraw goes back to b2.
    id = 0;
    const [a, b, c, d] = [1, 2, 3, 4].map((n) => dev(n));
    const back = dev(5, { kind: "withdraw", contentId: c!.record.contentId, withdrawn: "c4" });
    expect(tags(devReleasesToPrune([a!, b!, c!, d!, back]))).toEqual(["ota-dev-ios-rv-1"]);

    // Every group but dev's, and any tag that is not ota-dev-*, stays whatever its age.
    id = 0;
    const others = [
      release("ota-dev-ios-rv-0", { channel: "preview" }),
      ...[1, 2, 3, 4, 5].map((n) => release(`ota-preview-ios-rv-${n}`, { channel: "preview" })),
      ...[1, 2, 3, 4, 5].map((n) =>
        release(`ota-production-android-rv-${n}`, { channel: "production", platform: "android" }),
      ),
      ...[
        "v1.0.30",
        "v1.0.31-preview.1",
        "ota-preview-ios-x",
        "ota-production-ios-x",
        "ota-devx",
      ].map((tag) => release(tag, { channel: "dev", runtimeVersion: "rv2" })),
      ...[1, 2, 3].map((n) =>
        release(`ota-dev-ios-rv2-${n}`, { channel: "dev", runtimeVersion: "rv2" }),
      ),
    ];
    expect(devReleasesToPrune(others)).toEqual([]);
    expect(tags(devReleasesToPrune([...others, ...published]))).toEqual([
      "ota-dev-ios-rv-1",
      "ota-dev-ios-rv-2",
    ]);
  });

  it("publishes the CN app's iOS group only on prod, under its own identity", () => {
    const targets = (...args: Parameters<typeof publishTargets>) =>
      publishTargets(...args).map((each) => `${each.app}/${each.platform}`);
    expect(targets("prod", "all", "all")).toEqual(["main/ios", "main/android", "cn/ios"]);
    expect(targets("prod", "ios", "cn")).toEqual(["cn/ios"]);
    expect(targets("prod", "all", "main")).toEqual(["main/ios", "main/android"]);
    expect(targets("staging", "all", "all")).toEqual(["main/ios", "main/android"]);
    expect(targets("staging", "ios", "cn")).toEqual([]);
    expect(targets("prod", "android", "cn")).toEqual([]);

    const cn = { T3CODE_FWAI_IOS_BUNDLE_ID: "com.fwaii.code-cn", APP_VARIANT: "development" };
    expect(mobileEnv("prod", cn)).toEqual({
      T3CODE_FWAI_IOS_BUNDLE_ID: "com.fwaii.code-cn",
      APP_VARIANT: "production",
      EXPO_NO_GIT_STATUS: "1",
      T3CODE_FWAI_MOBILE_COMMIT: "",
    });
    expect(mobileEnv("staging", {})).toEqual({
      APP_VARIANT: "preview",
      EXPO_NO_GIT_STATUS: "1",
      T3CODE_FWAI_MOBILE_COMMIT: "",
    });
    expect(parseEnvFile("# c\n\nA=1\nB_2=x.y-z\n")).toEqual({ A: "1", B_2: "x.y-z" });
    expect(parseEnvFile("A=$(touch x)")).toBeUndefined();
    expect(parseEnvFile("export A=1")).toBeUndefined();
  });

  it("does not republish live or withdrawn content, and withdraws past withdrawn content", () => {
    const release = (id: number, record: Partial<ReleaseRecord>): OtaRelease => ({
      tag: `t${id}`,
      id,
      record: {
        kind: "publish",
        type: "manifest",
        channel: "preview",
        platform: "ios",
        runtimeVersion: "rv",
        createdAt: `2026-12-1${id}T00:00:00.000Z`,
        contentId: null,
        withdrawn: null,
        commit: null,
        ...record,
      },
    });
    const a = release(1, { contentId: "A" });
    const b = release(2, { contentId: "B" });
    const backToA = release(3, { kind: "withdraw", contentId: "A", withdrawn: "B" });
    const history = groupHistories([a, backToA, b]).get("preview/ios/rv") ?? [];

    expect(history.map((each) => each.tag)).toEqual(["t3", "t2", "t1"]);
    expect(publishDecision(history, "A")).toBe("live");
    expect(publishDecision(history, "B")).toBe("withdrawn");
    expect(publishDecision(history, "C")).toBe("publish");
    expect(withdrawTarget([b, a])?.tag).toBe("t1");
    // A is live again and B was pulled: nothing earlier is left to go back to.
    expect(withdrawTarget(history)).toBeUndefined();
    const rolledBack = release(4, {
      kind: "rollback",
      type: "directive",
      withdrawn: "A",
    });
    expect(withdrawTarget([rolledBack, ...history])).toBeUndefined();
    expect(publishDecision([rolledBack, ...history], "A")).toBe("withdrawn");
  });

  it("skips a release whose update differs only in the app version", () => {
    const content = (bundleFile: string, assetHash: string, version: string) => ({
      bundleFile,
      assets: [{ hash: assetHash }],
      expoClient: { name: "fwai", version, extra: { fwai: { cnEdge: null } } },
    });
    const history =
      groupHistories([
        {
          tag: "t1",
          id: 1,
          record: {
            kind: "publish",
            type: "manifest",
            channel: "production",
            platform: "ios",
            runtimeVersion: "rv",
            createdAt: "2026-12-19T00:00:00.000Z",
            contentId: contentIdOf(content("index-a.hbc", "icon", "1.0.29")),
            withdrawn: null,
            commit: null,
          },
        },
      ]).get("production/ios/rv") ?? [];

    expect(publishDecision(history, contentIdOf(content("index-a.hbc", "icon", "1.0.30")))).toBe(
      "live",
    );
    expect(publishDecision(history, contentIdOf(content("index-b.hbc", "icon", "1.0.30")))).toBe(
      "publish",
    );
    expect(publishDecision(history, contentIdOf(content("index-a.hbc", "logo", "1.0.30")))).toBe(
      "publish",
    );
  });

  it("starts a fwai Dev build again only after a cancelled or superseded one", () => {
    const run = (runtime: string, status: string, conclusion: string | null) => ({
      display_title: `iOS dev runtime ${runtime}`,
      status,
      conclusion,
      html_url: `https://github.test/${runtime}/${conclusion}`,
    });
    const decide = (runs: ReadonlyArray<ReturnType<typeof run>>, builtRuntime = "rv-1") =>
      devBuildDecision({ platform: "ios", runtime: "rv-2", builtRuntime, runs }).kind;
    expect(decide([], "rv-2")).toBe("current");
    expect(decide([run("rv-2", "completed", "cancelled"), run("rv-3", "in_progress", null)])).toBe(
      "start",
    );
    // rv-2 was built before, but a later build moved fwai Dev to rv-1.
    expect(decide([run("rv-2", "completed", "success")])).toBe("start");
    expect(decide([run("rv-2", "queued", null), run("rv-2", "completed", "failure")])).toBe(
      "running",
    );
    expect(decide([run("rv-2", "completed", "timed_out")])).toBe("failed");

    const ref = (tag: string) => ({ ref: `refs/tags/${tag}`, object: { sha: tag, type: "tag" } });
    const refs = [ref("ios-dev/2612261130"), ref("ios-dev/999"), ref("ios-dev/x"), ref("ios/1")];
    expect(newestDevBuildTag(refs, "ios")?.ref).toBe("refs/tags/ios-dev/2612261130");
    expect(runtimeOfTagMessage("runtime abc123\n\niOS build 1")).toBe("abc123");
    expect(runtimeOfTagMessage("no runtime recorded")).toBeUndefined();
  });

  it("warns under 30 days of signing certificate validity and refuses under 14", () => {
    expect([30, 29, 14, 13].map(leafStatus)).toEqual(["ok", "warn", "warn", "refuse"]);
  });
});

/** Every signed part of a response checked against the certificate it carries. */
const checkResponse = (response: string) => {
  expect(response.endsWith(`--${OTA_BOUNDARY}--\r\n`)).toBe(true);
  const parts = decodeMultipart(response);
  assert(parts, "response is not a multipart body");
  const signed = parts.find((part) => ["manifest", "directive"].includes(partName(part) ?? ""));
  const chain = parts.find((part) => partName(part) === "certificate_chain")?.body;
  assert(signed && chain, "response lacks a signed part or certificate_chain");
  const header = signed.headers["expo-signature"] ?? "";
  expect(header).toMatch(/^sig="[^"]+", keyid="main", alg="rsa-v1_5-sha256"$/);
  const verified = NodeCrypto.verify(
    "sha256",
    Buffer.from(signed.body, "utf8"),
    new NodeCrypto.X509Certificate(chain).publicKey,
    Buffer.from(/sig="([^"]+)"/.exec(header)?.[1] ?? "", "base64"),
  );
  expect(verified).toBe(true);
  return { name: partName(signed), body: JSON.parse(signed.body), chain };
};

/** A stand-in `gh` keeping releases in $FAKE_GH_DIR; only the calls the tool makes. */
const FAKE_GH = String.raw`import * as NodeFS from "node:fs";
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

const devFile = (name, fallback) =>
  NodeFS.existsSync(NodePath.join(root, name))
    ? JSON.parse(NodeFS.readFileSync(NodePath.join(root, name), "utf8"))
    : fallback;
const apiPath = args.find((arg) => arg.startsWith("repos/")) ?? "";

// fwai Dev builds: tags.json maps "ios-dev/<build>" to its runtime; runs.json holds workflow runs.
if (args[0] === "api" && apiPath.includes("/git/matching-refs/tags/")) {
  const prefix = apiPath.slice(apiPath.indexOf("/git/matching-refs/tags/") + 24);
  const refs = Object.keys(devFile("tags.json", {}))
    .filter((tag) => tag.startsWith(prefix))
    .map((tag) => ({ ref: "refs/tags/" + tag, object: { sha: tag.replace("/", "_"), type: "tag" } }));
  process.stdout.write(JSON.stringify([refs]));
} else if (args[0] === "api" && apiPath.includes("/git/tags/")) {
  const tag = apiPath.slice(apiPath.lastIndexOf("/") + 1).replace("_", "/");
  const runtime = devFile("tags.json", {})[tag];
  process.stdout.write(JSON.stringify({ message: "runtime " + runtime + "\n\nbuild " + tag + "\n" }));
} else if (args[0] === "api" && apiPath.includes("/actions/workflows/")) {
  const workflow = apiPath.split("/actions/workflows/")[1].split("/")[0];
  const runs = devFile("runs.json", []).filter((run) => run.workflow === workflow).toReversed();
  process.stdout.write(JSON.stringify({ total_count: runs.length, workflow_runs: runs }));
} else if (args[0] === "workflow" && args[1] === "run") {
  // As GitHub names the run (run-name in the release repository's ios.yml and android.yml).
  const inputs = Object.fromEntries(
    args.flatMap((arg, at) => (args[at - 1] === "-f" ? [arg.split("=")] : [])),
  );
  if (flag("--ref") !== "main") process.exit(2);
  // A token without Actions permission.
  if (NodeFS.existsSync(NodePath.join(root, "dispatch-forbidden"))) process.exit(1);
  const label = args[2] === "ios.yml" ? "iOS " + inputs.app : "Android dev";
  const runs = devFile("runs.json", []);
  runs.push({
    workflow: args[2],
    display_title: label + " runtime " + inputs.runtime,
    status: "waiting",
    conclusion: null,
    html_url: "https://github.test/runs/" + (runs.length + 1),
  });
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "runs.json"), JSON.stringify(runs));
} else if (args[0] === "api") {
  // Pages of 2, not GitHub's 100, so a test's few releases already span several pages.
  const pages = [];
  const releases = allReleases();
  for (let at = 0; at < releases.length; at += 2) pages.push(releases.slice(at, at + 2));
  const first = pages[0] ?? [];
  process.stdout.write(
    JSON.stringify(args.includes("--paginate") && args.includes("--slurp") ? pages : first),
  );
} else if (args[0] === "release" && args[1] === "create") {
  const tag = args[2];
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
    body: flag("--notes"),
    target: flag("--target"),
    latest: args.includes("--latest=false") ? false : undefined,
  });
} else if (args[0] === "release" && args[1] === "edit") {
  const release = readRelease(args[2]);
  writeRelease({
    ...release,
    draft: args.includes("--draft=false") ? false : release.draft,
    latest: args.includes("--latest=false") ? false : release.latest,
  });
} else if (args[0] === "release" && args[1] === "download" && flag("-O") === "-") {
  process.stdout.write(NodeFS.readFileSync(NodePath.join(releaseDir(args[2]), "assets", flag("-p"))));
} else if (args[0] === "release" && args[1] === "delete") {
  if (!args.includes("--yes") || !args.includes("--cleanup-tag")) process.exit(2);
  NodeFS.rmSync(releaseDir(args[2]), { recursive: true });
} else if (args[0] === "release" && args[1] === "download") {
  const dir = flag("-D");
  NodeFS.mkdirSync(dir, { recursive: true });
  const assets = NodePath.join(releaseDir(args[2]), "assets");
  for (const name of NodeFS.readdirSync(assets)) {
    NodeFS.copyFileSync(NodePath.join(assets, name), NodePath.join(dir, name));
  }
} else {
  process.stderr.write("fake gh: unsupported " + args.join(" ") + "\n");
  process.exit(2);
}
`;

/** A stand-in for apps/mobile's expo and expo-updates: runtimes from a JSON file, a one-file export. */
const FAKE_EXPO = String.raw`import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const [runtimes, bin, ...args] = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
if (bin === "expo-updates" && args[0] === "runtimeversion:resolve") {
  const runtimeVersion = JSON.parse(NodeFS.readFileSync(runtimes, "utf8"))[flag("--platform")];
  process.stdout.write(JSON.stringify({ runtimeVersion }));
} else if (bin === "expo" && args[0] === "config") {
  process.stdout.write(JSON.stringify({ name: "fwai", version: "1.0.0" }));
} else if (bin === "expo" && args[0] === "export") {
  const platform = flag("--platform");
  const out = flag("--output-dir");
  const bundle = "_expo/static/js/" + platform + "/index-0123.hbc";
  NodeFS.mkdirSync(NodePath.join(out, NodePath.dirname(bundle)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(out, bundle), "bundle for " + platform);
  NodeFS.writeFileSync(
    NodePath.join(out, "metadata.json"),
    JSON.stringify({ fileMetadata: { [platform]: { bundle, assets: [] } } }),
  );
} else {
  process.stderr.write("fake expo: unsupported " + bin + " " + args.join(" ") + "\n");
  process.exit(2);
}
`;

const TestLayer = Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto);

describe("mobile update signing and releases", () => {
  /** A sandbox for ~/.fwai-signing, the offline key and the root certificate, plus a fake `gh`. */
  const sandbox = Effect.fn("test.sandbox")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-mobile-update-test-" });
    const env = {
      HOME: dir,
      FWAI_SIGNING_DIR: path.join(dir, "signing"),
      FWAI_OTA_ROOT_CERT: path.join(dir, "certs", "root.pem"),
      FWAI_RELEASE_REPO: "test/fwai-releases",
    };
    const offline = path.join(dir, "offline");
    yield* fs.makeDirectory(offline);
    const identity = path.join(offline, "id.txt");
    const real = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* real.string(ChildProcess.make("age-keygen", ["-o", identity]));
    const recipient = (yield* real.string(
      ChildProcess.make("age-keygen", ["-y", identity]),
    )).trim();
    const ghDir = path.join(dir, "gh");
    const ghScript = path.join(dir, "gh.mjs");
    yield* fs.writeFileString(ghScript, FAKE_GH);
    const expoScript = path.join(dir, "expo.mjs");
    yield* fs.writeFileString(expoScript, FAKE_EXPO);
    const runtimes = path.join(dir, "runtimes.json");
    const spawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command)) return real.spawn(command);
      const args = command.args.map(String);
      // An apps/mobile binary run through the stage loader (runMobile).
      const bin = args.findIndex((arg) => arg.startsWith("node_modules/.bin/"));
      if (command.command === "bash" && bin >= 0) {
        return real.spawn(
          ChildProcess.make(
            "node",
            [
              expoScript,
              runtimes,
              args[bin]!.slice("node_modules/.bin/".length),
              ...args.slice(bin + 1),
            ],
            command.options,
          ),
        );
      }
      return real.spawn(
        command.command === "gh"
          ? ChildProcess.make("node", [ghScript, ...args], {
              ...command.options,
              env: { FAKE_GH_DIR: ghDir },
              extendEnv: true,
            })
          : command,
      );
    });
    const provide = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      extraEnv: Record<string, string> = {},
    ) =>
      effect.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...env, ...extraEnv } })),
        ),
      );
    return { dir, env, offline, identity, recipient, ghDir, runtimes, provide };
  });

  /** Every file under a directory that holds a private key belonging to the root certificate. */
  const rootKeyCopies = Effect.fn("test.rootKeyCopies")(function* (dir: string, rootPem: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const found: Array<string> = [];
    for (const name of yield* fs.readDirectory(dir, { recursive: true })) {
      const file = path.join(dir, name);
      if ((yield* fs.stat(file)).type !== "File") continue;
      const text = yield* fs.readFileString(file);
      for (const pem of text.match(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g,
      ) ?? []) {
        if (keyMatchesCertificate(pem, rootPem)) found.push(file);
      }
    }
    return found;
  });

  it.live("init-root keeps the root key only in its age file; issue-leaf chains to the root", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const box = yield* sandbox();
        const repoRoot = path.resolve(import.meta.dirname, "..");

        const insideRepo = yield* box
          .provide(initRoot(path.join(repoRoot, "root-key.age"), Option.some(box.recipient)))
          .pipe(Effect.flip);
        expect(insideRepo.message).toContain("outside the repository");
        expect(yield* fs.exists(path.join(repoRoot, "root-key.age"))).toBe(false);

        const keyFile = path.join(box.offline, "root-key.age");
        yield* box.provide(initRoot(keyFile, Option.some(box.recipient)));
        const rootPem = yield* fs.readFileString(box.env.FWAI_OTA_ROOT_CERT);
        const root = new NodeCrypto.X509Certificate(rootPem);
        expect(root.ca).toBe(true);
        expect(root.subject).toBe(root.issuer);
        expect(root.validToDate.getUTCFullYear() - root.validFromDate.getUTCFullYear()).toBe(20);
        expect(yield* fs.readFileString(keyFile)).toContain("age-encryption.org");
        expect(yield* rootKeyCopies(box.dir, rootPem)).toEqual([]);
        expect(
          yield* box
            .provide(initRoot(path.join(box.offline, "again.age"), Option.none()))
            .pipe(Effect.flip),
        ).toHaveProperty("message", expect.stringContaining("already exists"));

        yield* box.provide(issueLeaf(keyFile, Option.some(box.identity)));
        const leafDir = path.join(box.env.FWAI_SIGNING_DIR, "mobile-updates");
        const certPem = yield* fs.readFileString(path.join(leafDir, "leaf-cert.pem"));
        const leaf = new NodeCrypto.X509Certificate(certPem);
        expect(chainProblem(certPem, rootPem, leaf.validFromDate)).toBeUndefined();
        expect(leaf.ca).toBe(false);
        expect(leaf.keyUsage).toContain(CODE_SIGNING_EKU);
        expect(leaf.verify(root.publicKey)).toBe(true);
        expect((leaf.validToDate.getTime() - leaf.validFromDate.getTime()) / 86_400_000).toBe(180);
        expect((yield* fs.stat(leafDir)).mode & 0o777).toBe(0o700);
        for (const name of ["leaf-key.pem", "leaf-cert.pem"]) {
          expect((yield* fs.stat(path.join(leafDir, name))).mode & 0o777).toBe(0o600);
        }
        expect(yield* rootKeyCopies(box.dir, rootPem)).toEqual([]);
        // The app checks these bits (expo-updates CertificateChain); Node only reports extended usage.
        const text = (key: string) =>
          ChildProcessSpawner.ChildProcessSpawner.pipe(
            Effect.flatMap((spawner) =>
              spawner.string(ChildProcess.make("openssl", ["x509", "-noout", "-text", "-in", key])),
            ),
          );
        expect(yield* text(box.env.FWAI_OTA_ROOT_CERT)).toMatch(
          /Key Usage: critical\s+Certificate Sign/,
        );
        expect(yield* text(path.join(leafDir, "leaf-cert.pem"))).toMatch(
          /Key Usage: critical\s+Digital Signature/,
        );
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it.live("the CN app's updates and store build read one identity; staging refuses it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const box = yield* sandbox();
        const file = path.resolve(import.meta.dirname, "lib/fwai-ios-cn.env");
        const sourced = yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
          Effect.flatMap((spawner) =>
            spawner.string(
              ChildProcess.make("env", [
                "-i",
                "bash",
                "-c",
                'set -a; . "$1"; set +a; env -u PWD -u SHLVL -u _ -u OLDPWD',
                "bash",
                file,
              ]),
            ),
          ),
        );
        const parsed = parseEnvFile(yield* fs.readFileString(file));
        expect(parsed).toHaveProperty("T3CODE_FWAI_IOS_BUNDLE_ID", "com.fwaii.code-cn");
        expect(
          Object.fromEntries(
            sourced
              .trim()
              .split("\n")
              .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
          ),
        ).toEqual(parsed);

        const runCli = Command.runWith(command, { version: "0.0.0" });
        const refused = yield* box
          .provide(runCli(["publish", "--stage", "staging", "--app", "cn"]))
          .pipe(Effect.flip);
        expect(refused).toHaveProperty(
          "message",
          expect.stringContaining("only an iOS prod build"),
        );
        // Without --app a staging publish goes ahead for the main app (here: no root, so a notice).
        yield* box.provide(runCli(["publish", "--stage", "staging"]));
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it.live("publishing warns under 30 days of certificate validity and stops under 14", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const box = yield* sandbox();
        const keyFile = path.join(box.offline, "root-key.age");
        yield* box.provide(initRoot(keyFile, Option.some(box.recipient)));
        const rootKeyPem = yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
          Effect.flatMap((spawner) =>
            spawner.string(ChildProcess.make("age", ["-d", "-i", box.identity, keyFile])),
          ),
        );
        const leafDir = path.join(box.env.FWAI_SIGNING_DIR, "mobile-updates");
        const load = box.provide(Effect.flatMap(Settings, loadSigner));

        yield* writeLeaf(leafDir, yield* signLeaf(box.env.FWAI_OTA_ROOT_CERT, rootKeyPem, 20));
        const signer = yield* load;
        expect(signer.certPem).toBe(yield* fs.readFileString(path.join(leafDir, "leaf-cert.pem")));

        yield* writeLeaf(leafDir, yield* signLeaf(box.env.FWAI_OTA_ROOT_CERT, rootKeyPem, 10));
        expect((yield* Effect.flip(load)).message).toMatch(/expires in 9 day\(s\); run rotate/);
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it.live("publishing refuses a runtime no update was published for, unless it is named new", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const box = yield* sandbox();
        const keyFile = path.join(box.offline, "root-key.age");
        yield* box.provide(initRoot(keyFile, Option.some(box.recipient)));
        yield* box.provide(issueLeaf(keyFile, Option.some(box.identity)));
        const runCli = Command.runWith(command, { version: "0.0.0" });
        const setRuntimes = (runtimes: Record<string, string>) =>
          fs.writeFileString(box.runtimes, JSON.stringify(runtimes));
        const tags = Effect.gen(function* () {
          const dir = path.join(box.ghDir, "releases");
          return (yield* fs.exists(dir)) ? (yield* fs.readDirectory(dir)).toSorted() : [];
        });

        yield* setRuntimes({ ios: "rv-ios", android: "rv-android" });
        const first = yield* box
          .provide(runCli(["publish", "--stage", "staging", "--platform", "ios"]))
          .pipe(Effect.flip);
        expect(first.message).toContain(
          "no update was ever published for preview/ios runtime rv-ios",
        );
        expect(first.message).toContain("--new-runtime");
        expect(yield* tags).toEqual([]);

        yield* box.provide(
          runCli(["publish", "--stage", "staging", "--platform", "ios", "--new-runtime", "rv-ios"]),
        );
        const published = yield* tags;
        expect(published).toEqual([expect.stringMatching(/^ota-preview-ios-rv-ios-/)]);
        // The runtime has an update now, so the next publish needs no flag (and finds nothing new).
        yield* box.provide(runCli(["publish", "--stage", "staging", "--platform", "ios"]));

        // Every group is checked before any is published: here neither goes out.
        yield* setRuntimes({ ios: "rv-ios-2", android: "rv-android" });
        const both = yield* box
          .provide(runCli(["publish", "--stage", "staging", "--new-runtime", "rv-ios"]))
          .pipe(Effect.flip);
        expect(both.message).toContain(
          "preview/ios runtime rv-ios-2, preview/android runtime rv-android",
        );
        expect(yield* tags).toEqual(published);
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it.live(
    "withdraw, rollback and rotate publish signed releases the site takes as newest; dev keeps 3",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const box = yield* sandbox();
          const keyFile = path.join(box.offline, "root-key.age");
          yield* box.provide(initRoot(keyFile, Option.some(box.recipient)));
          yield* box.provide(issueLeaf(keyFile, Option.some(box.identity)));
          const leafDir = path.join(box.env.FWAI_SIGNING_DIR, "mobile-updates");
          const firstSigner: Signer = {
            keyPem: yield* fs.readFileString(path.join(leafDir, "leaf-key.pem")),
            certPem: yield* fs.readFileString(path.join(leafDir, "leaf-cert.pem")),
          };

          let nextId = 0;
          /** Writes a published release straight into the fake gh's store. */
          const seed = Effect.fn("test.seed")(function* (
            group: Pick<ReleaseRecord, "channel" | "platform" | "runtimeVersion">,
            createdAt: string,
            content: string,
          ) {
            const file = describeFile(bytes(content));
            const manifest = buildManifest({
              id: NodeCrypto.randomUUID(),
              createdAt,
              runtimeVersion: group.runtimeVersion,
              launchAsset: manifestAsset(file, "key", undefined),
              assets: [],
              expoClient: {},
              commit: null,
            });
            const record: ReleaseRecord = {
              ...group,
              kind: "publish",
              type: "manifest",
              createdAt,
              contentId: contentIdOf({ bundleFile: content, assets: [], expoClient: {} }),
              withdrawn: null,
              commit: null,
            };
            const tag = otaTag(record);
            const assets = path.join(box.ghDir, "releases", tag, "assets");
            yield* fs.makeDirectory(assets, { recursive: true });
            yield* fs.writeFileString(path.join(assets, file.name), content);
            yield* fs.writeFileString(
              path.join(assets, "manifest"),
              encodeSignedResponse(
                { type: "manifest", json: encodeManifest(manifest) },
                firstSigner,
              ),
            );
            yield* fs.writeFileString(
              path.join(assets, "meta.json"),
              encodeMeta({ ...record, files: [file] }),
            );
            yield* fs.writeFileString(
              path.join(box.ghDir, "releases", tag, "release.json"),
              JSON.stringify({
                id: ++nextId,
                tag_name: tag,
                draft: false,
                body: encodeReleaseNotes(record),
              }),
            );
            return { tag, manifest, file, contentId: record.contentId };
          });

          /** The release the site would serve for a group, as the fake gh holds it. */
          const live = Effect.fn("test.live")(function* (group: string) {
            const releases = [];
            for (const tag of yield* fs.readDirectory(path.join(box.ghDir, "releases"))) {
              const dir = path.join(box.ghDir, "releases", tag);
              const release = JSON.parse(yield* fs.readFileString(path.join(dir, "release.json")));
              const record = decodeReleaseNotes(release.body);
              if (record && !release.draft)
                releases.push({ tag, id: release.id, record, release, dir });
            }
            const newest = groupHistories(releases).get(group)?.[0];
            assert(newest, `nothing live for ${group}`);
            const found = releases.find((each) => each.tag === newest.tag);
            assert(found);
            const assets = path.join(found.dir, "assets");
            return {
              ...found,
              response: yield* fs.readFileString(path.join(assets, "manifest")),
              meta: JSON.parse(yield* fs.readFileString(path.join(assets, "meta.json"))),
              assets: (yield* fs.readDirectory(assets)).toSorted(),
            };
          });

          const ios = { channel: "preview", platform: "ios", runtimeVersion: "rv-ios" } as const;
          const android = {
            channel: "production",
            platform: "android",
            runtimeVersion: "rv-android",
          } as const;
          const a = yield* seed(ios, "2026-12-01T00:00:00.000Z", "bundle A");
          yield* seed(ios, "2026-12-02T00:00:00.000Z", "bundle B");
          const androidLive = yield* seed(android, "2026-12-02T00:00:00.000Z", "bundle Z");
          const devIos = { channel: "dev", platform: "ios", runtimeVersion: "rv-ios" } as const;
          const devSeeds = yield* Effect.forEach([3, 4, 5, 6, 7], (day) =>
            seed(devIos, `2026-12-0${day}T00:00:00.000Z`, `dev bundle ${day}`),
          );
          const [d3, d4] = devSeeds.map((each) => each.tag);
          // Its notes say dev but its meta.json, what the site goes by, does not: never deleted.
          const d4Meta = path.join(box.ghDir, "releases", d4!, "assets", "meta.json");
          yield* fs.writeFileString(
            d4Meta,
            (yield* fs.readFileString(d4Meta)).replace('"channel": "dev"', '"channel": "preview"'),
          );

          yield* box.provide(withdraw("staging", "ios", "rv-ios"));
          const withdrawn = yield* live("preview/ios/rv-ios");
          const back = checkResponse(withdrawn.response);
          expect(back.name).toBe("manifest");
          expect(back.body.launchAsset).toEqual(a.manifest.launchAsset);
          expect(back.body.id).not.toBe(a.manifest.id);
          expect(back.body.createdAt > "2026-12-02T00:00:00.000Z").toBe(true);
          expect(withdrawn.meta.createdAt).toBe(back.body.createdAt);
          expect(withdrawn.meta.files).toEqual([a.file]);
          expect(withdrawn.assets).toEqual([a.file.name, "manifest", "meta.json"].toSorted());
          expect(withdrawn.record).toMatchObject({
            kind: "withdraw",
            contentId: a.contentId,
          });
          expect(withdrawn.release).toMatchObject({ draft: false, latest: false, target: "prod" });
          expect(withdrawn.tag).toMatch(/^ota-preview-ios-rv-ios-\d{8}T\d{6}Z$/);

          yield* box.provide(rollback("staging", "ios", "rv-ios"));
          const rolledBack = yield* live("preview/ios/rv-ios");
          const directive = checkResponse(rolledBack.response);
          expect(directive.name).toBe("directive");
          expect(directive.body).toEqual({
            type: "rollBackToEmbedded",
            parameters: { commitTime: rolledBack.record.createdAt },
          });
          expect(rolledBack.meta.files).toEqual([]);
          expect(rolledBack.record.withdrawn).toBe(a.contentId);

          const releaseTags = Effect.map(
            fs.readDirectory(path.join(box.ghDir, "releases")),
            (each) => each.toSorted(),
          );
          /** The real clock moved on, so each step gets a tag of its own (tags name the second). */
          const later =
            (minutes: number) =>
            <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              Effect.clockWith((real) => {
                const ms = minutes * 60_000;
                const nanos = BigInt(ms) * 1_000_000n;
                const clock: Clock.Clock = {
                  currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe() + ms,
                  currentTimeMillis: Effect.map(real.currentTimeMillis, (now) => now + ms),
                  currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe() + nanos,
                  currentTimeNanos: Effect.map(real.currentTimeNanos, (now) => now + nanos),
                  monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
                  monotonicTimeNanos: real.monotonicTimeNanos,
                  sleep: (duration) => real.sleep(duration),
                };
                return Effect.provideService(effect, Clock.Clock, clock);
              });
          const before = yield* releaseTags;
          yield* box.provide(withdraw("dev", "ios", "rv-ios")).pipe(later(1));
          const devWithdrawn = yield* live("dev/ios/rv-ios");
          expect(devWithdrawn.record).toMatchObject({ kind: "withdraw", channel: "dev" });
          expect(devWithdrawn.tag).toMatch(/^ota-dev-ios-rv-ios-\d{8}T\d{6}Z$/);
          expect(devWithdrawn.meta.files).toEqual([devSeeds[3]!.file]);
          // Kept: the new one, d7 and d6 (newest 3), d5 (what a second withdraw goes back to), d4.
          expect(yield* releaseTags).toEqual(
            [...before.filter((tag) => tag !== d3), devWithdrawn.tag].toSorted(),
          );

          yield* box.provide(rollback("dev", "ios", "rv-ios")).pipe(later(2));
          const devRolledBack = yield* live("dev/ios/rv-ios");
          expect(devRolledBack.record).toMatchObject({ kind: "rollback", type: "directive" });
          // After two cleanups, withdraw still finds an earlier update.
          yield* box.provide(withdraw("dev", "ios", "rv-ios")).pipe(later(3));
          const devBack = yield* live("dev/ios/rv-ios");
          expect(devBack.meta.files).toEqual([devSeeds[2]!.file]);
          const devTags = (yield* releaseTags).filter((tag) => tag.startsWith("ota-dev-"));
          expect(devTags).toEqual(
            [d4!, devWithdrawn.tag, devRolledBack.tag, devBack.tag].toSorted(),
          );
          expect((yield* releaseTags).filter((tag) => !tag.startsWith("ota-dev-"))).toEqual(
            before.filter((tag) => !tag.startsWith("ota-dev-")),
          );

          yield* box.provide(rotate(keyFile, Option.some(box.identity)));
          const newCert = yield* fs.readFileString(path.join(leafDir, "leaf-cert.pem"));
          expect(newCert).not.toBe(firstSigner.certPem);
          const rotatedIos = yield* live("preview/ios/rv-ios");
          const rotatedAndroid = yield* live("production/android/rv-android");
          for (const rotated of [rotatedIos, rotatedAndroid]) {
            expect(rotated.record.kind).toBe("rotate");
            expect(checkResponse(rotated.response).chain).toBe(newCert.trim());
          }
          expect(checkResponse(rotatedIos.response).body).toEqual(directive.body);
          expect(checkResponse(rotatedAndroid.response).body).toEqual(androidLive.manifest);
          expect(rotatedAndroid.meta.files).toEqual([androidLive.file]);
          expect(rotatedAndroid.assets).toContain(androidLive.file.name);
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  /** A sandbox with a root and signing certificate, the publish command and fwai Dev fixtures. */
  const devSandbox = Effect.fn("test.devSandbox")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const box = yield* sandbox();
    const keyFile = path.join(box.offline, "root-key.age");
    yield* box.provide(initRoot(keyFile, Option.some(box.recipient)));
    yield* box.provide(issueLeaf(keyFile, Option.some(box.identity)));
    yield* fs.makeDirectory(box.ghDir, { recursive: true });
    const summary = path.join(box.dir, "step-summary.md");
    const runCli = Command.runWith(command, { version: "0.0.0" });
    const runsFile = path.join(box.ghDir, "runs.json");
    interface FakeRun {
      readonly workflow: string;
      readonly display_title: string;
      readonly status: string;
      readonly conclusion: string | null;
    }
    return {
      publish: (stage: string, commit: string, args: ReadonlyArray<string> = []) =>
        box.provide(runCli(["publish", "--stage", stage, ...args]), {
          FWAI_OTA_COMMIT: commit,
          GITHUB_STEP_SUMMARY: summary,
        }),
      setRuntimes: (runtimes: Record<string, string>) =>
        fs.writeFileString(box.runtimes, JSON.stringify(runtimes)),
      setBuilds: (builds: Record<string, string>) =>
        fs.writeFileString(path.join(box.ghDir, "tags.json"), JSON.stringify(builds)),
      runs: Effect.gen(function* () {
        if (!(yield* fs.exists(runsFile))) return [];
        const runs: Array<FakeRun> = JSON.parse(yield* fs.readFileString(runsFile));
        return runs;
      }),
      setRuns: (runs: ReadonlyArray<FakeRun>) => fs.writeFileString(runsFile, JSON.stringify(runs)),
      summary: fs
        .exists(summary)
        .pipe(
          Effect.flatMap((exists) => (exists ? fs.readFileString(summary) : Effect.succeed(""))),
        ),
      clearSummary: fs.writeFileString(summary, ""),
      forbidDispatch: fs.writeFileString(path.join(box.ghDir, "dispatch-forbidden"), ""),
      tags: Effect.gen(function* () {
        const dir = path.join(box.ghDir, "releases");
        return (yield* fs.exists(dir)) ? (yield* fs.readDirectory(dir)).toSorted() : [];
      }),
      manifestOf: (tag: string) =>
        fs
          .readFileString(path.join(box.ghDir, "releases", tag, "assets", "manifest"))
          .pipe(Effect.map((response) => JSON.parse(signedBodyOf(response)!.json))),
    };
  });

  it.live(
    "dev publishes only to the newest fwai Dev build's runtime; a new runtime starts one build",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dev = yield* devSandbox();
          yield* dev.setRuntimes({ ios: "rv-ios-1", android: "rv-android-1" });
          yield* dev.setBuilds({ "ios-dev/2612260900": "rv-ios-1" });

          // iOS matches its build and publishes; Android has no build, so one is started.
          yield* dev.publish("dev", "c0ffee0001");
          const first = yield* dev.tags;
          expect(first).toEqual([expect.stringMatching(/^ota-dev-ios-rv-ios-1-/)]);
          expect((yield* dev.manifestOf(first[0]!)).extra.fwai).toEqual({ commit: "c0ffee0001" });
          expect((yield* dev.runs).map((run) => [run.workflow, run.display_title])).toEqual([
            ["android.yml", "Android dev runtime rv-android-1"],
          ]);
          expect(yield* dev.summary).toContain(
            "dev/android: runtime rv-android-1 has no fwai Dev build yet, so its update is skipped; started a fwai Dev build",
          );

          // Only the commit differs: nothing to publish, and the waiting build is not started again.
          yield* dev.clearSummary;
          yield* dev.publish("dev", "c0ffee0002");
          expect(yield* dev.tags).toEqual(first);
          expect(yield* dev.runs).toHaveLength(1);
          expect(yield* dev.summary).toContain("already running or waiting for approval");

          // A failed build of that runtime is left for a person to re-run.
          yield* dev.setRuns([
            { ...(yield* dev.runs)[0]!, status: "completed", conclusion: "failure" },
          ]);
          yield* dev.clearSummary;
          yield* dev.publish("dev", "c0ffee0003");
          expect(yield* dev.runs).toHaveLength(1);
          expect(yield* dev.summary).toContain("the fwai Dev build for it failed, re-run it");

          // Native iOS code changed: the update is skipped and one iOS build is started.
          yield* dev.setRuntimes({ ios: "rv-ios-2", android: "rv-android-1" });
          yield* dev.publish("dev", "c0ffee0004");
          expect(yield* dev.tags).toEqual(first);
          expect((yield* dev.runs).map((run) => run.display_title)).toEqual([
            "Android dev runtime rv-android-1",
            "iOS dev runtime rv-ios-2",
          ]);

          // Once that build exists, its runtime takes updates again and nothing more is built.
          yield* dev.setBuilds({
            "ios-dev/2612260900": "rv-ios-1",
            "ios-dev/2612261130": "rv-ios-2",
            "android-dev/29973000": "rv-android-1",
          });
          yield* dev.publish("dev", "c0ffee0005");
          const after = yield* dev.tags;
          expect(after.filter((tag) => !first.includes(tag))).toEqual([
            expect.stringMatching(/^ota-dev-android-rv-android-1-/),
            expect.stringMatching(/^ota-dev-ios-rv-ios-2-/),
          ]);
          expect(yield* dev.runs).toHaveLength(2);
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  it.live("a fwai Dev build that cannot be started still lets the other platform publish", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dev = yield* devSandbox();
        yield* dev.setRuntimes({ ios: "rv-ios-1", android: "rv-android-1" });
        yield* dev.setBuilds({ "ios-dev/2612260900": "rv-ios-1" });
        yield* dev.forbidDispatch;
        yield* dev.publish("dev", "c0ffee0001");
        expect(yield* dev.tags).toEqual([expect.stringMatching(/^ota-dev-ios-rv-ios-1-/)]);
        expect(yield* dev.summary).toContain(
          "could not start a fwai Dev build (gh workflow exited with 1); start it by hand: workflow run android.yml",
        );
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it.live("staging and prod never start a fwai Dev build; prod manifests carry no commit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dev = yield* devSandbox();
        yield* dev.setRuntimes({ ios: "rv-ios", android: "rv-android" });
        yield* dev.setBuilds({});
        const refused = yield* dev.publish("staging", "c0ffee0001").pipe(Effect.flip);
        expect(refused.message).toContain("no update was ever published");
        yield* dev.publish("staging", "c0ffee0001", ["--new-runtime", "rv-ios,rv-android"]);
        yield* dev.publish("prod", "c0ffee0001", [
          "--app",
          "main",
          "--new-runtime",
          "rv-ios,rv-android",
        ]);
        expect(yield* dev.runs).toEqual([]);
        const tags = yield* dev.tags;
        const preview = tags.find((tag) => tag.startsWith("ota-preview-ios-"))!;
        const production = tags.find((tag) => tag.startsWith("ota-production-ios-"))!;
        expect((yield* dev.manifestOf(preview)).extra.fwai).toEqual({ commit: "c0ffee0001" });
        expect((yield* dev.manifestOf(production)).extra).not.toHaveProperty("fwai");
      }),
    ).pipe(Effect.provide(TestLayer)),
  );
});
