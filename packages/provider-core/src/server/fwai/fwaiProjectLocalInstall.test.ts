// oxlint-disable effecttsgo/node-builtin-import -- lays out real project folders with symlinks
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  createProviderVersionAdvisory,
  makeTargetedProviderUpdateAction,
  resolveLatestProviderUpdateAction,
  resolvePackageManagedProviderMaintenance,
  resolveProviderMaintenanceCapabilitiesEffect,
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
  type PackageManagedProviderMaintenanceDefinition,
} from "../maintenanceResolver.ts";
import { restoreAction, withRegistry } from "./fwaiProjectLocalInstall.ts";

const CLAUDE = "@anthropic-ai/claude-code";
const MIRROR = "https://registry.npmmirror.com";
// Claude's own definition: only its native install paths may run `claude update`.
const claude: PackageManagedProviderMaintenanceDefinition = {
  provider: ProviderDriverKind.make("claudeAgent"),
  npmPackageName: CLAUDE,
  mise: { tool: "claude" },
  nativeUpdate: {
    args: ["update"],
    isCommandPath: (commandPath) => normalizeCommandPath(commandPath).includes("/claude/versions/"),
    requiresCommandPath: true,
  },
};

type Tree = Record<string, string>;

/** A filesystem holding `tree`, keyed by forward-slash paths, with `links` resolved by realPath. */
function virtualFileSystem(tree: Tree, links: Record<string, string> = {}) {
  const key = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "");
  const missing = (method: string, path: string) =>
    PlatformError.systemError({
      _tag: "NotFound",
      module: "FileSystem",
      method,
      pathOrDescriptor: path,
    });
  const isDir = (path: string) =>
    Object.keys(tree).some((file) => file.startsWith(`${key(path)}/`));
  return FileSystem.makeNoop({
    exists: (path) => Effect.succeed(key(path) in tree || isDir(path)),
    readFileString: (path) =>
      key(path) in tree
        ? Effect.succeed(tree[key(path)]!)
        : Effect.fail(missing("readFileString", path)),
    realPath: (path) => Effect.succeed(links[key(path)] ?? path),
    readLink: (path) =>
      key(path) in links
        ? Effect.succeed(links[key(path)]!)
        : Effect.fail(missing("readLink", path)),
    readDirectory: (path) =>
      Effect.succeed([
        ...new Set(
          Object.keys(tree)
            .filter((file) => file.startsWith(`${key(path)}/`))
            .map((file) => file.slice(key(path).length + 1).split("/")[0]!),
        ),
      ]),
  });
}

const manifest = (fields: Record<string, unknown>) =>
  JSON.stringify({ version: "1.0.0", ...fields });
const claudePackage = (root: string, version = "2.0.0") => ({
  [`${root}/node_modules/${CLAUDE}/package.json`]: manifest({
    name: CLAUDE,
    version,
    bin: { claude: "cli.js" },
  }),
  [`${root}/node_modules/${CLAUDE}/cli.js`]: "",
});

interface Spawned {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, unknown>;
  readonly cwd: string | undefined;
}

/** Answers each spawn with `reply`, recording what was run and where. */
function recordingSpawner(
  reply: (spawned: Spawned) => { stdout?: string; exitCode?: number } = () => ({}),
) {
  const spawned: Array<Spawned> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const {
      command: executable,
      args,
      options,
    } = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly options: { readonly env?: Record<string, unknown>; readonly cwd?: string };
    };
    const entry = { command: executable, args, env: options.env ?? {}, cwd: options.cwd };
    spawned.push(entry);
    const { stdout = "", exitCode = 0 } = reply(entry);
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
        stdout: Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.empty,
        all: Stream.encodeText(Stream.make(stdout)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { spawner, spawned };
}

const resolveVirtual = (input: {
  readonly tree: Tree;
  readonly command: string;
  readonly real?: string;
  readonly platform: NodeJS.Platform;
  readonly links?: Record<string, string>;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly hostEnv?: NodeJS.ProcessEnv;
}) =>
  resolvePackageManagedProviderMaintenance(claude, {
    binaryPath: input.command,
    resolvedCommandPath: input.command,
    realCommandPath: input.real ?? input.command,
    env: { PATH: "" },
    platform: input.platform,
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, virtualFileSystem(input.tree, input.links)),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      input.spawner ?? recordingSpawner(() => ({ stdout: "10.5.0\n" })).spawner,
    ),
    Effect.provideService(HostProcess.Platform, input.platform),
    Effect.provideService(HostProcess.Environment, input.hostEnv ?? {}),
  );

const WINDOWS_PROJECT = "D:/tools/claude";
const WINDOWS_SHIM = "D:\\tools\\claude\\node_modules\\.bin\\claude.CMD";
const windowsNpmProject: Tree = {
  [`${WINDOWS_PROJECT}/package.json`]: manifest({ devDependencies: { [CLAUDE]: "^2.0.0" } }),
  [`${WINDOWS_PROJECT}/package-lock.json`]: "{}",
  [`${WINDOWS_PROJECT}/node_modules/.package-lock.json`]: "{}",
  [`${WINDOWS_PROJECT}/node_modules/.bin/claude.CMD`]: "@ECHO off\r\n",
  ...claudePackage(WINDOWS_PROJECT),
};

it.layer(NodeServices.layer)("fwai project-local provider installs", (it) => {
  it.effect("offers Update now for D:\\tools\\claude\\node_modules\\.bin\\claude.CMD (#1180)", () =>
    Effect.gen(function* () {
      const capabilities = yield* resolveVirtual({
        tree: windowsNpmProject,
        command: WINDOWS_SHIM,
        platform: "win32",
      });

      assert.deepInclude(capabilities.update, {
        executable: "npm",
        args: ["install", "--save-dev", `${CLAUDE}@latest`],
        lockKey: "fwai-project:d:/tools/claude",
        cwd: "D:\\tools\\claude",
        command: `cd D:\\tools\\claude; npm install --save-dev ${CLAUDE}@latest`,
      });
      const advisory = createProviderVersionAdvisory({
        driver: claude.provider,
        currentVersion: "2.0.0",
        latestVersion: "2.1.358",
        maintenanceCapabilities: capabilities,
      });
      assert.deepInclude(advisory, {
        status: "behind_latest",
        canUpdate: true,
        canInstallVersion: true,
        message: "Install the update now or review provider settings.",
        updateCommand: `cd D:\\tools\\claude; npm install --save-dev '${CLAUDE}@^2.1.358'`,
      });
    }),
  );

  const PROJECT = "/work/my tools";
  const packageManagers: ReadonlyArray<{
    readonly name: string;
    readonly files: Tree;
    readonly executable: string;
    readonly args: ReadonlyArray<string>;
  }> = [
    {
      name: "npm",
      files: { "package-lock.json": "{}", "node_modules/.package-lock.json": "{}" },
      executable: "npm",
      args: ["install", "--save-optional"],
    },
    {
      name: "pnpm",
      files: { "pnpm-lock.yaml": "", "node_modules/.modules.yaml": "" },
      executable: "pnpm",
      args: ["add", "--save-optional", `--allow-build=${CLAUDE}`],
    },
    {
      name: "yarn 1",
      files: { "yarn.lock": "# yarn lockfile v1\n", "node_modules/.yarn-integrity": "{}" },
      executable: "yarn",
      args: ["add", "--optional"],
    },
    {
      name: "yarn 4",
      files: { "yarn.lock": "__metadata:\n  version: 8\n", "node_modules/.yarn-state.yml": "" },
      executable: "yarn",
      args: ["add", "--optional"],
    },
    { name: "bun", files: { "bun.lock": "{}" }, executable: "bun", args: ["add", "--optional"] },
  ];
  for (const platform of ["win32", "linux"] as const) {
    it.effect.each(packageManagers)(`runs $name in the project on ${platform}`, (packageManager) =>
      Effect.gen(function* () {
        const root = platform === "win32" ? "C:/Users/me/my tools" : PROJECT;
        const tree: Tree = {
          [`${root}/package.json`]: manifest({ optionalDependencies: { [CLAUDE]: "~2.0.0" } }),
          ...Object.fromEntries(
            Object.entries(packageManager.files).map(([name, text]) => [`${root}/${name}`, text]),
          ),
          [`${root}/node_modules/.bin/${platform === "win32" ? "claude.cmd" : "claude"}`]: "",
          ...claudePackage(root),
        };
        const command = `${root}/node_modules/.bin/${platform === "win32" ? "claude.cmd" : "claude"}`;
        const capabilities = yield* resolveVirtual({ tree, command, platform });
        const update = capabilities.update!;
        const native = platform === "win32" ? root.replaceAll("/", "\\") : root;

        assert.strictEqual(update.executable, packageManager.executable);
        assert.deepStrictEqual(update.args, [...packageManager.args, `${CLAUDE}@latest`]);
        assert.strictEqual(update.cwd, native);
        assert.isTrue(
          update.command.startsWith(`cd '${native}'${platform === "win32" ? ";" : " &&"} `),
        );
        // The range style the project chose stays, so `~` keeps patch-only updates.
        assert.strictEqual(
          resolveLatestProviderUpdateAction(capabilities, "2.0.9")?.args.at(-1),
          `${CLAUDE}@~2.0.9`,
        );
        assert.strictEqual(
          makeTargetedProviderUpdateAction(capabilities, "2.0.5")?.args.at(-1),
          `${CLAUDE}@2.0.5`,
        );
      }),
    );
  }

  it.effect("keeps exact pins exact and drops the server's production settings", () =>
    Effect.gen(function* () {
      const tree: Tree = {
        ...windowsNpmProject,
        [`${WINDOWS_PROJECT}/package.json`]: manifest({ dependencies: { [CLAUDE]: "2.0.0" } }),
      };
      const capabilities = yield* resolveVirtual({
        tree,
        command: WINDOWS_SHIM,
        platform: "win32",
        hostEnv: { NODE_ENV: "production", npm_config_omit: "dev", PATH: "C:\\bin" },
      });
      const update = resolveLatestProviderUpdateAction(capabilities, "2.1.0")!;

      assert.deepStrictEqual(update.args, [
        "install",
        "--save-prod",
        "--save-exact",
        `${CLAUDE}@2.1.0`,
      ]);
      assert.isTrue("NODE_ENV" in update.env! && update.env.NODE_ENV === undefined);
      assert.isTrue("npm_config_omit" in update.env! && update.env.npm_config_omit === undefined);
    }),
  );

  it.effect("updates the workspace that names a hoisted copy, from the workspace root", () =>
    Effect.gen(function* () {
      const root = "/repo";
      const tree: Tree = {
        [`${root}/package.json`]: manifest({ private: true, workspaces: ["packages/*"] }),
        [`${root}/packages/tools/package.json`]: manifest({
          devDependencies: { [CLAUDE]: "^2.0.0" },
        }),
        [`${root}/packages/web/package.json`]: manifest({ dependencies: { react: "^19.0.0" } }),
        [`${root}/package-lock.json`]: "{}",
        [`${root}/node_modules/.bin/claude`]: "",
        ...claudePackage(root),
      };
      const single = yield* resolveVirtual({
        tree,
        command: `${root}/node_modules/.bin/claude`,
        platform: "linux",
      });
      assert.deepInclude(single.update, {
        cwd: root,
        args: ["install", "--workspace=packages/tools", "--save-dev", `${CLAUDE}@latest`],
      });

      // Two workspaces share the root copy: both move together, each keeping its section.
      tree[`${root}/packages/web/package.json`] = manifest({
        dependencies: { [CLAUDE]: "^2.0.0" },
      });
      const shared = yield* resolveVirtual({
        tree,
        command: `${root}/node_modules/.bin/claude`,
        platform: "linux",
      });
      assert.deepStrictEqual(shared.update?.args, [
        "install",
        "--workspace=packages/tools",
        "--workspace=packages/web",
        `${CLAUDE}@latest`,
      ]);

      tree[`${root}/yarn.lock`] = "__metadata:\n";
      delete tree[`${root}/package-lock.json`];
      const berry = yield* resolveVirtual({
        tree,
        command: `${root}/node_modules/.bin/claude`,
        platform: "linux",
      });
      assert.deepInclude(berry.update, {
        executable: "yarn",
        cwd: root,
        args: ["up", `${CLAUDE}@latest`],
      });
    }),
  );

  it.effect("adds to a pnpm workspace root and follows pnpm's store to its project", () =>
    Effect.gen(function* () {
      const root = "/repo";
      const store = `${root}/node_modules/.pnpm/@anthropic-ai+claude-code@2.0.0/node_modules/${CLAUDE}`;
      const tree: Tree = {
        [`${root}/package.json`]: manifest({ devDependencies: { [CLAUDE]: "^2.0.0" } }),
        [`${root}/pnpm-workspace.yaml`]: "packages:\n  - 'packages/*'\n",
        [`${root}/pnpm-lock.yaml`]: "",
        ...claudePackage(root),
        [`${store}/cli.js`]: "",
      };
      const capabilities = yield* resolveVirtual({
        tree,
        command: `${root}/node_modules/${CLAUDE}/cli.js`,
        real: `${store}/cli.js`,
        platform: "linux",
        links: { [`${root}/node_modules/${CLAUDE}`]: store },
      });

      assert.deepInclude(capabilities.update, {
        executable: "pnpm",
        cwd: root,
        args: [
          "add",
          "--workspace-root",
          "--save-dev",
          `--allow-build=${CLAUDE}`,
          `${CLAUDE}@latest`,
        ],
      });
      assert.includeMembers(
        [...capabilities.update!.fwaiProject!.files],
        [`${root}/pnpm-workspace.yaml`],
      );
    }),
  );

  it.effect("reads a pnpm shim in a project behind a symlinked folder", () =>
    Effect.gen(function* () {
      const real = "/private/tmp/my tools";
      const tree: Tree = {
        [`${real}/package.json`]: manifest({ devDependencies: { [CLAUDE]: "2.0.77" } }),
        [`${real}/pnpm-lock.yaml`]: "",
        [`${real}/node_modules/.modules.yaml`]: "",
        [`${real}/node_modules/.bin/claude`]: "#!/bin/sh\n",
        ...claudePackage(real),
      };
      const linked = "/tmp/my tools";
      const resolveFrom = (folder: string) =>
        resolveVirtual({
          tree: Object.fromEntries(
            Object.entries(tree).flatMap(([path, text]) => [
              [path, text],
              [path.replace(real, linked), text],
            ]),
          ),
          command: `${folder}/node_modules/.bin/claude`,
          real: `${real}/node_modules/.bin/claude`,
          platform: "darwin",
          links: {
            [linked]: real,
            [`${linked}/node_modules/.bin`]: `${real}/node_modules/.bin`,
          },
        });
      const capabilities = yield* resolveFrom(linked);
      assert.deepInclude(capabilities.update, { executable: "pnpm", cwd: linked });

      // Either path to the folder takes the same lock, so two providers never update it at once.
      const direct = yield* resolveFrom(real);
      assert.strictEqual(capabilities.update?.lockKey, `fwai-project:${real}`);
      assert.strictEqual(direct.update?.lockKey, capabilities.update?.lockKey);
      assert.strictEqual(direct.latestVersionCacheKey, capabilities.latestVersionCacheKey);
    }),
  );

  it.effect("finds the project from a link to a pnpm .bin shim", () =>
    Effect.gen(function* () {
      const project = "/work/tools";
      const tree: Tree = {
        [`${project}/package.json`]: manifest({ devDependencies: { [CLAUDE]: "^2.0.0" } }),
        [`${project}/pnpm-lock.yaml`]: "",
        [`${project}/node_modules/.modules.yaml`]: "",
        [`${project}/node_modules/.bin/claude`]: "#!/bin/sh\n",
        ...claudePackage(project),
      };
      const capabilities = yield* resolveVirtual({
        tree,
        command: "/home/me/.local/bin/claude",
        real: `${project}/node_modules/.bin/claude`,
        platform: "linux",
        links: { "/home/me/.local/bin/claude": `${project}/node_modules/.bin/claude` },
      });

      assert.deepInclude(capabilities.update, { executable: "pnpm", cwd: project });
      assert.strictEqual(
        capabilities.update?.fwaiProject?.commandPath,
        "/home/me/.local/bin/claude",
      );
    }),
  );

  it.effect("updates the pnpm workspace member that names a hoisted copy, in that member", () =>
    Effect.gen(function* () {
      const root = "/repo";
      const tree: Tree = {
        [`${root}/package.json`]: manifest({ private: true }),
        [`${root}/pnpm-workspace.yaml`]: "packages:\n  - 'packages/*'\nnodeLinker: hoisted\n",
        [`${root}/pnpm-lock.yaml`]: "",
        [`${root}/node_modules/.modules.yaml`]: "nodeLinker: hoisted\n",
        [`${root}/packages/tools/package.json`]: manifest({
          devDependencies: { [CLAUDE]: "^2.0.0" },
        }),
        [`${root}/packages/web/package.json`]: manifest({ dependencies: { react: "^19.0.0" } }),
        [`${root}/node_modules/.bin/claude`]: "#!/bin/sh\n",
        ...claudePackage(root),
      };
      const command = `${root}/node_modules/.bin/claude`;
      const member = yield* resolveVirtual({ tree, command, platform: "linux" });
      assert.deepInclude(member.update, {
        executable: "pnpm",
        cwd: `${root}/packages/tools`,
        args: ["add", "--save-dev", `--allow-build=${CLAUDE}`, `${CLAUDE}@latest`],
      });

      // Two members sharing the root copy cannot be moved together by one pnpm command.
      tree[`${root}/packages/web/package.json`] = manifest({
        dependencies: { [CLAUDE]: "^2.0.0" },
      });
      const shared = yield* resolveVirtual({ tree, command, platform: "linux" });
      assert.isNull(shared.update);
    }),
  );

  it.effect("leaves a binary path into pnpm's store manual, since it names one version", () =>
    Effect.gen(function* () {
      const root = "/repo";
      const store = `${root}/node_modules/.pnpm/@anthropic-ai+claude-code@2.0.0/node_modules/${CLAUDE}`;
      const tree: Tree = {
        [`${root}/package.json`]: manifest({ devDependencies: { [CLAUDE]: "^2.0.0" } }),
        [`${root}/pnpm-lock.yaml`]: "",
        ...claudePackage(root),
        [`${store}/cli.js`]: "",
      };
      const links = { [`${root}/node_modules/${CLAUDE}`]: store };
      const straight = yield* resolveVirtual({
        tree,
        command: `${store}/cli.js`,
        platform: "linux",
        links,
      });
      assert.isNull(straight.update);

      const viaLink = yield* resolveVirtual({
        tree,
        command: "/home/me/.local/bin/claude",
        real: `${store}/cli.js`,
        platform: "linux",
        links: { ...links, "/home/me/.local/bin/claude": `${store}/cli.js` },
      });
      assert.isNull(viaLink.update);

      // A link through the project's own package folder follows the update.
      const throughProject = yield* resolveVirtual({
        tree,
        command: "/home/me/.local/bin/claude",
        real: `${store}/cli.js`,
        platform: "linux",
        links: {
          ...links,
          "/home/me/.local/bin/claude": `${root}/node_modules/${CLAUDE}/cli.js`,
        },
      });
      assert.strictEqual(throughProject.update?.executable, "pnpm");
    }),
  );

  it.effect("lets node_modules markers settle lockfiles that disagree", () =>
    Effect.gen(function* () {
      const tree: Tree = {
        ...windowsNpmProject,
        [`${WINDOWS_PROJECT}/pnpm-lock.yaml`]: "",
      };
      delete tree[`${WINDOWS_PROJECT}/node_modules/.package-lock.json`];
      const unsettled = yield* resolveVirtual({ tree, command: WINDOWS_SHIM, platform: "win32" });
      assert.isNull(unsettled.update);

      tree[`${WINDOWS_PROJECT}/node_modules/.modules.yaml`] = "";
      const settled = yield* resolveVirtual({ tree, command: WINDOWS_SHIM, platform: "win32" });
      assert.strictEqual(settled.update?.executable, "pnpm");
    }),
  );

  it.effect.each([
    { name: "an app's bundled copy", project: "/Applications/Tool.app/Contents/Resources/app" },
    { name: "an editor extension", project: "/home/me/.vscode/extensions/tool-1.0.0" },
    { name: "an npx cache", project: "/home/me/.npm/_npx/0a1b2c" },
    { name: "a pnpm dlx cache", project: "/home/me/.cache/pnpm/dlx/abc/193a" },
    { name: "a bunx cache", project: "/tmp/bunx-501-@anthropic-ai/claude-code@latest" },
    { name: "another package's dependency", project: "/usr/local/lib/node_modules/other" },
  ])("leaves $name manual", ({ project }) =>
    Effect.gen(function* () {
      const tree: Tree = {
        [`${project}/package.json`]: manifest({ dependencies: { [CLAUDE]: "^2.0.0" } }),
        [`${project}/package-lock.json`]: "{}",
        [`${project}/node_modules/.bin/claude`]: "",
        ...claudePackage(project),
      };
      const capabilities = yield* resolveVirtual({
        tree,
        command: `${project}/node_modules/.bin/claude`,
        platform: "linux",
      });
      assert.isNull(capabilities.update);
    }),
  );

  it.effect.each([
    {
      name: "no manifest names it",
      dependencies: { other: "^1.0.0" },
      lockfile: "package-lock.json",
    },
    {
      name: "no package manager left a trace",
      dependencies: { [CLAUDE]: "^2.0.0" },
      lockfile: null,
    },
    {
      name: "a git dependency",
      dependencies: { [CLAUDE]: "github:anthropics/claude-code" },
      lockfile: "package-lock.json",
    },
  ])("leaves a project install manual when $name", ({ dependencies, lockfile }) =>
    Effect.gen(function* () {
      const tree: Tree = {
        [`${PROJECT}/package.json`]: manifest({ dependencies }),
        ...(lockfile ? { [`${PROJECT}/${lockfile}`]: "{}" } : {}),
        [`${PROJECT}/node_modules/.bin/claude`]: "",
        ...claudePackage(PROJECT),
      };
      const capabilities = yield* resolveVirtual({
        tree,
        command: `${PROJECT}/node_modules/.bin/claude`,
        platform: "linux",
      });
      assert.isNull(capabilities.update);
    }),
  );

  it.effect("passes the mirror to this command only and reads the latest version from it", () =>
    Effect.gen(function* () {
      const { spawner, spawned } = recordingSpawner((entry) => ({
        stdout: entry.args.includes(`--registry=${MIRROR}`)
          ? JSON.stringify({ [CLAUDE]: { current: "2.0.0", latest: "2.1.5" } })
          : JSON.stringify({ [CLAUDE]: { current: "2.0.0", latest: "2.1.6" } }),
        exitCode: 1,
      }));
      const capabilities = yield* resolveVirtual({
        tree: windowsNpmProject,
        command: WINDOWS_SHIM,
        platform: "win32",
        spawner,
      });
      const official = capabilities.update!;
      const mirror = withRegistry(official, MIRROR);

      assert.deepStrictEqual(mirror.args, [
        "install",
        "--save-dev",
        `--registry=${MIRROR}`,
        `${CLAUDE}@latest`,
      ]);
      assert.deepStrictEqual(withRegistry(mirror, null).args, official.args);
      assert.strictEqual(yield* official.fwaiProject!.latestVersion(null), "2.1.6");
      assert.strictEqual(yield* official.fwaiProject!.latestVersion(MIRROR), "2.1.5");
      assert.deepStrictEqual(spawned.at(-1)?.args, [
        "outdated",
        "--json",
        `--registry=${MIRROR}`,
        CLAUDE,
      ]);
      assert.strictEqual(spawned.at(-1)?.cwd, "D:\\tools\\claude");
      assert.deepStrictEqual(restoreAction(mirror.fwaiProject!).args, [
        "install",
        "--prefer-offline",
        "--no-audit",
        "--no-fund",
        `--registry=${MIRROR}`,
      ]);
    }),
  );

  it.effect.each([
    {
      name: "npm",
      files: { "package-lock.json": "{}" },
      update: ["install", "--save-dev", `--registry=${MIRROR}`],
      lookup: ["outdated", "--json", `--registry=${MIRROR}`, CLAUDE],
      env: undefined,
    },
    {
      name: "pnpm",
      files: { "pnpm-lock.yaml": "" },
      update: ["add", "--save-dev", `--allow-build=${CLAUDE}`, `--registry=${MIRROR}`],
      lookup: ["outdated", "--reporter=silent", "--format", "json", `--registry=${MIRROR}`, CLAUDE],
      env: undefined,
    },
    {
      name: "yarn 1",
      files: { "yarn.lock": "# yarn lockfile v1\n" },
      update: ["add", "--dev", `--registry=${MIRROR}`],
      lookup: ["info", CLAUDE, "version", "--json", `--registry=${MIRROR}`],
      env: undefined,
    },
    {
      name: "yarn 4",
      files: { "yarn.lock": "__metadata:\n" },
      update: ["add", "--dev"],
      lookup: ["npm", "info", CLAUDE, "--fields", "version", "--json"],
      env: ["YARN_NPM_REGISTRY_SERVER", MIRROR],
    },
    {
      name: "bun",
      files: { "bun.lock": "{}" },
      update: ["add", "--dev", `--registry=${MIRROR}`],
      lookup: ["outdated", CLAUDE],
      env: ["BUN_CONFIG_REGISTRY", MIRROR],
    },
  ] as const)(
    "downloads $name updates and version checks from the mirror together",
    (packageManager) =>
      Effect.gen(function* () {
        const tree: Tree = {
          [`${PROJECT}/package.json`]: manifest({ devDependencies: { [CLAUDE]: "^2.0.0" } }),
          ...Object.fromEntries(
            Object.entries(packageManager.files).map(([name, text]) => [
              `${PROJECT}/${name}`,
              text,
            ]),
          ),
          [`${PROJECT}/node_modules/.bin/claude`]: "",
          ...claudePackage(PROJECT),
        };
        const { spawner, spawned } = recordingSpawner(() => ({ stdout: "10.5.0\n" }));
        const capabilities = yield* resolveVirtual({
          tree,
          command: `${PROJECT}/node_modules/.bin/claude`,
          platform: "linux",
          spawner,
        });
        const mirror = withRegistry(capabilities.update!, MIRROR);
        yield* mirror.fwaiProject!.latestVersion(MIRROR);

        assert.deepStrictEqual(mirror.args, [...packageManager.update, `${CLAUDE}@latest`]);
        assert.deepStrictEqual(spawned.at(-1)?.args, packageManager.lookup);
        if (packageManager.env) {
          const [name, value] = packageManager.env;
          assert.strictEqual(spawned.at(-1)?.env[name], value);
        }
        // The project's own configuration files are never written.
        assert.notInclude(mirror.command, ".npmrc");
      }),
  );

  it.effect("keeps a bun project with a binary lockfile on its own registry", () =>
    Effect.gen(function* () {
      const tree: Tree = {
        [`${PROJECT}/package.json`]: manifest({ devDependencies: { [CLAUDE]: "^2.0.0" } }),
        [`${PROJECT}/bun.lockb`]: "",
        [`${PROJECT}/node_modules/.bin/claude`]: "",
        ...claudePackage(PROJECT),
      };
      const capabilities = yield* resolveVirtual({
        tree,
        command: `${PROJECT}/node_modules/.bin/claude`,
        platform: "linux",
      });
      assert.strictEqual(withRegistry(capabilities.update!, MIRROR), capabilities.update);
    }),
  );

  it.effect("points Yarn 4 at the mirror through its environment", () =>
    Effect.gen(function* () {
      const tree: Tree = {
        [`${PROJECT}/package.json`]: manifest({
          packageManager: "yarn@4.9.1",
          devDependencies: { [CLAUDE]: "^2.0.0" },
        }),
        [`${PROJECT}/yarn.lock`]: "__metadata:\n",
        [`${PROJECT}/node_modules/.bin/claude`]: "",
        ...claudePackage(PROJECT),
      };
      const capabilities = yield* resolveVirtual({
        tree,
        command: `${PROJECT}/node_modules/.bin/claude`,
        platform: "linux",
      });
      const mirror = withRegistry(capabilities.update!, MIRROR);

      assert.deepStrictEqual(mirror.args, ["add", "--dev", `${CLAUDE}@latest`]);
      assert.strictEqual(mirror.env?.YARN_NPM_REGISTRY_SERVER, MIRROR);
      assert.strictEqual(
        mirror.command,
        `cd '${PROJECT}' && YARN_NPM_REGISTRY_SERVER=${MIRROR} yarn add --dev ${CLAUDE}@latest`,
      );
    }),
  );

  it.effect.skipIf(!symlinksSupported)("resolves a real npm project through its .bin symlink", () =>
    Effect.gen(function* () {
      const project = NodeFS.mkdtempSync(
        NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "fwai project "),
      );
      const packageDir = NodePath.join(project, "node_modules", "@anthropic-ai", "claude-code");
      NodeFS.mkdirSync(packageDir, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(project, "node_modules", ".bin"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(project, "package.json"),
        manifest({ devDependencies: { [CLAUDE]: "^2.0.0" } }),
      );
      NodeFS.writeFileSync(NodePath.join(project, "package-lock.json"), "{}");
      NodeFS.writeFileSync(
        NodePath.join(packageDir, "package.json"),
        manifest({ name: CLAUDE, version: "2.0.0", bin: { claude: "cli.js" } }),
      );
      NodeFS.writeFileSync(NodePath.join(packageDir, "cli.js"), "#!/usr/bin/env node\n");
      NodeFS.chmodSync(NodePath.join(packageDir, "cli.js"), 0o755);
      const shim = NodePath.join(project, "node_modules", ".bin", "claude");
      NodeFS.symlinkSync("../@anthropic-ai/claude-code/cli.js", shim);
      try {
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          makePackageManagedProviderMaintenanceResolver(claude),
          { binaryPath: shim, env: { PATH: "" } },
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            recordingSpawner().spawner,
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        assert.deepInclude(capabilities.update, { executable: "npm", cwd: project });
        assert.strictEqual(yield* capabilities.update!.fwaiProject!.installedVersion, "2.0.0");
      } finally {
        NodeFS.rmSync(project, { recursive: true, force: true });
      }
    }),
  );
});
