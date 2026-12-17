// fwai: Windows adapters for local commands (#454): PowerShell wrapping, a Job Object per command,
// and Windows paths. The command never passes through a command line: the script arrives as
// `-EncodedCommand` and reads the command from a variable it removes before running it.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- path adapters are pure win32 rules, not this host's Path.
import * as NodePath from "node:path";

import * as Duration from "effect/Duration";

import { fwaiWindowsJob } from "../../process/windowsJob.ts";
import type { FwaiLocalExecPlatform, FwaiLocalPathAdapter } from "./localExecPlatform.ts";
import { isExcludedEnv, NON_INTERACTIVE_ENV } from "./localExecPlatform.ts";
import { shellFromPath } from "./platform.ts";
import { PowerShellClixmlDecoder } from "./powershellClixml.ts";

/** Where the command reaches PowerShell; removed before the command runs. */
export const COMMAND_ENV = "FWAI_LOCAL_EXEC_COMMAND";

const quoted = (value: string) => `'${value.replace(/['\u2018\u2019\u201a\u201b]/gu, "$&$&")}'`;

/**
 * The script PowerShell runs. The exit code is the command's `exit` when it calls one; otherwise
 * a command whose last statement failed (`$?`) or threw exits with `$LASTEXITCODE` when a native
 * command set one, else 1; anything else exits 0, as a POSIX shell would.
 */
export function powershellScript(input: {
  readonly marker: string;
  readonly refreshPath: boolean;
}): string {
  const m = quoted(input.marker);
  return [
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText'; $PSStyle.Formatting.Error = ''; $PSStyle.Formatting.ErrorAccent = ''; $PSStyle.Formatting.Warning = '' }",
    "$__fwai_utf8 = New-Object System.Text.UTF8Encoding $false",
    "[Console]::OutputEncoding = $__fwai_utf8",
    "$OutputEncoding = $__fwai_utf8",
    `$__fwai_command = [Environment]::GetEnvironmentVariable('${COMMAND_ENV}')`,
    `[Environment]::SetEnvironmentVariable('${COMMAND_ENV}', $null)`,
    // A new terminal reads PATH from the registry; the server's copy may predate an install.
    ...(input.refreshPath
      ? [
          "$__fwai_sep = [IO.Path]::PathSeparator",
          "$env:PATH = (@([Environment]::GetEnvironmentVariable('PATH', 'Machine'), [Environment]::GetEnvironmentVariable('PATH', 'User'), $env:PATH) -join $__fwai_sep -split $__fwai_sep | Where-Object { $_ } | Select-Object -Unique) -join $__fwai_sep",
        ]
      : []),
    `[Console]::Out.Write(${m} + $env:PATH + ${m}); [Console]::Out.Flush()`,
    `[Console]::Error.Write(${m}); [Console]::Error.Flush()`,
    "$global:LASTEXITCODE = 0",
    "$global:__fwai_ok = $null",
    "$__fwai_threw = $false",
    "try {",
    // `$?` is only the last statement's inside the block; a command that cannot take the
    // trailing line (an unfinished pipeline) runs without it.
    "  try { $__fwai_block = [scriptblock]::Create($__fwai_command + \"`n\" + '$global:__fwai_ok = $?') }",
    "  catch { $__fwai_block = [scriptblock]::Create($__fwai_command) }",
    // Piped so objects are formatted as they come: the host formats only when the script ends,
    // and the `exit` below ends it first.
    "  . $__fwai_block | Out-Default",
    "} catch {",
    "  $__fwai_threw = $true",
    "  [Console]::Error.WriteLine(($_ | Out-String).TrimEnd())",
    "}",
    "$__fwai_last = if ($global:LASTEXITCODE -is [int]) { $global:LASTEXITCODE } else { 0 }",
    "if ($__fwai_threw -or $global:__fwai_ok -eq $false) { if ($__fwai_last -ne 0) { exit $__fwai_last } else { exit 1 } }",
    "exit 0",
  ].join("\n");
}

/** `-EncodedCommand` takes the script as base64 of UTF-16LE, so nothing in it is re-quoted. */
export const encodeCommand = (script: string) => Buffer.from(script, "utf16le").toString("base64");

/** Drops every casing of `key` but the one set last. */
function setEnv(env: Record<string, string>, key: string, value: string) {
  const upper = key.toUpperCase();
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === upper) delete env[name];
  }
  env[key] = value;
}

export const WINDOWS_PATHS: FwaiLocalPathAdapter = {
  baseDirectory: ({ base, syncedFolders, home }) => {
    if (base.type === "home") return home;
    const folder = syncedFolders.find((candidate) => candidate.bindingId === base.bindingId);
    if (folder === undefined) return null;
    return NodePath.win32.resolve(folder.localPath, ...base.subPath.split("/").filter(Boolean));
  },
  resolveCwd: ({ cwd, base, home }) => {
    if (cwd === undefined) return base;
    if (cwd === "~") return home;
    if (/^~[\\/]/u.test(cwd)) return NodePath.win32.resolve(home, cwd.slice(2));
    // `D:` alone is that drive's root, not the drive's last directory in some other shell.
    if (/^[A-Za-z]:$/u.test(cwd)) return `${cwd.toUpperCase()}\\`;
    // Drive letters, UNC, `\`-rooted (the base's drive), and relative with either slash.
    return NodePath.win32.resolve(base, cwd);
  },
};

export function windowsLocalExecPlatform(options: {
  readonly powershellPath: string;
}): FwaiLocalExecPlatform {
  const { powershellPath } = options;
  const shell = shellFromPath(powershellPath) === "pwsh" ? "pwsh" : "powershell";
  return {
    platform: "windows",
    shell: {
      shell,
      invocation: ({ command, marker, mode }) => ({
        executable: powershellPath,
        args: [
          "-NoLogo",
          // Profiles can be slow or print; registry PATH stands in for what a new terminal gets.
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-OutputFormat",
          "Text",
          "-EncodedCommand",
          encodeCommand(powershellScript({ marker, refreshPath: mode === "login" })),
        ],
        env: { [COMMAND_ENV]: command },
        stderrDecoder: new PowerShellClixmlDecoder(),
      }),
      environment: ({ base, loginPath, mode }) => {
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(base)) {
          if (value !== undefined && !isExcludedEnv(key.toUpperCase())) env[key] = value;
        }
        if (mode === "fallback" && loginPath !== null) setEnv(env, "Path", loginPath);
        for (const [key, value] of Object.entries({
          ...NON_INTERACTIVE_ENV,
          PYTHONIOENCODING: "utf-8",
        })) {
          setEnv(env, key, value);
        }
        return env;
      },
    },
    processTree: {
      // Not detached: the spawner's own fallback is `taskkill /T /F` while the shell runs.
      spawnOptions: { detached: false, killSignal: "SIGTERM", forceKillAfter: Duration.seconds(2) },
      track: fwaiWindowsJob,
    },
    paths: WINDOWS_PATHS,
  };
}
