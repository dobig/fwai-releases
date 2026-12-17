// oxlint-disable effecttsgo/node-builtin-import -- Resolves Mutagen's data directory and the bundled ssh.exe on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { FwaiLocalPlatform } from "@t3tools/contracts";

import { fwaiHoldForServerLifetime } from "../../process/windowsJob.ts";
import { isWsl } from "../localDevice/platform.ts";
import { renderShimLauncher, renderShimScript } from "./sshShim.ts";
import { resolveMutagenDataDirectory } from "./syncRuntime.ts";

/** A file written to `MUTAGEN_SSH_PATH`: rendered here, or copied from the desktop's resources. */
export type ShimFile =
  | { readonly name: string; readonly content: string; readonly executable: boolean }
  | { readonly name: string; readonly copyFrom: string };

/** Where Mutagen's `ssh` reaches this server; the shim learns it from the daemon's environment. */
export type ShimTransport = "unix-socket" | "loopback-tcp";

/**
 * What cloud sync does differently per computer. macOS and Linux share the Unix shape below;
 * Windows has `mutagen.exe`, a Go `ssh.exe` shipped beside it and a loopback TCP transport.
 */
export interface FwaiSyncPlatform {
  readonly platform: FwaiLocalPlatform;
  /** Mutagen's executable in the desktop's resources (`<resources>/mutagen/<name>`). */
  readonly mutagenBinaryName: string;
  /** Mutagen's data directory, which holds its daemon socket or names its pipe. */
  readonly mutagenDataDirectory: (syncDir: string) => string;
  readonly shimTransport: ShimTransport;
  /** The files written to `MUTAGEN_SSH_PATH` (`binDir`) for Mutagen to run as `ssh`/`scp`. */
  readonly shimFiles: (input: {
    readonly binDir: string;
    readonly nodeExecutable: string;
    readonly mutagenBinary: string;
  }) => ReadonlyArray<ShimFile>;
  /**
   * Makes the OS end a Mutagen process (and what it starts) when this server dies, even when it
   * is killed outright; false when it could not. Absent where children outlive their parent only
   * by design: on macOS and Linux an orphaned daemon is stopped by the next start's `daemon stop`.
   */
  readonly holdForServerLifetime?: (pid: number) => boolean;
}

const SHIM_SCRIPT = "fwai-sync-shim.cjs";

/** macOS and Linux: `/bin/sh` launchers and a Unix socket kept under the ~104-byte path cap. */
const unix = (platform: "macos" | "linux"): FwaiSyncPlatform => ({
  platform,
  mutagenBinaryName: "mutagen",
  mutagenDataDirectory: (syncDir) => resolveMutagenDataDirectory(syncDir),
  shimTransport: "unix-socket",
  shimFiles: ({ binDir, nodeExecutable }) => {
    const scriptPath = NodePath.posix.join(binDir, SHIM_SCRIPT);
    return [
      { name: SHIM_SCRIPT, content: renderShimScript(), executable: false },
      ...(["ssh", "scp"] as const).map((tool) => ({
        name: tool,
        content: renderShimLauncher({ tool, nodeExecutable, scriptPath }),
        executable: true,
      })),
    ];
  },
});

/** The Go shim (native/mutagen/ssh-shim) the desktop ships next to `mutagen.exe`. */
const WINDOWS_SSH_SHIM = "ssh.exe";

/**
 * Windows: Mutagen's daemon listens on a named pipe, so its data directory has no path cap and
 * stays the real one, with the user profile's ACL. `cmd.exe` would mangle `-oKey=Value` and Go
 * will not run a `.cmd` by name, so `ssh` is a small `.exe`; it talks loopback TCP because a
 * named pipe cannot half-close, and the agent's stdin EOF travels as a half-close.
 */
const windows: FwaiSyncPlatform = {
  platform: "windows",
  mutagenBinaryName: "mutagen.exe",
  mutagenDataDirectory: (syncDir) => {
    const real = NodePath.join(syncDir, "mutagen");
    NodeFS.mkdirSync(real, { recursive: true });
    return real;
  },
  shimTransport: "loopback-tcp",
  shimFiles: ({ mutagenBinary }) => {
    const shim = NodePath.win32.join(NodePath.win32.dirname(mutagenBinary), WINDOWS_SSH_SHIM);
    // scp only runs to install an agent, which the shim refuses by its own name.
    return ["ssh.exe", "scp.exe"].map((name) => ({ name, copyFrom: shim }));
  },
  // Windows does not end children with their parent; a job set to kill on close does.
  holdForServerLifetime: fwaiHoldForServerLifetime,
};

const macos = unix("macos");
const linux = unix("linux");

export const WSL_SYNC_UNSUPPORTED_REASON =
  "This fwai server runs inside WSL, where cloud sync is not supported yet. Sync runs when the fwai desktop app on Windows runs its own server.";

/** This computer's sync platform, or why sync does not run on it. */
export function syncPlatformFor(input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly kernelRelease: string;
}):
  | { readonly supported: true; readonly sync: FwaiSyncPlatform }
  | { readonly supported: false; readonly reason: string } {
  switch (input.platform) {
    case "darwin":
      return { supported: true, sync: macos };
    case "linux":
      if (isWsl(input.env, input.kernelRelease)) {
        return { supported: false, reason: WSL_SYNC_UNSUPPORTED_REASON };
      }
      return { supported: true, sync: linux };
    case "win32":
      return { supported: true, sync: windows };
    default:
      return { supported: false, reason: "Cloud sync is not available on this computer yet." };
  }
}
