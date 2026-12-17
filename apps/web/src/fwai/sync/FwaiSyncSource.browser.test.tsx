import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type FwaiSyncDesktopBridge } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

import { startFwaiDesktopSyncHost } from "./desktopSyncHost";
import {
  closeSyncDialog,
  desktopSyncAtom,
  desktopSyncControl,
  type DesktopSyncState,
} from "./desktopSyncState";
import { FwaiSyncBindDialog, syncTargetsAtom } from "./FwaiSyncBindDialog";

// A stage with cloud environments; without one (prod for now) cloud sync hides.
vi.stubEnv("VITE_T3CODE_FWAI_CLOUD_URL", "https://cloud.example.test");

const CLOUD = EnvironmentId.make("env-cloud");

function installDesktop(fwaiSync: Partial<FwaiSyncDesktopBridge>) {
  const pickFolder = vi.fn(async () => "/Users/me/my app");
  window.desktopBridge = { fwaiSync, pickFolder } as unknown as NonNullable<
    typeof window.desktopBridge
  >;
  return {
    fwaiSync: fwaiSync as FwaiSyncDesktopBridge,
    [Symbol.dispose]: () => {
      delete window.desktopBridge;
      closeSyncDialog();
    },
  };
}

describe("where the sync UI gets its data", () => {
  it("steers bindings over the bridge while the desktop app runs sync", () => {
    using desktop = installDesktop({ runsInServer: () => false });
    expect(desktopSyncControl()).toBe(desktop.fwaiSync);
  });

  it("steers bindings over the bridge on a desktop from before the switch", () => {
    using desktop = installDesktop({});
    expect(desktopSyncControl()).toBe(desktop.fwaiSync);
  });

  it("steers bindings through the local server once it runs sync", () => {
    using desktop = installDesktop({ runsInServer: () => true });
    const control = desktopSyncControl();
    expect(control).not.toBe(desktop.fwaiSync);
    expect(control).not.toBe(null);
  });

  it("has nothing to steer in a stage without cloud environments", () => {
    vi.stubEnv("VITE_T3CODE_FWAI_CLOUD_URL", "");
    try {
      using _desktop = installDesktop({ runsInServer: () => false });
      expect(desktopSyncControl()).toBe(null);
    } finally {
      vi.stubEnv("VITE_T3CODE_FWAI_CLOUD_URL", "https://cloud.example.test");
    }
  });

  it("has nothing to steer without the desktop app", () => {
    expect(desktopSyncControl()).toBe(null);
  });

  it("leaves agent tickets and flushes to the local server", () => {
    const onAgentAccessRequest = vi.fn(() => () => {});
    const onBindingsChanged = vi.fn(() => () => {});
    using _desktop = installDesktop({
      runsInServer: () => true,
      onAgentAccessRequest,
      onBindingsChanged,
    });
    startFwaiDesktopSyncHost()();
    expect(onAgentAccessRequest).not.toHaveBeenCalled();
    expect(onBindingsChanged).not.toHaveBeenCalled();
  });

  it("says why this computer cannot sync instead of offering to start", async () => {
    using desktop = installDesktop({ runsInServer: () => true });
    const unavailable: DesktopSyncState = {
      available: true,
      loaded: true,
      views: [],
      events: [],
      unavailableReason: "Cloud sync is not available on Windows yet.",
    };
    const registry = AtomRegistry.make({
      initialValues: [
        [syncTargetsAtom, [CLOUD]],
        [desktopSyncAtom, unavailable],
      ],
    });
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <FwaiSyncBindDialog sync={desktop.fwaiSync} environmentId={CLOUD} onClose={vi.fn()} />
      </RegistryContext.Provider>,
    );
    await expect
      .element(page.getByText("Cloud sync is not available on Windows yet."))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Choose…" }));
    await expect.element(page.getByLabelText("Local folder")).toHaveValue("/Users/me/my app");
    await expect.element(page.getByRole("button", { name: "Start syncing" })).toBeDisabled();
  });
});
