import {
  type DesktopCliCommandState,
  type DesktopSshEnvironmentTarget,
  type DesktopSshPasswordPromptRequest,
  type DesktopUpdateState,
  EnvironmentId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type FwaiDesktopActionBridge,
  fwaiDesktopSshPorts,
  runFwaiDesktopAppAction,
  runFwaiDesktopBrowserAction,
} from "./desktopApp";

const env = EnvironmentId.make("env-asking");

const updates = (patch: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.27",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  ...patch,
});

const cliState = (patch: Partial<DesktopCliCommandState> = {}): DesktopCliCommandState => ({
  supported: true,
  installedPath: null,
  onPath: false,
  launcherPath: null,
  ...patch,
});

/** A desktop bridge in memory that records what it was asked. */
const makeBridge = (options: {
  readonly update?: DesktopUpdateState;
  readonly traySupported?: boolean;
  readonly addToPathFails?: boolean;
}) => {
  const calls: Array<string> = [];
  let quit = false;
  let promptListener: ((prompt: DesktopSshPasswordPromptRequest) => void) | undefined;
  const answers: Array<[string, string | null]> = [];
  const bridge = {
    getUpdateState: async () => options.update ?? updates(),
    installUpdate: async (version?: string) => {
      calls.push(`install:${version}`);
      throw new Error("quit refused");
    },
    cliCommand: {
      getState: async () => cliState(),
      install: async () => {
        calls.push("cli:install");
        return cliState({
          installedPath: "/home/user/.local/bin/t3",
          pathSetup: { file: "~/.zshrc", added: false },
        });
      },
      addToPath: async () => {
        calls.push("cli:addToPath");
        if (options.addToPathFails) throw new Error("not writable");
        return cliState({
          installedPath: "/home/user/.local/bin/t3",
          pathSetup: { file: "~/.zshrc", added: true },
        });
      },
      uninstall: async () => cliState(),
    },
    fwaiTray: {
      getWindowCloseBehavior: async () => ({
        supported: options.traySupported ?? true,
        quitOnWindowClose: quit,
      }),
      setQuitOnWindowClose: async (value: boolean) => {
        calls.push(`tray:${value}`);
        quit = value;
      },
    },
    preview: {
      clearCookies: async (environmentId: string, profileId?: string) =>
        void calls.push(`cookies:${environmentId}:${profileId}`),
      clearCache: async (environmentId: string, profileId?: string) =>
        void calls.push(`cache:${environmentId}:${profileId}`),
      forwardPort: async (environmentId: EnvironmentId, remotePort: number) => ({
        environmentId,
        remotePort,
        localPort: remotePort,
      }),
      listPortForwards: async () => [],
      stopPortForward: async () => void calls.push("stop"),
    },
    onSshPasswordPrompt: (listener: (prompt: DesktopSshPasswordPromptRequest) => void) => {
      promptListener = listener;
      return () => {
        promptListener = undefined;
      };
    },
    resolveSshPasswordPrompt: async (requestId: string, password: string | null) => {
      answers.push([requestId, password]);
      if (requestId === "fails") throw new Error("expired");
    },
  } as unknown as FwaiDesktopActionBridge;
  const prompt = (requestId: string, destination: string, username: string | null = null) =>
    promptListener?.({ requestId, destination, username, prompt: "Password:", expiresAt: "" });
  return { bridge, calls, answers, prompt };
};

const devbox: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "10.0.0.5",
  username: "me",
  port: null,
};

describe("desktop app actions", () => {
  it("answers update_install first and installs the downloaded build after", async () => {
    const { bridge, calls } = makeBridge({
      update: updates({ status: "downloaded", downloadedVersion: "1.0.28" }),
    });
    const answer = await runFwaiDesktopAppAction(bridge, {
      action: "desktop_app",
      operation: "update_install",
    });
    if (!("afterAnswer" in answer)) throw new Error("expected the answer first");
    expect(answer.outcome).toMatchObject({ result: { installing: true } });
    expect(calls).toEqual([]);
    // A refused install must not escape as an unhandled rejection.
    answer.afterAnswer();
    await Promise.resolve();
    expect(calls).toEqual(["install:1.0.28"]);
  });

  it("retries an install that failed, as Settings does, and refuses with nothing downloaded", async () => {
    const retry = makeBridge({
      update: updates({ status: "error", errorContext: "install", downloadedVersion: "1.0.28" }),
    });
    const answer = await runFwaiDesktopAppAction(retry.bridge, {
      action: "desktop_app",
      operation: "update_install",
    });
    expect("afterAnswer" in answer).toBe(true);
    const nothing = makeBridge({ update: updates({ status: "available" }) });
    await expect(
      runFwaiDesktopAppAction(nothing.bridge, {
        action: "desktop_app",
        operation: "update_install",
      }),
    ).rejects.toThrow("update_download");
  });

  it("installs the t3 command onto PATH, and keeps the install when PATH fails", async () => {
    const ok = makeBridge({});
    const installed = await runFwaiDesktopAppAction(ok.bridge, {
      action: "desktop_app",
      operation: "cli_install",
    });
    expect(installed).toMatchObject({ result: { cli: { pathSetup: { added: true } } } });
    expect(ok.calls).toEqual(["cli:install", "cli:addToPath"]);
    const noPath = makeBridge({ addToPathFails: true });
    const kept = await runFwaiDesktopAppAction(noPath.bridge, {
      action: "desktop_app",
      operation: "cli_install",
    });
    expect(kept).toMatchObject({
      result: { cli: { installedPath: "/home/user/.local/bin/t3", pathSetup: { added: false } } },
    });
  });

  it("switches quit on window close on and off, and refuses where the system owns it", async () => {
    const { bridge, calls } = makeBridge({});
    const on = await runFwaiDesktopAppAction(bridge, {
      action: "desktop_app",
      operation: "set_quit_on_window_close",
      quitOnWindowClose: true,
    });
    expect(on).toMatchObject({ result: { tray: { quitOnWindowClose: true } } });
    await runFwaiDesktopAppAction(bridge, {
      action: "desktop_app",
      operation: "set_quit_on_window_close",
      quitOnWindowClose: false,
    });
    expect(calls).toEqual(["tray:true", "tray:false"]);
    const mac = makeBridge({ traySupported: false });
    await expect(
      runFwaiDesktopAppAction(mac.bridge, {
        action: "desktop_app",
        operation: "set_quit_on_window_close",
        quitOnWindowClose: true,
      }),
    ).rejects.toThrow("own window close behavior");
    expect(mac.calls).toEqual([]);
  });
});

describe("desktop browser actions", () => {
  it("clears each known profile of this environment only, or the one asked for", async () => {
    const { bridge, calls } = makeBridge({});
    const profiles = () => ["default", "incognito", "work"];
    await runFwaiDesktopBrowserAction(
      bridge,
      profiles,
      { action: "desktop_browser", operation: "clear_cookies" },
      env,
    );
    expect(calls).toEqual([
      "cookies:env-asking:default",
      "cookies:env-asking:incognito",
      "cookies:env-asking:work",
    ]);
    calls.length = 0;
    await runFwaiDesktopBrowserAction(
      bridge,
      profiles,
      { action: "desktop_browser", operation: "clear_cache", profileId: "work" },
      env,
    );
    expect(calls).toEqual(["cache:env-asking:work"]);
  });

  it("forwards the asking environment's port and stops it", async () => {
    const { bridge, calls } = makeBridge({});
    const started = await runFwaiDesktopBrowserAction(
      bridge,
      () => [],
      { action: "desktop_browser", operation: "forward_port", remotePort: 5173 },
      env,
    );
    expect(started).toMatchObject({
      result: { forward: { environmentId: env, remotePort: 5173 } },
    });
    await runFwaiDesktopBrowserAction(
      bridge,
      () => [],
      { action: "desktop_browser", operation: "stop_port_forward", remotePort: 5173 },
      env,
    );
    expect(calls).toEqual(["stop"]);
  });
});

describe("SSH password prompts", () => {
  it("answers only the target's prompt, once, and cancels a second one", async () => {
    const { bridge, answers, prompt } = makeBridge({});
    const ssh = fwaiDesktopSshPorts(bridge);
    await ssh.withPassword(devbox, "hunter2", async () => {
      prompt("other-host", "prod.example");
      prompt("wrong-user", "devbox", "root");
      prompt("first", "devbox", "me");
      prompt("second", "10.0.0.5");
      // A prompt that has already expired must not reject unhandled.
      prompt("fails", "devbox");
    });
    expect(answers).toEqual([
      ["first", "hunter2"],
      ["second", null],
      ["fails", null],
    ]);
    // After the connect, prompts are the person's again.
    prompt("later", "devbox");
    expect(answers).toHaveLength(3);
  });
});
