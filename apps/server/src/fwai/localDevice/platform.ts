// oxlint-disable-next-line effecttsgo/node-builtin-import -- candidate paths are pure win32 rules, not this host's Path.
import * as NodePath from "node:path";

import type { FwaiLocalArch, FwaiLocalPlatform, FwaiLocalShell } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * What differs between the computers a local server runs on: how this one is described to the
 * cloud. Local execution's shell wrapping, process-tree kill and path rules are in
 * localExecPlatform.ts and localExecWindows.ts.
 */
export interface FwaiLocalPlatformAdapter {
  readonly platform: FwaiLocalPlatform;
  /** The computer's name, OS version, architecture and shell. */
  readonly describe: Effect.Effect<
    FwaiLocalHostDescription,
    FwaiLocalPlatformUnsupportedError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
}

export interface FwaiLocalHostDescription {
  readonly name: string;
  readonly osVersion: string;
  readonly arch: FwaiLocalArch;
  readonly shell: FwaiLocalShell;
}

export class FwaiLocalPlatformUnsupportedError extends Schema.TaggedError<FwaiLocalPlatformUnsupportedError>()(
  "FwaiLocalPlatformUnsupportedError",
  { platform: Schema.String },
) {
  override get message() {
    return `Cloud environments cannot use this computer yet (${this.platform}).`;
  }
}

const SHELLS: Readonly<Record<string, FwaiLocalShell>> = {
  zsh: "zsh",
  bash: "bash",
  fish: "fish",
  sh: "sh",
  pwsh: "pwsh",
  powershell: "powershell",
};

/** `/bin/zsh` → `zsh`; anything unknown is `other`. */
export function shellFromPath(path: string | undefined): FwaiLocalShell | null {
  const name = path
    ?.trim()
    .split(/[\\/]/u)
    .pop()
    ?.replace(/\.exe$/iu, "")
    .toLowerCase();
  if (!name) return null;
  return SHELLS[name] ?? "other";
}

function archFrom(arch: string): FwaiLocalArch | null {
  return arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
}

const outputOf = Effect.fn("FwaiLocalPlatform.outputOf")(
  function* (command: string, args: ReadonlyArray<string>) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner.string(ChildProcess.make(command, args));
  },
  Effect.timeout("5 seconds"),
  Effect.orElseSucceed(() => null),
);

const firstLine = (command: string, args: ReadonlyArray<string>) =>
  outputOf(command, args).pipe(Effect.map((output) => output?.split("\n")[0]?.trim() || null));

/** Windows looks up variables case-insensitively; a copied environment does not. */
export function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const upper = key.toUpperCase();
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper && value !== undefined) return value;
  }
  return undefined;
}

/** pwsh on PATH or in its default folder, then Windows PowerShell, which every Windows has. */
export function windowsPowerShellCandidates(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const onPath = (envValue(env, "PATH") ?? "")
    .split(";")
    .map((dir) => dir.trim().replace(/^"(.*)"$/u, "$1"))
    .filter((dir) => NodePath.win32.isAbsolute(dir))
    .map((dir) => NodePath.win32.join(dir, "pwsh.exe"));
  const programFiles = envValue(env, "ProgramFiles") ?? "C:\\Program Files";
  const systemRoot = envValue(env, "SystemRoot") ?? "C:\\Windows";
  return [
    ...new Set([...onPath, NodePath.win32.join(programFiles, "PowerShell", "7", "pwsh.exe")]),
    NodePath.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ];
}

/** The PowerShell local commands run in: the first candidate that starts. */
export const windowsPowerShellPath = Effect.fn("FwaiLocalPlatform.windowsPowerShellPath")(
  function* (env: NodeJS.ProcessEnv) {
    const candidates = windowsPowerShellCandidates(env);
    for (const candidate of candidates.slice(0, -1)) {
      const ran = yield* firstLine(candidate, [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "'ok'",
      ]);
      if (ran === "ok") return candidate;
    }
    return candidates[candidates.length - 1] ?? "powershell.exe";
  },
);

/** The login shell in the passwd database, for when `$SHELL` is not set (a systemd service). */
export const passwdShell = Effect.gen(function* () {
  const user = (yield* HostProcess.Username) ?? (yield* HostProcess.UserId)?.toString();
  if (user === undefined) return null;
  const entry = yield* firstLine("getent", ["passwd", user]);
  return entry?.split(":")[6]?.trim() || null;
});

/** `10.0.22631` → `11 (10.0.22631)`: Windows 11 still reports 10.0, with builds from 22000. */
export function windowsVersionLabel(release: string): string {
  const [major, , build] = release.split(".").map(Number);
  if (major !== 10 || build === undefined || Number.isNaN(build)) return release;
  return `${build >= 22000 ? "11" : "10"} (${release})`;
}

/** `PRETTY_NAME` from /etc/os-release, e.g. `Ubuntu 24.04.1 LTS`. */
export function osReleaseName(text: string): string | null {
  const line = text.split("\n").find((candidate) => candidate.startsWith("PRETTY_NAME="));
  const value = line
    ?.slice("PRETTY_NAME=".length)
    .trim()
    .replace(/^(["'])(.*)\1$/u, "$2");
  return value || null;
}

/** Signs that this server runs inside WSL, where commands would not reach Windows itself. */
export const isWsl = (env: NodeJS.ProcessEnv, kernelRelease: string) =>
  Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) || /microsoft|wsl/iu.test(kernelRelease);

const macos: FwaiLocalPlatformAdapter = {
  platform: "macos",
  describe: Effect.gen(function* () {
    const arch = archFrom(yield* HostProcess.Architecture);
    if (arch === null) {
      return yield* new FwaiLocalPlatformUnsupportedError({
        platform: `darwin-${yield* HostProcess.Architecture}`,
      });
    }
    const environment = yield* HostProcess.Environment;
    return {
      // The name people set in System Settings, not the network host name.
      name:
        (yield* firstLine("scutil", ["--get", "ComputerName"])) ?? (yield* HostProcess.Hostname),
      osVersion:
        (yield* firstLine("sw_vers", ["-productVersion"])) ?? (yield* HostProcess.KernelRelease),
      arch,
      shell: shellFromPath(environment.SHELL) ?? "zsh",
    };
  }),
};

const supportedArch = Effect.gen(function* () {
  const arch = archFrom(yield* HostProcess.Architecture);
  if (arch !== null) return arch;
  return yield* new FwaiLocalPlatformUnsupportedError({
    platform: `${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`,
  });
});

const windows: FwaiLocalPlatformAdapter = {
  platform: "windows",
  describe: Effect.gen(function* () {
    const arch = yield* supportedArch;
    const environment = yield* HostProcess.Environment;
    const powershell = yield* windowsPowerShellPath(environment);
    return {
      name: envValue(environment, "COMPUTERNAME") || (yield* HostProcess.Hostname),
      osVersion: windowsVersionLabel(yield* HostProcess.KernelRelease),
      arch,
      shell: shellFromPath(powershell) === "pwsh" ? "pwsh" : "powershell",
    };
  }),
};

const linux: FwaiLocalPlatformAdapter = {
  platform: "linux",
  describe: Effect.gen(function* () {
    const arch = yield* supportedArch;
    const environment = yield* HostProcess.Environment;
    const osRelease = yield* outputOf("cat", ["/etc/os-release"]);
    const shellPath = environment.SHELL?.trim() || (yield* passwdShell);
    return {
      // The pretty name people may set, then the static one, then the kernel's.
      name:
        (yield* firstLine("hostnamectl", ["--pretty"])) ??
        (yield* firstLine("hostnamectl", ["--static"])) ??
        (yield* HostProcess.Hostname),
      osVersion:
        (osRelease === null ? null : osReleaseName(osRelease)) ??
        (yield* HostProcess.KernelRelease),
      arch,
      shell: shellFromPath(shellPath ?? undefined) ?? "bash",
    };
  }),
};

export function adapterFor(platform: NodeJS.Platform): FwaiLocalPlatformAdapter | null {
  switch (platform) {
    case "darwin":
      return macos;
    case "win32":
      return windows;
    case "linux":
      return linux;
    default:
      return null;
  }
}

/** Replaces this computer's adapter, so tests run the macOS path anywhere. */
export const PlatformAdapterOverride = Context.Reference<FwaiLocalPlatformAdapter | null>(
  "t3/fwai/localDevice/PlatformAdapterOverride",
  { defaultValue: () => null },
);
