import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import {
  makeProviderMaintenanceCapabilities,
  makeTargetedProviderUpdateAction,
  type ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { FwaiCliDownloadSourceKind } from "@t3tools/shared/fwaiCliDownloadSource";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { FwaiCliDownloadSource, type FwaiCliDownloadSourceShape } from "./FwaiCliDownloadSource.ts";
import { fwaiCliDownloadSourceFor, fwaiRetryingUpdateCommand } from "./fwaiMaintenance.ts";

/** A source that answers `initial` and switches to `afterFailure` when measured again. */
function fakeSource(initial: FwaiCliDownloadSourceKind, afterFailure = initial) {
  let source = initial;
  const reprobes: Array<FwaiCliDownloadSourceKind> = [];
  const service: FwaiCliDownloadSourceShape = {
    mirrorBase: "https://mirror.test",
    current: Effect.sync(() => Option.some(source)),
    resolve: Effect.sync(() => source),
    reprobe: (failed) =>
      Effect.sync(() => {
        reprobes.push(failed);
        source = afterFailure;
        return source;
      }),
    changes: Stream.empty,
    mirrorLatestVersion: (driver) => Effect.succeed(`mirror:${driver}`),
    npmMirrorLatestVersion: (packageName) => Effect.succeed(`npmmirror:${packageName}`),
  };
  return { service, reprobes };
}

const officialLookup = Effect.succeed("official-latest");
const claudeNative = () => ({
  ...makeProviderMaintenanceCapabilities({
    provider: ProviderDriverKind.make("claudeAgent"),
    packageName: "@anthropic-ai/claude-code",
    updateExecutable: "/home/me/.local/bin/claude",
    updateArgs: ["update"],
    updateLockKey: "claudeAgent-native",
    platform: "linux",
  }),
  latestVersion: null,
  lookupLatestVersion: officialLookup,
});
const codexNative = () =>
  makeProviderMaintenanceCapabilities({
    provider: ProviderDriverKind.make("codex"),
    packageName: "@openai/codex",
    updateExecutable: "/home/me/.codex/packages/standalone/current/codex",
    updateArgs: ["update"],
    updateLockKey: "codex-native",
    platform: "linux",
    env: { CODEX_HOME: "/home/me/.codex" },
  });
const codexNpm = () =>
  makeProviderMaintenanceCapabilities({
    provider: ProviderDriverKind.make("codex"),
    packageName: "@openai/codex",
    updateExecutable: "npm",
    updateArgs: ["install", "-g", "--prefix", "/usr/local", "@openai/codex@latest"],
    updateLockKey: "npm-global:/usr/local",
    platform: "linux",
  });

const applySource = (
  driver: "claudeAgent" | "codex",
  service: FwaiCliDownloadSourceShape,
  capabilities: ReturnType<typeof claudeNative> | ReturnType<typeof codexNpm>,
) =>
  fwaiCliDownloadSourceFor(driver).pipe(
    Effect.flatMap((apply) => apply(capabilities)),
    Effect.provideService(FwaiCliDownloadSource, service),
    Effect.provideService(HostProcess.Platform, "linux"),
  );

describe("fwai CLI download source: updates and version checks", () => {
  it.effect("leaves official installs exactly as upstream resolved them", () =>
    Effect.gen(function* () {
      for (const [driver, capabilities] of [
        ["claudeAgent", claudeNative()],
        ["codex", codexNative()],
        ["codex", codexNpm()],
      ] as const) {
        const applied = yield* applySource(driver, fakeSource("official").service, capabilities);
        assert.strictEqual(applied, capabilities);
      }
    }),
  );

  it.effect("reinstalls native CLIs with the mirror script and reads its latest.json", () =>
    Effect.gen(function* () {
      const { service } = fakeSource("mirror");
      const claude = yield* applySource("claudeAgent", service, claudeNative());
      assert.deepStrictEqual(claude.update, {
        command: "curl -fsSL https://mirror.test/fwai/cli/claude/install.sh | bash",
        executable: "/bin/sh",
        args: ["-c", "curl -fsSL https://mirror.test/fwai/cli/claude/install.sh | bash"],
        lockKey: "claudeAgent-native",
      });
      assert.strictEqual(yield* claude.lookupLatestVersion!, "mirror:claudeAgent");
      assert.strictEqual(
        claude.latestVersionCacheKey,
        "https://mirror.test/download/claude-code/latest.json",
      );

      const codex = yield* applySource("codex", service, codexNative());
      assert.deepStrictEqual(codex.update?.args, [
        "-c",
        "curl -fsSL https://mirror.test/fwai/cli/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
      ]);
      assert.deepStrictEqual(codex.update?.env, { CODEX_HOME: "/home/me/.codex" });
      assert.strictEqual(yield* codex.lookupLatestVersion!, "mirror:codex");
    }),
  );

  it.effect("updates npm installs and checks their version through npmmirror", () =>
    Effect.gen(function* () {
      const npm = yield* applySource("codex", fakeSource("mirror").service, codexNpm());
      assert.deepStrictEqual(npm.update?.args, [
        "install",
        "-g",
        "--prefix",
        "/usr/local",
        "@openai/codex@latest",
        "--registry=https://registry.npmmirror.com",
      ]);
      assert.isTrue(npm.update?.command.endsWith(" --registry=https://registry.npmmirror.com"));
      assert.strictEqual(yield* npm.lookupLatestVersion!, "npmmirror:@openai/codex");
    }),
  );

  it.effect("runs a failed update once more from the source measured afterwards", () =>
    Effect.gen(function* () {
      const { service, reprobes } = fakeSource("official", "mirror");
      const capabilities = yield* applySource("claudeAgent", service, claudeNative());
      const ran: Array<ProviderMaintenanceCommandAction> = [];
      const runUpdate = yield* fwaiRetryingUpdateCommand((command) =>
        Effect.sync(() => {
          ran.push(command);
          return { exitCode: ran.length === 1 ? 1 : 0 };
        }),
      ).pipe(Effect.provideService(FwaiCliDownloadSource, service));
      const result = yield* runUpdate(capabilities.update!, () => Effect.void);
      assert.strictEqual(result.exitCode, 0);
      assert.deepStrictEqual(reprobes, ["official"]);
      assert.deepStrictEqual(
        ran.map((command) => command.executable),
        ["/home/me/.local/bin/claude", "/bin/sh"],
      );
    }),
  );

  it.effect("retries a chosen-version npm update from the other source too", () =>
    Effect.gen(function* () {
      for (const [initial, after] of [
        ["official", "mirror"],
        ["mirror", "official"],
      ] as const) {
        const { service, reprobes } = fakeSource(initial, after);
        const capabilities = yield* applySource("codex", service, codexNpm());
        const targeted = makeTargetedProviderUpdateAction(capabilities, "0.180.0")!;
        const ran: Array<ProviderMaintenanceCommandAction> = [];
        const runUpdate = yield* fwaiRetryingUpdateCommand((command) =>
          Effect.sync(() => {
            ran.push(command);
            return { exitCode: ran.length === 1 ? 1 : 0 };
          }),
        ).pipe(Effect.provideService(FwaiCliDownloadSource, service));
        assert.strictEqual((yield* runUpdate(targeted, () => Effect.void)).exitCode, 0);
        assert.deepStrictEqual(reprobes, [initial]);
        const retried = ran[1]!;
        assert.include(retried.args, "@openai/codex@0.180.0");
        assert.strictEqual(
          retried.args.includes("--registry=https://registry.npmmirror.com"),
          after === "mirror",
        );
        assert.strictEqual(
          retried.command.includes("--registry=https://registry.npmmirror.com"),
          after === "mirror",
        );
      }
    }),
  );

  it.effect("does not retry npm updates of packages it never handed out", () =>
    Effect.gen(function* () {
      const { service, reprobes } = fakeSource("official", "mirror");
      let runs = 0;
      const runUpdate = yield* fwaiRetryingUpdateCommand(() =>
        Effect.sync(() => ({ exitCode: ++runs === 1 ? 1 : 0 })),
      ).pipe(Effect.provideService(FwaiCliDownloadSource, service));
      const other: ProviderMaintenanceCommandAction = {
        command: "npm install -g some-other-cli@latest",
        executable: "npm",
        args: ["install", "-g", "some-other-cli@latest"],
        lockKey: "npm-global:/usr/local",
      };
      assert.strictEqual((yield* runUpdate(other, () => Effect.void)).exitCode, 1);
      assert.deepStrictEqual(reprobes, []);
    }),
  );

  it.effect("keeps a failed update's result when measuring again picks the same source", () =>
    Effect.gen(function* () {
      const { service, reprobes } = fakeSource("mirror");
      const capabilities = yield* applySource("codex", service, codexNpm());
      let runs = 0;
      const runUpdate = yield* fwaiRetryingUpdateCommand(() =>
        Effect.sync(() => ({ exitCode: ++runs === 1 ? 1 : 0 })),
      ).pipe(Effect.provideService(FwaiCliDownloadSource, service));
      assert.strictEqual((yield* runUpdate(capabilities.update!, () => Effect.void)).exitCode, 1);
      assert.deepStrictEqual(reprobes, ["mirror"]);
      assert.strictEqual(runs, 1);
    }),
  );
});
