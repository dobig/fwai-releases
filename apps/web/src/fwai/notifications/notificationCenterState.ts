import {
  createFwaiNotificationAtoms,
  FWAI_NOTIFICATION_SUBSCRIBE_INPUT,
  type FwaiNotificationCenterView,
  fwaiNotificationCenterView,
} from "@t3tools/client-runtime/state/fwai-notifications";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  FwaiNotificationActInput,
  FwaiNotificationCenterSnapshot,
  FwaiNotificationRef,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";

const fwaiNotifications = createFwaiNotificationAtoms(connectionAtomRuntime);

/** An environment that cannot answer (an older server) is no cloud environment. */
const NOT_CLOUD: FwaiNotificationCenterSnapshot = { cloud: false, computers: [], items: [] };

/**
 * Every computer's items, from the account's cloud environment among this client's own live
 * environments; shared environments are someone else's.
 */
export const notificationCenterViewAtom = Atom.make((get): FwaiNotificationCenterView => {
  const sources = [...get(liveShellEnvironmentIdsAtom)]
    .filter((environmentId) => !get(isSharedEnvironmentAtom(environmentId)))
    .map((environmentId) => {
      const result = get(
        fwaiNotifications.center({ environmentId, input: FWAI_NOTIFICATION_SUBSCRIBE_INPUT }),
      );
      return {
        environmentId,
        snapshot: AsyncResult.isSuccess(result)
          ? result.value
          : AsyncResult.isFailure(result)
            ? NOT_CLOUD
            : null,
      };
    });
  return fwaiNotificationCenterView(sources);
}).pipe(Atom.withLabel("fwai-notifications:view"));

const QUIET = { reportFailure: false, reportDefect: false } as const;

/** Opening the list reads the info items it showed; best effort, the cloud's state shows anyway. */
async function markNotificationsRead(
  environmentId: EnvironmentId,
  items: ReadonlyArray<FwaiNotificationRef>,
) {
  if (items.length === 0) return;
  await runAtomCommand(
    appAtomRegistry,
    fwaiNotifications.markRead,
    { environmentId, input: { items } },
    QUIET,
  );
}

async function clearNotifications(
  environmentId: EnvironmentId,
  items: ReadonlyArray<FwaiNotificationRef>,
) {
  if (items.length === 0) return;
  await runAtomCommand(
    appAtomRegistry,
    fwaiNotifications.clear,
    { environmentId, input: { items } },
    QUIET,
  );
}

/** Asks the item's computer to act; fails with the cloud's reason (e.g. the computer is offline). */
async function actOnNotification(
  environmentId: EnvironmentId,
  input: FwaiNotificationActInput,
): Promise<void> {
  const result = await runAtomCommand(
    appAtomRegistry,
    fwaiNotifications.act,
    { environmentId, input },
    QUIET,
  );
  if (result._tag === "Success") return;
  const failure = squashAtomCommandFailure(result);
  throw failure instanceof Error ? failure : new Error(String(failure));
}

/** What the bell does in the cloud; tests pass their own. */
export interface NotificationActions {
  readonly markRead: typeof markNotificationsRead;
  readonly clear: typeof clearNotifications;
  readonly act: typeof actOnNotification;
}

export const cloudNotificationActions: NotificationActions = {
  markRead: markNotificationsRead,
  clear: clearNotifications,
  act: actOnNotification,
};

export interface NotificationCenterRequest {
  readonly open: boolean;
  /** The item a system notification or the tray asked for. */
  readonly focusId: string | null;
}

export const notificationCenterAtom = Atom.make<NotificationCenterRequest>({
  open: false,
  focusId: null,
}).pipe(Atom.keepAlive, Atom.withLabel("fwai-notifications:center"));

/** Opens the center when the desktop asks for it from a notification or the tray. */
export function listenForDesktopNotificationRequests(
  onRequest: (itemId: string | null) => void,
): () => void {
  const tray = typeof window === "undefined" ? undefined : window.desktopBridge?.fwaiTray;
  if (tray?.onOpenNotifications === undefined) return () => {};
  return tray.onOpenNotifications(onRequest);
}
