import type { ThreadShare, ThreadShareRevokedLink } from "@t3tools/contracts";
import type { RelayThreadGrantSyncRequest } from "@t3tools/contracts/relay";

const RELAY_TITLE_MAX_LENGTH = 512;

/** What the relay holds of a thread; `revokedLinks` absent reads as none. */
export interface RelayThreadCopy {
  readonly title: string;
  readonly shares: ReadonlyArray<ThreadShare>;
  readonly revokedLinks?: ReadonlyArray<ThreadShareRevokedLink>;
}

/**
 * A thread's grants as the old `PUT` and `share.grants` carry them, with the version their read
 * was stamped with (`RelayGrantVersions`). Revoked links go also with no shares left, as after an
 * archive, so the relay keeps them closed.
 */
export const relayGrantPush = (
  thread: RelayThreadCopy | null,
  version?: number,
): RelayThreadGrantSyncRequest => {
  const revokedLinks = thread?.revokedLinks ?? [];
  return {
    title: (thread?.title ?? "").slice(0, RELAY_TITLE_MAX_LENGTH),
    // A proposal grants nothing until the owner approves it, so the relay never sees one.
    shares: (thread?.shares ?? []).filter((share) => share.status !== "proposed"),
    ...(revokedLinks.length === 0 ? {} : { revokedLinks }),
    ...(version === undefined ? {} : { version }),
  };
};
