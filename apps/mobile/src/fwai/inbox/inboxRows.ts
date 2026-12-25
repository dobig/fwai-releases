// fwai: how the Inbox lays out its items (dobig/fwai_code#473): what needs the user first, the
// rest after, and whether an item's computer can carry out its actions now.
import type {
  FwaiLocalDeviceId,
  FwaiNotificationComputer,
  FwaiNotificationEntry,
} from "@t3tools/contracts";

export type InboxSectionKey = "attention" | "earlier";

export interface InboxSection {
  readonly key: InboxSectionKey;
  /** Headed only when the Inbox shows both sections; a lone list needs no heading. */
  readonly headed: boolean;
  readonly items: ReadonlyArray<FwaiNotificationEntry>;
}

const newestFirst = (left: FwaiNotificationEntry, right: FwaiNotificationEntry) =>
  right.at.localeCompare(left.at);

export function inboxSections(items: ReadonlyArray<FwaiNotificationEntry>): InboxSection[] {
  const attention = items.filter((item) => item.kind === "action").sort(newestFirst);
  const earlier = items.filter((item) => item.kind === "info").sort(newestFirst);
  const headed = attention.length > 0 && earlier.length > 0;
  return [
    ...(attention.length > 0 ? [{ key: "attention" as const, headed, items: attention }] : []),
    ...(earlier.length > 0 ? [{ key: "earlier" as const, headed, items: earlier }] : []),
  ];
}

export const inboxItemKey = (item: FwaiNotificationEntry) => `${item.deviceId}/${item.id}`;

/**
 * Actions run on the item's computer, so they wait for it to be online. A computer the cloud no
 * longer lists counts as offline.
 */
export function inboxComputerOnline(
  computers: ReadonlyMap<FwaiLocalDeviceId, FwaiNotificationComputer>,
  item: FwaiNotificationEntry,
): boolean {
  return computers.get(item.deviceId)?.online === true;
}
