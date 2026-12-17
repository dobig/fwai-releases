// fwai: Windows' adapters as pure functions: how a command is wrapped for PowerShell, the exit
// code rule, Windows paths, and how the computer is described. shellCommandRunner.test.ts runs
// the same script in a real pwsh where one is installed.
import { describe, expect, it } from "vite-plus/test";

import { NON_INTERACTIVE_ENV } from "./localExecPlatform.ts";
import {
  COMMAND_ENV,
  encodeCommand,
  powershellScript,
  windowsLocalExecPlatform,
  WINDOWS_PATHS,
} from "./localExecWindows.ts";
import {
  envValue,
  isWsl,
  osReleaseName,
  windowsPowerShellCandidates,
  windowsVersionLabel,
} from "./platform.ts";

const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const platform = windowsLocalExecPlatform({ powershellPath: PWSH });
const decode = (base64: string) => Buffer.from(base64, "base64").toString("utf16le");

describe("Windows shell", () => {
  it("passes the command through the environment, never the command line", () => {
    const command = `Write-Output "it's 'quoted' ‘curly’ & | ; $x 中文"; git log --format='%h %s'`;
    const login = platform.shell.invocation({ command, marker: "__M__", mode: "login" });
    expect(login.executable).toBe(PWSH);
    expect(login.args).toContain("-NonInteractive");
    expect(login.args).toContain("-NoProfile");
    expect(login.args.at(-2)).toBe("-EncodedCommand");
    expect(login.args.join(" ")).not.toContain("Write-Output");
    expect(login.env).toEqual({ [COMMAND_ENV]: command });
    const script = decode(login.args.at(-1)!);
    expect(script).toBe(powershellScript({ marker: "__M__", refreshPath: true }));
    expect(script).toContain(`[Environment]::SetEnvironmentVariable('${COMMAND_ENV}', $null)`);
  });

  it("encodes the script as base64 of UTF-16LE, round-tripping any text", () => {
    const text = "Write-Output '你好 – ünïcode 🙂'";
    expect(decode(encodeCommand(text))).toBe(text);
  });

  it("refreshes PATH from the registry only in the login attempt", () => {
    const login = powershellScript({ marker: "M", refreshPath: true });
    const fallback = powershellScript({ marker: "M", refreshPath: false });
    expect(login).toContain("GetEnvironmentVariable('PATH', 'Machine')");
    expect(fallback).not.toContain("'Machine'");
  });

  it("prints the marker and PATH before the command, quoting the marker", () => {
    const script = powershellScript({ marker: "it's", refreshPath: false });
    expect(script).toContain("[Console]::Out.Write('it''s' + $env:PATH + 'it''s')");
    expect(script).toContain("[Console]::Error.Write('it''s')");
    expect(script.indexOf("Error.Write")).toBeLessThan(script.indexOf(". $__fwai_block"));
  });

  it("exits with `$LASTEXITCODE` or 1 when the last statement failed or threw, else 0", () => {
    const script = powershellScript({ marker: "M", refreshPath: false });
    // `$?` is read inside the block, right after the command's last statement.
    expect(script).toContain(`'$global:__fwai_ok = $?'`);
    expect(script).toContain(
      "if ($__fwai_threw -or $global:__fwai_ok -eq $false) { if ($__fwai_last -ne 0) { exit $__fwai_last } else { exit 1 } }",
    );
    expect(script.trimEnd().endsWith("exit 0")).toBe(true);
  });

  it("formats the command's objects before the explicit exit ends the script", () => {
    const script = powershellScript({ marker: "M", refreshPath: false });
    expect(script).toContain("  . $__fwai_block | Out-Default\n");
  });

  it("decodes each attempt's stderr from CLIXML with a fresh decoder", () => {
    const first = platform.shell.invocation({ command: "x", marker: "M", mode: "login" });
    const second = platform.shell.invocation({ command: "x", marker: "M", mode: "fallback" });
    expect(first.stderrDecoder).toBeDefined();
    expect(first.stderrDecoder).not.toBe(second.stderrDecoder);
  });

  it("makes the environment non-interactive, whatever the variables' casing", () => {
    const env = platform.shell.environment({
      base: {
        Path: "C:\\Windows\\system32",
        USERPROFILE: "C:\\Users\\ada",
        T3CODE_PORT: "3773",
        t3code_home: "x",
        Ci: "false",
      },
      loginPath: "C:\\Tools;C:\\Windows\\system32",
      mode: "fallback",
    });
    expect(env).toMatchObject(NON_INTERACTIVE_ENV);
    expect(env.CI).toBe("true");
    expect(env).not.toHaveProperty("Ci");
    expect(env.Path).toBe("C:\\Tools;C:\\Windows\\system32");
    expect(Object.keys(env).filter((key) => key.toUpperCase() === "PATH")).toEqual(["Path"]);
    expect(env).not.toHaveProperty("T3CODE_PORT");
    expect(env).not.toHaveProperty("t3code_home");
    expect(env.USERPROFILE).toBe("C:\\Users\\ada");
    expect(env.PYTHONIOENCODING).toBe("utf-8");
  });

  it("keeps the server's PATH in the login attempt, which refreshes it itself", () => {
    const env = platform.shell.environment({
      base: { Path: "C:\\Windows" },
      loginPath: "C:\\Tools",
      mode: "login",
    });
    expect(env.Path).toBe("C:\\Windows");
  });

  it("names Windows PowerShell when pwsh is not there", () => {
    const legacy = windowsLocalExecPlatform({
      powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    });
    expect(legacy.shell.shell).toBe("powershell");
    expect(platform.shell.shell).toBe("pwsh");
  });

  it("holds the command's tree in a job and keeps the spawner's taskkill as a fallback", () => {
    expect(platform.processTree.track).toBeTypeOf("function");
    expect(platform.processTree.spawnOptions.detached).toBe(false);
  });
});

describe("Windows paths", () => {
  const home = "C:\\Users\\Ada";
  const folder = "D:\\My Projects\\应用";
  const synced = [{ bindingId: "bindingapp01", remotePath: "/home/ada/app", localPath: folder }];
  const resolve = (cwd: string | undefined) =>
    WINDOWS_PATHS.resolveCwd({ cwd, base: folder, home });

  it("start relative paths at the synced folder, or home when the project is not synced", () => {
    expect(
      WINDOWS_PATHS.baseDirectory({
        base: { type: "binding", bindingId: "bindingapp01", subPath: "packages/web app" },
        syncedFolders: synced,
        home,
      }),
    ).toBe("D:\\My Projects\\应用\\packages\\web app");
    expect(
      WINDOWS_PATHS.baseDirectory({ base: { type: "home" }, syncedFolders: synced, home }),
    ).toBe(home);
    expect(
      WINDOWS_PATHS.baseDirectory({
        base: { type: "binding", bindingId: "gonebinding", subPath: "" },
        syncedFolders: synced,
        home,
      }),
    ).toBeNull();
  });

  it("resolve either slash, `~`, drive letters, UNC and rooted paths", () => {
    expect(resolve(undefined)).toBe(folder);
    expect(resolve("packages/web")).toBe(`${folder}\\packages\\web`);
    expect(resolve("packages\\web")).toBe(`${folder}\\packages\\web`);
    expect(resolve("./docs/../src")).toBe(`${folder}\\src`);
    expect(resolve("../其他 项目")).toBe("D:\\My Projects\\其他 项目");
    expect(resolve("~")).toBe(home);
    expect(resolve("~/Desktop/草稿 1")).toBe(`${home}\\Desktop\\草稿 1`);
    expect(resolve("~\\Desktop")).toBe(`${home}\\Desktop`);
    expect(resolve("C:/Program Files/app")).toBe("C:\\Program Files\\app");
    expect(resolve("e:\\work")).toBe("e:\\work");
    expect(resolve("C:")).toBe("C:\\");
    expect(resolve("\\\\server\\share\\dir")).toBe("\\\\server\\share\\dir");
    expect(resolve("/tmp")).toBe("D:\\tmp");
  });
});

describe("describing a Windows or Linux computer", () => {
  it("looks for pwsh on PATH and in its folder before Windows PowerShell", () => {
    expect(
      windowsPowerShellCandidates({
        Path: 'C:\\Windows\\system32;"C:\\Program Files\\PowerShell\\7";relative;',
        SystemRoot: "C:\\WINDOWS",
      }),
    ).toEqual([
      "C:\\Windows\\system32\\pwsh.exe",
      "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ]);
  });

  it("reads variables whatever their casing", () => {
    expect(envValue({ Path: "a" }, "PATH")).toBe("a");
    expect(envValue({ COMPUTERNAME: "ADA-PC" }, "ComputerName")).toBe("ADA-PC");
    expect(envValue({}, "PATH")).toBeUndefined();
  });

  it("tells Windows 11 from 10 by build", () => {
    expect(windowsVersionLabel("10.0.22631")).toBe("11 (10.0.22631)");
    expect(windowsVersionLabel("10.0.19045")).toBe("10 (10.0.19045)");
    expect(windowsVersionLabel("6.3.9600")).toBe("6.3.9600");
  });

  it("reads the distribution's name from os-release", () => {
    expect(osReleaseName('NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\nID=ubuntu\n')).toBe(
      "Ubuntu 24.04.1 LTS",
    );
    expect(osReleaseName("PRETTY_NAME=Arch Linux\n")).toBe("Arch Linux");
    expect(osReleaseName("ID=alpine\n")).toBeNull();
  });

  it("knows when it runs inside WSL", () => {
    expect(isWsl({ WSL_DISTRO_NAME: "Ubuntu" }, "6.6.0")).toBe(true);
    expect(isWsl({}, "5.15.167.4-microsoft-standard-WSL2")).toBe(true);
    expect(isWsl({}, "6.8.0-45-generic")).toBe(false);
  });
});
