import type {
  EnvironmentId,
  FwaiSyncBindingStatus,
  FwaiSyncBindingView,
  FwaiSyncDesktopBridge,
  FwaiSyncEvent,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

import { ConfirmDialogHost } from "../../components/ConfirmDialogHost";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { FwaiSyncDialogHost } from "./FwaiSyncEntryPoints";
import { closeSyncDialog, openSyncDialog } from "./desktopSyncState";

/** With VITE_FWAI_SYNC_SHOTS=1, review screenshots land in the gitignored __screenshots__. */
async function shot(name: string) {
  if (import.meta.env.VITE_FWAI_SYNC_SHOTS !== "1") return;
  await page.screenshot({ path: `__screenshots__/sync-details/${name}.png` });
}

// A stage with cloud environments; without one (prod for now) cloud sync hides.
vi.stubEnv("VITE_T3CODE_FWAI_CLOUD_URL", "https://cloud.example.test");

const BINDING = "binding0001";

const baseStatus: FwaiSyncBindingStatus = {
  bindingId: BINDING,
  state: "synced",
  engineStatus: "watching",
  localConnected: true,
  cloudConnected: true,
  pendingFiles: 0,
  initialUpload: null,
  conflicts: [],
  problems: [],
  lastError: null,
  successfulCycles: 3,
  updatedAt: "2026-12-13T10:00:00.000Z",
};

const conflict: FwaiSyncEvent = {
  id: "event-1",
  bindingId: BINDING,
  at: "2026-12-13T09:00:00.000Z",
  type: "conflict-resolved",
  path: "notes.md",
  savedAs: "notes (conflict laptop).md",
  device: "laptop",
};

/** A desktop bridge whose pushes the test drives. */
function fakeBridge(status: Partial<FwaiSyncBindingStatus>, paused = false) {
  let view: FwaiSyncBindingView = {
    binding: {
      id: BINDING,
      localPath: "/Users/me/app",
      environmentId: "env-cloud" as EnvironmentId,
      remoteProjectId: "project-cloud",
      remotePath: "/workspace/app",
      ignores: ["node_modules"],
      uploadLimitBytesPerSecond: null,
      paused,
      createdAt: "2026-12-13T08:00:00.000Z",
      initialSyncedAt: "2026-12-13T08:05:00.000Z",
    },
    status: { ...baseStatus, ...status },
  };
  const statusListeners = new Set<(status: FwaiSyncBindingStatus) => void>();
  const changeListeners = new Set<() => void>();
  const listen =
    <T,>(set: Set<T>) =>
    (listener: T) => {
      set.add(listener);
      return () => set.delete(listener);
    };
  const bridge = {
    listBindings: vi.fn(async () => [view]),
    createBinding: vi.fn(),
    pauseBinding: vi.fn(async () => {
      view = { ...view, binding: { ...view.binding, paused: true } };
      for (const listener of changeListeners) listener();
    }),
    resumeBinding: vi.fn(async () => {
      view = { ...view, binding: { ...view.binding, paused: false } };
      for (const listener of changeListeners) listener();
    }),
    removeBinding: vi.fn(async () => undefined),
    flush: vi.fn(),
    setUploadLimit: vi.fn(async () => undefined),
    onStatus: listen(statusListeners),
    onBindingsChanged: listen(changeListeners),
    onAgentAccessRequest: () => () => undefined,
    resolveAgentAccess: vi.fn(),
    confirmDeletions: vi.fn(async () => undefined),
    discardDeletions: vi.fn(async () => undefined),
    setDeletionGuard: vi.fn(async () => undefined),
    listEvents: vi.fn(async () => [conflict]),
    onEvent: () => () => undefined,
  } satisfies FwaiSyncDesktopBridge;
  const push = (next: Partial<FwaiSyncBindingStatus>) => {
    view = { ...view, status: { ...view.status, ...next } };
    for (const listener of statusListeners) listener(view.status);
  };
  return { bridge, push };
}

async function renderDetails(sync: FwaiSyncDesktopBridge) {
  await using stack = new AsyncDisposableStack();
  window.desktopBridge = { fwaiSync: sync } as unknown as NonNullable<typeof window.desktopBridge>;
  stack.defer(() => {
    delete window.desktopBridge;
    closeSyncDialog();
  });
  openSyncDialog({ kind: "details", bindingId: BINDING });
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <FwaiSyncDialogHost />
        <ConfirmDialogHost />
      </AppAtomRegistryProvider>,
    ),
  );
  await expect.element(page.getByText("/Users/me/app", { exact: false })).toBeVisible();
  return stack.move();
}

describe("FwaiSyncDetailsDialog", () => {
  it("holds a mass deletion until the user brings the files back, then reads synced", async () => {
    const pending = {
      deletions: 40,
      total: 100,
      sample: ["src/a.ts"],
      since: baseStatus.updatedAt,
    };
    const { bridge, push } = fakeBridge({
      state: "paused",
      hold: { reason: "deletions", pending },
    });
    await using _screen = await renderDetails(bridge);

    await expect.element(page.getByText("40 deletions to confirm")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Bring the files back" }));
    expect(bridge.discardDeletions).toHaveBeenCalledWith(BINDING);

    push({ state: "synced", hold: null });
    await expect.element(page.getByText("Synced", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Bring the files back" }))
      .not.toBeInTheDocument();
  });

  it("pauses and resumes, and stops syncing only after confirmation", async () => {
    const { bridge } = fakeBridge({});
    await using _screen = await renderDetails(bridge);

    await userEvent.click(page.getByRole("button", { name: "Pause" }));
    expect(bridge.pauseBinding).toHaveBeenCalledWith(BINDING);
    await userEvent.click(page.getByRole("button", { name: "Resume" }));
    expect(bridge.resumeBinding).toHaveBeenCalledWith(BINDING);
    await expect.element(page.getByRole("button", { name: "Pause" })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Stop syncing" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }));
    expect(bridge.removeBinding).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Stop syncing" }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    expect(bridge.removeBinding).toHaveBeenCalledWith(BINDING);
  });

  it("lists settled conflicts and marks them handled and open again", async () => {
    const { bridge } = fakeBridge({});
    await using _screen = await renderDetails(bridge);

    await userEvent.click(page.getByRole("button", { name: "Conflicts (1)" }));
    await expect
      .element(page.getByText("yours saved as notes (conflict laptop).md", { exact: false }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Mark as handled" }));
    await expect
      .element(page.getByRole("button", { name: "Conflicts", exact: true }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Mark as open" }));
    await expect.element(page.getByRole("button", { name: "Conflicts (1)" })).toBeVisible();
  });

  it("restores the version a settled conflict kept outside the folder, once", async () => {
    const kept: FwaiSyncEvent = {
      id: "event-2",
      bindingId: BINDING,
      at: "2026-12-13T09:30:00.000Z",
      type: "conflict-resolved",
      path: "src/gen.ts",
      savedAs: null,
      device: "laptop",
      winner: "local",
      copy: { side: "cloud", id: "20261213T093000Z-0a0b0c0d" },
    };
    const eventListeners = new Set<(event: FwaiSyncEvent) => void>();
    const { bridge } = fakeBridge({});
    const restoreConflictCopy = vi.fn(async (_bindingId: string, eventId: string) => {
      for (const listener of eventListeners)
        listener({ ...kept, id: eventId, restoredAt: "2026-12-13T10:00:00.000Z" });
    });
    await using _screen = await renderDetails({
      ...bridge,
      listEvents: vi.fn(async () => [conflict, kept]),
      onEvent: (listener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      restoreConflictCopy,
    } as FwaiSyncDesktopBridge);

    await userEvent.click(page.getByRole("button", { name: "Conflicts (2)" }));
    await expect
      .element(
        page.getByText("this computer's version was kept and the cloud's saved for restoring", {
          exact: false,
        }),
      )
      .toBeVisible();
    await shot("conflicts-restore");
    await userEvent.click(page.getByRole("button", { name: "Restore the other version" }));
    expect(restoreConflictCopy).toHaveBeenCalledWith(BINDING, "event-2");
    await expect.element(page.getByRole("button", { name: "Restored" })).toBeDisabled();
    await shot("conflicts-restored");
  });
});
