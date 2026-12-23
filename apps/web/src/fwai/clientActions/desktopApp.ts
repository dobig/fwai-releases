// fwai: the desktop app's own abilities for an agent (updates, the `t3` command, the tray, the
// in-app browser, SSH), through the same bridge calls as its Settings.
import type { FwaiClientSshPorts } from "@t3tools/client-runtime/state/fwai-client-connections";
import type {
  FwaiClientActionAnswer,
  FwaiClientActionOutcome,
} from "@t3tools/client-runtime/state/fwai-client-actions";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  type DesktopBridge,
  type DesktopSshEnvironmentTarget,
  type DesktopSshPasswordPromptRequest,
  type EnvironmentId,
  type FwaiDesktopAppAction,
  type FwaiDesktopAppState,
  type FwaiDesktopBrowserAction,
  type FwaiDesktopBrowserState,
} from "@t3tools/contracts";

import { resolveDesktopUpdateButtonAction } from "../../components/desktopUpdate.logic";

export type FwaiDesktopActionBridge = Pick<
  DesktopBridge,
  | "getUpdateState"
  | "checkForUpdate"
  | "downloadUpdate"
  | "installUpdate"
  | "setUpdateChannel"
  | "cliCommand"
  | "fwaiTray"
  | "preview"
  | "discoverSshHosts"
  | "resolveSshHost"
  | "onSshPasswordPrompt"
  | "resolveSshPasswordPrompt"
>;

export const currentDesktopBridge = (): DesktopBridge => {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (bridge === undefined) throw new Error("This needs the desktop app.");
  return bridge;
};

const appAnswer = (state: FwaiDesktopAppState): FwaiClientActionOutcome => ({
  type: "ok",
  result: { action: "desktop_app", ...state },
});

/**
 * Installs the `t3` command as Settings' CLI row does, then adds it to PATH when it can; a PATH
 * failure keeps the install, which Settings offers to add to PATH again.
 */
async function installCli(bridge: FwaiDesktopActionBridge) {
  const installed = await bridge.cliCommand.install();
  if (installed.pathSetup === undefined || installed.pathSetup.added) return installed;
  return bridge.cliCommand.addToPath().catch(() => installed);
}

export async function runFwaiDesktopAppAction(
  bridge: FwaiDesktopActionBridge,
  request: FwaiDesktopAppAction,
): Promise<FwaiClientActionOutcome | FwaiClientActionAnswer> {
  switch (request.operation) {
    case "status": {
      const [updates, cli, tray] = await Promise.all([
        bridge.getUpdateState(),
        bridge.cliCommand.getState(),
        bridge.fwaiTray?.getWindowCloseBehavior(),
      ]);
      return appAnswer({ updates, cli, ...(tray === undefined ? {} : { tray }) });
    }
    case "update_check": {
      const { checked, state } = await bridge.checkForUpdate();
      return appAnswer({ updates: state, accepted: checked });
    }
    case "update_download": {
      const { accepted, state } = await bridge.downloadUpdate();
      return appAnswer({ updates: state, accepted });
    }
    case "update_install": {
      const updates = await bridge.getUpdateState();
      const version = updates.downloadedVersion;
      // As Settings' button, which also retries an install that failed.
      if (resolveDesktopUpdateButtonAction(updates) !== "install" || version === null) {
        throw new Error("No update is downloaded yet; run update_download first.");
      }
      // Installing quits this app, so the answer goes first.
      return {
        outcome: appAnswer({ updates, accepted: true, installing: true }),
        afterAnswer: () => void bridge.installUpdate(version).catch(() => undefined),
      };
    }
    case "set_update_channel": {
      if (request.channel === undefined) throw new Error("Give `channel`.");
      return appAnswer({ updates: await bridge.setUpdateChannel(request.channel) });
    }
    case "cli_install":
      return appAnswer({ cli: await installCli(bridge) });
    case "cli_uninstall":
      return appAnswer({ cli: await bridge.cliCommand.uninstall() });
    case "set_quit_on_window_close": {
      const tray = bridge.fwaiTray;
      if (tray === undefined) throw new Error("This desktop build has no tray settings.");
      if (request.quitOnWindowClose === undefined) throw new Error("Give `quitOnWindowClose`.");
      if (!(await tray.getWindowCloseBehavior()).supported) {
        throw new Error(
          "This system keeps its own window close behavior; there is no tray switch.",
        );
      }
      await tray.setQuitOnWindowClose(request.quitOnWindowClose);
      return appAnswer({ tray: await tray.getWindowCloseBehavior() });
    }
  }
}

const browserAnswer = (state: FwaiDesktopBrowserState): FwaiClientActionOutcome => ({
  type: "ok",
  result: { action: "desktop_browser", ...state },
});

/**
 * Clears one profile, or each known profile of this environment only: without a profile the
 * bridge would clear every partition of every environment.
 */
const clearEach = async (
  clear: (environmentId: EnvironmentId, profileId: string) => Promise<void>,
  environmentId: EnvironmentId,
  profileId: string | undefined,
  profileIds: () => ReadonlyArray<string>,
) => {
  for (const id of profileId === undefined ? profileIds() : [profileId]) {
    await clear(environmentId, id);
  }
};

export async function runFwaiDesktopBrowserAction(
  bridge: FwaiDesktopActionBridge,
  /** Every browser profile this app knows, the built-in ones included. */
  profileIds: () => ReadonlyArray<string>,
  request: FwaiDesktopBrowserAction,
  askingEnvironmentId: EnvironmentId,
): Promise<FwaiClientActionOutcome> {
  const preview = bridge.preview;
  const environmentId = request.environmentId ?? askingEnvironmentId;
  const port = () => {
    if (request.remotePort === undefined) throw new Error("Give `remotePort`.");
    return request.remotePort;
  };
  switch (request.operation) {
    case "port_forwards":
      return browserAnswer({ forwards: await preview.listPortForwards() });
    case "forward_port":
      return browserAnswer({ forward: await preview.forwardPort(environmentId, port()) });
    case "stop_port_forward":
      await preview.stopPortForward(environmentId, port());
      return browserAnswer({ forwards: await preview.listPortForwards() });
    case "clear_cookies":
      await clearEach(preview.clearCookies, environmentId, request.profileId, profileIds);
      return browserAnswer({ cleared: true });
    case "clear_cache":
      await clearEach(preview.clearCache, environmentId, request.profileId, profileIds);
      return browserAnswer({ cleared: true });
    case "import_sources":
      return browserAnswer({ sources: await preview.listBrowserImportSources() });
    case "import_cookies": {
      if (request.sourceId === undefined || request.sourceProfileDirectory === undefined) {
        throw new Error("Give `sourceId` and `sourceProfileDirectory` from `import_sources`.");
      }
      return browserAnswer({
        imported: await preview.importBrowserCookies({
          environmentId,
          sourceId: request.sourceId,
          sourceProfileDirectory: request.sourceProfileDirectory,
          targetProfileId: request.profileId ?? DEFAULT_BROWSER_PROFILE_ID,
        }),
      });
    }
  }
}

/** Whether a prompt is for `target`: the tunnel names its destination by alias, else hostname. */
const isPromptFor = (
  prompt: DesktopSshPasswordPromptRequest,
  target: DesktopSshEnvironmentTarget,
) =>
  (prompt.destination === target.alias.trim() || prompt.destination === target.hostname.trim()) &&
  (prompt.username === null || target.username === null || prompt.username === target.username);

/**
 * Answers the first password prompt for `target` while `run` runs; another for it means the
 * password was wrong, so it is cancelled and the connect fails rather than retrying the same
 * value. Prompts for other hosts are left to the person.
 */
export const fwaiDesktopSshPorts = (bridge: FwaiDesktopActionBridge): FwaiClientSshPorts => ({
  hosts: () => bridge.discoverSshHosts(),
  resolve: (alias) => bridge.resolveSshHost(alias),
  withPassword: async (target, password, run) => {
    let answered = false;
    const stop = bridge.onSshPasswordPrompt((prompt) => {
      if (!isPromptFor(prompt, target)) return;
      void bridge
        .resolveSshPasswordPrompt(prompt.requestId, answered ? null : password)
        .catch(() => undefined);
      answered = true;
    });
    try {
      return await run();
    } finally {
      stop();
    }
  },
});
