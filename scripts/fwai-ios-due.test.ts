// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell scripts against throwaway git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const dueScript = NodePath.join(import.meta.dirname, "fwai-ios-due.sh");
const tagLib = NodePath.join(import.meta.dirname, "lib/fwai-ios-tag.sh");
const stageLib = NodePath.join(import.meta.dirname, "lib/fwai-stage.sh");

// Stands in for expo-updates: the runtime follows the native input, the app
// variant, the loaded stage, the bundle id and the platform, as the real fingerprint does.
// The first line of each file inputs.txt lists (repo-relative) counts as native input too;
// the rest of the file stands for content the fingerprint does not hash.
const fakeExpoUpdates = `#!/usr/bin/env bash
[ "$1 $2" = "runtimeversion:resolve --platform" ] || exit 9
case "$3" in ios) platform="" ;; android) platform="android-" ;; *) exit 9 ;; esac
native="$(cat native.txt)"
if [ -f inputs.txt ]; then
  while IFS= read -r input; do native="$native-$(head -n 1 "../../$input")"; done < inputs.txt
fi
printf '{"runtimeVersion":"%s%s-%s-%s-%s","fingerprintSources":[]}' "$platform" \\
  "$APP_VARIANT" "$T3CODE_FWAI_STAGE" "\${T3CODE_FWAI_IOS_BUNDLE_ID:-main}" "$native"
`;

// What the real fingerprint reads from outside apps/mobile; git diff -- apps/mobile misses them.
const outsideNativeInputs = [
  "native/apple-speech/AppleSpeechEngine.swift",
  "assets/prod/app-icon.icon/icon.json",
  "scripts/lib/brand-assets.ts",
  "apps/desktop/package.json",
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  ".pnpmfile.cjs",
];

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

const cleanEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

const identityEnv = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function makeRepo() {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-ios-due-"));
  roots.push(base);
  const root = NodePath.join(base, "work");
  const origin = NodePath.join(base, "origin.git");
  // dobig/fwai-releases: published copies, with no history in common with this repository.
  const releases = NodePath.join(base, "releases.git");
  const published = NodePath.join(base, "published");
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...cleanEnv(), ...identityEnv },
    });
  const write = (path: string, content: string, mode?: number) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, path), content, { mode });
  };
  const commit = (message: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) write(path, content);
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD").trim();
  };
  const tag = (name: string, fingerprint: string | null) => {
    const file = NodePath.join(base, "fingerprint");
    NodeFS.rmSync(file, { force: true });
    if (fingerprint !== null) NodeFS.writeFileSync(file, fingerprint);
    NodeChildProcess.execFileSync(
      "bash",
      ["-c", '. "$1" && fwai_ios_tag "$2" HEAD "$3"', "bash", tagLib, name, file],
      { cwd: root, env: { ...cleanEnv(), ...identityEnv }, stdio: "pipe" },
    );
    git("push", "-q", "origin", `refs/tags/${name}`);
  };
  // A build made in dobig/fwai-releases' runners: its tag names the commit here it was published from.
  const publishedTag = (
    name: string,
    fingerprint: string,
    source: string | null,
    label = "Android",
  ) => {
    const file = NodePath.join(base, "fingerprint");
    NodeFS.writeFileSync(file, fingerprint);
    const options = {
      cwd: published,
      env: { ...cleanEnv(), ...identityEnv },
      stdio: "pipe" as const,
    };
    NodeFS.writeFileSync(NodePath.join(published, "tree.txt"), name);
    NodeChildProcess.execFileSync("git", ["add", "."], options);
    NodeChildProcess.execFileSync("git", ["commit", "-qm", "fwai 1.0.0 (prod)"], options);
    NodeChildProcess.execFileSync(
      "bash",
      [
        "-c",
        '. "$1" && fwai_ios_tag "$2" HEAD "$3" "$4" ${5:+"$5"}',
        "bash",
        tagLib,
        name,
        file,
        label,
        source === null ? "" : `dobig/fwai_code@${source}`,
      ],
      options,
    );
    NodeChildProcess.execFileSync("git", ["push", "-q", releases, `refs/tags/${name}`], options);
  };
  const runtime = (native: string, bundle = "main") => `production-prod-${bundle}-${native}`;

  NodeFS.mkdirSync(root);
  NodeChildProcess.execFileSync("git", ["init", "-q", "--bare", origin]);
  NodeChildProcess.execFileSync("git", ["init", "-q", "--bare", releases]);
  NodeChildProcess.execFileSync("git", [
    "-C",
    releases,
    "config",
    "uploadpack.allowFilter",
    "true",
  ]);
  NodeChildProcess.execFileSync("git", ["init", "-q", "-b", "prod", published]);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", origin);
  write(".gitignore", "node_modules\n");
  write("scripts/lib/fwai-stage.sh", NodeFS.readFileSync(stageLib, "utf8"));
  write(
    "deploy/stages/prod.env",
    [
      "FWAI_GATEWAY_URL=https://gateway.example",
      "FWAI_CLIENT_ID=client",
      "FWAI_RELAY_URL=https://relay.example",
      "FWAI_WEB_URL=https://web.example",
      "",
    ].join("\n"),
  );
  write("apps/mobile/native.txt", "n1");
  write("apps/mobile/app.js", "js 1\n");
  write("README.md", "readme 1\n");
  write("apps/mobile/node_modules/.bin/expo-updates", fakeExpoUpdates, 0o755);
  commit("first build", {});

  const run = (args: string[], env: Record<string, string> = {}) => {
    const result = NodeChildProcess.spawnSync(dueScript, args, {
      cwd: root,
      encoding: "utf8",
      env: { ...cleanEnv(), FWAI_RELEASES_GIT_URL: `file://${releases}`, ...env },
    });
    return { status: result.status, out: `${result.stdout}${result.stderr}`.trim() };
  };

  return { root, git, write, commit, tag, publishedTag, runtime, run };
}

describe("fwai-ios-due.sh", () => {
  it("is due when no tag marks a previous build", () => {
    const repo = makeRepo();
    expect(repo.run(["HEAD"])).toEqual({
      status: 0,
      out: "due: no ios/* tag marks a previous iOS build",
    });
  });

  it("is not due when nothing the app is built from changed", () => {
    const repo = makeRepo();
    repo.tag("ios/1", repo.runtime("n1"));
    repo.commit("docs", { "README.md": "readme 2\n" });
    expect(repo.run(["HEAD"])).toEqual({
      status: 1,
      out: "not due: nothing the iOS app is built from changed since ios/1",
    });
  });

  it("leaves a JS-only change to the OTA update when the runtime is unchanged", () => {
    const repo = makeRepo();
    repo.tag("ios/1", repo.runtime("n1"));
    repo.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(repo.run(["HEAD"])).toEqual({
      status: 1,
      out: `not due: 1 commit(s) change the iOS app since ios/1, but runtime ${repo.runtime("n1")} is the one ios/1 records; the changes reach users through prod's OTA update`,
    });
  });

  it("is due when the runtime changed", () => {
    const repo = makeRepo();
    repo.tag("ios/1", repo.runtime("n1"));
    repo.commit("native", { "apps/mobile/native.txt": "n2" });
    expect(repo.run(["HEAD"])).toEqual({
      status: 0,
      out: `due: 1 commit(s) change the iOS app since ios/1, and runtime ${repo.runtime("n2")} differs from ios/1's ${repo.runtime("n1")}`,
    });
  });

  it.each([
    { name: "iOS", args: [], prefix: "ios", label: "iOS", platform: "", bundle: "main" },
    {
      name: "--cn",
      args: ["--cn"],
      prefix: "ios-cn",
      label: "iOS",
      platform: "",
      bundle: "com.fwaii.code-cn",
    },
    {
      name: "Android",
      args: ["--platform", "android"],
      prefix: "android",
      label: "Android",
      platform: "android-",
      bundle: "main",
    },
  ])("compares runtimes when only a native input outside apps/mobile changed ($name)", (c) => {
    const repo = makeRepo();
    const lines = new Map(outsideNativeInputs.map((path) => [path, "a"]));
    const runtime = () =>
      `${c.platform}${repo.runtime(["n1", ...lines.values()].join("-"), c.bundle)}`;
    repo.commit("native inputs", {
      "apps/mobile/inputs.txt": `${outsideNativeInputs.join("\n")}\n`,
      ...Object.fromEntries(outsideNativeInputs.map((path) => [path, "a\n"])),
    });
    let build = 1;
    repo.tag(`${c.prefix}/${build}`, runtime());

    for (const path of outsideNativeInputs) {
      const unhashed = `${c.prefix}/${build}`;
      repo.commit(`unhashed ${path}`, { [path]: "a\nmore\n" });
      expect(repo.run([...c.args, "HEAD"]), path).toEqual({
        status: 1,
        out: `not due: 1 commit(s) change the ${c.label} app since ${unhashed}, but runtime ${runtime()} is the one ${unhashed} records; the changes reach users through prod's OTA update`,
      });

      const previous = runtime();
      lines.set(path, "b");
      repo.commit(`native ${path}`, { [path]: "b\n" });
      expect(repo.run([...c.args, "HEAD"]), path).toEqual({
        status: 0,
        out: `due: 2 commit(s) change the ${c.label} app since ${unhashed}, and runtime ${runtime()} differs from ${unhashed}'s ${previous}`,
      });
      build += 1;
      repo.tag(`${c.prefix}/${build}`, runtime());
    }
  });

  it("compares the newest tag only", () => {
    const repo = makeRepo();
    repo.tag("ios/1", repo.runtime("n1"));
    repo.commit("native", { "apps/mobile/native.txt": "n2" });
    repo.tag("ios/2", repo.runtime("n2"));
    repo.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(repo.run(["HEAD"])).toMatchObject({ status: 1 });
  });

  it("falls back to the paths when the tag records no runtime", () => {
    const plain = makeRepo();
    plain.git("tag", "ios/1");
    plain.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(plain.run(["HEAD"])).toEqual({
      status: 0,
      out: "due: 1 commit(s) change the iOS app since ios/1, and ios/1 records no runtime to compare",
    });

    const unrecorded = makeRepo();
    unrecorded.tag("ios/1", null);
    unrecorded.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(unrecorded.run(["HEAD"])).toMatchObject({ status: 0 });
  });

  it("uses ios-cn/* tags and the China mainland app's variables with --cn", () => {
    const repo = makeRepo();
    repo.tag("ios/1", repo.runtime("n1"));
    repo.tag("ios-cn/1", repo.runtime("n1", "com.fwaii.code-cn"));
    repo.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(repo.run(["--cn", "HEAD"])).toMatchObject({
      status: 1,
      out: expect.stringContaining(
        "since ios-cn/1, but runtime production-prod-com.fwaii.code-cn-n1",
      ),
    });

    const mismatched = makeRepo();
    mismatched.tag("ios-cn/1", mismatched.runtime("n1"));
    mismatched.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(mismatched.run(["--cn", "HEAD"])).toMatchObject({ status: 0 });
  });

  it("uses android/* tags and the Android runtime with --platform android", () => {
    const repo = makeRepo();
    repo.tag("ios/1", repo.runtime("n1"));
    expect(repo.run(["--platform", "android", "HEAD"])).toEqual({
      status: 0,
      out: "due: no android/* tag marks a previous Android build",
    });

    repo.tag("android/26122412", `android-${repo.runtime("n1")}`);
    repo.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(repo.run(["--platform", "android", "HEAD"])).toEqual({
      status: 1,
      out: `not due: 1 commit(s) change the Android app since android/26122412, but runtime android-${repo.runtime("n1")} is the one android/26122412 records; the changes reach users through prod's OTA update`,
    });

    repo.commit("native", { "apps/mobile/native.txt": "n2" });
    expect(repo.run(["--platform", "android", "HEAD"])).toMatchObject({ status: 0 });
    expect(repo.run(["--cn", "--platform", "android", "HEAD"])).toMatchObject({ status: 2 });
  });

  it("compares from the commit a newer dobig/fwai-releases tag names", () => {
    const repo = makeRepo();
    repo.tag("android/26122412", `android-${repo.runtime("n1")}`);
    const built = repo.commit("native", { "apps/mobile/native.txt": "n2" });
    repo.publishedTag("android/26122600", `android-${repo.runtime("n2")}`, built);
    expect(repo.run(["--platform", "android", "HEAD"])).toEqual({
      status: 1,
      out: "not due: nothing the Android app is built from changed since android/26122600 in dobig/fwai-releases",
    });

    repo.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(repo.run(["--platform", "android", "HEAD"])).toEqual({
      status: 1,
      out: `not due: 1 commit(s) change the Android app since android/26122600 in dobig/fwai-releases, but runtime android-${repo.runtime("n2")} is the one android/26122600 in dobig/fwai-releases records; the changes reach users through prod's OTA update`,
    });

    repo.commit("native again", { "apps/mobile/native.txt": "n3" });
    expect(repo.run(["--platform", "android", "HEAD"])).toMatchObject({
      status: 0,
      out: expect.stringContaining(
        `differs from android/26122600 in dobig/fwai-releases's android-${repo.runtime("n2")}`,
      ),
    });
  });

  it("keeps a newer tag of this repository over an older published one", () => {
    const repo = makeRepo();
    const first = repo.git("rev-parse", "HEAD").trim();
    repo.publishedTag("android/26122300", "android-old", first);
    repo.tag("android/26122412", `android-${repo.runtime("n1")}`);
    repo.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(repo.run(["--platform", "android", "HEAD"])).toMatchObject({
      status: 1,
      out: expect.stringContaining("since android/26122412, but runtime"),
    });
  });

  it("uses published tags for iOS too, and only those of its own prefix", () => {
    const repo = makeRepo();
    const first = repo.git("rev-parse", "HEAD").trim();
    repo.publishedTag("ios-cn/2612240000", repo.runtime("n1", "com.fwaii.code-cn"), first);
    expect(repo.run(["HEAD"])).toEqual({
      status: 0,
      out: "due: no ios/* tag marks a previous iOS build",
    });
    expect(repo.run(["--cn", "HEAD"])).toEqual({
      status: 1,
      out: "not due: nothing the iOS app is built from changed since ios-cn/2612240000 in dobig/fwai-releases",
    });
  });

  it("compares iOS and CN builds from the commits their dobig/fwai-releases tags name", () => {
    const repo = makeRepo();
    repo.tag("ios/2612200731", repo.runtime("n1"));
    repo.tag("ios-cn/2612240251", repo.runtime("n1", "com.fwaii.code-cn"));
    const built = repo.commit("native", { "apps/mobile/native.txt": "n2" });
    repo.publishedTag("ios/2612251200", repo.runtime("n2"), built, "iOS");
    repo.publishedTag("ios-cn/2612251300", repo.runtime("n2", "com.fwaii.code-cn"), built, "iOS");
    repo.commit("js", { "apps/mobile/app.js": "js 2\n" });
    expect(repo.run(["HEAD"])).toEqual({
      status: 1,
      out: `not due: 1 commit(s) change the iOS app since ios/2612251200 in dobig/fwai-releases, but runtime ${repo.runtime("n2")} is the one ios/2612251200 in dobig/fwai-releases records; the changes reach users through prod's OTA update`,
    });
    expect(repo.run(["--cn", "HEAD"])).toEqual({
      status: 1,
      out: `not due: 1 commit(s) change the iOS app since ios-cn/2612251300 in dobig/fwai-releases, but runtime ${repo.runtime("n2", "com.fwaii.code-cn")} is the one ios-cn/2612251300 in dobig/fwai-releases records; the changes reach users through prod's OTA update`,
    });

    repo.commit("native again", { "apps/mobile/native.txt": "n3" });
    expect(repo.run(["HEAD"])).toMatchObject({
      status: 0,
      out: expect.stringContaining(
        `differs from ios/2612251200 in dobig/fwai-releases's ${repo.runtime("n2")}`,
      ),
    });
    expect(repo.run(["--cn", "HEAD"])).toMatchObject({
      status: 0,
      out: expect.stringContaining(
        `differs from ios-cn/2612251300 in dobig/fwai-releases's ${repo.runtime("n2", "com.fwaii.code-cn")}`,
      ),
    });
  });

  it("is due when a published tag names no commit it was built from", () => {
    const repo = makeRepo();
    repo.publishedTag("android/26122600", `android-${repo.runtime("n1")}`, null);
    expect(repo.run(["--platform", "android", "HEAD"])).toEqual({
      status: 0,
      out: "due: android/26122600 in dobig/fwai-releases names no commit here it was built from",
    });
  });

  it("exits 2 when a published tag names a commit origin does not have", () => {
    const repo = makeRepo();
    repo.publishedTag("android/26122600", "android-x", "0".repeat(40));
    expect(repo.run(["--platform", "android", "HEAD"])).toMatchObject({
      status: 2,
      out: expect.stringContaining(`was built from ${"0".repeat(40)}, which is not in origin`),
    });
  });

  it("exits 2 when dobig/fwai-releases cannot be read", () => {
    const repo = makeRepo();
    repo.tag("android/26122412", `android-${repo.runtime("n1")}`);
    const missing = `file://${NodePath.join(repo.root, "..", "absent.git")}`;
    expect(repo.run(["--platform", "android", "HEAD"], { FWAI_RELEASES_GIT_URL: missing })).toEqual(
      {
        status: 2,
        out: expect.stringContaining(`error: could not read the tags of ${missing}`),
      },
    );
  });

  it("refuses to compute the runtime from code other than <rev>", () => {
    const repo = makeRepo();
    repo.tag("ios/1", repo.runtime("n1"));
    repo.commit("js", { "apps/mobile/app.js": "js 2\n" });
    repo.git("branch", "released");
    repo.commit("more js", { "apps/mobile/app.js": "js 3\n" });
    expect(repo.run(["released"])).toMatchObject({
      status: 2,
      out: expect.stringContaining("not released; run it in a worktree at released"),
    });

    repo.git("checkout", "-q", "released");
    repo.write("apps/mobile/native.txt", "dirty");
    expect(repo.run(["released"])).toMatchObject({
      status: 2,
      out: expect.stringContaining("uncommitted changes"),
    });

    repo.git("checkout", "-q", "--", "apps/mobile/native.txt");
    NodeFS.rmSync(NodePath.join(repo.root, "apps/mobile/node_modules"), { recursive: true });
    expect(repo.run(["released"])).toMatchObject({
      status: 2,
      out: expect.stringContaining("install dependencies first"),
    });
  });

  it("exits 2 for an unknown revision", () => {
    const repo = makeRepo();
    expect(repo.run(["nope"])).toEqual({ status: 2, out: "error: unknown revision nope" });
  });
});

describe("fwai_ios_tag", () => {
  it("makes an annotated tag recording the runtime without a git identity", () => {
    const repo = makeRepo();
    const home = NodePath.join(repo.root, "..", "home");
    NodeFS.mkdirSync(home);
    const config = NodePath.join(home, "gitconfig");
    NodeFS.writeFileSync(config, "[user]\n\tuseConfigOnly = true\n");
    const fingerprint = NodePath.join(home, "fingerprint");
    NodeFS.writeFileSync(fingerprint, "6b95b173766201de4a20e3dccea9d5ee02e150e4");
    const env = { ...cleanEnv(), HOME: home, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
    const tag = (name: string, file: string, label?: string) =>
      NodeChildProcess.spawnSync(
        "bash",
        [
          "-c",
          '. "$1" && fwai_ios_tag "$2" HEAD "$3" ${4:+"$4"}',
          "bash",
          tagLib,
          name,
          file,
          label ?? "",
        ],
        { cwd: repo.root, encoding: "utf8", env },
      );

    expect(
      NodeChildProcess.spawnSync("git", ["var", "GIT_COMMITTER_IDENT"], { cwd: repo.root, env })
        .status,
    ).not.toBe(0);
    expect(tag("ios/2612180703", fingerprint).status).toBe(0);
    expect(repo.git("cat-file", "-t", "ios/2612180703").trim()).toBe("tag");
    expect(
      repo.git("for-each-ref", "--format=%(taggername)|%(contents)", "refs/tags/ios/2612180703"),
    ).toBe(
      "fwai release|runtime 6b95b173766201de4a20e3dccea9d5ee02e150e4\n\niOS build 2612180703\n\n",
    );

    const missing = tag("ios-cn/2612180704", NodePath.join(home, "absent"));
    expect(missing.status).toBe(0);
    expect(missing.stderr).toContain("records none");
    expect(repo.git("cat-file", "-t", "ios-cn/2612180704").trim()).toBe("tag");
    expect(
      repo.git("for-each-ref", "--format=%(contents:subject)", "refs/tags/ios-cn/2612180704"),
    ).toBe("no runtime recorded\n");

    expect(tag("android/26122412", fingerprint, "Android").status).toBe(0);
    expect(repo.git("for-each-ref", "--format=%(contents)", "refs/tags/android/26122412")).toBe(
      "runtime 6b95b173766201de4a20e3dccea9d5ee02e150e4\n\nAndroid build 26122412\n\n",
    );

    const published = NodeChildProcess.spawnSync(
      "bash",
      [
        "-c",
        '. "$1" && fwai_ios_tag android/26122413 HEAD "$2" Android "$3"',
        "bash",
        tagLib,
        fingerprint,
        "dobig/fwai_code@6b95b173766201de4a20e3dccea9d5ee02e150e4",
      ],
      { cwd: repo.root, encoding: "utf8", env },
    );
    expect(published.status).toBe(0);
    expect(repo.git("for-each-ref", "--format=%(contents)", "refs/tags/android/26122413")).toBe(
      "runtime 6b95b173766201de4a20e3dccea9d5ee02e150e4\n\nAndroid build 26122413\n\nSource: dobig/fwai_code@6b95b173766201de4a20e3dccea9d5ee02e150e4\n\n",
    );
  });

  it("reads the source a dobig/fwai-releases commit names, and none from a commit here", () => {
    const repo = makeRepo();
    const source = () =>
      NodeChildProcess.execFileSync(
        "bash",
        ["-c", '. "$1" && fwai_release_source HEAD', "bash", tagLib],
        { cwd: repo.root, encoding: "utf8" },
      );
    expect(source()).toBe("");
    const sha = "6b95b173766201de4a20e3dccea9d5ee02e150e4";
    repo.git(
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "fwai 1.0.34 (prod)",
      "-m",
      `Source: dobig/fwai_code@${sha}`,
    );
    expect(source()).toBe(`dobig/fwai_code@${sha}\n`);
  });
});
