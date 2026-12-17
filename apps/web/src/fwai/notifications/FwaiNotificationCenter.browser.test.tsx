import { RegistryContext } from "@effect/atom-react";
import {
  type FwaiNotificationCenterView,
  fwaiNotificationCenterView,
} from "@t3tools/client-runtime/state/fwai-notifications";
import {
  EnvironmentId,
  type FwaiDesktopTrayBridge,
  FwaiLocalDeviceId,
  type FwaiNotificationEntry,
} from "@t3tools/contracts";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

import { ConfirmDialogHost } from "../../components/ConfirmDialogHost";
import { SidebarMenu, SidebarProvider } from "../../components/ui/sidebar";
import { desktopSyncAtom, type DesktopSyncState } from "../sync/desktopSyncState";
import { FwaiNotificationBell } from "./FwaiNotificationCenter";
import { type NotificationActions, notificationCenterViewAtom } from "./notificationCenterState";

const CLOUD = EnvironmentId.make("env-cloud");
const WINDOWS = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
const SINCE = "2026-12-15T10:00:00.000Z";
const HOLD_ID = `sync-hold:binding0001:${SINCE}`;

const held: FwaiNotificationEntry = {
  id: HOLD_ID,
  kind: "action",
  at: SINCE,
  deviceId: WINDOWS,
  read: false,
  subject: {
    type: "sync-deletions-held",
    bindingId: "binding0001",
    folder: "fwai-sync-test",
    deletions: 40,
    total: 100,
  },
};
const conflict: FwaiNotificationEntry = {
  id: "sync-event:event-1",
  kind: "info",
  at: "2026-12-15T09:00:00.000Z",
  deviceId: WINDOWS,
  read: false,
  subject: {
    type: "sync-conflict-resolved",
    bindingId: "binding0001",
    folder: "fwai-sync-test",
    path: "notes.md",
    savedAs: "notes (conflict laptop).md",
  },
};

const view = (
  items: ReadonlyArray<FwaiNotificationEntry>,
  options: { readonly online?: boolean; readonly syncing?: boolean } = {},
): FwaiNotificationCenterView =>
  fwaiNotificationCenterView([
    {
      environmentId: CLOUD,
      snapshot: {
        cloud: true,
        computers: [
          {
            deviceId: WINDOWS,
            name: "windows-exp",
            online: options.online ?? true,
            syncing: options.syncing ?? true,
            lastSeenAt: SINCE,
          },
        ],
        items,
      },
    },
  ]);

const NO_DESKTOP_SYNC: DesktopSyncState = {
  available: false,
  loaded: true,
  views: [],
  events: [],
  unavailableReason: null,
};

const fakeActions = () =>
  ({
    markRead: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
    act: vi.fn(async () => undefined),
  }) satisfies NotificationActions;

async function renderBell(
  center: FwaiNotificationCenterView,
  actions: NotificationActions,
  tray?: FwaiDesktopTrayBridge,
) {
  await using stack = new AsyncDisposableStack();
  if (tray !== undefined) {
    window.desktopBridge = { fwaiTray: tray } as unknown as NonNullable<
      typeof window.desktopBridge
    >;
  }
  stack.defer(() => {
    delete window.desktopBridge;
  });
  const registry = AtomRegistry.make({
    initialValues: [
      [notificationCenterViewAtom, center],
      [desktopSyncAtom, NO_DESKTOP_SYNC],
    ],
  });
  stack.use(
    await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <SidebarMenu>
            <FwaiNotificationBell actions={actions} />
          </SidebarMenu>
        </SidebarProvider>
        <ConfirmDialogHost />
      </RegistryContext.Provider>,
    ),
  );
  return stack.move();
}

const bell = () => page.getByRole("button", { name: "Notifications" });
const heldRow = () => page.getByText("fwai-sync-test: 40 files deleted at once, sync paused");

describe("FwaiNotificationBell", () => {
  it("lists another computer's held deletion, labelled, and acts on it through the cloud", async () => {
    const actions = fakeActions();
    await using _screen = await renderBell(view([held, conflict]), actions);

    await expect.element(page.getByText("2", { exact: true })).toBeVisible();
    await userEvent.click(bell());
    await expect.element(heldRow()).toBeVisible();
    await expect.element(page.getByText("windows-exp ·", { exact: false }).first()).toBeVisible();
    await expect
      .element(page.getByText("yours was saved as notes (conflict laptop).md", { exact: false }))
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Delete in the cloud too" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }));
    expect(actions.act).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Bring the files back" }));
    expect(actions.act).toHaveBeenCalledWith(CLOUD, {
      deviceId: WINDOWS,
      id: HOLD_ID,
      action: "discardDeletions",
    });
  });

  it("says when the computer is offline and holds its buttons", async () => {
    await using _screen = await renderBell(view([held], { online: false }), fakeActions());
    await userEvent.click(bell());
    await expect.element(page.getByText("windows-exp (offline)", { exact: false })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Bring the files back" })).toBeDisabled();
    await expect
      .element(page.getByRole("button", { name: "Delete in the cloud too" }))
      .toBeDisabled();
  });

  it("reads info items in the cloud once the list closes, and clears them", async () => {
    const actions = fakeActions();
    await using _screen = await renderBell(view([conflict]), actions);

    await userEvent.click(bell());
    await userEvent.keyboard("{Escape}");
    expect(actions.markRead).toHaveBeenCalledWith(CLOUD, [{ deviceId: WINDOWS, id: conflict.id }]);

    await userEvent.click(bell());
    await userEvent.click(page.getByRole("button", { name: "Clear all" }));
    expect(actions.clear).toHaveBeenCalledWith(CLOUD, [{ deviceId: WINDOWS, id: conflict.id }]);
  });

  it("tells no cloud sync apart from nothing to show", async () => {
    await using _screen = await renderBell(view([], { syncing: false }), fakeActions());
    await userEvent.click(bell());
    await expect
      .element(page.getByText("No computer syncs a folder with your cloud environment yet."))
      .toBeVisible();
  });

  it("opens when the desktop asks from a notification or the tray", async () => {
    let ask: ((itemId: string | null) => void) | null = null;
    const tray: FwaiDesktopTrayBridge = {
      getWindowCloseBehavior: vi.fn(),
      setQuitOnWindowClose: vi.fn(),
      onOpenNotifications: (listener) => {
        ask = listener;
        return () => {
          ask = null;
        };
      },
    };
    await using _screen = await renderBell(view([held]), fakeActions(), tray);

    await expect.element(bell()).toBeVisible();
    ask!(HOLD_ID);
    await expect.element(heldRow()).toBeVisible();
  });
});
