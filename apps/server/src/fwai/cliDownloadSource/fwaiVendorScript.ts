import {
  type FwaiCliDownloadSourceKind,
  type FwaiMirroredCliDriver,
  fwaiMirrorCliInstallCommand,
  isFwaiMirroredCliDriver,
} from "@t3tools/shared/fwaiCliDownloadSource";
import type { VendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type { VendorCliInstallationError } from "../../provider/VendorCliInstallation.ts";
import type { FwaiCliDownloadSourceShape } from "./FwaiCliDownloadSource.ts";

export interface VendorScript {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/** Runs the install script once: `undefined` runs upstream's vendor script. */
export type FwaiVendorScriptRun<E> = (script?: VendorScript) => Effect.Effect<number, E>;

export type FwaiVendorScriptRunner<E> = (
  driver: VendorCliInstallDriver,
  run: FwaiVendorScriptRun<E>,
) => Effect.Effect<number, E>;

/** The runner upstream's `VendorCliInstallation` takes. */
export type FwaiInstallScriptRunner = FwaiVendorScriptRunner<VendorCliInstallationError>;

/** The mirror's script, run the way upstream runs the vendor's. */
export function fwaiMirrorScript(
  driver: FwaiMirroredCliDriver,
  platform: NodeJS.Platform,
  mirrorBase: string,
): VendorScript {
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        fwaiMirrorCliInstallCommand(driver, "windows", mirrorBase),
      ],
    };
  }
  return {
    command: "/bin/sh",
    args: [
      "-c",
      fwaiMirrorCliInstallCommand(driver, platform === "darwin" ? "darwin" : "linux", mirrorBase),
    ],
  };
}

/** Upstream's hook: the runner when one is set, otherwise one run of the vendor script. */
export const fwaiScriptRunner =
  <E>(
    options: { readonly runScriptWith?: FwaiVendorScriptRunner<E> | undefined },
    runScript: (
      driver: VendorCliInstallDriver,
      env: NodeJS.ProcessEnv,
      script?: VendorScript,
    ) => Effect.Effect<number, E>,
  ) =>
  (driver: VendorCliInstallDriver, env: NodeJS.ProcessEnv): Effect.Effect<number, E> =>
    options.runScriptWith
      ? options.runScriptWith(driver, (script) => runScript(driver, env, script))
      : runScript(driver, env);

/**
 * Installs Claude Code and Codex from the chosen source. A failed script measures again, and a
 * different answer runs the other source's script once.
 */
export function makeFwaiScriptRunner<E>(
  source: FwaiCliDownloadSourceShape,
  platform: NodeJS.Platform,
): FwaiVendorScriptRunner<E> {
  const scriptFor = (driver: FwaiMirroredCliDriver, kind: FwaiCliDownloadSourceKind) =>
    kind === "mirror" ? fwaiMirrorScript(driver, platform, source.mirrorBase) : undefined;
  return (driver, run) => {
    if (!isFwaiMirroredCliDriver(driver)) return run();
    return Effect.gen(function* () {
      const chosen = yield* source.resolve;
      const first = yield* Effect.exit(run(scriptFor(driver, chosen)));
      const failed = Exit.isSuccess(first)
        ? first.value !== 0
        : !Cause.hasInterruptsOnly(first.cause);
      if (!failed) return yield* first;
      const next = yield* source.reprobe(chosen);
      if (next === chosen) return yield* first;
      yield* Effect.logInfo("Installing again from the other CLI download source", {
        driver,
        from: chosen,
        to: next,
      });
      return yield* run(scriptFor(driver, next));
    });
  };
}
