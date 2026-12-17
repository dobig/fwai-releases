// fwai: which adapters run local commands on this computer, or why none can.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  type FwaiLocalExecPlatform,
  linuxLocalExecPlatform,
  linuxShellPath,
  macosLocalExecPlatform,
  macosShellPath,
} from "./localExecPlatform.ts";
import { windowsLocalExecPlatform } from "./localExecWindows.ts";
import { isWsl, passwdShell, windowsPowerShellPath } from "./platform.ts";

export type FwaiLocalExecHost =
  | { readonly type: "supported"; readonly platform: FwaiLocalExecPlatform }
  | { readonly type: "unsupported"; readonly message: string };

export const WSL_UNSUPPORTED_MESSAGE =
  "This fwai server runs inside WSL, so its commands would not reach Windows itself. Run commands from the fwai desktop app on Windows instead.";

export function localExecPlatformFor(input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly kernelRelease: string;
  /** Windows: the PowerShell found (windowsPowerShellPath). */
  readonly powershellPath?: string;
  /** Linux: the passwd entry's shell, for when `$SHELL` is unset. */
  readonly passwdShell?: string | null;
}): FwaiLocalExecHost {
  switch (input.platform) {
    case "darwin":
      return {
        type: "supported",
        platform: macosLocalExecPlatform({ shellPath: macosShellPath(input.env.SHELL) }),
      };
    case "linux":
      if (isWsl(input.env, input.kernelRelease)) {
        return { type: "unsupported", message: WSL_UNSUPPORTED_MESSAGE };
      }
      return {
        type: "supported",
        platform: linuxLocalExecPlatform({
          shellPath: linuxShellPath(input.env.SHELL, input.passwdShell ?? null),
        }),
      };
    case "win32":
      return {
        type: "supported",
        platform: windowsLocalExecPlatform({
          powershellPath: input.powershellPath ?? "powershell.exe",
        }),
      };
    default:
      return {
        type: "unsupported",
        message: `Cloud environments cannot run commands on this computer (${input.platform}).`,
      };
  }
}

/** This computer's adapters, looking up its PowerShell or passwd shell where needed. */
export const hostLocalExecPlatform = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  return localExecPlatformFor({
    platform,
    env,
    kernelRelease: yield* HostProcess.KernelRelease,
    ...(platform === "win32" ? { powershellPath: yield* windowsPowerShellPath(env) } : {}),
    ...(platform === "linux" && !env.SHELL?.trim() ? { passwdShell: yield* passwdShell } : {}),
  });
});
