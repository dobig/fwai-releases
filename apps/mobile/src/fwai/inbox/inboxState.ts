// fwai: the Inbox tab's state (dobig/fwai_code#473). Every computer reports to the account's cloud
// environment, so the phone reads one place for all of them, also while a computer is offline.
import {
  createFwaiNotificationAtoms,
  FWAI_NOTIFICATION_SUBSCRIBE_INPUT,
  fwaiNotificationCenterView,
  notificationBadgeCount,
} from "@t3tools/client-runtime/state/fwai-notifications";
import type { FwaiNotificationCenterSnapshot } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { sharedEnvironmentAtom } from "../../state/sharing";
import { fwaiGroupApprovalsAtom } from "../confirmCards/confirmCardsState";

export const fwaiNotifications = createFwaiNotificationAtoms(connectionAtomRuntime);

/** An environment that cannot answer (an older server) is no cloud environment. */
const NOT_CLOUD: FwaiNotificationCenterSnapshot = { cloud: false, computers: [], items: [] };

/**
 * The cloud environment's center, found among the connected environments this account owns.
 * Mounted while the tab bar shows the Inbox badge, so the stream stays open with the app.
 */
export const inboxViewAtom = Atom.make((get) => {
  const sources = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (presentation.connection.phase !== "connected") continue;
    if (get(sharedEnvironmentAtom(environmentId))) continue;
    const result = get(
      fwaiNotifications.center({ environmentId, input: FWAI_NOTIFICATION_SUBSCRIBE_INPUT }),
    );
    sources.push({
      environmentId,
      snapshot: AsyncResult.isSuccess(result)
        ? result.value
        : AsyncResult.isFailure(result)
          ? NOT_CLOUD
          : null,
    });
  }
  return fwaiNotificationCenterView(sources);
}).pipe(Atom.withLabel("fwai-inbox:view"));

/**
 * What the Inbox tab's badge shows: every item that needs the user and every unread one, group AI
 * approvals included.
 */
export const inboxBadgeAtom = Atom.make((get): string | undefined => {
  const count =
    notificationBadgeCount(get(inboxViewAtom).items) + get(fwaiGroupApprovalsAtom).length;
  return count > 0 ? (count > 99 ? "99+" : String(count)) : undefined;
}).pipe(Atom.withLabel("fwai-inbox:badge"));
