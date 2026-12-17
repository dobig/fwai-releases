// fwai: what differs between computers when a cloud environment runs a command on one. Each
// platform gives a shell adapter, a process-tree adapter and a path adapter; the runner
// (shellCommandRunner.ts) is the same everywhere. macOS and Linux share the login shell, process
// group and POSIX paths here; Windows is in localExecWindows.ts, and localExecHost.ts picks one.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- path adapters are pure, per platform (posix here, win32 in localExecWindows.ts), not this host's Path.
import * as NodePath from "node:path";

import type {
  FwaiLocalExecBase,
  FwaiLocalPlatform,
  FwaiLocalShell,
  FwaiLocalSyncedFolder,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";

import { shellFromPath } from "./platform.ts";

export type FwaiLocalShellMode = "login" | "fallback";

export interface FwaiLocalShellInvocation {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  /** Added to the command's environment, e.g. the command itself where it cannot be an argument. */
  readonly env?: Readonly<Record<string, string>>;
  /** Turns what the shell writes to stderr into plain text, where it does not write plain text. */
  readonly stderrDecoder?: FwaiLocalStreamDecoder;
}

/** Fed each decoded chunk of a stream, then `end` once it closes. */
export interface FwaiLocalStreamDecoder {
  readonly push: (text: string) => string;
  readonly end: () => string;
}

/** A command's process tree held apart from its shell, where the OS needs that (Windows). */
export interface FwaiLocalProcessTree {
  /** Ends every process in the tree: on timeout, cancel, a link that stays away past its grace, or a failed start. */
  readonly terminate: () => void;
  /** Lets go of the tree without ending it: the command exited and may leave work running. */
  readonly close: () => void;
}

/** How a command is wrapped for the user's shell, and the environment it starts from. */
export interface FwaiLocalShellAdapter {
  readonly shell: FwaiLocalShell;
  /**
   * `login` runs the command as a new terminal would; `fallback` skips the login files, for when
   * they are too slow, and relies on `environment`'s PATH. Either way the shell prints `marker`
   * on stdout and stderr right before the command, so anything its startup files print can be
   * dropped; on stdout the PATH it ended up with sits between two markers.
   */
  readonly invocation: (input: {
    readonly command: string;
    readonly marker: string;
    readonly mode: FwaiLocalShellMode;
  }) => FwaiLocalShellInvocation;
  /** The server's environment without its own variables, made non-interactive. */
  readonly environment: (input: {
    readonly base: NodeJS.ProcessEnv;
    /** The PATH a login shell last reported; the fallback runs with it. */
    readonly loginPath: string | null;
    readonly mode: FwaiLocalShellMode;
  }) => Record<string, string>;
}

/** How the command's whole tree is ended on timeout, cancel or a link away past its grace. */
export interface FwaiLocalProcessTreeAdapter {
  /**
   * Spawn options under which closing the command's scope ends its tree: the signal first, then,
   * after `forceKillAfter`, a hard kill.
   */
  readonly spawnOptions: {
    readonly detached: boolean;
    readonly killSignal: "SIGTERM";
    readonly forceKillAfter: Duration.Duration;
  };
  /** Takes hold of the started shell's tree; undefined when it cannot, leaving the spawner's kill. */
  readonly track?: (pid: number) => FwaiLocalProcessTree | undefined;
}

/** How the cloud's `cwd` becomes a directory on this computer. */
export interface FwaiLocalPathAdapter {
  /** Where relative paths start: the synced folder (null when not synced here) or home. */
  readonly baseDirectory: (input: {
    readonly base: FwaiLocalExecBase;
    readonly syncedFolders: ReadonlyArray<FwaiLocalSyncedFolder>;
    readonly home: string;
  }) => string | null;
  /** `cwd` relative to `base` (with `/`), `~`-relative, or absolute here; not confined. */
  readonly resolveCwd: (input: {
    readonly cwd: string | undefined;
    readonly base: string;
    readonly home: string;
  }) => string;
}

export interface FwaiLocalExecPlatform {
  readonly platform: FwaiLocalPlatform;
  readonly shell: FwaiLocalShellAdapter;
  readonly processTree: FwaiLocalProcessTreeAdapter;
  readonly paths: FwaiLocalPathAdapter;
}

const POSIX_SHELLS = new Set<FwaiLocalShell>(["zsh", "bash", "sh", "fish"]);

/** Variables the server runs with that commands must not inherit. */
const EXCLUDED_ENV = new Set([
  // The server's own directory; the shell sets these from the command's cwd.
  "PWD",
  "OLDPWD",
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "TMUX",
  "TMUX_PANE",
]);
export const isExcludedEnv = (key: string) =>
  key.startsWith("T3CODE_") || key.startsWith("VITE_") || EXCLUDED_ENV.has(key);

/** Nothing may wait on a prompt: stdin is closed and these keep tools from asking. */
export const NON_INTERACTIVE_ENV: Readonly<Record<string, string>> = {
  CI: "true",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_PAGER: "cat",
  PAGER: "cat",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
  HOMEBREW_NO_AUTO_UPDATE: "1",
};

const singleQuoted = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** The PATH printed between markers, then the marker on stderr, then the command. */
function posixScript(marker: string, fish: boolean) {
  const m = singleQuoted(marker);
  const announce = `printf '%s%s%s' ${m} "$PATH" ${m}; printf '%s' ${m} >&2`;
  return fish
    ? `${announce}; set -l __fwai_command $argv[1]; set -e argv; eval $__fwai_command`
    : `${announce}; __fwai_command=$1; shift; eval "$__fwai_command"`;
}

const PROCESS_GROUP: FwaiLocalProcessTreeAdapter = {
  // A detached child leads its own process group; the spawner signals `-pid` when the scope closes.
  spawnOptions: { detached: true, killSignal: "SIGTERM", forceKillAfter: Duration.seconds(2) },
};

const POSIX_PATHS: FwaiLocalPathAdapter = {
  baseDirectory: ({ base, syncedFolders, home }) => {
    if (base.type === "home") return home;
    const folder = syncedFolders.find((candidate) => candidate.bindingId === base.bindingId);
    if (folder === undefined) return null;
    return NodePath.posix.resolve(folder.localPath, ...base.subPath.split("/").filter(Boolean));
  },
  resolveCwd: ({ cwd, base, home }) => {
    if (cwd === undefined) return base;
    if (cwd === "~") return home;
    if (cwd.startsWith("~/")) return NodePath.posix.resolve(home, cwd.slice(2));
    if (NodePath.posix.isAbsolute(cwd)) return NodePath.posix.normalize(cwd);
    return NodePath.posix.resolve(base, ...cwd.split("/").filter(Boolean));
  },
};

/** The first of `candidates` commands can be wrapped for, else `fallback`. */
function posixShellPath(
  candidates: ReadonlyArray<string | null | undefined>,
  fallback: string,
): string {
  for (const candidate of candidates) {
    const path = candidate?.trim();
    const shell = shellFromPath(path);
    if (path && NodePath.posix.isAbsolute(path) && shell !== null && POSIX_SHELLS.has(shell)) {
      return path;
    }
  }
  return fallback;
}

/** The user's shell when it is one commands can be wrapped for, else zsh. */
export const macosShellPath = (shellEnv: string | undefined) =>
  posixShellPath([shellEnv], "/bin/zsh");

/** `$SHELL`, else the passwd entry's shell (`getent`), else bash. */
export const linuxShellPath = (shellEnv: string | undefined, passwdShell: string | null) =>
  posixShellPath([shellEnv, passwdShell], "/bin/bash");

export const macosLocalExecPlatform = (options: { readonly shellPath: string }) =>
  posixLocalExecPlatform("macos", options.shellPath);

/** Linux runs commands exactly as macOS does: login shell, process group, POSIX paths. */
export const linuxLocalExecPlatform = (options: { readonly shellPath: string }) =>
  posixLocalExecPlatform("linux", options.shellPath);

function posixLocalExecPlatform(
  platform: "macos" | "linux",
  shellPath: string,
): FwaiLocalExecPlatform {
  const shell = shellFromPath(shellPath) ?? (platform === "macos" ? "zsh" : "bash");
  return {
    platform,
    shell: {
      shell,
      invocation: ({ command, marker, mode }) => {
        const fish = shell === "fish";
        const script = posixScript(marker, fish);
        // Never `-i`: an interactive shell reads .zshrc, may wait on the terminal and prints more.
        const flags = mode === "login" ? ["-l", "-c"] : ["-c"];
        return {
          executable: shellPath,
          args: fish ? [...flags, script, command] : [...flags, script, "fwai-local-exec", command],
        };
      },
      environment: ({ base, loginPath, mode }) => {
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(base)) {
          if (value !== undefined && !isExcludedEnv(key)) env[key] = value;
        }
        if (mode === "fallback" && loginPath !== null) env.PATH = loginPath;
        env.SHELL = shellPath;
        // launchd and systemd start background services without a locale; UTF-8 output needs one.
        if (!env.LC_ALL && !env.LC_CTYPE && !env.LANG) {
          env.LC_CTYPE = platform === "macos" ? "en_US.UTF-8" : "C.UTF-8";
        }
        return { ...env, ...NON_INTERACTIVE_ENV };
      },
    },
    processTree: PROCESS_GROUP,
    paths: POSIX_PATHS,
  };
}
