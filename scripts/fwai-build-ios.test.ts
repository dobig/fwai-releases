// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell scripts with a fake gh on PATH.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const buildScript = NodePath.join(import.meta.dirname, "fwai-build-ios.sh");
const runtimeLib = NodePath.join(import.meta.dirname, "lib/fwai-ota-runtime.sh");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-build-ios-"));
  dirs.push(dir);
  return dir;
}

const otaRelease = (
  id: number,
  record: { channel: string; platform: string; runtimeVersion: string; createdAt: string },
  extra: { draft?: boolean; body?: string } = {},
) => ({
  id,
  tag_name: `ota-${record.channel}-${record.platform}-${record.runtimeVersion.slice(0, 12)}-${id}`,
  draft: extra.draft ?? false,
  body:
    extra.body ??
    `Update for the fwai mobile app.\n\n<!-- fwai-ota ${JSON.stringify({ kind: "publish", type: "manifest", ...record, contentId: "c", withdrawn: null, commit: null })} -->\n`,
});

/** Runs fwai_ota_runtime_check with a gh that serves these release pages, or fails. */
function check(args: string[], pages: unknown[][] | "fail") {
  const bin = tempDir();
  const data = NodePath.join(bin, "pages.json");
  NodeFS.writeFileSync(data, JSON.stringify(pages));
  NodeFS.writeFileSync(
    NodePath.join(bin, "gh"),
    `#!/usr/bin/env bash
[ "$1 $2 $3 $4" = "api --paginate --slurp repos/test/releases/releases?per_page=100" ] || { echo "fake gh: $*" >&2; exit 9; }
[ "$(cat "${data}")" != '"fail"' ] || { echo "HTTP 502" >&2; exit 1; }
cat "${data}"
`,
    { mode: 0o755 },
  );
  const result = NodeChildProcess.spawnSync(
    "bash",
    ["-c", '. "$1" && shift && fwai_ota_runtime_check "$@"', "bash", runtimeLib, ...args],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FWAI_RELEASE_REPO: "test/releases",
      },
    },
  );
  return { status: result.status, out: `${result.stdout}${result.stderr}`.trim() };
}

describe("fwai_ota_runtime_check", () => {
  const pages = [
    [
      otaRelease(6, {
        channel: "production",
        platform: "ios",
        runtimeVersion: "main-2",
        createdAt: "2026-12-24T21:39:49.990Z",
      }),
      otaRelease(5, {
        channel: "production",
        platform: "ios",
        runtimeVersion: "cn-2",
        createdAt: "2026-12-24T21:47:11.273Z",
      }),
    ],
    [
      otaRelease(4, {
        channel: "preview",
        platform: "ios",
        runtimeVersion: "preview-1",
        createdAt: "2026-12-24T21:15:07.003Z",
      }),
      otaRelease(3, {
        channel: "production",
        platform: "android",
        runtimeVersion: "android-1",
        createdAt: "2026-12-24T21:43:31.528Z",
      }),
      otaRelease(2, {
        channel: "production",
        platform: "ios",
        runtimeVersion: "main-1",
        createdAt: "2026-12-20T10:00:00.000Z",
      }),
      otaRelease(
        1,
        {
          channel: "production",
          platform: "ios",
          runtimeVersion: "drafted",
          createdAt: "2026-12-25T00:00:00.000Z",
        },
        { draft: true },
      ),
      { id: 7, tag_name: "v1.0.33", draft: false, body: "fwai 1.0.33" },
      { id: 8, tag_name: "ota-by-hand", draft: false, body: "<!-- fwai-ota {not json} -->" },
    ],
  ];

  it("passes a runtime the stage's channel has updates for, each app's own", () => {
    expect(check(["prod", "ios", "main-2"], pages)).toEqual({
      status: 0,
      out: "production/ios has updates for runtime main-2: newest ota-production-ios-main-2-6 (publish, 2026-12-24T21:39:49.990Z)",
    });
    expect(check(["prod", "ios", "cn-2"], pages)).toMatchObject({ status: 0 });
    expect(check(["staging", "ios", "preview-1"], pages)).toMatchObject({ status: 0 });
  });

  it("stops a runtime with no update on that channel and platform, naming the newest ones", () => {
    expect(check(["prod", "ios", "clean-install"], pages)).toEqual({
      status: 1,
      out: "no production/ios update was published for runtime clean-install; newest runtimes there: cn-2 (2026-12-24T21:47:11.273Z), main-2 (2026-12-24T21:39:49.990Z), main-1 (2026-12-20T10:00:00.000Z)",
    });
    expect(check(["staging", "ios", "main-2"], pages)).toMatchObject({
      status: 1,
      out: expect.stringContaining("no preview/ios update was published for runtime main-2"),
    });
    expect(check(["prod", "ios", "android-1"], pages)).toMatchObject({ status: 1 });
    expect(check(["prod", "ios", "drafted"], pages)).toMatchObject({ status: 1 });
    expect(check(["staging", "android", "x"], pages)).toEqual({
      status: 1,
      out: "no preview/android update was published for runtime x; the channel has none",
    });
  });

  it("exits 2 when the releases cannot be read or the stage is unknown", () => {
    expect(check(["prod", "ios", "main-2"], "fail")).toEqual({
      status: 2,
      out: "HTTP 502\ncould not list the releases of test/releases",
    });
    expect(check(["dev", "ios", "main-2"], pages)).toEqual({
      status: 2,
      out: "unknown stage 'dev'",
    });
  });
});

describe("fwai-build-ios.sh", () => {
  /** Runs the build script where nothing can be built: no key, no dependencies, no gh. */
  const run = (args: string[], env: Record<string, string> = {}) => {
    const home = tempDir();
    const result = NodeChildProcess.spawnSync(buildScript, args, {
      cwd: import.meta.dirname,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        FWAI_SIGNING_DIR: NodePath.join(home, "signing"),
        ...env,
      },
    });
    return { status: result.status, out: `${result.stdout}${result.stderr}`.trim() };
  };

  it("builds preview only from staging and production and CN only from prod in GitHub Actions", () => {
    const actions = (ref: string) => ({ GITHUB_ACTIONS: "true", GITHUB_REF: ref });
    expect(run(["--variant", "preview"], actions("refs/heads/prod"))).toEqual({
      status: 2,
      out: "a preview build runs only from staging, not refs/heads/prod",
    });
    expect(run(["--tag"], actions("refs/heads/staging"))).toEqual({
      status: 2,
      out: "a production build runs only from prod, not refs/heads/staging",
    });
    expect(run(["--cn", "--no-upload"], actions("refs/heads/main"))).toEqual({
      status: 2,
      out: "a production build runs only from prod, not refs/heads/main",
    });
    expect(run(["--cn", "--no-upload"], { GITHUB_ACTIONS: "true" })).toMatchObject({
      status: 2,
      out: expect.stringContaining("not an unknown ref"),
    });

    // The right branch gets past the check, to the signing it then lacks.
    expect(run(["--variant", "preview"], actions("refs/heads/staging"))).toMatchObject({
      status: 1,
      out: expect.stringContaining("set ASC_KEY_ID"),
    });
    expect(run(["--tag"], actions("refs/heads/prod"))).toMatchObject({
      status: 1,
      out: expect.stringContaining("set ASC_KEY_ID"),
    });
  });

  it("builds each app only from its own branch in GitHub Actions, fwai Dev from main", () => {
    const apps = [
      { args: ["--no-upload"], variant: "production", branch: "prod" },
      { args: ["--cn", "--no-upload"], variant: "production", branch: "prod" },
      { args: ["--variant", "preview", "--no-upload"], variant: "preview", branch: "staging" },
      { args: ["--variant", "dev", "--no-upload"], variant: "dev", branch: "main" },
      {
        args: ["--variant", "dev", "--tag", "--expect-runtime", "x"],
        variant: "dev",
        branch: "main",
      },
    ];
    for (const app of apps) {
      for (const branch of ["main", "staging", "prod", "dev"]) {
        const result = run(app.args, {
          GITHUB_ACTIONS: "true",
          GITHUB_REF: `refs/heads/${branch}`,
        });
        if (branch === app.branch) {
          expect(result.out, `${app.args.join(" ")} on ${branch}`).not.toContain("runs only from");
        } else {
          expect(result, `${app.args.join(" ")} on ${branch}`).toEqual({
            status: 2,
            out: `a ${app.variant} build runs only from ${app.branch}, not refs/heads/${branch}`,
          });
        }
      }
    }
  });

  it("refuses options that do not go together", () => {
    expect(run(["--tag", "--no-upload"])).toEqual({
      status: 2,
      out: "--tag marks an uploaded build: drop --no-upload or --tag",
    });
    expect(run(["--variant", "preview", "--tag"])).toMatchObject({ status: 2 });
    expect(run(["--variant", "preview", "--cn"])).toMatchObject({ status: 2 });
    expect(run(["--upload"])).toMatchObject({ status: 2, out: expect.stringContaining("usage:") });
  });

  it("needs no App Store Connect key to sign by hand without uploading", () => {
    const profiles = tempDir();
    // Past the key check, it stops at the profiles, which are not real ones.
    NodeFS.writeFileSync(NodePath.join(profiles, "app.mobileprovision"), "not a profile");
    const result = run(["--no-upload"], {
      FWAI_IOS_PROFILES_DIR: profiles,
      FWAI_IOS_OUT: NodePath.join(profiles, "out"),
    });
    expect(result.out).not.toContain("ASC_KEY_ID");
    expect(result.status).not.toBe(0);
  });
});
