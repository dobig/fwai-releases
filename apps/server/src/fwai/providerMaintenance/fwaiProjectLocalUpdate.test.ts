// oxlint-disable effecttsgo/node-builtin-import -- lays out a real project folder for the updater to restore
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProviderDriverKind, ServerProviderUpdateError } from "@t3tools/contracts";
import type { FwaiProjectLocalInstall } from "@t3tools/provider-core/server/fwai/fwaiProjectLocalInstall";
import { withRegistry } from "@t3tools/provider-core/server/fwai/fwaiProjectLocalInstall";
import type { ProviderMaintenanceCommandAction } from "@t3tools/provider-core/server/maintenance";
import type { FwaiCliDownloadSourceKind } from "@t3tools/shared/fwaiCliDownloadSource";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { FwaiCliDownloadSource } from "../cliDownloadSource/FwaiCliDownloadSource.ts";
import {
  fwaiCliDownloadSourceFor,
  fwaiRetryingUpdateCommand,
  fwaiUpdateFailureMessage,
} from "../cliDownloadSource/fwaiMaintenance.ts";

const TOOL = "@example/tool";
const MIRROR = "https://registry.npmmirror.com";

interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}
const exited = (exitCode: number, stderr = ""): CommandResult => ({
  stdout: "",
  stderr,
  exitCode,
  stdoutTruncated: false,
  stderrTruncated: false,
});

/** A project whose lockfile records `version`; its node_modules copy follows the lockfile. */
function makeProject(packageManager: "npm" | "bun" = "npm") {
  const root = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "fwai project "),
  );
  const packageDir = NodePath.join(root, "node_modules", "@example", "tool");
  NodeFS.mkdirSync(packageDir, { recursive: true });
  const lockfile = NodePath.join(root, packageManager === "npm" ? "package-lock.json" : "bun.lock");
  const manifest = NodePath.join(root, "package.json");
  const lock = (version: string, registry: string) =>
    packageManager === "npm"
      ? `{"version":"${version}","resolved":"${registry}/${TOOL}/-/tool-${version}.tgz"}\n`
      : `{"packages":{"${TOOL}":["${TOOL}@${version}", "${registry && `${registry}/${TOOL}/-/tool-${version}.tgz`}", {}, "sha512-x"]}}\n`;
  const write = (version: string, registry: string) => {
    NodeFS.writeFileSync(manifest, `{"devDependencies":{"${TOOL}":"^${version}"}}\n`);
    NodeFS.writeFileSync(lockfile, lock(version, registry));
  };
  const setInstalled = (version: string) =>
    NodeFS.writeFileSync(
      NodePath.join(packageDir, "package.json"),
      `{"name":"${TOOL}","version":"${version}"}`,
    );
  write("1.0.0", packageManager === "npm" ? "https://registry.npmjs.org" : "");
  setInstalled("1.0.0");
  const original = {
    manifest: NodeFS.readFileSync(manifest, "utf8"),
    lockfile: NodeFS.readFileSync(lockfile, "utf8"),
  };
  const install: FwaiProjectLocalInstall = {
    packageName: TOOL,
    packageManager,
    root,
    lockKey: `fwai-project:${root.toLowerCase()}`,
    cwd: root,
    packageDir,
    commandPath: NodePath.join(root, "node_modules", ".bin", "tool"),
    files: [manifest, lockfile],
    lockfiles: [lockfile],
    registry: null,
    mirrorable: true,
    platform: "linux",
    env: {},
    baseArgs: ["install", "--save-dev"],
    restoreArgs: ["install"],
    rangePrefix: "^",
    installedVersion: Effect.sync(
      () =>
        (
          JSON.parse(NodeFS.readFileSync(NodePath.join(packageDir, "package.json"), "utf8")) as {
            version: string;
          }
        ).version,
    ),
    latestVersion: (registry) => Effect.succeed(registry ?? "official"),
  };
  const action: ProviderMaintenanceCommandAction = {
    command: `cd '${root}' && ${packageManager} install --save-dev ${TOOL}@^1.1.0`,
    executable: packageManager,
    args: ["install", "--save-dev", `${TOOL}@^1.1.0`],
    lockKey: install.lockKey,
    cwd: root,
    fwaiProject: install,
  };
  return {
    root,
    manifest,
    lockfile,
    original,
    action,
    install,
    read: () => ({
      manifest: NodeFS.readFileSync(manifest, "utf8"),
      lockfile: NodeFS.readFileSync(lockfile, "utf8"),
    }),
    /** What a package manager does for `version`, downloading from `registry`. */
    installVersion: (version: string, registry: string) => {
      write(version, registry);
      setInstalled(version);
    },
    /** A restore reinstalls what the lockfile names. */
    reinstall: () =>
      setInstalled(
        /"version":"([^"]+)"|@example\/tool@([\d.]+)/
          .exec(NodeFS.readFileSync(lockfile, "utf8"))!
          .slice(1)
          .find(Boolean)!,
      ),
    cleanup: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

/** A project removed when the test ends, pass or fail. */
const useProject = (packageManager: "npm" | "bun" = "npm") =>
  Effect.acquireRelease(
    Effect.sync(() => makeProject(packageManager)),
    (project) => Effect.sync(project.cleanup),
  );

/** Answers the provider's `--version` start check. */
function startCheck(
  answer: () => { readonly exitCode: number; readonly stderr?: string } = () => ({ exitCode: 0 }),
) {
  return ChildProcessSpawner.make(() => {
    const { exitCode, stderr = "" } = answer();
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make("1.1.0\n")),
        stderr: Stream.encodeText(Stream.make(stderr)),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

function fakeSource(initial: FwaiCliDownloadSourceKind, afterFailure: FwaiCliDownloadSourceKind) {
  let source = initial;
  return {
    mirrorBase: "https://mirror.test",
    current: Effect.sync(() => Option.some(source)),
    resolve: Effect.sync(() => source),
    reprobe: () =>
      Effect.sync(() => {
        source = afterFailure;
        return source;
      }),
    changes: Stream.empty,
    mirrorLatestVersion: () => Effect.succeed(null),
    npmMirrorLatestVersion: () => Effect.succeed(null),
  };
}

const updater = (
  run: (command: ProviderMaintenanceCommandAction) => CommandResult,
  spawner = startCheck(),
) =>
  fwaiRetryingUpdateCommand((command: ProviderMaintenanceCommandAction) =>
    Effect.sync(() => run(command)),
  ).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.Environment, {}),
  );

it.layer(NodeServices.layer)("fwai project-local updates", (it) => {
  it.effect("succeeds only when the provider now runs a newer version that starts", () =>
    Effect.gen(function* () {
      const project = yield* useProject();
      const update = yield* updater(() => {
        project.installVersion("1.1.0", "https://registry.npmjs.org");
        return exited(0);
      });
      const result = yield* update(project.action, () => Effect.void);

      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(fwaiUpdateFailureMessage(result, "unchanged"), "unchanged");
      assert.include(project.read().manifest, "^1.1.0");
    }),
  );

  it.effect("puts the project back when the command fails, then says so", () =>
    Effect.gen(function* () {
      const project = yield* useProject();
      const commands: Array<ReadonlyArray<string>> = [];
      const update = yield* updater((command) => {
        commands.push(command.args);
        if (command.args.length === 1) {
          project.reinstall();
          return exited(0);
        }
        // A half-finished install: the manifest moved, the copy did not.
        NodeFS.writeFileSync(project.manifest, `{"devDependencies":{"${TOOL}":"^1.1.0"}}\n`);
        return exited(1, "npm error network");
      });
      const result = yield* update(project.action, () => Effect.void);

      assert.deepStrictEqual(commands, [project.action.args, ["install"]]);
      assert.deepStrictEqual(project.read(), project.original);
      assert.strictEqual(yield* project.install.installedVersion, "1.0.0");
      assert.strictEqual(
        fwaiUpdateFailureMessage(result, "Update command exited with code 1: npm error network"),
        "Update command exited with code 1: npm error network. Restored the previous version (1.0.0).",
      );
    }),
  );

  it.effect.each([
    {
      name: "a provider that does not start",
      version: "1.1.0",
      exitCode: 1,
      message: `Update failed: ${TOOL} 1.1.0 does not start: SyntaxError: bad build. Restored the previous version (1.0.0).`,
    },
    {
      name: "an unchanged version",
      version: "1.0.0",
      exitCode: 0,
      message: `Update failed: ${TOOL} is still 1.0.0 after the update. Restored the previous version (1.0.0).`,
    },
  ])("puts the project back after $name", ({ version, exitCode, message }) =>
    Effect.gen(function* () {
      const project = yield* useProject();
      const update = yield* updater(
        (command) => {
          if (command.args.length === 1) project.reinstall();
          else project.installVersion(version, "https://registry.npmjs.org");
          return exited(0);
        },
        startCheck(() => ({ exitCode, stderr: "SyntaxError: bad build\n" })),
      );
      const result = yield* update(project.action, () => Effect.void);

      assert.isNull(result.exitCode);
      assert.deepStrictEqual(project.read(), project.original);
      assert.strictEqual(fwaiUpdateFailureMessage(result, "unused"), message);
    }),
  );

  it.effect("reports a restore that fails", () =>
    Effect.gen(function* () {
      const project = yield* useProject();
      const update = yield* updater((command) =>
        command.args.length === 1
          ? exited(1, "npm error ENOTFOUND registry.npmjs.org")
          : exited(1, "npm error ETIMEDOUT"),
      );
      const result = yield* update(project.action, () => Effect.void);

      assert.strictEqual(
        fwaiUpdateFailureMessage(result, "Update command exited with code 1: npm error ETIMEDOUT"),
        "Update command exited with code 1: npm error ETIMEDOUT. Could not restore the previous version: npm error ENOTFOUND registry.npmjs.org.",
      );
    }),
  );

  it.effect("reports a restore that cannot run, keeping the update's own failure", () =>
    Effect.gen(function* () {
      const project = yield* useProject();
      const update = yield* fwaiRetryingUpdateCommand((command: ProviderMaintenanceCommandAction) =>
        command.args.length === 1
          ? Effect.fail(
              new ServerProviderUpdateError({
                provider: ProviderDriverKind.make("claudeAgent"),
                reason: "spawn npm ENOENT",
              }),
            )
          : Effect.succeed(exited(1, "npm error network")),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, startCheck()),
        Effect.provideService(HostProcess.Environment, {}),
      );
      const result = yield* update(project.action, () => Effect.void);

      assert.strictEqual(
        fwaiUpdateFailureMessage(result, "Update command exited with code 1: npm error network"),
        "Update command exited with code 1: npm error network. Could not restore the previous version: Provider update failed for claudeAgent: spawn npm ENOENT.",
      );
    }),
  );

  it.effect("keeps changes someone else made after the update", () =>
    Effect.gen(function* () {
      const project = yield* useProject();
      const theirs = `{"devDependencies":{"${TOOL}":"^1.1.0","left-pad":"^1.3.0"}}\n`;
      const update = yield* updater(
        () => {
          project.installVersion("1.1.0", "https://registry.npmjs.org");
          return exited(0);
        },
        startCheck(() => {
          NodeFS.writeFileSync(project.manifest, theirs);
          return { exitCode: 1, stderr: "Error: boom" };
        }),
      );
      const result = yield* update(project.action, () => Effect.void);

      // Nothing is put back, so the manifest and lockfile stay in step.
      assert.deepStrictEqual(project.read(), {
        manifest: theirs,
        lockfile: `{"version":"1.1.0","resolved":"https://registry.npmjs.org/${TOOL}/-/tool-1.1.0.tgz"}\n`,
      });
      assert.strictEqual(
        fwaiUpdateFailureMessage(result, "unused"),
        `Update failed: ${TOOL} 1.1.0 does not start: Error: boom. The previous version was not restored: package.json changed after the update.`,
      );
    }),
  );

  it.effect.each(["npm", "bun"] as const)(
    "leaves no mirror URL in the %s lockfile",
    (packageManager) =>
      Effect.gen(function* () {
        const project = yield* useProject(packageManager);
        const update = yield* updater(() => {
          project.installVersion("1.1.0", MIRROR);
          return exited(0);
        });
        const result = yield* update(withRegistry(project.action, MIRROR), () => Effect.void);

        assert.strictEqual(result.exitCode, 0);
        assert.notInclude(project.read().lockfile, "npmmirror");
        assert.include(
          project.read().lockfile,
          packageManager === "npm"
            ? `"https://registry.npmjs.org/${TOOL}/-/tool-1.1.0.tgz"`
            : `"${TOOL}@1.1.0", ""`,
        );
      }),
  );

  it.effect.each([
    {
      name: "a yarn 1 lockfile, to Yarn's registry",
      packageManager: "yarn" as const,
      before: `semver@^7.5.0:\n  resolved "https://registry.yarnpkg.com/semver/-/semver-7.5.0.tgz#a"\n`,
      after: `${TOOL}@^1.1.0:\n  resolved "${MIRROR}/${TOOL}/-/tool-1.1.0.tgz#b"\nsemver@^7.5.0:\n  resolved "https://registry.yarnpkg.com/semver/-/semver-7.5.0.tgz#a"\n`,
      expected: `resolved "https://registry.yarnpkg.com/${TOOL}/-/tool-1.1.0.tgz#b"`,
    },
    {
      name: "a package back to the registry it came from",
      packageManager: "npm" as const,
      before: `{"a":"https://npm.company.test/@company/ui/-/ui-1.0.0.tgz","b":"https://registry.npmjs.org/${TOOL}/-/tool-1.0.0.tgz"}`,
      after: `{"a":"https://npm.company.test/@company/ui/-/ui-1.0.0.tgz","b":"${MIRROR}/${TOOL}/-/tool-1.1.0.tgz","c":"${MIRROR}/new-dep/-/new-dep-1.0.0.tgz"}`,
      expected: `"b":"https://registry.npmjs.org/${TOOL}/-/tool-1.1.0.tgz","c":"https://registry.npmjs.org/new-dep/-/new-dep-1.0.0.tgz"`,
    },
    {
      name: "a package listed after a scoped one of the same name",
      packageManager: "npm" as const,
      before: `{"a":"https://registry.npmjs.org/@types/ws/-/ws-8.5.0.tgz","b":"https://npm.company.test/ws/-/ws-8.0.0.tgz"}`,
      after: `{"a":"https://registry.npmjs.org/@types/ws/-/ws-8.5.0.tgz","b":"${MIRROR}/ws/-/ws-8.18.0.tgz"}`,
      expected: `"b":"https://npm.company.test/ws/-/ws-8.18.0.tgz"`,
    },
  ])("rewrites mirror URLs in $name", ({ packageManager, before, after, expected }) =>
    Effect.gen(function* () {
      const project = yield* useProject();
      NodeFS.writeFileSync(project.lockfile, before);
      const install = { ...project.install, packageManager };
      const update = yield* updater(() => {
        project.installVersion("1.1.0", MIRROR);
        NodeFS.writeFileSync(project.lockfile, after);
        return exited(0);
      });
      const result = yield* update(
        withRegistry({ ...project.action, fwaiProject: install }, MIRROR),
        () => Effect.void,
      );

      assert.strictEqual(result.exitCode, 0);
      assert.notInclude(project.read().lockfile, "npmmirror");
      assert.include(project.read().lockfile, expected);
    }),
  );

  it.effect("tries the other source once, from the restored project", () =>
    Effect.gen(function* () {
      const project = yield* useProject();
      const source = fakeSource("official", "mirror");
      const capabilities = {
        provider: ProviderDriverKind.make("claudeAgent"),
        packageName: TOOL,
        update: project.action,
      };
      // The driver hook hands the update out, which lets it switch sources.
      const apply = yield* fwaiCliDownloadSourceFor("claudeAgent").pipe(
        Effect.provideService(FwaiCliDownloadSource, source),
      );
      assert.strictEqual(yield* apply(capabilities), capabilities);

      const runs: Array<ReadonlyArray<string>> = [];
      const update = yield* updater((command) => {
        runs.push(command.args);
        if (command.args.length === 1) {
          project.reinstall();
          return exited(0);
        }
        if (!command.args.includes(`--registry=${MIRROR}`)) {
          NodeFS.writeFileSync(project.manifest, "{}\n");
          return exited(1, "npm error ECONNRESET");
        }
        project.installVersion("1.1.0", MIRROR);
        return exited(0);
      }).pipe(Effect.provideService(FwaiCliDownloadSource, source));
      const result = yield* update(project.action, () => Effect.void);

      assert.deepStrictEqual(runs, [
        project.action.args,
        ["install"],
        ["install", "--save-dev", `--registry=${MIRROR}`, `${TOOL}@^1.1.0`],
      ]);
      assert.strictEqual(result.exitCode, 0);
      assert.notInclude(project.read().lockfile, "npmmirror");

      // With the mirror chosen, the version check asks the mirror too.
      const mirrored = yield* apply(capabilities);
      assert.include(mirrored.update?.args ?? [], `--registry=${MIRROR}`);
      assert.strictEqual(yield* mirrored.lookupLatestVersion!, MIRROR);
    }),
  );
});
