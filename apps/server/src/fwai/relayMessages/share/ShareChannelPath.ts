import { ThreadId, type ThreadShareId, type ThreadShareStatus } from "@t3tools/contracts";
import {
  RELAY_MESSAGES_MAX_BODY_BYTES,
  RelayMessageRefusal,
  relayMessageJsonBytes,
  SHARE_REPORT_KEY,
  SHARE_REPORT_THREADS_MAX,
  ShareGrantsBody,
  ShareGrantsMessage,
  ShareReportMessage,
  type ShareStatusBody,
  shareThreadKey,
} from "@t3tools/contracts/fwai/relayApi";
import type { RelayThreadShareClaim } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { RelayGrantSyncError } from "../../../threadShare/RelayGrantSync.ts";
import { relayGrantPush, type RelayThreadCopy } from "../../../threadShare/relayGrantPush.ts";
import {
  makeRelayGrantVersions,
  type RelayGrantVersions,
} from "../../../threadShare/relayGrantVersions.ts";
import {
  ShareStatusRetry,
  ShareWriting,
  type ShareChannelEvent,
  type ShareChannelService,
} from "./ShareChannel.ts";

// fwai: until the relay accepts a `share.report`, shares go the old way and also on the channel,
// so its copy is never older. Then old pushes stop and the channel takes over once none can still
// land: a relay older than share versions cannot order an old push, and one landing after a
// revocation brings the share back.

/** The relay answers an old push within 9 s, so one that failed 10 s ago can no longer land. */
const SWITCH_QUIET_MS = 10_000;
/** After switching past a failed old push, every thread's grants go once more this much later. */
const RESEND_AFTER_FAILURE_MS = 30_000;

/** A status or invite acceptance this thread can never record; retrying cannot help. */
const PERMANENT_FAILURES = new Set(["link_closed", "chat_bot_bound", "settled"]);

export type ShareChannelMode = "old" | "switching" | "channel";

/** What the old path lends the channel path. */
export interface ShareOldPath {
  /** Counts an old push about to be queued, in the same step that read the mode. */
  readonly hold: () => void;
  /** Queues a push `hold` counted; it is uncounted when it ends. */
  readonly push: (threadId: ThreadId) => Effect.Effect<void>;
  /** Old pushes and polls queued or running. */
  readonly inFlight: () => number;
  /** Returns once nothing is queued or running on the old path. */
  readonly drained: Effect.Effect<void>;
  /** The poll stays quiet while the channel carries shares. */
  readonly setChannelActive: (active: boolean) => void;
  /** Reconcile everything on the old path again, now. */
  readonly reconcile: Effect.Effect<void>;
  /** The current link was reconciled; until then the old path's poll tries again. */
  readonly reconciled: Effect.Effect<boolean>;
  /** Which threads the relay holds grants for, so their renames and deletions are sent. */
  readonly noteSent: (threadId: ThreadId, hasShares: boolean) => void;
}

export interface ShareChannelPathDeps {
  readonly share: ShareChannelService;
  /** Fwai Connect is linked: the channel has a complete binding. */
  readonly bound: Effect.Effect<boolean>;
  /** Writes one message in a transaction of its own; `written` runs before it commits. */
  readonly send: (
    message: { readonly type: string; readonly key: string; readonly body: unknown },
    written: (id: string) => Effect.Effect<void>,
  ) => Effect.Effect<void, RelayGrantSyncError>;
  /** Most recently changed first. */
  readonly listSharedThreadIds: Effect.Effect<ReadonlyArray<ThreadId>>;
  readonly readThread: (
    threadId: ThreadId,
  ) => Effect.Effect<RelayThreadCopy | null, RelayGrantSyncError>;
  readonly setStatus: (input: {
    readonly threadId: ThreadId;
    readonly shareId: ThreadShareId;
    readonly status: ThreadShareStatus;
  }) => Effect.Effect<void, RelayGrantSyncError>;
  readonly acceptClaim: (claim: RelayThreadShareClaim) => Effect.Effect<void, RelayGrantSyncError>;
  readonly accepted: (threadId: ThreadId) => Effect.Effect<void>;
  readonly old: ShareOldPath;
  /** Shared with the old path, so both stamp a thread's reads from one clock. */
  readonly versions?: RelayGrantVersions;
  readonly switchQuietMs?: number;
  readonly resendAfterFailureMs?: number;
}

const encodeGrants = Schema.encodeUnknownEffect(ShareGrantsBody);

/** The thread-share failure under a step's error, if any. */
const reasonOf = (error: RelayGrantSyncError): string | undefined => {
  const { cause } = error;
  return typeof cause === "object" && cause !== null && "reason" in cause
    ? String(cause.reason)
    : undefined;
};

export const makeShareChannelPath = Effect.fn("ShareChannelPath.make")(function* (
  deps: ShareChannelPathDeps,
) {
  const scope = yield* Effect.scope;
  const quietMs = deps.switchQuietMs ?? SWITCH_QUIET_MS;
  const resendMs = deps.resendAfterFailureMs ?? RESEND_AFTER_FAILURE_MS;
  const versions = deps.versions ?? makeRelayGrantVersions();
  let mode: ShareChannelMode = "old";
  // The relay refused `share.*` as unsupported (or has no channel) since the last retry.
  let unsupported = false;
  let reportId: string | null = null;
  // Bumped on every reset, so a switch or resend begun before it lets go.
  let generation = 0;
  // A start counts as a failed old push: the previous process may have left one in flight.
  let lastFailureAt = yield* Clock.currentTimeMillis;
  let resendDue = true;
  // Threads whose old push failed: the relay may still apply it after a newer value.
  const failedThreads = new Set<ThreadId>();
  // The newest message per key; a conclusion about an older one says nothing new.
  const latest = new Map<string, string>();
  // Threads whose grants could not be written or were refused: written again on the next poll.
  const retry = new Set<ThreadId>();
  // A thread is read and written as one step, so an older read never lands after a newer one.
  const writes = yield* Semaphore.make(1);
  // The first binding is the start, which the old path's first poll already reconciles.
  let bindingsSeen = 0;

  const enter = (next: ShareChannelMode) => {
    mode = next;
    deps.old.setChannelActive(next === "channel");
  };

  /** The relay cannot take shares on the channel: the old path carries them, as before. */
  const fallBack = Effect.fn("ShareChannelPath.fallBack")(function* () {
    unsupported = true;
    yield* reset(true);
  });

  /** The message's id, or null when the channel refused it on the spot. */
  const write = Effect.fn("ShareChannelPath.write")(function* (
    type: string,
    key: string,
    body: unknown,
  ) {
    const writing: { refused: string | null } = { refused: null };
    let id: string | null = null;
    yield* deps
      .send({ type, key, body }, (written) =>
        Effect.sync(() => {
          if (writing.refused !== null) return;
          id = written;
          latest.set(key, written);
        }),
      )
      .pipe(Effect.provideService(ShareWriting, writing));
    if (writing.refused === RelayMessageRefusal.unsupported) yield* fallBack();
    return id as string | null;
  });

  /** The thread's whole current value on the channel; an empty list removes the relay's copy. */
  const sendGrants = Effect.fn("ShareChannelPath.sendGrants")(function* (threadId: ThreadId) {
    yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const read = yield* versions.read(threadId, deps.readThread(threadId));
        const grants = relayGrantPush(read.value, read.version);
        const { shares } = grants;
        const body = yield* encodeGrants({ threadId, ...grants });
        retry.delete(threadId);
        yield* write(ShareGrantsMessage.type, shareThreadKey(threadId), body);
        deps.old.noteSent(threadId, shares.length > 0);
      }),
    );
  });

  const trySendGrants = (threadId: ThreadId) =>
    sendGrants(threadId).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => retry.add(threadId)).pipe(
          Effect.andThen(
            Effect.logWarning("Could not send a thread's shares on the message channel", {
              threadId,
              cause,
            }),
          ),
        ),
      ),
    );

  const sendReport = Effect.fn("ShareChannelPath.sendReport")(function* () {
    const threadIds = (yield* deps.listSharedThreadIds).slice(0, SHARE_REPORT_THREADS_MAX);
    while (
      threadIds.length > 0 &&
      relayMessageJsonBytes({ threadIds }) > RELAY_MESSAGES_MAX_BODY_BYTES
    ) {
      threadIds.pop();
    }
    const id = yield* write(ShareReportMessage.type, SHARE_REPORT_KEY, { threadIds });
    if (id !== null) reportId = id;
  });

  const usable = Effect.gen(function* () {
    return !unsupported && (yield* deps.share.registered) && (yield* deps.bound);
  });

  /** Every shared thread's grants, then the report that lets the relay name the ones missing. */
  const resendAll = Effect.fn("ShareChannelPath.resendAll")(function* (
    withReport: boolean,
    also: ReadonlyArray<ThreadId> = [],
  ) {
    if (!(yield* deps.share.registered) || !(yield* deps.bound)) return;
    const threadIds = new Set([...(yield* deps.listSharedThreadIds), ...also]);
    for (const threadId of threadIds) yield* trySendGrants(threadId);
    if (withReport) {
      yield* sendReport().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not send the share report on the message channel", { cause }),
        ),
      );
    }
  });

  /** A share changed: the whole thread goes on the channel, or the old way while not switched. */
  const change = Effect.fn("ShareChannelPath.change")(function* (threadId: ThreadId) {
    // Decided and counted in one step, so a switch never begins while this push is queued.
    const onChannel = yield* Effect.sync(() => {
      if (mode === "channel") return true;
      deps.old.hold();
      return false;
    });
    if (!onChannel) yield* deps.old.push(threadId);
    if (onChannel || (yield* usable)) yield* trySendGrants(threadId);
  });

  const switchOver = Effect.fn("ShareChannelPath.switchOver")(function* (at: number) {
    for (;;) {
      yield* deps.old.drained;
      const now = yield* Clock.currentTimeMillis;
      const wait = lastFailureAt + quietMs - now;
      if (wait > 0) {
        yield* Effect.sleep(Duration.millis(wait));
        continue;
      }
      // Only the old reconcile clears what the relay holds for an earlier link of this computer.
      if (!(yield* deps.old.reconciled)) {
        yield* Effect.sleep(Duration.millis(quietMs));
        continue;
      }
      const switched = yield* Effect.sync(() => {
        if (generation !== at || mode !== "switching") return "gone" as const;
        if (deps.old.inFlight() > 0) return "again" as const;
        enter("channel");
        return "switched" as const;
      });
      if (switched === "gone") return;
      if (switched === "switched") break;
    }
    if (!resendDue) return;
    resendDue = false;
    const failedBefore = [...failedThreads];
    failedThreads.clear();
    // An old push that failed may still land after the channel's newer value; send them again.
    yield* Effect.sleep(Duration.millis(resendMs));
    if (generation === at && mode === "channel") yield* resendAll(true, failedBefore);
  });

  /** Back to the old path from the start, as after a link or an account switch. */
  const reset = Effect.fn("ShareChannelPath.reset")(function* (reconcileOld: boolean) {
    const wasOld = mode === "old";
    generation += 1;
    reportId = null;
    latest.clear();
    enter("old");
    if (reconcileOld && !wasOld) yield* deps.old.reconcile;
  });

  const onEvent = Effect.fn("ShareChannelPath.onEvent")(function* (event: ShareChannelEvent) {
    // Also when nothing waits on the channel: an idle path would not hear it until its next write.
    if (event._tag === "Unavailable") return yield* fallBack();
    const key =
      event.type === ShareReportMessage.type
        ? SHARE_REPORT_KEY
        : event.threadId === undefined
          ? null
          : shareThreadKey(event.threadId);
    if (key === null || latest.get(key) !== event.id) return;
    latest.delete(key);
    if (event._tag === "Accepted") {
      if (event.type !== ShareReportMessage.type || event.id !== reportId || mode !== "old") {
        return;
      }
      unsupported = false;
      mode = "switching";
      yield* switchOver(generation).pipe(Effect.forkIn(scope));
      return;
    }
    if (event.code === RelayMessageRefusal.unsupported) {
      yield* fallBack();
      return;
    }
    yield* Effect.logWarning("The relay refused a share message", {
      type: event.type,
      code: event.code,
    });
    if (event.id === reportId) reportId = null;
    if (event.threadId !== undefined) retry.add(event.threadId);
  });

  /** The poll's turn: grants that could not go out go again, as the old path's failed pushes do. */
  const retryFailed = Effect.fn("ShareChannelPath.retryFailed")(function* () {
    if (retry.size === 0 || (mode !== "channel" && !(yield* usable))) return;
    for (const threadId of Array.from(retry)) yield* trySendGrants(threadId);
  });

  /**
   * Start and every new binding: send everything again and wait for the report's answer. A new
   * binding also reconciles the old way before the switch: the relay may hold this computer's
   * grants under the account it was linked to before, which no report of this one names.
   */
  const rebound = Effect.fn("ShareChannelPath.rebound")(function* () {
    unsupported = false;
    const wasOld = mode === "old";
    yield* reset(true);
    if (bindingsSeen > 0 && wasOld) yield* deps.old.reconcile;
    bindingsSeen += 1;
    yield* resendAll(true);
  });

  /**
   * After a tunnel reconnect, try the channel again where the relay could not take shares. On the
   * channel, everything goes again as at start: a relay that was rolled back or had its switch
   * closed meanwhile, and is back before this computer noticed, never published what it took then
   * (an acceptance, an owner's decision); it answers each thread that differs.
   */
  const reconnected = Effect.fn("ShareChannelPath.reconnected")(function* () {
    if (mode === "channel") return yield* resendAll(true);
    if (mode !== "old" || reportId !== null) return;
    unsupported = false;
    yield* resendAll(true);
  });

  /** An old push got no answer; it may still land within the relay's 9 s. */
  const failed = Effect.fn("ShareChannelPath.failed")(function* (threadId: ThreadId) {
    lastFailureAt = yield* Clock.currentTimeMillis;
    resendDue = true;
    failedThreads.add(threadId);
  });

  /** The relay's status for one thread; any failure is retried by the channel. */
  const status = Effect.fn("ShareChannelPath.status")(
    function* (body: ShareStatusBody) {
      const threadId = ThreadId.make(body.threadId);
      // The relay holds a value this process did not send last: one it left unapplied, or
      // one from before a restart. The thread goes again above it once this status is recorded.
      const behind = body.version !== undefined && versions.behind(threadId, body.version);
      if (behind) yield* versions.raise(body.version!);
      const thread = yield* deps.readThread(threadId);
      const shares = (thread?.shares ?? []).filter((share) => share.status !== "proposed");
      if (shares.length === 0) {
        // The relay holds a copy this environment no longer has: remove it.
        yield* sendGrants(threadId);
        return;
      }
      const unless =
        (what: string) =>
        (
          effect: Effect.Effect<void, RelayGrantSyncError>,
        ): Effect.Effect<void, RelayGrantSyncError> =>
          effect.pipe(
            Effect.catchIf(
              (error: RelayGrantSyncError) => PERMANENT_FAILURES.has(reasonOf(error) ?? ""),
              (error: RelayGrantSyncError) =>
                Effect.logWarning(`Could not record ${what} from fwai Connect`, {
                  threadId,
                  reason: reasonOf(error),
                }),
            ),
          );
      for (const { id, status: next } of body.shares) {
        const share = shares.find((candidate) => candidate.id === id);
        if (share === undefined || share.status === next) continue;
        yield* deps.setStatus({ threadId, shareId: id, status: next }).pipe(unless("a status"));
      }
      for (const claim of body.claims) {
        if (claim.threadId !== threadId) continue;
        yield* deps.acceptClaim(claim).pipe(unless("an invite link acceptance"));
      }
      if (behind) yield* sendGrants(threadId);
      yield* deps.accepted(threadId);
    },
    Effect.mapError((cause) => new ShareStatusRetry({ cause })),
  );

  return {
    change,
    onEvent,
    rebound,
    reconnected,
    failed,
    status,
    retryFailed,
    /** For tests: the path in use. */
    mode: Effect.sync(() => mode),
  };
});

export type ShareChannelPath = Effect.Success<ReturnType<typeof makeShareChannelPath>>;
