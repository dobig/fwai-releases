// oxlint-disable effecttsgo/node-builtin-import -- Checks signatures and certificates with node:crypto, independently of the code under test.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Command } from "effect/cli";

import {
  nativeDependencies,
  nativeInputsHash,
  patchedPackageName,
} from "./lib/fwai-mobile-native-inputs.ts";
import {
  compareVersions,
  encodeMobileSupport,
  groupDecision,
  type LineKey,
  manifestUpdateApp,
  type MobileSupport,
  supportPlan,
  tagBuild,
  updatePromptProblem,
  withUpdateApp,
} from "./lib/fwai-mobile-support.ts";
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
  retarget,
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

  it("plans each line by the newest version of each runtime and refuses a minVersion no build reaches", () => {
    const build = (version: string, runtime: string) => ({ version, runtime, tag: `t/${version}` });
    const builds = [build("1.0.29", "a"), build("1.0.31", "a"), build("1.0.30", "b")];
    expect(supportPlan("1.0.31", builds)).toEqual({
      supported: [{ runtime: "a", version: "1.0.31" }],
      dropped: [{ runtime: "b", version: "1.0.30" }],
    });
    expect(supportPlan("1.0.9", [build("1.0.10", "c")])).toMatchObject({ dropped: [] });
    expect(supportPlan("1.0.32", builds)).toContain("no released build is at or above");
    expect(tagBuild("ios/1", "runtime abc\n\niOS build 1", '{"version":"1.0.35"}')).toEqual({
      version: "1.0.35",
      runtime: "abc",
      tag: "ios/1",
    });
    expect(tagBuild("ios/1", "no runtime recorded", '{"version":"1.0.35"}')).toContain(
      "records no runtime",
    );
    expect(tagBuild("ios/1", "runtime abc", "{}")).toContain("no release version");
  });

  it("asks for an app update only from live JavaScript that shows the prompt", () => {
    const release = (record: Partial<ReleaseRecord>): OtaRelease => ({
      tag: "t1",
      id: 1,
      record: {
        kind: "publish",
        type: "manifest",
        channel: "production",
        platform: "ios",
        runtimeVersion: "rv",
        createdAt: "2026-12-20T00:00:00.000Z",
        contentId: "A",
        withdrawn: null,
        commit: null,
        ...record,
      },
    });
    const updateApp = { minVersion: "1.0.32", url: "https://update.test" };
    expect(updatePromptProblem(undefined)).toContain("never had an update");
    expect(updatePromptProblem(release({}))).toContain("has no update prompt");
    expect(updatePromptProblem(release({ type: "directive", contentId: null }))).toContain(
      "built-in update",
    );
    expect(updatePromptProblem(release({ updatePrompt: true }))).toBeUndefined();

    const asked = [release({ updatePrompt: true, updateApp })];
    expect(groupDecision(asked, "A", updateApp)).toBe("live");
    expect(groupDecision(asked, "A", undefined)).toBe("publish");
    expect(groupDecision([release({})], "A", undefined)).toBe("live");
    expect(groupDecision([release({})], "A", updateApp)).toBe("publish");

    const manifest = JSON.stringify({ launchAsset: {}, extra: { expoClient: {} } });
    const marked = withUpdateApp(manifest, updateApp)!;
    expect(manifestUpdateApp(marked)).toEqual(updateApp);
    expect(JSON.parse(withUpdateApp(marked, undefined)!)).toEqual(JSON.parse(manifest));
    expect(compareVersions("1.0.10", "1.0.9")).toBeGreaterThan(0);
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

// Build tags: tags.json maps "ios-dev/<build>" to its runtime, or a release build's tag to
// {runtime, version}; runs.json holds workflow runs.
const tagEntry = (tag) => {
  const entry = devFile("tags.json", {})[tag];
  return typeof entry === "object" && entry !== null ? entry : { runtime: entry };
};
if (args[0] === "api" && apiPath.includes("/contents/apps/desktop/package.json?ref=commit-")) {
  const tag = apiPath.slice(apiPath.indexOf("?ref=commit-") + 12).replace("_", "/");
  const { version } = tagEntry(tag);
  const content = Buffer.from(JSON.stringify({ version })).toString("base64");
  process.stdout.write(JSON.stringify({ content, encoding: "base64" }));
} else if (args[0] === "api" && apiPath.includes("/git/matching-refs/tags/")) {
  const prefix = apiPath.slice(apiPath.indexOf("/git/matching-refs/tags/") + 24);
  const refs = Object.keys(devFile("tags.json", {}))
    .filter((tag) => tag.startsWith(prefix))
    .map((tag) => ({ ref: "refs/tags/" + tag, object: { sha: tag.replace("/", "_"), type: "tag" } }));
  process.stdout.write(JSON.stringify([refs]));
} else if (args[0] === "api" && apiPath.includes("/git/tags/")) {
  const tag = apiPath.slice(apiPath.lastIndexOf("/") + 1).replace("_", "/");
  const { runtime } = tagEntry(tag);
  const message =
    (runtime === undefined ? "no runtime recorded" : "runtime " + runtime) + "\n\nbuild " + tag + "\n";
  const object = { sha: "commit-" + tag.replace("/", "_"), type: "commit" };
  process.stdout.write(JSON.stringify({ message, object }));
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
  // fail-create: release tags containing any of its lines fail, as an upload can.
  const failing = NodeFS.existsSync(NodePath.join(root, "fail-create"))
    ? NodeFS.readFileSync(NodePath.join(root, "fail-create"), "utf8").split("\n").filter(Boolean)
    : [];
  if (failing.some((part) => tag.includes(part))) process.exit(1);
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
// The CN app's identity comes from scripts/lib/fwai-ios-cn.env; runtimes.json may key it "ios:cn".
const bundleId = process.env.T3CODE_FWAI_IOS_BUNDLE_ID || "com.fwaii.code";
const cn = bundleId.endsWith("-cn");
if (bin === "expo-updates" && args[0] === "runtimeversion:resolve") {
  const all = JSON.parse(NodeFS.readFileSync(runtimes, "utf8"));
  const platform = flag("--platform");
  const runtimeVersion = (cn ? all[platform + ":cn"] : undefined) ?? all[platform];
  process.stdout.write(JSON.stringify({ runtimeVersion }));
} else if (bin === "expo" && args[0] === "config") {
  const config = { name: "fwai", version: "1.0.0", ios: { bundleIdentifier: bundleId } };
  process.stdout.write(JSON.stringify(config));
} else if (bin === "expo" && args[0] === "export") {
  const platform = flag("--platform");
  const out = flag("--output-dir");
  NodeFS.appendFileSync(runtimes + ".exports", platform + " " + bundleId + "\n");
  // expo names the bundle by its hash; runtimes.json.code stands for changed JavaScript.
  const code = NodeFS.existsSync(runtimes + ".code") ? NodeFS.readFileSync(runtimes + ".code", "utf8") : "";
  const bundle = "_expo/static/js/" + platform + "/index-0123" + code.trim() + ".hbc";
  NodeFS.mkdirSync(NodePath.join(out, NodePath.dirname(bundle)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(out, bundle), "bundle for " + platform + " " + bundleId + code);
  NodeFS.writeFileSync(
    NodePath.join(out, "metadata.json"),
    JSON.stringify({ fileMetadata: { [platform]: { bundle, assets: [] } } }),
  );
} else {
  process.stderr.write("fake expo: unsupported " + bin + " " + args.join(" ") + "\n");
  process.exit(2);
}
`;

// Every prod publish hashes this checkout's native inputs (nativeInputsHash): a walk through about a
// thousand installed packages, one file call at a time, that takes seconds and several times that
// on a busy machine. They do not change while the tests run, so each lookup under them is made
// once per file and answered from memory after.
const installedPackages = ["node_modules", "apps/mobile/node_modules"].map(
  (dir) => `${NodePath.resolve(import.meta.dirname, "..", dir)}${NodePath.sep}`,
);
const onceForInstalled = <A>() => {
  const answers = new Map<string, { readonly value: A }>();
  return <E>(read: (path: string) => Effect.Effect<A, E>) =>
    (path: string): Effect.Effect<A, E> => {
      if (!installedPackages.some((dir) => path.startsWith(dir))) return read(path);
      const known = answers.get(path);
      if (known) return Effect.succeed(known.value);
      return Effect.tap(read(path), (value) => Effect.sync(() => answers.set(path, { value })));
    };
};
const existsOnce = onceForInstalled<boolean>();
const realPathOnce = onceForInstalled<string>();
const textOnce = onceForInstalled<string>();
const directoryOnce = onceForInstalled<Array<string>>();
const InstalledPackagesOnce = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs) =>
    FileSystem.FileSystem.of({
      ...fs,
      exists: existsOnce(fs.exists),
      realPath: realPathOnce(fs.realPath),
      readFileString: (path, encoding) =>
        encoding === undefined
          ? textOnce((each) => fs.readFileString(each))(path)
          : fs.readFileString(path, encoding),
      readDirectory: (path, options) =>
        options === undefined
          ? directoryOnce((each) => fs.readDirectory(each))(path)
          : fs.readDirectory(path, options),
    }),
  ),
).pipe(Layer.provide(NodeServices.layer));

// Its FileSystem comes last, so it is the one the tests and the tool use.
const TestLayer = Layer.mergeAll(
  NodeServices.layer,
  SecureRandom.layerWebCrypto,
  InstalledPackagesOnce,
);

/** A line of the support file with builds tagged <prefix>/<n>. */
const supportLine = (
  minVersion: string,
  tagPrefix: "ios" | "ios-cn" | "android",
  builds: ReadonlyArray<readonly [version: string, runtime: string]>,
) => ({
  minVersion,
  updateUrl: `https://update.test/${tagPrefix}`,
  tagPrefix,
  builds: builds.map(([version, runtime], at) => ({ version, runtime, tag: `${tagPrefix}/${at}` })),
});

let repoNativeInputsHash: string | undefined;
/** This checkout's native inputs, as the support file must record them for a prod publish. */
const repoNativeInputs = Effect.gen(function* () {
  repoNativeInputsHash ??= yield* nativeInputsHash(
    (yield* Path.Path).resolve(import.meta.dirname, ".."),
  );
  return repoNativeInputsHash;
});

/** Writes a published release straight into the fake gh's store. */
const seedRelease = Effect.fn("test.seedRelease")(function* (
  ghDir: string,
  signer: Signer,
  group: Pick<ReleaseRecord, "channel" | "platform" | "runtimeVersion">,
  createdAt: string,
  content: string,
  expoClient: unknown = {},
  extra: Partial<ReleaseRecord> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = describeFile(bytes(content));
  const manifest = buildManifest({
    id: NodeCrypto.randomUUID(),
    createdAt,
    runtimeVersion: group.runtimeVersion,
    launchAsset: manifestAsset(file, "key", undefined),
    assets: [],
    expoClient,
    commit: null,
  });
  const record: ReleaseRecord = {
    ...group,
    kind: "publish",
    type: "manifest",
    createdAt,
    contentId: contentIdOf({ bundleFile: content, assets: [], expoClient }),
    withdrawn: null,
    commit: null,
    ...extra,
  };
  const tag = otaTag(record);
  const releases = path.join(ghDir, "releases");
  const ids = [];
  if (yield* fs.exists(releases)) {
    for (const name of yield* fs.readDirectory(releases)) {
      ids.push(JSON.parse(yield* fs.readFileString(path.join(releases, name, "release.json"))).id);
    }
  }
  const assets = path.join(releases, tag, "assets");
  yield* fs.makeDirectory(assets, { recursive: true });
  yield* fs.writeFileString(path.join(assets, file.name), content);
  yield* fs.writeFileString(
    path.join(assets, "manifest"),
    encodeSignedResponse({ type: "manifest", json: encodeManifest(manifest) }, signer),
  );
  yield* fs.writeFileString(
    path.join(assets, "meta.json"),
    encodeMeta({ ...record, files: [file] }),
  );
  yield* fs.writeFileString(
    path.join(releases, tag, "release.json"),
    JSON.stringify({
      id: Math.max(0, ...ids) + 1,
      tag_name: tag,
      draft: false,
      body: encodeReleaseNotes(record),
    }),
  );
  return { tag, manifest, file, contentId: record.contentId };
});

/** The release the site would serve for a group, as the fake gh holds it. */
const liveRelease = Effect.fn("test.liveRelease")(function* (ghDir: string, group: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const releases = [];
  for (const tag of yield* fs.readDirectory(path.join(ghDir, "releases"))) {
    const dir = path.join(ghDir, "releases", tag);
    const release = JSON.parse(yield* fs.readFileString(path.join(dir, "release.json")));
    const record = decodeReleaseNotes(release.body);
    if (record && !release.draft) releases.push({ tag, id: release.id, record, release, dir });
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

describe("mobile update signing and releases", () => {
  // Each tool call of the current test and how long it took, printed when the test fails or times out.
  const steps: Array<string> = [];
  beforeEach(({ onTestFailed }) => {
    steps.length = 0;
    onTestFailed(() => {
      process.stderr.write(`tool calls, in order:\n${steps.join("\n")}\n`);
    });
  });
  const step =
    (label: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const at = steps.push(`unfinished: ${label}`) - 1;
        const started = yield* Clock.currentTimeMillis;
        return yield* Effect.onExit(effect, (exit) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            const seconds = ((now - started) / 1000).toFixed(1);
            steps[at] =
              `${seconds}s ${label} -> ${Exit.isSuccess(exit) ? "ok" : Exit.hasInterrupts(exit) ? "stopped" : "failed"}`;
          }),
        );
      });

  // Seconds on a busy machine, and it fills the installed packages' cache: once here, not in the
  // first test that publishes to prod.
  beforeAll(() => repoNativeInputs.pipe(Effect.asVoid, Effect.provide(TestLayer)));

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
      FWAI_MOBILE_SUPPORT: path.join(dir, "support.json"),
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

          const seed = (
            group: Pick<ReleaseRecord, "channel" | "platform" | "runtimeVersion">,
            createdAt: string,
            content: string,
            expoClient: unknown = {},
          ) => seedRelease(box.ghDir, firstSigner, group, createdAt, content, expoClient);
          const live = (group: string) => liveRelease(box.ghDir, group);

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

          yield* box.provide(withdraw("staging", "ios", { runtime: "rv-ios" }));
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

          yield* box.provide(rollback("staging", "ios", { runtime: "rv-ios" }));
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
          const before = yield* releaseTags;
          yield* box.provide(withdraw("dev", "ios", { runtime: "rv-ios" })).pipe(later(1));
          const devWithdrawn = yield* live("dev/ios/rv-ios");
          expect(devWithdrawn.record).toMatchObject({ kind: "withdraw", channel: "dev" });
          expect(devWithdrawn.tag).toMatch(/^ota-dev-ios-rv-ios-\d{8}T\d{6}Z$/);
          expect(devWithdrawn.meta.files).toEqual([devSeeds[3]!.file]);
          // Kept: the new one, d7 and d6 (newest 3), d5 (what a second withdraw goes back to), d4.
          expect(yield* releaseTags).toEqual(
            [...before.filter((tag) => tag !== d3), devWithdrawn.tag].toSorted(),
          );

          yield* box.provide(rollback("dev", "ios", { runtime: "rv-ios" })).pipe(later(2));
          const devRolledBack = yield* live("dev/ios/rv-ios");
          expect(devRolledBack.record).toMatchObject({ kind: "rollback", type: "directive" });
          // After two cleanups, withdraw still finds an earlier update.
          yield* box.provide(withdraw("dev", "ios", { runtime: "rv-ios" })).pipe(later(3));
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

          const prodIos = { channel: "production", platform: "ios" } as const;
          const seedApp = (runtimeVersion: string, day: string, content: string, id: string) =>
            seed({ ...prodIos, runtimeVersion }, `2026-12-${day}T00:00:00.000Z`, content, {
              ios: { bundleIdentifier: id },
            });
          yield* seedApp("rv-old", "05", "main old", "com.main");
          yield* seedApp("rv-cn", "05", "cn old", "com.cn");
          const current = yield* seedApp("rv-new", "06", "main new", "com.main");
          yield* box.provide(retarget("prod", "ios", "rv-new", "rv-old"));
          const moved = yield* live("production/ios/rv-old");
          const movedBody = checkResponse(moved.response).body;
          expect(movedBody).toEqual({
            ...current.manifest,
            id: movedBody.id,
            createdAt: moved.meta.createdAt,
            runtimeVersion: "rv-old",
          });
          expect(movedBody.id).not.toBe(current.manifest.id);
          expect(moved.meta).toMatchObject({ runtimeVersion: "rv-old", files: [current.file] });
          expect(moved.record.contentId).toBe(current.contentId);

          const settled = yield* releaseTags;
          yield* box.provide(retarget("prod", "ios", "rv-new", "rv-old"));
          const refusal = (to: string) =>
            box.provide(retarget("prod", "ios", "rv-new", to)).pipe(Effect.flip);
          expect((yield* refusal("rv-cn")).message).toContain("not the same app");
          expect((yield* refusal("rv-none")).message).toContain("no update was ever published");
          expect(yield* releaseTags).toEqual(settled);
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  /** A sandbox with a root and signing certificate, the publish command and fwai Dev fixtures. */
  const devSandbox = Effect.fn("test.devSandbox")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const box = yield* sandbox();
    const keyFile = path.join(box.offline, "root-key.age");
    yield* box.provide(initRoot(keyFile, Option.some(box.recipient))).pipe(step("init-root"));
    yield* box.provide(issueLeaf(keyFile, Option.some(box.identity))).pipe(step("issue-leaf"));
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
        box
          .provide(runCli(["publish", "--stage", stage, ...args]), {
            FWAI_OTA_COMMIT: commit,
            GITHUB_STEP_SUMMARY: summary,
          })
          .pipe(step(["publish --stage", stage, ...args].join(" "))),
      setRuntimes: (runtimes: Record<string, string>) =>
        fs.writeFileString(box.runtimes, JSON.stringify(runtimes)),
      setBuilds: (
        builds: Record<string, string | { readonly runtime?: string; readonly version: string }>,
      ) => fs.writeFileString(path.join(box.ghDir, "tags.json"), JSON.stringify(builds)),
      /** The support file; its native inputs record is this checkout's unless one is given. */
      setSupport: Effect.fn("test.setSupport")(function* (
        lines: Record<LineKey, ReturnType<typeof supportLine>>,
        sha256?: string,
      ) {
        const support: MobileSupport = {
          lines,
          nativeInputs: {
            sha256: sha256 ?? (yield* repoNativeInputs),
            minVersions: {
              "main/ios": lines["main/ios"].minVersion,
              "cn/ios": lines["cn/ios"].minVersion,
              "main/android": lines["main/android"].minVersion,
            },
          },
        };
        yield* fs.writeFileString(box.env.FWAI_MOBILE_SUPPORT, encodeMobileSupport(support));
      }),
      /** What the next export bundles besides its platform and app. */
      setCode: (code: string) => fs.writeFileString(`${box.runtimes}.code`, code),
      exports: fs.exists(`${box.runtimes}.exports`).pipe(
        Effect.flatMap((exists) =>
          exists ? fs.readFileString(`${box.runtimes}.exports`) : Effect.succeed(""),
        ),
        Effect.map((text) => text.trim().split("\n").filter(Boolean)),
      ),
      failCreate: (parts: ReadonlyArray<string>) =>
        fs.writeFileString(path.join(box.ghDir, "fail-create"), parts.join("\n")),
      seed: (
        group: Pick<ReleaseRecord, "channel" | "platform" | "runtimeVersion">,
        createdAt: string,
        content: string,
        record: Partial<ReleaseRecord> = {},
      ) =>
        Effect.gen(function* () {
          const leafDir = path.join(box.env.FWAI_SIGNING_DIR, "mobile-updates");
          const signer: Signer = {
            keyPem: yield* fs.readFileString(path.join(leafDir, "leaf-key.pem")),
            certPem: yield* fs.readFileString(path.join(leafDir, "leaf-cert.pem")),
          };
          return yield* seedRelease(box.ghDir, signer, group, createdAt, content, {}, record);
        }),
      live: (group: string) => liveRelease(box.ghDir, group),
      box,
      runCli,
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
      recordOf: (tag: string) =>
        fs
          .readFileString(path.join(box.ghDir, "releases", tag, "release.json"))
          .pipe(Effect.map((json) => decodeReleaseNotes(JSON.parse(json).body))),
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
          expect(yield* dev.summary).toContain("already running or waiting");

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
        yield* dev.setSupport({
          "main/ios": supportLine("1.0.0", "ios", [["1.0.0", "rv-ios"]]),
          "cn/ios": supportLine("1.0.0", "ios-cn", [["1.0.0", "rv-cn"]]),
          "main/android": supportLine("1.0.0", "android", [["1.0.0", "rv-android"]]),
        });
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
  const prodLines = {
    "main/ios": supportLine("1.0.29", "ios", [
      ["1.0.29", "rv-m29"],
      ["1.0.31", "rv-m31"],
    ]),
    "cn/ios": supportLine("1.0.29", "ios-cn", [
      ["1.0.29", "rv-c29"],
      ["1.0.31", "rv-c29"],
    ]),
    "main/android": supportLine("1.0.32", "android", [["1.0.32", "rv-a32"]]),
  };
  const prodBuilds = {
    "ios/9": { runtime: "rv-m35", version: "1.0.35" },
    "ios-cn/9": { runtime: "rv-c35", version: "1.0.35" },
    "ios-dev/1": "rv-dev",
  };
  /** A prod sandbox whose checkout builds main iOS rv-m35, CN rv-c-next (no build yet), Android rv-a32. */
  const prodSandbox = Effect.fn("test.prodSandbox")(function* (
    builds: Record<
      string,
      string | { readonly runtime?: string; readonly version: string }
    > = prodBuilds,
  ) {
    const prod = yield* devSandbox();
    yield* prod.setRuntimes({ ios: "rv-m35", "ios:cn": "rv-c-next", android: "rv-a32" });
    yield* prod.setBuilds(builds);
    yield* prod.setSupport(prodLines);
    return prod;
  });
  const groupsOf = (tags: ReadonlyArray<string>) =>
    tags.map((tag) => tag.replace(/-\d{8}T\d{6}Z$/, "")).toSorted();

  it.live(
    "a prod publish stops before anything goes out on a build tag without a runtime or unvouched native inputs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // A tag that names no runtime stops the publish before anything goes out.
          const prod = yield* prodSandbox({ "ios/9": { version: "1.0.35" } });
          const unreadable = yield* prod.publish("prod", "c0ffee0001").pipe(Effect.flip);
          expect(unreadable.message).toContain("ios/9 records no runtime");
          // A native change nobody vouched for stops it too.
          yield* prod.setBuilds(prodBuilds);
          yield* prod.setSupport(prodLines, "0".repeat(64));
          const unvouched = yield* prod.publish("prod", "c0ffee0001").pipe(Effect.flip);
          expect(unvouched.message).toContain("native-inputs --record");
          expect(yield* prod.tags).toEqual([]);
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  it.live(
    "one prod publish reaches every build at or above minVersion, exporting once per app; a rerun fills only what failed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const prod = yield* prodSandbox();
          yield* prod.failCreate(["rv-c35"]);
          const partial = yield* prod.publish("prod", "c0ffee0001").pipe(Effect.flip);
          expect(partial.message).toContain("not done for 1 group(s)");
          expect(partial.message).toContain("production/ios (cn) runtime rv-c35");
          expect(partial.message).toContain("publishes only what is missing");
          const first = yield* prod.tags;
          expect(groupsOf(first)).toEqual([
            "ota-production-android-rv-a32",
            "ota-production-ios-rv-c29",
            "ota-production-ios-rv-m29",
            "ota-production-ios-rv-m31",
            "ota-production-ios-rv-m35",
          ]);
          // The CN app's new runtime has no build yet: it is named, not published, not fatal.
          expect(yield* prod.summary).toContain(
            "production/ios (cn) runtime rv-c-next: no released build runs it yet",
          );
          expect(yield* prod.exports).toEqual([
            "ios com.fwaii.code",
            "android com.fwaii.code",
            "ios com.fwaii.code-cn",
          ]);
          for (const tag of first) {
            const manifest = yield* prod.manifestOf(tag);
            const cn = tag.includes("-rv-c");
            expect(manifest.runtimeVersion).toBe(tag.split("-")[3] + "-" + tag.split("-")[4]);
            expect(manifest.extra.expoClient.ios.bundleIdentifier).toBe(
              cn ? "com.fwaii.code-cn" : "com.fwaii.code",
            );
            expect(manifest.extra).not.toHaveProperty("fwai");
            expect(yield* prod.recordOf(tag)).toMatchObject({
              kind: "publish",
              updatePrompt: true,
            });
          }
          const contentOf = Effect.fn("test.contentOf")(function* (tag: string) {
            return (yield* prod.recordOf(tag))?.contentId;
          });
          const mainContent = yield* contentOf(first.find((tag) => tag.includes("rv-m29"))!);
          expect(yield* contentOf(first.find((tag) => tag.includes("rv-m35"))!)).toBe(mainContent);
          expect(yield* contentOf(first.find((tag) => tag.includes("rv-c29"))!)).not.toBe(
            mainContent,
          );

          // The rerun publishes only the group that failed.
          yield* prod.failCreate([]);
          yield* prod.publish("prod", "c0ffee0001").pipe(later(1));
          const second = yield* prod.tags;
          expect(groupsOf(second.filter((tag) => !first.includes(tag)))).toEqual([
            "ota-production-ios-rv-c35",
          ]);
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  it.live(
    "new code reaches every prod group; each app's groups are withdrawn or rolled back together, and nothing is deleted",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const prod = yield* prodSandbox();
          yield* prod.publish("prod", "c0ffee0001");
          const first = yield* prod.tags;
          expect(groupsOf(first)).toEqual([
            "ota-production-android-rv-a32",
            "ota-production-ios-rv-c29",
            "ota-production-ios-rv-c35",
            "ota-production-ios-rv-m29",
            "ota-production-ios-rv-m31",
            "ota-production-ios-rv-m35",
          ]);
          const mainContent = (yield* prod.recordOf(first.find((tag) => tag.includes("rv-m29"))!))
            ?.contentId;
          assert(mainContent, "the first publish recorded no content id");

          // New code reaches every group; then each app's groups are withdrawn or rolled back together.
          yield* prod.setCode("v2");
          yield* prod.publish("prod", "c0ffee0002").pipe(later(2));
          const third = yield* prod.tags;
          expect(groupsOf(third.filter((tag) => !first.includes(tag)))).toHaveLength(6);
          yield* prod.box
            .provide(withdraw("prod", "ios", { app: "main" }))
            .pipe(step("withdraw prod ios --app main"), later(3));
          for (const runtime of ["rv-m29", "rv-m31", "rv-m35"]) {
            const live = yield* prod.live(`production/ios/${runtime}`);
            expect(live.record).toMatchObject({ kind: "withdraw", contentId: mainContent });
          }
          expect((yield* prod.live("production/ios/rv-c29")).record.kind).toBe("publish");
          yield* prod.box
            .provide(rollback("prod", "ios", { app: "cn" }))
            .pipe(step("rollback prod ios --app cn"), later(4));
          for (const runtime of ["rv-c29", "rv-c35"]) {
            expect((yield* prod.live(`production/ios/${runtime}`)).record.kind).toBe("rollback");
          }
          expect((yield* prod.live("production/ios/rv-m35")).record.kind).toBe("withdraw");
          const refused = yield* prod.box
            .provide(withdraw("staging", "ios", { app: "main" }))
            .pipe(Effect.flip);
          expect(refused.message).toContain("pass --runtime");
          // Nothing on prod is ever deleted.
          const now = yield* prod.tags;
          expect(third.filter((tag) => !now.includes(tag))).toEqual([]);
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  it.live(
    "raising minVersion asks older builds to update with their live content; lowering it clears that",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const prod = yield* devSandbox();
          const lines = (min: string) => ({
            "main/ios": supportLine(min, "ios", [
              ["1.0.29", "rv-m29"],
              ["1.0.31", "rv-m31"],
            ]),
            "cn/ios": supportLine("1.0.29", "ios-cn", [["1.0.29", "rv-c29"]]),
            "main/android": supportLine("1.0.32", "android", [["1.0.32", "rv-a32"]]),
          });
          yield* prod.setBuilds({});
          yield* prod.setRuntimes({ ios: "rv-m31", "ios:cn": "rv-c29", android: "rv-a32" });
          yield* prod.setSupport(lines("1.0.31"));
          const old = { channel: "production", platform: "ios", runtimeVersion: "rv-m29" } as const;
          // Published before the prompt existed: those apps could not show it.
          yield* prod.seed(old, "2026-12-20T00:00:00.000Z", "old JS");
          // That line publishes nothing; the other apps' lines still do. Its unreleased runtime is
          // not also warned about as if the released builds got the update.
          yield* prod.setRuntimes({ ios: "rv-m-next", "ios:cn": "rv-c29", android: "rv-a32" });
          const refused = yield* prod.publish("prod", "c0ffee0001").pipe(Effect.flip);
          expect(yield* prod.summary).not.toContain("rv-m-next");
          yield* prod.setRuntimes({ ios: "rv-m31", "ios:cn": "rv-c29", android: "rv-a32" });
          expect(refused.message).toContain(
            "production/ios (nothing published): runtime rv-m29 (1.0.29) is below minVersion 1.0.31",
          );
          expect(refused.message).toContain("has no update prompt");
          const seeded = yield* prod.tags;
          expect(seeded.filter((tag) => tag.startsWith("ota-production-ios-rv-m"))).toHaveLength(1);
          expect(seeded).toEqual(
            expect.arrayContaining([
              expect.stringMatching(/^ota-production-ios-rv-c29-/),
              expect.stringMatching(/^ota-production-android-rv-a32-/),
            ]),
          );

          const prompt = yield* prod.seed(old, "2026-12-21T00:00:00.000Z", "prompt JS", {
            updatePrompt: true,
          });
          yield* prod.publish("prod", "c0ffee0001");
          const asked = yield* prod.live("production/ios/rv-m29");
          const askedBody = JSON.parse(signedBodyOf(asked.response)!.json);
          expect(asked.record).toMatchObject({
            contentId: prompt.contentId,
            updateApp: { minVersion: "1.0.31", url: "https://update.test/ios" },
          });
          expect(askedBody.launchAsset).toEqual(prompt.manifest.launchAsset);
          expect(askedBody.id).not.toBe(prompt.manifest.id);
          expect(askedBody.extra.fwai.updateApp).toEqual({
            minVersion: "1.0.31",
            url: "https://update.test/ios",
          });
          expect(asked.meta.files).toEqual([prompt.file]);
          const current = yield* prod.live("production/ios/rv-m31");
          expect(current.record.updateApp).toBeUndefined();

          // Nothing changed: nothing more goes out.
          const settled = yield* prod.tags;
          yield* prod.publish("prod", "c0ffee0001").pipe(later(1));
          expect(yield* prod.tags).toEqual(settled);

          // Back to 1.0.29: the next publish sends it the current content, without the request.
          yield* prod.setSupport(lines("1.0.29"));
          yield* prod.publish("prod", "c0ffee0001").pipe(later(2));
          const cleared = yield* prod.live("production/ios/rv-m29");
          expect(cleared.record.updateApp).toBeUndefined();
          expect(cleared.record.contentId).toBe(current.record.contentId);
          expect(JSON.parse(signedBodyOf(cleared.response)!.json).extra).not.toHaveProperty("fwai");

          // Raised again after rv-m29 was rolled back: it is skipped with a warning, and the
          // supported builds still get new content.
          yield* prod.box.provide(rollback("prod", "ios", { runtime: "rv-m29" })).pipe(later(3));
          yield* prod.setSupport(lines("1.0.31"));
          yield* prod.setCode("v2");
          yield* prod.clearSummary;
          yield* prod.publish("prod", "c0ffee0002").pipe(later(4));
          expect((yield* prod.live("production/ios/rv-m29")).record.kind).toBe("rollback");
          expect((yield* prod.live("production/ios/rv-m31")).record.contentId).not.toBe(
            current.record.contentId,
          );
          expect(yield* prod.summary).toContain(
            "production/ios runtime rv-m29 (1.0.29) is below minVersion 1.0.31, but ota-production-ios-rv-m29",
          );
        }),
      ).pipe(Effect.provide(TestLayer)),
  );

  it.live("native-inputs fails when native inputs changed since they were recorded", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const prod = yield* devSandbox();
        const lines = {
          "main/ios": supportLine("1.0.29", "ios", [["1.0.29", "rv-m29"]]),
          "cn/ios": supportLine("1.0.29", "ios-cn", [["1.0.29", "rv-c29"]]),
          "main/android": supportLine("1.0.32", "android", [["1.0.32", "rv-a32"]]),
        };
        yield* prod.setSupport(lines);
        yield* prod.box.provide(prod.runCli(["native-inputs"]));
        yield* prod.setSupport(lines, "0".repeat(64));
        const failed = yield* prod.box.provide(prod.runCli(["native-inputs"])).pipe(Effect.flip);
        expect(failed.message).toContain("raise minVersion");
        yield* prod.box.provide(prod.runCli(["native-inputs", "--record"]));
        yield* prod.box.provide(prod.runCli(["native-inputs"]));
        // A raised minVersion needs recording too.
        const fs = yield* FileSystem.FileSystem;
        const recorded = yield* fs.readFileString(prod.box.env.FWAI_MOBILE_SUPPORT);
        yield* fs.writeFileString(
          prod.box.env.FWAI_MOBILE_SUPPORT,
          recorded.replace('"minVersion": "1.0.32"', '"minVersion": "1.0.35"'),
        );
        yield* prod.box.provide(prod.runCli(["native-inputs"])).pipe(Effect.flip);
      }),
    ).pipe(Effect.provide(TestLayer)),
  );

  it("names the package a patch file patches, with or without a version", () => {
    expect(patchedPackageName("patches/expo-audio@58.0.12.patch")).toBe("expo-audio");
    expect(patchedPackageName("patches/expo-audio.patch")).toBe("expo-audio");
    expect(patchedPackageName("patches/@expo__ui@58.0.29.patch")).toBe("@expo/ui");
    expect(patchedPackageName("patches/@expo__ui.patch")).toBe("@expo/ui");
    expect(patchedPackageName("patches/@react-native-menu__menu@2.0.0.patch")).toBe(
      "@react-native-menu/menu",
    );
    expect(patchedPackageName("patches/@react-navigation%2Fnative-stack@7.21.0.patch")).toBe(
      "@react-navigation/native-stack",
    );
    expect(patchedPackageName("patches/@react-navigation%2Fnative-stack.patch")).toBe(
      "@react-navigation/native-stack",
    );
    expect(patchedPackageName("patches/@pierre__diffs@1.7.0-beta.4.patch")).toBe("@pierre/diffs");
  });

  it.live("the native inputs hash follows native files and packages, not JavaScript", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-native-inputs-" });
        const write = Effect.fn("test.write")(function* (file: string, text: string) {
          yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
          yield* fs.writeFileString(path.join(root, file), text);
        });
        const pkg = (name: string, version: string, dependencies: Record<string, string> = {}) =>
          JSON.stringify({ name, version, dependencies });
        yield* spawner.string(ChildProcess.make("git", ["init", "-q", root]));
        yield* write(".gitignore", "node_modules\n");
        yield* write(
          "apps/mobile/package.json",
          pkg("mobile", "1.0.0", { "native-a": "1", "js-b": "1" }),
        );
        yield* write("apps/mobile/plugins/withThing.cjs", "module.exports = (c) => c;\n");
        yield* write("apps/mobile/src/App.tsx", "export const App = 1;\n");
        yield* write("apps/mobile/node_modules/native-a/package.json", pkg("native-a", "1.0.0"));
        yield* write("apps/mobile/node_modules/native-a/ios/A.swift", "class A {}\n");
        yield* write(
          "apps/mobile/node_modules/js-b/package.json",
          pkg("js-b", "1.0.0", { "native-c": "1" }),
        );
        // A native package reached only through a JavaScript one counts too.
        yield* write("node_modules/native-c/package.json", pkg("native-c", "2.0.0"));
        yield* write("node_modules/native-c/native-c.podspec", "");
        const hash = nativeInputsHash(root);
        expect(yield* nativeDependencies(root)).toEqual(["native-a@1.0.0", "native-c@2.0.0"]);
        const base = yield* hash;

        yield* write("apps/mobile/src/App.tsx", "export const App = 2;\n");
        yield* write(
          "apps/mobile/node_modules/js-b/package.json",
          pkg("js-b", "1.1.0", { "native-c": "1" }),
        );
        // Desktop native code is not the app's.
        yield* write("native/mutagen/main.go", "package main\n");
        expect(yield* hash).toBe(base);
        yield* write("native/apple-speech/AppleSpeechEngine.swift", "class Engine {}\n");
        expect(yield* hash).not.toBe(base);
        yield* fs.remove(path.join(root, "native/apple-speech"), { recursive: true });
        expect(yield* hash).toBe(base);
        // Only a native package's patch is the app's.
        yield* write("patches/js-b@1.1.0.patch", "diff\n");
        expect(yield* hash).toBe(base);
        yield* write("patches/native-a@1.0.0.patch", "diff\n");
        expect(yield* hash).not.toBe(base);
        yield* fs.remove(path.join(root, "patches/native-a@1.0.0.patch"));
        expect(yield* hash).toBe(base);
        // A patch of every version of it too.
        yield* write("patches/native-a.patch", "diff\n");
        expect(yield* hash).not.toBe(base);
        yield* fs.remove(path.join(root, "patches/native-a.patch"));
        expect(yield* hash).toBe(base);

        yield* write("apps/mobile/plugins/withThing.cjs", "module.exports = (c) => ({ ...c });\n");
        expect(yield* hash).not.toBe(base);
        yield* write("apps/mobile/plugins/withThing.cjs", "module.exports = (c) => c;\n");
        expect(yield* hash).toBe(base);
        yield* write("node_modules/native-c/package.json", pkg("native-c", "2.0.1"));
        expect(yield* hash).not.toBe(base);
      }),
    ).pipe(Effect.provide(TestLayer)),
  );
});
