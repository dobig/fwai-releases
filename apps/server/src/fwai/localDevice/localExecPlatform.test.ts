// fwai: the POSIX platform adapters' contract, checked for macOS and Linux, and which adapters
// each computer gets. Windows' adapters are in localExecWindows.test.ts.
import { describe, expect, it } from "vite-plus/test";

import { localExecPlatformFor, WSL_UNSUPPORTED_MESSAGE } from "./localExecHost.ts";
import {
  type FwaiLocalExecPlatform,
  linuxLocalExecPlatform,
  linuxShellPath,
  macosLocalExecPlatform,
  macosShellPath,
  NON_INTERACTIVE_ENV,
} from "./localExecPlatform.ts";

const PLATFORMS: ReadonlyArray<{
  readonly name: string;
  readonly platform: FwaiLocalExecPlatform;
  readonly home: string;
  readonly folder: string;
}> = [
  {
    name: "macOS",
    platform: macosLocalExecPlatform({ shellPath: "/bin/zsh" }),
    home: "/Users/ada",
    folder: "/Users/ada/My Projects/应用",
  },
  {
    name: "Linux",
    platform: linuxLocalExecPlatform({ shellPath: "/bin/bash" }),
    home: "/home/ada",
    folder: "/home/ada/My Projects/应用",
  },
];

describe.each(PLATFORMS)("$name adapters", ({ platform, home, folder }) => {
  const synced = [{ bindingId: "bindingapp01", remotePath: "/home/ada/app", localPath: folder }];

  it("start relative paths at the synced folder, or home when the project is not synced", () => {
    expect(
      platform.paths.baseDirectory({
        base: { type: "binding", bindingId: "bindingapp01", subPath: "" },
        syncedFolders: synced,
        home,
      }),
    ).toBe(folder);
    expect(
      platform.paths.baseDirectory({
        base: { type: "binding", bindingId: "bindingapp01", subPath: "packages/web" },
        syncedFolders: synced,
        home,
      }),
    ).toBe(`${folder}/packages/web`);
    expect(
      platform.paths.baseDirectory({ base: { type: "home" }, syncedFolders: synced, home }),
    ).toBe(home);
    expect(
      platform.paths.baseDirectory({
        base: { type: "binding", bindingId: "gonebinding", subPath: "" },
        syncedFolders: synced,
        home,
      }),
    ).toBeNull();
  });

  it("resolve relative, `~` and absolute cwds, spaces and non-ASCII included", () => {
    const resolve = (cwd: string | undefined) =>
      platform.paths.resolveCwd({ cwd, base: folder, home });
    expect(resolve(undefined)).toBe(folder);
    expect(resolve("packages/web")).toBe(`${folder}/packages/web`);
    expect(resolve("./docs/../src")).toBe(`${folder}/src`);
    expect(resolve("../其他 项目")).toBe(`${folder.replace(/\/[^/]+$/u, "")}/其他 项目`);
    expect(resolve("~")).toBe(home);
    expect(resolve("~/Desktop/草稿 1")).toBe(`${home}/Desktop/草稿 1`);
    expect(resolve("/tmp/a b")).toBe("/tmp/a b");
  });

  it("make the environment non-interactive and leave the server's own variables out", () => {
    const env = platform.shell.environment({
      base: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        T3CODE_PORT: "3773",
        VITE_DEV_SERVER_URL: "http://localhost",
        ELECTRON_RUN_AS_NODE: "1",
        LANG: "zh_CN.UTF-8",
        CI: "false",
      },
      loginPath: "/opt/homebrew/bin:/usr/bin:/bin",
      mode: "login",
    });
    expect(env).toMatchObject(NON_INTERACTIVE_ENV);
    expect(env.CI).toBe("true");
    expect(env.HOME).toBe(home);
    expect(env.LANG).toBe("zh_CN.UTF-8");
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env).not.toHaveProperty("T3CODE_PORT");
    expect(env).not.toHaveProperty("VITE_DEV_SERVER_URL");
    expect(env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
  });

  it("run the fallback with the last login PATH", () => {
    const env = platform.shell.environment({
      base: { PATH: "/usr/bin:/bin" },
      loginPath: "/opt/homebrew/bin:/usr/bin:/bin",
      mode: "fallback",
    });
    expect(env.PATH).toBe("/opt/homebrew/bin:/usr/bin:/bin");
  });
});

describe("macOS shell", () => {
  it("runs the command as a login shell's script argument, never interactive", () => {
    const platform = macosLocalExecPlatform({ shellPath: "/bin/zsh" });
    const login = platform.shell.invocation({ command: "echo 'hi'", marker: "M", mode: "login" });
    expect(login.executable).toBe("/bin/zsh");
    expect(login.args.slice(0, 2)).toEqual(["-l", "-c"]);
    expect(login.args.at(-1)).toBe("echo 'hi'");
    expect(login.args).not.toContain("-i");
    const fallback = platform.shell.invocation({ command: "ls", marker: "M", mode: "fallback" });
    expect(fallback.args[0]).toBe("-c");
    expect(fallback.args).not.toContain("-l");
  });

  it("uses the user's shell when commands can be wrapped for it, else zsh", () => {
    expect(macosShellPath("/opt/homebrew/bin/bash")).toBe("/opt/homebrew/bin/bash");
    expect(macosShellPath("/opt/homebrew/bin/fish")).toBe("/opt/homebrew/bin/fish");
    expect(macosShellPath("/opt/homebrew/bin/nu")).toBe("/bin/zsh");
    expect(macosShellPath("zsh")).toBe("/bin/zsh");
    expect(macosShellPath(undefined)).toBe("/bin/zsh");
  });
});

describe("Linux shell", () => {
  it("runs commands in a login shell, like macOS", () => {
    const platform = linuxLocalExecPlatform({ shellPath: "/usr/bin/bash" });
    expect(platform.platform).toBe("linux");
    expect(platform.shell.shell).toBe("bash");
    expect(platform.processTree.spawnOptions.detached).toBe(true);
    const login = platform.shell.invocation({ command: "ls", marker: "M", mode: "login" });
    expect(login.executable).toBe("/usr/bin/bash");
    expect(login.args.slice(0, 2)).toEqual(["-l", "-c"]);
  });

  it("takes $SHELL, then the passwd entry's shell, then bash", () => {
    expect(linuxShellPath("/usr/bin/zsh", "/bin/bash")).toBe("/usr/bin/zsh");
    expect(linuxShellPath(undefined, "/usr/bin/fish")).toBe("/usr/bin/fish");
    expect(linuxShellPath("", "/bin/sh")).toBe("/bin/sh");
    expect(linuxShellPath("/usr/bin/nu", "/usr/sbin/nologin")).toBe("/bin/bash");
    expect(linuxShellPath(undefined, null)).toBe("/bin/bash");
  });

  it("gives a service started without a locale a UTF-8 one", () => {
    const env = linuxLocalExecPlatform({ shellPath: "/bin/bash" }).shell.environment({
      base: { PATH: "/usr/bin" },
      loginPath: null,
      mode: "login",
    });
    expect(env.LC_CTYPE).toBe("C.UTF-8");
  });
});

describe("this computer's adapters", () => {
  const host = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, extra = {}) =>
    localExecPlatformFor({ platform, env, kernelRelease: "6.8.0-45-generic", ...extra });

  it("gives macOS, Linux and Windows each their own", () => {
    const mac = host("darwin", { SHELL: "/bin/bash" });
    expect(mac.type === "supported" && mac.platform.platform).toBe("macos");
    expect(mac.type === "supported" && mac.platform.shell.shell).toBe("bash");

    const linux = host("linux", {}, { passwdShell: "/usr/bin/zsh" });
    expect(linux.type === "supported" && linux.platform.platform).toBe("linux");
    expect(linux.type === "supported" && linux.platform.shell.shell).toBe("zsh");

    const pwsh = host(
      "win32",
      {},
      { powershellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
    );
    expect(pwsh.type === "supported" && pwsh.platform.platform).toBe("windows");
    expect(pwsh.type === "supported" && pwsh.platform.shell.shell).toBe("pwsh");
    const legacy = host(
      "win32",
      {},
      { powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
    );
    expect(legacy.type === "supported" && legacy.platform.shell.shell).toBe("powershell");

    expect(host("freebsd", {}).type).toBe("unsupported");
  });

  it("refuses a server inside WSL, saying why", () => {
    expect(host("linux", { WSL_DISTRO_NAME: "Ubuntu" })).toEqual({
      type: "unsupported",
      message: WSL_UNSUPPORTED_MESSAGE,
    });
    expect(
      localExecPlatformFor({
        platform: "linux",
        env: {},
        kernelRelease: "5.15.167.4-microsoft-standard-WSL2",
      }).type,
    ).toBe("unsupported");
  });
});
