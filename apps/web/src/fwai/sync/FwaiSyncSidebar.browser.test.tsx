import {
  EnvironmentId,
  type FwaiSyncBindingView,
  type FwaiSyncDesktopBridge,
  ProjectId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

import { SidebarProjectFolderHeader } from "../../components/sidebar/SidebarProjectFolderHeader";
import { SidebarProjectScopeMenu } from "../../components/sidebar/SidebarProjectScopeMenu";
import { SidebarProvider } from "../../components/ui/sidebar";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { closeSyncDialog, syncDialogAtom } from "./desktopSyncState";

// A stage with cloud environments; without one (prod for now) cloud sync hides.
vi.stubEnv("VITE_T3CODE_FWAI_CLOUD_URL", "https://cloud.example.test");

const CLOUD = EnvironmentId.make("env-cloud");

function project(id: string): SidebarProjectSnapshot {
  const member = {
    id: ProjectId.make(id),
    environmentId: CLOUD,
    title: id,
    workspaceRoot: `/workspace/${id}`,
    physicalProjectKey: `${CLOUD}:/workspace/${id}`,
    environmentLabel: "Cloud",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  };
  return {
    ...member,
    projectKey: id,
    displayName: id,
    memberProjects: [member],
    memberProjectRefs: [{ environmentId: CLOUD, projectId: member.id }],
    groupedProjectCount: 1,
    environmentPresence: "remote-only",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    remoteEnvironmentLabels: ["Cloud"],
    pinned: false,
    archived: false,
  };
}

const synced = project("synced");
const plain = project("plain");

const view: FwaiSyncBindingView = {
  binding: {
    id: "binding0001",
    localPath: "/Users/me/synced",
    environmentId: CLOUD,
    remoteProjectId: "synced",
    remotePath: "/workspace/synced",
    ignores: [],
    uploadLimitBytesPerSecond: null,
    paused: false,
    createdAt: "2026-12-13T08:00:00.000Z",
    initialSyncedAt: "2026-12-13T08:05:00.000Z",
  },
  status: {
    bindingId: "binding0001",
    state: "synced",
    engineStatus: "watching",
    localConnected: true,
    cloudConnected: true,
    pendingFiles: 0,
    initialUpload: null,
    conflicts: [],
    problems: [],
    lastError: null,
    successfulCycles: 1,
    updatedAt: "2026-12-13T10:00:00.000Z",
  },
};

/** A desktop with one synced binding; the native menu answers `pick`. */
function installDesktop(pick: string | null) {
  const fwaiSync = {
    listBindings: vi.fn(async () => [view]),
    onStatus: () => () => undefined,
    onBindingsChanged: () => () => undefined,
    onEvent: () => () => undefined,
    listEvents: vi.fn(async () => []),
  } as unknown as FwaiSyncDesktopBridge;
  const showContextMenu = vi.fn(async () => pick);
  window.desktopBridge = { fwaiSync, showContextMenu } as unknown as NonNullable<
    typeof window.desktopBridge
  >;
  return {
    showContextMenu,
    [Symbol.dispose]: () => {
      delete window.desktopBridge;
      closeSyncDialog();
    },
  };
}

async function renderPicker(onOpenProjectSettings = vi.fn()) {
  const screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SidebarProjectScopeMenu
          scopeGroups={[synced, plain]}
          scopedProjectGroups={[]}
          projectScopeKeys={[]}
          showProjectEnvironments={false}
          primaryEnvironmentId={null}
          environmentMachineById={new Map()}
          keybindings={[]}
          onSetProjectScopeKeys={vi.fn()}
          onToggleProjectScopeKey={vi.fn()}
          onOpenProjectSettings={onOpenProjectSettings}
          onOpenAddProject={vi.fn()}
        />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  await userEvent.click(page.getByLabelText("Projects", { exact: true }));
  await expect.element(page.getByRole("option", { name: /plain/ })).toBeVisible();
  return screen;
}

describe("cloud sync in the default sidebar's project picker", () => {
  it("marks the synced project and offers the sync entry beside project settings", async () => {
    using desktop = installDesktop("fwai-sync:details");
    const onOpenProjectSettings = vi.fn();
    await using _screen = await renderPicker(onOpenProjectSettings);

    const row = page.getByRole("option", { name: /synced/ });
    await expect
      .element(row.getByTestId("fwai-sync-badge"))
      .toHaveAttribute("data-sync-state", "synced");
    await expect
      .element(page.getByRole("option", { name: /plain/ }).getByTestId("fwai-sync-badge"))
      .not.toBeInTheDocument();

    row.element().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
    await vi.waitFor(() => expect(desktop.showContextMenu).toHaveBeenCalled());
    const [items] = desktop.showContextMenu.mock.calls[0] as unknown as [
      ReadonlyArray<{ id: string; label: string }>,
    ];
    expect(items.map((item) => item.label)).toEqual(["Project settings", "Cloud sync…"]);
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(syncDialogAtom)).toEqual({
        kind: "details",
        bindingId: "binding0001",
      }),
    );
    expect(onOpenProjectSettings).not.toHaveBeenCalled();
  });

  it("still opens project settings from the menu, and offers to sync an unsynced project", async () => {
    using desktop = installDesktop("fwai-sync:project-settings");
    const onOpenProjectSettings = vi.fn();
    await using _screen = await renderPicker(onOpenProjectSettings);

    const row = page.getByRole("option", { name: /plain/ });
    row.element().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
    await vi.waitFor(() => expect(onOpenProjectSettings).toHaveBeenCalledWith(plain));
    const [items] = desktop.showContextMenu.mock.calls[0] as unknown as [
      ReadonlyArray<{ label: string }>,
    ];
    expect(items.map((item) => item.label)).toEqual([
      "Project settings",
      "Sync to a cloud environment…",
    ]);
  });

  it("keeps upstream's right click without the desktop bridge", async () => {
    const onOpenProjectSettings = vi.fn();
    await using _screen = await renderPicker(onOpenProjectSettings);
    page
      .getByRole("option", { name: /plain/ })
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
    expect(onOpenProjectSettings).toHaveBeenCalledWith(plain);
  });
});

describe("cloud sync on a boring-sidebar folder row", () => {
  it("keeps the marker in place when hovering reveals the new-thread button", async () => {
    using _desktop = installDesktop(null);
    await page.viewport(320, 400);
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <ul style={{ width: 280 }}>
          <SidebarProjectFolderHeader
            group={synced}
            collapsed={false}
            hiddenThreads={[]}
            onToggle={vi.fn()}
            onNewThread={vi.fn()}
            onContextMenu={vi.fn()}
            onDragProject={undefined}
            draggedProject={undefined}
            onDropProject={vi.fn()}
          />
        </ul>
      </AppAtomRegistryProvider>,
    );
    const badge = page.getByTestId("fwai-sync-badge");
    await expect.element(badge).toBeVisible();
    const before = badge.element().getBoundingClientRect();
    const plus = page.getByRole("button", { name: "New thread in synced" });

    await userEvent.hover(badge);
    await expect.element(plus).toBeVisible();
    const after = badge.element().getBoundingClientRect();
    expect(after.left).toBe(before.left);
    const plusRect = plus.element().getBoundingClientRect();
    expect(plusRect.left).toBeGreaterThanOrEqual(after.right);
  });
});
