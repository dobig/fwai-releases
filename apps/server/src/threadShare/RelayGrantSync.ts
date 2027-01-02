import {
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ThreadShare,
  type ThreadShareId,
  type ThreadShareStatus,
} from "@t3tools/contracts";
import type {
  RelayThreadGrantListResponse,
  RelayThreadGrantStatus,
  RelayThreadGrantSyncRequest,
  RelayThreadGrantSyncResponse,
  RelayThreadShareClaim,
} from "@t3tools/contracts/relay";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { readRelayConnection } from "../cloud/config.ts";
import * as RelayMessageChannel from "../fwai/relayMessages/RelayMessageChannel.ts";
import { ShareAcceptedSignal } from "../fwai/relayMessages/share/ShareAcceptedSignal.ts";
import * as ShareChannel from "../fwai/relayMessages/share/ShareChannel.ts";
import {
  makeShareChannelPath,
  type ShareChannelPath,
  type ShareChannelPathDeps,
} from "../fwai/relayMessages/share/ShareChannelPath.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { makeFwaiRelayEnvironmentClient } from "../relay/fwaiRelayEnvironmentClient.ts";
import { forkParked } from "../serverActivation.ts";
import { relayGrantPush, type RelayThreadCopy } from "./relayGrantPush.ts";
import {
  makeRelayGrantVersions,
  queuedGrantsVersion,
  type RelayGrantVersions,
} from "./relayGrantVersions.ts";
import * as ThreadShareService from "./ThreadShareService.ts";

/** The relay counts an environment online for six minutes after it last reported in. */
const RELAY_GRANT_POLL_INTERVAL = "3 minutes";
/**
 * Whether the poll still reports in while shares go on the message channel; its answer changes
 * nothing. Off: the relay judges an owner online from its channel mailbox (ShareReachability).
 */
const RELAY_GRANT_HEARTBEAT = false;

export class RelayGrantSyncError extends Schema.TaggedError<RelayGrantSyncError>()(
  "RelayGrantSyncError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Thread grant sync step '${this.operation}' failed`;
  }
}

const failedTo =
  (operation: string) =>
  (cause: unknown): RelayGrantSyncError =>
    new RelayGrantSyncError({ operation, cause });

export interface RelayGrantClient {
  /** Identifies the link; a new credential means a new link to reconcile from scratch. */
  readonly key: string;
  readonly sync: (
    threadId: ThreadId,
    payload: RelayThreadGrantSyncRequest,
  ) => Effect.Effect<RelayThreadGrantSyncResponse, RelayGrantSyncError>;
  readonly list: Effect.Effect<RelayThreadGrantListResponse, RelayGrantSyncError>;
}

export interface RelayGrantSyncDeps {
  /** Null while fwai Connect is not linked. */
  readonly connect: Effect.Effect<RelayGrantClient | null>;
  /** Threads that have shares here, so a new link learns about shares made while unlinked. */
  readonly listSharedThreadIds: Effect.Effect<ReadonlyArray<ThreadId>>;
  /** Null when the thread is gone, so its grants are removed; fails when it cannot be read. */
  readonly readThread: (
    threadId: ThreadId,
  ) => Effect.Effect<RelayThreadCopy | null, RelayGrantSyncError>;
  readonly setStatus: (input: {
    readonly threadId: ThreadId;
    readonly shareId: ThreadShareId;
    readonly status: ThreadShareStatus;
  }) => Effect.Effect<void, RelayGrantSyncError>;
  /** Records an invite link acceptance (#58); fails when the link no longer allows it. */
  readonly acceptClaim: (claim: RelayThreadShareClaim) => Effect.Effect<void, RelayGrantSyncError>;
  /** The relay took the thread's shares (`ShareAcceptedSignal`). */
  readonly accepted?: (threadId: ThreadId) => Effect.Effect<void>;
  /** A push got no answer: the relay may still apply it later. */
  readonly pushFailed?: (threadId: ThreadId) => Effect.Effect<void>;
  /** Whether the poll still reports in while the channel carries shares. */
  readonly heartbeat?: boolean;
  /** Shared with the channel path, so both stamp a thread's reads from one clock. */
  readonly versions?: RelayGrantVersions;
}

/** Pushes of one thread the relay may leave unapplied in a row before the poll tries again. */
const KEPT_RETRIES = 2;

/**
 * Keeps the relay's copy of this environment's thread shares (#20) current and applies the
 * statuses the relay decides, such as an org owner approving a whole-organization share.
 * Not safe for concurrent use; the layer runs it through one worker.
 */
export function makeRelayGrantSync(deps: RelayGrantSyncDeps) {
  // Threads the relay holds grants for, and threads whose last push failed.
  const known = new Set<ThreadId>();
  const dirty = new Set<ThreadId>();
  let reconciledKey: string | null = null;
  // The message channel carries shares: the poll does nothing (or only reports in).
  let channelActive = false;
  const versions = deps.versions ?? makeRelayGrantVersions();

  const apply = Effect.fnUntraced(function* (
    threadId: ThreadId,
    shares: ReadonlyArray<ThreadShare>,
    statuses: ReadonlyArray<RelayThreadGrantStatus>,
  ) {
    for (const { id, status } of statuses) {
      const share = shares.find((candidate) => candidate.id === id);
      if (share === undefined || share.status === status) continue;
      yield* deps.setStatus({ threadId, shareId: id, status }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record a share status from fwai Connect", {
            threadId,
            cause,
          }),
        ),
      );
    }
  });

  const acceptClaims = Effect.fnUntraced(function* (
    claims: ReadonlyArray<RelayThreadShareClaim> | undefined,
  ) {
    for (const claim of claims ?? []) {
      yield* deps.acceptClaim(claim).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record an invite link acceptance", {
            threadId: claim.threadId,
            cause,
          }),
        ),
      );
    }
  });

  const pushWith = Effect.fnUntraced(function* (
    client: RelayGrantClient,
    threadId: ThreadId,
    attempt = 0,
  ): Effect.fn.Return<void> {
    const read = yield* versions.read(threadId, deps.readThread(threadId)).pipe(Effect.option);
    if (read._tag === "None") {
      dirty.add(threadId);
      return;
    }
    const payload = relayGrantPush(read.value.value, read.value.version);
    const { shares } = payload;
    const response = yield* client.sync(threadId, payload).pipe(Effect.option);
    if (response._tag === "None") {
      dirty.add(threadId);
      if (deps.pushFailed !== undefined) yield* deps.pushFailed(threadId);
      return;
    }
    // The relay kept what it had: a newer value, or one it cannot order. Send this one above it.
    const held = response.value.version;
    if (held !== undefined && held > read.value.version) {
      yield* versions.raise(held);
      if (attempt < KEPT_RETRIES) return yield* pushWith(client, threadId, attempt + 1);
      dirty.add(threadId);
      return;
    }
    dirty.delete(threadId);
    if (shares.length > 0) known.add(threadId);
    else known.delete(threadId);
    if (shares.length > 0 && deps.accepted !== undefined) yield* deps.accepted(threadId);
    yield* apply(threadId, shares, response.value.shares);
    yield* acceptClaims(response.value.claims);
  });

  const push = Effect.fn("RelayGrantSync.push")(function* (threadId: ThreadId) {
    const client = yield* deps.connect;
    if (client !== null) yield* pushWith(client, threadId);
  });

  const poll = Effect.fn("RelayGrantSync.poll")(function* () {
    const client = yield* deps.connect;
    if (client === null) return;
    if (channelActive) {
      if ((deps.heartbeat ?? RELAY_GRANT_HEARTBEAT) && known.size > 0) {
        yield* client.list.pipe(Effect.ignore);
      }
      return;
    }
    const reconcile = client.key !== reconciledKey;
    // Nothing to learn; the next share change pushes and starts polling again.
    if (!reconcile && known.size === 0 && dirty.size === 0) return;
    const listed = yield* client.list.pipe(Effect.option);
    if (listed._tag === "None") return;
    const byThread = new Map<ThreadId, Array<RelayThreadGrantStatus>>();
    for (const grant of listed.value.grants) {
      byThread.set(grant.threadId, [...(byThread.get(grant.threadId) ?? []), grant]);
    }
    if (reconcile) {
      // Shares may have changed while the relay could not be told; push local state for every
      // thread it holds grants for.
      known.clear();
      const local = yield* deps.listSharedThreadIds;
      for (const threadId of new Set([...byThread.keys(), ...local])) {
        yield* pushWith(client, threadId);
      }
      reconciledKey = client.key;
    } else {
      for (const [threadId, statuses] of byThread) {
        known.add(threadId);
        const thread = yield* deps.readThread(threadId).pipe(Effect.orElseSucceed(() => null));
        yield* apply(threadId, thread?.shares ?? [], statuses);
      }
    }
    yield* acceptClaims(listed.value.claims);
    // A copy: a failed retry re-adds its thread, which would revisit it within this loop.
    for (const threadId of Array.from(dirty)) yield* pushWith(client, threadId);
  });

  /** Whether an event can change what the relay holds for its thread. */
  const affects = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "thread.shares-updated":
        return true;
      case "thread.settled":
      case "thread.archived":
      case "thread.deleted":
      case "thread.metadata-updated":
        return known.has(event.threadId);
      default:
        return false;
    }
  };

  return {
    push,
    poll,
    affects,
    setChannelActive: (active: boolean) => {
      channelActive = active;
    },
    /** The next poll pushes every thread again, as for a new link. */
    forgetLink: () => {
      reconciledKey = null;
    },
    /** Whether the current link has been reconciled from scratch; true while unlinked. */
    reconciled: Effect.map(
      deps.connect,
      (client) => client === null || client.key === reconciledKey,
    ),
    noteSent: (threadId: ThreadId, hasShares: boolean) => {
      if (hasShares) known.add(threadId);
      else known.delete(threadId);
    },
  };
}

const connectToRelay = readRelayConnection.pipe(
  Effect.flatMap((connection) =>
    connection === null
      ? Effect.succeed(null)
      : makeFwaiRelayEnvironmentClient(connection).pipe(
          Effect.map((client): RelayGrantClient => ({
            key: `${connection.url}\u0000${connection.environmentCredential}`,
            sync: (threadId, payload) =>
              client.fwaiThreadShares
                .syncThreadGrants({ params: { threadId }, payload })
                .pipe(Effect.timeout("10 seconds"), Effect.mapError(failedTo("sync"))),
            list: client.fwaiThreadShares
              .listThreadGrants()
              .pipe(Effect.timeout("10 seconds"), Effect.mapError(failedTo("list"))),
          })),
        ),
  ),
);

type SyncItem = { readonly type: "push"; readonly threadId: ThreadId } | { readonly type: "poll" };

/** The message channel, where this environment's stage registers `share.*` on it. */
export interface RelayGrantSyncChannel {
  readonly share: ShareChannel.ShareChannelService;
  readonly bound: Effect.Effect<boolean>;
  readonly send: ShareChannelPathDeps["send"];
  /** Each new complete binding; the one at start comes before this subscribes. */
  readonly bindings: Stream.Stream<unknown>;
  readonly reconnected: Stream.Stream<void>;
  readonly switchQuietMs?: number;
  readonly resendAfterFailureMs?: number;
}

export interface RelayGrantSyncRun<E> {
  readonly deps: Omit<RelayGrantSyncDeps, "accepted" | "pushFailed">;
  readonly events: Stream.Stream<OrchestrationV2DomainEvent, E>;
  readonly accepted: (threadId: ThreadId) => Effect.Effect<void>;
  readonly channel?: RelayGrantSyncChannel;
  readonly pollInterval?: Duration.Input;
  /** The highest share version still queued from an earlier process (`queuedGrantsVersion`). */
  readonly versionFloor?: Effect.Effect<number>;
}

type Control =
  | { readonly _tag: "Event"; readonly event: ShareChannel.ShareChannelEvent }
  | { readonly _tag: "Rebound" }
  | { readonly _tag: "Reconnected" };

/**
 * Runs the old push and poll through one worker and, where the channel takes shares, the path
 * that moves them onto it (`ShareChannelPath`).
 */
export const runRelayGrantSync = Effect.fn("RelayGrantSync.run")(function* <E>(
  run: RelayGrantSyncRun<E>,
) {
  let path: ShareChannelPath | null = null;
  const versions = makeRelayGrantVersions(
    run.versionFloor === undefined ? 0 : yield* run.versionFloor,
  );
  const sync = makeRelayGrantSync({
    ...run.deps,
    versions,
    accepted: run.accepted,
    pushFailed: (threadId) => (path === null ? Effect.void : path.failed(threadId)),
  });
  // Old pushes and polls queued or running, so the channel takes over only once none is.
  let inFlight = 0;
  let idle = Deferred.makeUnsafe<void>();
  Deferred.doneUnsafe(idle, Effect.void);
  const hold = () => {
    inFlight += 1;
    if (inFlight === 1) idle = Deferred.makeUnsafe<void>();
  };
  const release = Effect.sync(() => {
    inFlight -= 1;
    if (inFlight === 0) Deferred.doneUnsafe(idle, Effect.void);
  });
  const worker = yield* makeDrainableWorker((item: SyncItem) =>
    (item.type === "push" ? sync.push(item.threadId) : sync.poll()).pipe(Effect.ensuring(release)),
  );
  const enqueue = (item: SyncItem) =>
    Effect.sync(hold).pipe(Effect.andThen(worker.enqueue(item)), Effect.asVoid);

  const channel = run.channel;
  if (channel !== undefined && (yield* channel.share.registered)) {
    path = yield* makeShareChannelPath({
      share: channel.share,
      bound: channel.bound,
      send: channel.send,
      listSharedThreadIds: run.deps.listSharedThreadIds,
      readThread: run.deps.readThread,
      setStatus: run.deps.setStatus,
      acceptClaim: run.deps.acceptClaim,
      accepted: run.accepted,
      versions,
      old: {
        hold,
        push: (threadId) => worker.enqueue({ type: "push", threadId }).pipe(Effect.asVoid),
        inFlight: () => inFlight,
        drained: Effect.suspend(() => Deferred.await(idle)),
        setChannelActive: sync.setChannelActive,
        reconcile: Effect.sync(sync.forgetLink).pipe(Effect.andThen(enqueue({ type: "poll" }))),
        reconciled: sync.reconciled,
        noteSent: sync.noteSent,
      },
      ...(channel.switchQuietMs === undefined ? {} : { switchQuietMs: channel.switchQuietMs }),
      ...(channel.resendAfterFailureMs === undefined
        ? {}
        : { resendAfterFailureMs: channel.resendAfterFailureMs }),
    });
    const shares = path;
    yield* channel.share.bind(shares.status);
    // One at a time and in order: a conclusion never overtakes the reset that made it stale.
    const control = yield* Queue.unbounded<Control>();
    const events = yield* channel.share.subscribe;
    yield* Queue.offer(control, { _tag: "Rebound" });
    yield* forkParked(
      Stream.runForEach(events, (event) => Queue.offer(control, { _tag: "Event", event })),
    );
    yield* forkParked(
      Stream.runForEach(channel.bindings, () => Queue.offer(control, { _tag: "Rebound" })),
    );
    yield* forkParked(
      Stream.runForEach(channel.reconnected, () => Queue.offer(control, { _tag: "Reconnected" })),
    );
    yield* forkParked(
      Stream.fromQueue(control).pipe(
        Stream.runForEach((item) =>
          (item._tag === "Event"
            ? shares.onEvent(item.event)
            : item._tag === "Rebound"
              ? shares.rebound()
              : shares.reconnected()
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Thread shares on the message channel failed a step", { cause }),
            ),
          ),
        ),
      ),
    );
  }

  yield* forkParked(
    Stream.runForEach(run.events, (event) =>
      !sync.affects(event)
        ? Effect.void
        : path === null
          ? enqueue({ type: "push", threadId: event.threadId })
          : path.change(event.threadId),
    ),
  );
  const retryFailed = path === null ? Effect.void : path.retryFailed();
  yield* forkParked(
    enqueue({ type: "poll" }).pipe(
      Effect.andThen(retryFailed),
      Effect.repeat(Schedule.spaced(run.pollInterval ?? RELAY_GRANT_POLL_INTERVAL)),
    ),
  );
  return { mode: path === null ? Effect.succeed("old" as const) : path.mode };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadShares = yield* ThreadShareService.ThreadShareService;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const sql = yield* SqlClient.SqlClient;
    const signal = yield* Effect.serviceOption(ShareAcceptedSignal);
    const messages = yield* Effect.serviceOption(RelayMessageChannel.RelayMessageChannel);
    const binding = yield* Effect.serviceOption(RelayMessageChannel.RelayMessageBinding);
    const share = yield* ShareChannel.ShareChannel;
    yield* runRelayGrantSync({
      deps: {
        listSharedThreadIds: sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE json_array_length(payload_json, '$.shares') > 0
          ORDER BY updated_at DESC
        `.pipe(
          Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not list shared threads", { cause }).pipe(Effect.as([])),
          ),
        ),
        connect: connectToRelay.pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not reach fwai Connect for thread grants", { cause }).pipe(
              Effect.as(null),
            ),
          ),
        ),
        readThread: (threadId) =>
          Effect.all([
            threadShares
              .listForRelay(threadId)
              .pipe(
                Effect.catch((error) =>
                  error.reason === "thread_unavailable"
                    ? Effect.succeed(null)
                    : Effect.fail(failedTo("read_thread")(error)),
                ),
              ),
            threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
          ]).pipe(
            Effect.map(([listed, shell]): RelayThreadCopy | null =>
              listed === null ? null : { title: shell?.title ?? "", ...listed },
            ),
          ),
        setStatus: (input) =>
          threadShares.setStatus(input).pipe(Effect.mapError(failedTo("set_status"))),
        acceptClaim: (claim) =>
          threadShares.acceptClaim(claim).pipe(Effect.mapError(failedTo("accept_claim"))),
      },
      events: threads.streamDomainEvents,
      versionFloor: queuedGrantsVersion(sql),
      accepted: (threadId) =>
        Option.isSome(signal) ? signal.value.accepted(threadId) : Effect.void,
      ...(Option.isNone(messages)
        ? {}
        : {
            channel: {
              share,
              bound: Option.isNone(binding)
                ? Effect.succeed(false)
                : binding.value.peek.pipe(Effect.map((current) => current !== null)),
              send: (message, written) =>
                sql
                  .withTransaction(
                    messages.value.send(message).pipe(Effect.tap((id) => written(id))),
                  )
                  .pipe(Effect.mapError(failedTo("send"))),
              bindings: messages.value.bindings,
              reconnected: messages.value.reconnected,
            },
          }),
    });
  }),
);
