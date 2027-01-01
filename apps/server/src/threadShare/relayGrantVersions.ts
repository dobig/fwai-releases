import type { ThreadId } from "@t3tools/contracts";
import { RELAY_SHARE_VERSION_MAX } from "@t3tools/contracts/relay";
import { ShareGrantsMessage } from "@t3tools/contracts/fwai/relayApi";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Orders this computer's pushes of each thread's grants on both paths, so the relay leaves an older
 * value that lands late unapplied. A thread's read is stamped under its lock for both paths, so a
 * later read never carries a smaller version; a new process starts above its outbox, and goes above
 * whatever the relay holds beyond what it sent last (a power loss, an older build's unversioned push).
 */
export interface RelayGrantVersions {
  /** Reads the thread and stamps the read with the next version, as one step. */
  readonly read: <A, E>(
    threadId: ThreadId,
    read: Effect.Effect<A, E>,
  ) => Effect.Effect<{ readonly value: A; readonly version: number }, E>;
  /** The relay holds `held` for the thread: whether this process must send it again above it. */
  readonly behind: (threadId: ThreadId, held: number) => boolean;
  /** Every later read goes above `version`. */
  readonly raise: (version: number) => Effect.Effect<void>;
}

export const makeRelayGrantVersions = (floor = 0): RelayGrantVersions => {
  let last = floor;
  // The newest version read per thread, sent or about to be.
  const issued = new Map<ThreadId, number>();
  // Per thread, so a slow read of one never holds up another's revoke; dropped once unused.
  const locks = new Map<ThreadId, { readonly lock: Semaphore.Semaphore; users: number }>();
  const lockOf = (threadId: ThreadId) =>
    Effect.sync(() => {
      const entry = locks.get(threadId) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
      entry.users += 1;
      locks.set(threadId, entry);
      return entry;
    });
  const release = (threadId: ThreadId, entry: { users: number }) =>
    Effect.sync(() => {
      entry.users -= 1;
      if (entry.users === 0) locks.delete(threadId);
    });
  return {
    read: (threadId, read) =>
      Effect.acquireUseRelease(
        lockOf(threadId),
        (entry) =>
          entry.lock.withPermits(1)(
            Effect.gen(function* () {
              const value = yield* read;
              last = Math.min(
                RELAY_SHARE_VERSION_MAX,
                Math.max(last + 1, yield* Clock.currentTimeMillis),
              );
              issued.set(threadId, last);
              return { value, version: last };
            }),
          ),
        (entry) => release(threadId, entry),
      ),
    // At the cap nothing can go above the relay's: sending again would only loop.
    behind: (threadId, held) =>
      held > (issued.get(threadId) ?? -1) && last < RELAY_SHARE_VERSION_MAX,
    raise: (version) =>
      Effect.sync(() => {
        last = Math.max(last, Math.min(version, RELAY_SHARE_VERSION_MAX - 1));
      }),
  };
};

/**
 * The highest version among the `share.grants` still in the channel's outbox: an unanswered one
 * goes again after a restart, so the new process's values must be above it. 0 when none.
 */
export const queuedGrantsVersion = (sql: SqlClient.SqlClient) =>
  sql<{ readonly version: unknown }>`
    SELECT MAX(CAST(json_extract(message_json, '$.body.version') AS INTEGER)) AS version
    FROM fwai_message_outbox WHERE type = ${ShareGrantsMessage.type}
  `.pipe(
    Effect.map((rows) => Number(rows[0]?.version ?? 0) || 0),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read the queued share versions", { cause }).pipe(Effect.as(0)),
    ),
  );
