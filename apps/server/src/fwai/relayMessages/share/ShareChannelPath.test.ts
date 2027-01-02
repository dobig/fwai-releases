import { assert, it } from "@effect/vitest";
import {
  ThreadId,
  ThreadShareId,
  type OrchestrationV2DomainEvent,
  type ThreadShare,
  type ThreadShareRevokedLink,
  type ThreadShareStatus,
} from "@t3tools/contracts";
import {
  ShareGrantsMessage,
  ShareReportMessage,
  ShareStatusMessage,
  shareThreadKey,
  type RelayMessagesSyncRequest,
  type ShareGrantsBody,
  type ShareReportBody,
  type ShareStatusBody,
} from "@t3tools/contracts/fwai/relayApi";
import type { RelayThreadShareClaim } from "@t3tools/contracts/relay";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import createChannelTables from "../../../persistence/fwai/Migrations/027_RelayMessages.ts";
import {
  RelayGrantSyncError,
  runRelayGrantSync,
  type RelayGrantClient,
} from "../../../threadShare/RelayGrantSync.ts";
import * as RelayMessageChannel from "../RelayMessageChannel.ts";
import type { RelayBinding, RelaySyncOutcome } from "../RelayMessageCore.ts";
import * as RelayMessageTypes from "../RelayMessageTypes.ts";
import { ShareAcceptedSignal } from "./ShareAcceptedSignal.ts";
import * as ShareChannel from "./ShareChannel.ts";
import { shareDesktopMessages } from "./types.ts";

// The desktop's share sync over the real message channel, against a relay that keeps one copy of
// each thread's grants whichever path wrote it, as the relay's ThreadGrants does.

const RELAY_URL = "https://relay.example.test";
const bindingOf = (accountId: string): RelayBinding => ({
  relayUrl: RELAY_URL,
  accountId,
  credential: `cred-${accountId}`,
});
const thread = ThreadId.make("thread-a");
const other = ThreadId.make("thread-b");

const accountShare = (id: string, status: ThreadShareStatus = "active"): ThreadShare => ({
  id: ThreadShareId.make(id),
  target: { kind: "account", id: `user-${id}`, label: id },
  role: "viewer",
  requireApproval: false,
  status,
  grantedAt: "2026-12-01T00:00:00.000Z",
});

const sqlite = Layer.effect(
  SqlClient.SqlClient,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createChannelTables;
    return sql;
  }),
).pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

type ChannelMode = "ok" | "unsupported" | "notFound" | "down";
type OldMode = "ok" | "down" | "late";

interface Landing {
  readonly via: "old" | "channel";
  readonly threadId: string;
  readonly shareIds: ReadonlyArray<string>;
  readonly at: number;
  readonly account?: string;
}

/** The relay both paths write to, the computer's threads, and the clock-free knobs between. */
const makeRelay = Effect.gen(function* () {
  const landed = yield* Queue.unbounded<Landing>();
  const grants = new Map<string, Map<string, ThreadShareStatus>>();
  const state = {
    channel: "ok" as ChannelMode,
    old: "ok" as OldMode,
    /** The next channel request that carries no `share.grants` never answers. */
    hangNextPlain: false,
    /** How long after its client timed out a `late` PUT still lands. */
    lateMs: 9_500,
    /** Statuses the relay decides instead of the computer's, by share id. */
    decide: new Map<string, ThreadShareStatus>(),
    /** The next `share.grants` gets this final refusal. */
    refuseNextGrants: null as string | null,
    oldSyncCalls: 0,
    listCalls: 0,
  };
  const landings: Array<Landing> = [];
  const requests: Array<RelayMessagesSyncRequest> = [];
  const requestTimes: Array<number> = [];
  const outgoing: Array<unknown> = [];
  const statusSent: Array<ShareStatusBody> = [];
  // As the relay keeps them: a push at or below a thread's version is left unapplied.
  const versions = new Map<string, number>();

  /** The version the relay holds when it leaves a push of `version` unapplied, else null. */
  const kept = (threadId: string, version: number | undefined) => {
    const held = versions.get(threadId);
    if (version === undefined || held === undefined || version > held) {
      if (version !== undefined) versions.set(threadId, version);
      return null;
    }
    versions.set(threadId, Math.max(held, version + 1));
    return versions.get(threadId)!;
  };

  const land = (landing: Omit<Landing, "at">, shares: ReadonlyArray<ThreadShare>) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      landings.push({ ...landing, at });
      yield* Queue.offer(landed, { ...landing, at });
      const next = new Map(
        shares.map((share) => [share.id as string, state.decide.get(share.id) ?? share.status]),
      );
      if (next.size === 0) grants.delete(landing.threadId);
      else grants.set(landing.threadId, next);
      return next;
    });

  const holds = (threadId: string, shareId: string) => grants.get(threadId)?.has(shareId) === true;

  const statusFor = (threadId: string): ShareStatusBody => ({
    threadId: ThreadId.make(threadId),
    shares: [...(grants.get(threadId) ?? new Map())].map(([id, status]) => ({
      id: ThreadShareId.make(id),
      status,
    })),
    claims: [],
  });

  const uuid = SecureRandom.SecureRandom.pipe(
    Effect.flatMap((random) => random.uuidV4()),
    Effect.orDie,
    Effect.provide(SecureRandom.layerWebCrypto),
  );

  /** Queues `share.status` for the computer, as S1 does when its status differs. */
  const pushStatus = (body: ShareStatusBody) =>
    Effect.gen(function* () {
      statusSent.push(body);
      outgoing.push({
        id: yield* uuid,
        type: ShareStatusMessage.type,
        key: shareThreadKey(body.threadId),
        body,
      });
    });

  const transport = {
    sync: (_: RelayBinding, request: RelayMessagesSyncRequest) =>
      Effect.gen(function* () {
        requests.push(request);
        requestTimes.push(yield* Clock.currentTimeMillis);
        const sends = request.send as ReadonlyArray<{
          readonly id: string;
          readonly type: string;
          readonly body: unknown;
        }>;
        if (state.channel === "down") return { _tag: "Failed" } satisfies RelaySyncOutcome;
        if (state.channel === "notFound") return { _tag: "NotFound" } satisfies RelaySyncOutcome;
        if (state.hangNextPlain && !sends.some((m) => m.type === ShareGrantsMessage.type)) {
          state.hangNextPlain = false;
          return yield* Effect.never;
        }
        const results: Array<{ readonly id: string; readonly refused?: string }> = [];
        for (const message of sends) {
          if (state.channel === "unsupported") {
            results.push({ id: message.id, refused: "unsupported" });
            continue;
          }
          if (message.type === ShareGrantsMessage.type && state.refuseNextGrants !== null) {
            results.push({ id: message.id, refused: state.refuseNextGrants });
            state.refuseNextGrants = null;
            continue;
          }
          results.push({ id: message.id });
          if (message.type === ShareGrantsMessage.type) {
            const body = message.body as ShareGrantsBody;
            const held = kept(body.threadId, body.version);
            if (held !== null) {
              yield* pushStatus({ ...statusFor(body.threadId), version: held });
              continue;
            }
            const decided = yield* land(
              {
                via: "channel",
                threadId: body.threadId,
                shareIds: body.shares.map((share) => share.id),
                account: request.account,
              },
              body.shares,
            );
            const differs = body.shares.some((share) => decided.get(share.id) !== share.status);
            if (differs) yield* pushStatus(statusFor(body.threadId));
          }
          if (message.type === ShareReportMessage.type) {
            const listed = new Set<string>((message.body as ShareReportBody).threadIds);
            for (const held of grants.keys()) {
              if (!listed.has(held)) yield* pushStatus(statusFor(held));
            }
          }
        }
        const receive = outgoing.splice(0, 20);
        return {
          _tag: "Ok",
          response: { results, receive, more: outgoing.length > 0 },
        } satisfies RelaySyncOutcome;
      }),
  };

  const timedOut = new RelayGrantSyncError({ operation: "sync", cause: "timeout" });
  const client: RelayGrantClient = {
    key: "link-1",
    sync: (threadId, payload) =>
      Effect.gen(function* () {
        state.oldSyncCalls += 1;
        const shareIds = payload.shares.map((share) => share.id);
        if (state.old === "down") {
          yield* Effect.sleep("10 seconds");
          return yield* timedOut;
        }
        if (state.old === "late") {
          // The relay is slow: the client gives up at 10 s, the write lands afterwards anyway.
          // Unordered, as a relay before share versions lands it: what the quiet wait is for.
          yield* land({ via: "old", threadId, shareIds }, payload.shares).pipe(
            Effect.delay(Duration.millis(10_000 + state.lateMs)),
            Effect.forkDetach,
          );
          yield* Effect.sleep("10 seconds");
          return yield* timedOut;
        }
        const held = kept(threadId, payload.version);
        const decided =
          held === null
            ? yield* land({ via: "old", threadId, shareIds }, payload.shares)
            : (grants.get(threadId) ?? new Map<string, ThreadShareStatus>());
        return {
          shares: [...decided].map(([id, status]) => ({ id: ThreadShareId.make(id), status })),
          ...(held === null ? {} : { version: held }),
        };
      }),
    list: Effect.sync(() => {
      state.listCalls += 1;
      return {
        grants: [...grants].flatMap(([threadId, shares]) =>
          [...shares].map(([id, status]) => ({
            threadId: ThreadId.make(threadId),
            id: ThreadShareId.make(id),
            status,
          })),
        ),
        claims: [],
      };
    }),
  };

  /** Forgets the writes so far, so `nextLanding` waits for a new one. */
  const clearLandings = Queue.clear(landed).pipe(Effect.asVoid);
  /** Waits for the next write on the relay that matches. */
  const nextLanding = (matches: (landing: Landing) => boolean) =>
    Effect.gen(function* () {
      for (;;) {
        const landing = yield* Queue.take(landed);
        if (matches(landing)) return landing;
      }
    });

  return {
    grants,
    state,
    landings,
    requests,
    requestTimes,
    outgoing,
    statusSent,
    transport,
    client,
    holds,
    pushStatus,
    clearLandings,
    nextLanding,
    /** The version the relay holds for a thread; set, as a power loss leaves it above the clock. */
    versions,
  };
});

type Relay = Effect.Success<typeof makeRelay>;

/** The computer's threads, as ThreadShareService keeps them. */
const makeThreads = Effect.gen(function* () {
  const threads = new Map<
    ThreadId,
    { title: string; shares: Array<ThreadShare>; revokedLinks?: Array<ThreadShareRevokedLink> }
  >();
  const changes: Array<ThreadId> = [];
  const accepted: Array<RelayThreadShareClaim> = [];
  /** Each status or acceptance recorded from the relay. */
  const applied = yield* Queue.unbounded<string>();
  const faults = {
    /** The next status write fails, as a busy database would. */
    failStatusOnce: false,
    /** The next read of a thread fails. */
    failReadOnce: false,
    /** The next read of this thread waits for `release`. */
    holdRead: null as ThreadId | null,
  };
  const reading = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  return { threads, changes, accepted, applied, faults, reading, release };
});

type Threads = Effect.Success<typeof makeThreads>;

interface ComputerOptions {
  readonly registered?: boolean;
  readonly heartbeat?: boolean;
  readonly switchQuietMs?: number;
  readonly resendAfterFailureMs?: number;
  readonly account?: { current: RelayBinding | null };
}

/** One desktop process: the channel on its database, and RelayGrantSync over it. */
const startComputer = (
  relay: Relay,
  local: Threads,
  database: Context.Context<SqlClient.SqlClient>,
  options: ComputerOptions = {},
) =>
  Effect.gen(function* () {
    const account = options.account ?? { current: bindingOf("acct-a") };
    const reconnects = yield* PubSub.unbounded<void>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const shareContext = yield* Layer.build(ShareAcceptedSignal.layer);
    const share = Context.get(shareContext, ShareChannel.ShareChannel);
    const signal = Context.get(shareContext, ShareAcceptedSignal);
    const signalled = yield* signal.subscribe;
    const acceptedSignals = yield* Queue.unbounded<string>();
    yield* signalled.pipe(
      Stream.runForEach((threadId) => Queue.offer(acceptedSignals, threadId)),
      Effect.forkScoped,
    );
    const features =
      options.registered === false
        ? { types: [], undelivered: [] }
        : yield* shareDesktopMessages.pipe(Effect.provide(shareContext));
    const channelContext = yield* Layer.build(
      RelayMessageChannel.layer.pipe(
        Layer.provide([
          Layer.succeedContext(database),
          RelayMessageTypes.layer(features.types),
          Layer.succeed(RelayMessageChannel.RelayMessageBinding, {
            read: Effect.sync(() => account.current),
            peek: Effect.sync(() => account.current),
          }),
          Layer.succeed(RelayMessageChannel.RelayMessageTransport, relay.transport),
          Layer.succeed(RelayMessageChannel.RelayMessageReconnects, Stream.fromPubSub(reconnects)),
          SecureRandom.layerWebCrypto,
        ]),
      ),
    );
    const channel = Context.get(channelContext, RelayMessageChannel.RelayMessageChannel);
    const sql = Context.get(database, SqlClient.SqlClient);
    const changed = (threadId: ThreadId) =>
      Queue.offer(events, {
        type: "thread.shares-updated",
        threadId,
      } as OrchestrationV2DomainEvent).pipe(Effect.asVoid);
    const setShares = (threadId: ThreadId, shares: Array<ThreadShare>) =>
      Effect.gen(function* () {
        local.threads.set(threadId, {
          ...local.threads.get(threadId),
          title: `Title of ${threadId}`,
          shares,
        });
        local.changes.push(threadId);
        yield* changed(threadId);
      });
    const handle = yield* runRelayGrantSync({
      deps: {
        connect: Effect.sync(() => (account.current === null ? null : relay.client)),
        listSharedThreadIds: Effect.sync(() =>
          [...local.threads]
            .filter(([, value]) => value.shares.length > 0)
            .map(([threadId]) => threadId),
        ),
        readThread: (threadId) =>
          Effect.gen(function* () {
            if (local.faults.failReadOnce) {
              local.faults.failReadOnce = false;
              return yield* new RelayGrantSyncError({ operation: "read_thread", cause: "busy" });
            }
            const value = local.threads.get(threadId) ?? null;
            const snapshot = value === null ? null : { ...value, shares: [...value.shares] };
            if (local.faults.holdRead === threadId) {
              local.faults.holdRead = null;
              yield* Deferred.succeed(local.reading, undefined);
              yield* Deferred.await(local.release);
            }
            return snapshot;
          }),
        setStatus: ({ threadId, shareId, status }) =>
          Effect.gen(function* () {
            const current = local.threads.get(threadId);
            if (current === undefined) return;
            if (local.faults.failStatusOnce) {
              local.faults.failStatusOnce = false;
              return yield* new RelayGrantSyncError({ operation: "set_status", cause: "busy" });
            }
            yield* setShares(
              threadId,
              current.shares.map((candidate) =>
                candidate.id === shareId ? { ...candidate, status } : candidate,
              ),
            );
            yield* Queue.offer(local.applied, `${shareId}:${status}`);
          }),
        acceptClaim: (claim) =>
          Effect.gen(function* () {
            local.accepted.push(claim);
            yield* Queue.offer(local.applied, `claim:${claim.shareId}`);
          }),
        ...(options.heartbeat === undefined ? {} : { heartbeat: options.heartbeat }),
      },
      events: Stream.fromQueue(events),
      accepted: signal.accepted,
      channel: {
        share,
        bound: Effect.sync(() => account.current !== null),
        send: (message, written) =>
          sql
            .withTransaction(channel.send(message).pipe(Effect.tap((id) => written(id))))
            .pipe(
              Effect.mapError((cause) => new RelayGrantSyncError({ operation: "send", cause })),
            ),
        bindings: channel.bindings,
        reconnected: channel.reconnected,
        ...(options.switchQuietMs === undefined ? {} : { switchQuietMs: options.switchQuietMs }),
        ...(options.resendAfterFailureMs === undefined
          ? {}
          : { resendAfterFailureMs: options.resendAfterFailureMs }),
      },
    });
    return {
      channel,
      mode: handle.mode,
      setShares,
      acceptedSignals,
      reconnect: PubSub.publish(reconnects, undefined).pipe(Effect.asVoid),
      account,
    };
  });

/** A computer on its own fresh database, with `thread` shared with one account. */
const makeWorld = (options: ComputerOptions & { readonly before?: (relay: Relay) => void } = {}) =>
  Effect.gen(function* () {
    const relay = yield* makeRelay;
    options.before?.(relay);
    const local = yield* makeThreads;
    local.threads.set(thread, { title: "Fix login", shares: [accountShare("s1")] });
    const database = yield* Layer.build(sqlite);
    const computer = yield* startComputer(relay, local, database, options);
    return { relay, local, database, computer };
  });

const advance = (input: Duration.Input) => TestClock.adjust(input);

/** Steps the clock until the path is in `mode`, at most `limitMs`. */
const untilMode = (
  computer: { readonly mode: Effect.Effect<string> },
  mode: string,
  limitMs: number,
  stepMs = 1_000,
) =>
  Effect.gen(function* () {
    for (let waited = 0; waited < limitMs && (yield* computer.mode) !== mode; waited += stepMs) {
      yield* advance(Duration.millis(stepMs));
    }
    assert.strictEqual(yield* computer.mode, mode);
  });

/** Lets the startup exchange finish and the channel take over. */
const untilChannel = (computer: { readonly mode: Effect.Effect<string> }) =>
  untilMode(computer, "channel", 60_000);

const revoke = (
  computer: Effect.Success<ReturnType<typeof startComputer>>,
  threadId: ThreadId = thread,
) => computer.setShares(threadId, []);

/** When the relay last stopped holding the share, if it does not hold it now. */
const revokedAt = (relay: Relay, threadId: string = thread) =>
  relay.holds(threadId, "s1")
    ? null
    : (relay.landings.findLast((l) => l.threadId === threadId)?.at ?? null);

it.effect("starts on the old path, then moves to the channel once the relay takes the report", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    assert.strictEqual(yield* computer.mode, "old");
    yield* untilChannel(computer);
    // Both paths carried the startup copy; the relay holds the share either way.
    assert.isTrue(relay.landings.some((landing) => landing.via === "channel"));
    assert.isTrue(relay.landings.some((landing) => landing.via === "old"));
    assert.isTrue(relay.holds(thread, "s1"));
    const oldCalls = relay.state.oldSyncCalls;
    const start = yield* Clock.currentTimeMillis;
    yield* revoke(computer);
    yield* advance("0 millis");
    // Normal: at once, and on the channel only.
    assert.strictEqual(revokedAt(relay), start);
    assert.strictEqual(relay.landings.at(-1)?.via, "channel");
    assert.strictEqual(relay.state.oldSyncCalls, oldCalls);
  }).pipe(Effect.scoped),
);

it.effect("a revocation goes at once past a plain request that hangs", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    relay.state.hangNextPlain = true;
    yield* computer.channel.wake;
    yield* advance("1 second");
    const start = yield* Clock.currentTimeMillis;
    yield* revoke(computer);
    yield* advance("0 millis");
    assert.strictEqual(revokedAt(relay), start);
  }).pipe(Effect.scoped),
);

it.effect("after the relay recovers, a revocation lands within 70 seconds", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    relay.state.channel = "down";
    relay.state.old = "down";
    yield* revoke(computer);
    // Ten minutes of failures: the key's backoff is held at a minute while the revocation waits.
    yield* advance("10 minutes");
    assert.isTrue(relay.holds(thread, "s1"));
    relay.state.channel = "ok";
    relay.state.old = "ok";
    const recovered = yield* Clock.currentTimeMillis;
    yield* advance("70 seconds");
    const at = revokedAt(relay);
    assert.isNotNull(at);
    assert.isAtMost(at! - recovered, 70_000);
  }).pipe(Effect.scoped),
);

it.effect("a second revocation while the relay was failing goes at once", () =>
  Effect.gen(function* () {
    const { relay, local, computer } = yield* makeWorld();
    local.threads.set(other, { title: "Other", shares: [accountShare("s1")] });
    yield* computer.setShares(other, [accountShare("s1")]);
    yield* untilChannel(computer);
    relay.state.channel = "down";
    yield* revoke(computer);
    yield* advance("5 minutes");
    relay.state.channel = "ok";
    const start = yield* Clock.currentTimeMillis;
    yield* revoke(computer, other);
    yield* advance("0 millis");
    assert.strictEqual(revokedAt(relay, other), start);
    // The first one waits for nothing either: its key's order keeps it ahead.
    assert.isNotNull(revokedAt(relay));
  }).pipe(Effect.scoped),
);

it.effect("after a tunnel reconnect, a revocation lands within 23 seconds", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    // The first connection after start carries no jitter; this one is a later reconnect.
    yield* computer.reconnect;
    yield* advance("15 seconds");
    relay.state.channel = "down";
    yield* revoke(computer);
    // Long enough for the backoff to reach its one-minute cap.
    yield* advance("5 minutes");
    const tried = relay.requests.length;
    while (relay.requests.length === tried) yield* advance("1 second");
    // Back just after a failed try: the next backoff retry is a minute away.
    const failedAt = relay.requestTimes.at(-1)!;
    relay.state.channel = "ok";
    yield* advance("1 second");
    const back = yield* Clock.currentTimeMillis;
    yield* computer.reconnect;
    yield* advance("23 seconds");
    const at = revokedAt(relay);
    assert.isNotNull(at);
    assert.isAtMost(at! - back, 23_000);
    assert.isBelow(at!, failedAt + 60_000);
  }).pipe(
    Effect.scoped,
    Effect.provideService(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => Number.MAX_SAFE_INTEGER,
    }),
  ),
);

/** A startup push that times out and lands 9.5 s later, then a revocation right after a switch. */
const latePut = (options: ComputerOptions) =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld({
      ...options,
      before: (relay) => {
        relay.state.old = "late";
      },
    });
    // The relay took the report at once, so only the old push holds the switch back.
    yield* untilMode(computer, "switching", 5_000, 100);
    relay.state.old = "ok";
    const syncs = relay.state.oldSyncCalls;
    yield* computer.setShares(other, [accountShare("s1")]);
    yield* untilChannel(computer);
    // A change while waiting still went the old way, after the push in flight.
    assert.isAbove(relay.state.oldSyncCalls, syncs);
    const switchedAt = yield* Clock.currentTimeMillis;
    yield* advance("1 second");
    yield* revoke(computer);
    yield* advance("0 millis");
    return { relay, computer, switchedAt };
  });

it.effect("an old push that timed out lands before the channel takes over", () =>
  Effect.gen(function* () {
    const { relay, switchedAt } = yield* latePut({});
    // Timed out at 10 s, quiet for 10 s more; the late write landed at 19.5 s.
    assert.isAtLeast(switchedAt, 20_000);
    const late = relay.landings.find((landing) => landing.via === "old");
    assert.isBelow(late!.at, switchedAt);
    yield* advance("10 minutes");
    assert.isFalse(relay.holds(thread, "s1"));
  }).pipe(Effect.scoped),
);

it.effect("without the quiet wait, a late old push brings a revoked share back", () =>
  Effect.gen(function* () {
    const { relay } = yield* latePut({ switchQuietMs: 0, resendAfterFailureMs: 86_400_000 });
    assert.isFalse(relay.holds(thread, "s1"));
    yield* advance("10 seconds");
    // The PUT sent at start landed after the channel's revocation.
    assert.isTrue(relay.holds(thread, "s1"));
    yield* advance("1 hour");
    assert.isTrue(relay.holds(thread, "s1"));
  }).pipe(Effect.scoped),
);

it.effect("without the quiet wait, the one-time resend removes the share again", () =>
  Effect.gen(function* () {
    const { relay, switchedAt } = yield* latePut({ switchQuietMs: 0 });
    yield* advance("10 seconds");
    assert.isTrue(relay.holds(thread, "s1"));
    const now = yield* Clock.currentTimeMillis;
    yield* advance(Duration.millis(switchedAt + 30_000 - now));
    assert.isFalse(relay.holds(thread, "s1"));
  }).pipe(Effect.scoped),
);

it.effect("a relay without share messages keeps the old path and stops trying the channel", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld({
      before: (relay) => {
        relay.state.channel = "unsupported";
      },
    });
    yield* advance("1 minute");
    assert.strictEqual(yield* computer.mode, "old");
    const requests = relay.requests.length;
    // Polls go on as before.
    const lists = relay.state.listCalls;
    yield* advance("3 minutes");
    assert.isAbove(relay.state.listCalls, lists);
    const start = yield* Clock.currentTimeMillis;
    yield* revoke(computer);
    yield* advance("0 millis");
    assert.strictEqual(revokedAt(relay), start);
    assert.strictEqual(relay.landings.at(-1)?.via, "old");
    assert.strictEqual(relay.requests.length, requests);
    // A reconnect tries again; a relay that took share messages by then gets them.
    relay.state.channel = "ok";
    yield* computer.reconnect;
    yield* advance("15 seconds");
    yield* untilChannel(computer);
  }).pipe(Effect.scoped),
);

it.effect("a relay without the channel (404) keeps the old path", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld({
      before: (relay) => {
        relay.state.channel = "notFound";
      },
    });
    yield* advance("1 minute");
    assert.strictEqual(yield* computer.mode, "old");
    const start = yield* Clock.currentTimeMillis;
    yield* revoke(computer);
    yield* advance("0 millis");
    assert.strictEqual(revokedAt(relay), start);
    assert.strictEqual(relay.landings.at(-1)?.via, "old");
  }).pipe(Effect.scoped),
);

it.effect("a relay that stops taking share messages puts shares back on the old path", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    relay.state.channel = "unsupported";
    yield* relay.clearLandings;
    yield* revoke(computer);
    yield* relay.nextLanding((landing) => landing.via === "old");
    assert.strictEqual(yield* computer.mode, "old");
    // The old path reconciled from scratch and removed the share.
    assert.isFalse(relay.holds(thread, "s1"));
    assert.isTrue(
      relay.landings.some((landing) => landing.via === "old" && landing.shareIds.length === 0),
    );
  }).pipe(Effect.scoped),
);

it.effect("with the switch closed nothing goes on the channel", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld({ registered: false });
    yield* advance("1 minute");
    yield* revoke(computer);
    yield* advance("10 minutes");
    assert.strictEqual(yield* computer.mode, "old");
    assert.deepStrictEqual(relay.requests, []);
    assert.isFalse(relay.holds(thread, "s1"));
  }).pipe(Effect.scoped),
);

it.effect("with the heartbeat off (the default), the channel path makes no timed request", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    yield* advance("1 minute");
    const requests = relay.requests.length;
    const old = relay.state.oldSyncCalls + relay.state.listCalls;
    yield* advance("6 hours");
    assert.strictEqual(relay.requests.length, requests);
    assert.strictEqual(relay.state.oldSyncCalls + relay.state.listCalls, old);
  }).pipe(Effect.scoped),
);

it.effect("with the heartbeat on, the channel path only reports in, every three minutes", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld({ heartbeat: true });
    yield* untilChannel(computer);
    yield* advance("1 minute");
    const lists = relay.state.listCalls;
    const syncs = relay.state.oldSyncCalls;
    // The relay's copy changes behind the poll's back; the poll must not act on it.
    relay.grants.get(thread)?.set("s1", "rejected");
    yield* advance("9 minutes");
    assert.strictEqual(relay.state.listCalls - lists, 3);
    assert.strictEqual(relay.state.oldSyncCalls, syncs);
  }).pipe(Effect.scoped),
);

it.effect("applies the relay's status, records invite acceptances and signals the thread", () =>
  Effect.gen(function* () {
    const { relay, local, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    const claim: RelayThreadShareClaim = {
      threadId: thread,
      shareId: ThreadShareId.make("share:claim"),
      linkShareId: ThreadShareId.make("s1"),
      accountId: "user-c",
      username: "c",
      claimedAt: "2026-12-02T00:00:00.000Z",
    };
    yield* relay.pushStatus({
      threadId: thread,
      shares: [{ id: ThreadShareId.make("s1"), status: "pending_approval" }],
      claims: [claim],
    });
    yield* Queue.clear(computer.acceptedSignals);
    yield* computer.channel.wake;
    yield* Queue.take(local.applied);
    yield* Queue.take(local.applied);
    assert.strictEqual(local.threads.get(thread)?.shares[0]?.status, "pending_approval");
    assert.deepStrictEqual(local.accepted, [claim]);
    assert.strictEqual(yield* Queue.take(computer.acceptedSignals), thread);
  }).pipe(Effect.scoped),
);

it.effect("answers a status for a thread with no shares here with an empty grant", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    relay.grants.set("thread-gone", new Map([["s9", "active"]]));
    yield* relay.pushStatus({
      threadId: ThreadId.make("thread-gone"),
      shares: [{ id: ThreadShareId.make("s9"), status: "active" }],
      claims: [],
    });
    yield* computer.channel.wake;
    yield* relay.nextLanding((landing) => landing.threadId === "thread-gone");
    assert.isFalse(relay.grants.has("thread-gone"));
  }).pipe(Effect.scoped),
);

it.effect("never sends a proposed share, and never applies a status to one", () =>
  Effect.gen(function* () {
    const { relay, local, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    yield* computer.setShares(thread, [accountShare("s1"), accountShare("s2", "proposed")]);
    yield* advance("1 minute");
    yield* relay.pushStatus({
      threadId: thread,
      shares: [{ id: ThreadShareId.make("s2"), status: "active" }],
      claims: [],
    });
    yield* Queue.clear(computer.acceptedSignals);
    yield* computer.channel.wake;
    // The status was handled to the end, and left the proposal alone.
    assert.strictEqual(yield* Queue.take(computer.acceptedSignals), thread);
    assert.strictEqual(local.threads.get(thread)?.shares[1]?.status, "proposed");
    for (const request of relay.requests) {
      for (const message of request.send as ReadonlyArray<{ type: string; body: unknown }>) {
        if (message.type !== ShareGrantsMessage.type) continue;
        const body = message.body as ShareGrantsBody;
        assert.isFalse(body.shares.some((share) => share.status === "proposed"));
      }
    }
    assert.isFalse(relay.landings.some((landing) => landing.shareIds.includes("s2")));
  }).pipe(Effect.scoped),
);

it.effect("sends the single links revoked on a thread, also once it has no shares left", () =>
  Effect.gen(function* () {
    const { relay, local, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    const revokedLinks = [
      { id: ThreadShareId.make("share:link"), expiresAt: "2999-01-01T00:00:00.000Z" },
    ];
    local.threads.set(thread, { title: "Fix login", shares: [], revokedLinks });
    yield* relay.clearLandings;
    yield* computer.setShares(thread, []);
    yield* relay.nextLanding((landing) => landing.threadId === thread && landing.via === "channel");
    const sent = relay.requests
      .flatMap((request) => request.send as ReadonlyArray<{ type: string; body: unknown }>)
      .filter((message) => message.type === ShareGrantsMessage.type)
      .map((message) => message.body as ShareGrantsBody);
    assert.deepStrictEqual(sent.at(-1)?.revokedLinks, revokedLinks);
  }).pipe(Effect.scoped),
);

it.effect("a status the relay decides goes back and forth once, not in a loop", () =>
  Effect.gen(function* () {
    const { relay, local, computer } = yield* makeWorld({
      before: (relay) => {
        relay.state.decide.set("s1", "pending_approval");
      },
    });
    yield* untilChannel(computer);
    yield* advance("10 minutes");
    assert.strictEqual(local.threads.get(thread)?.shares[0]?.status, "pending_approval");
    const sent = relay.statusSent.length;
    const landed = relay.landings.length;
    yield* advance("1 hour");
    assert.strictEqual(relay.statusSent.length, sent);
    assert.isAtMost(relay.landings.length - landed, 20);
    assert.isAtMost(sent, 2);
  }).pipe(Effect.scoped),
);

it.effect("after a crash and restart, the relay ends up with what the computer holds", () =>
  Effect.gen(function* () {
    const relay = yield* makeRelay;
    const local = yield* makeThreads;
    local.threads.set(thread, { title: "Fix login", shares: [accountShare("s1")] });
    const database = yield* Layer.build(sqlite);
    const first = yield* Scope.make();
    const before = yield* startComputer(relay, local, database).pipe(Scope.provide(first));
    yield* untilChannel(before);
    relay.state.channel = "down";
    relay.state.old = "down";
    yield* revoke(before);
    yield* advance("1 second");
    yield* Scope.close(first, Exit.void);
    assert.isTrue(relay.holds(thread, "s1"));
    relay.state.channel = "ok";
    relay.state.old = "ok";
    const after = yield* startComputer(relay, local, database);
    yield* advance("1 minute");
    assert.isFalse(relay.holds(thread, "s1"));
    yield* untilChannel(after);
  }).pipe(Effect.scoped),
);

it.effect("after an account switch, the old account's queued shares never reach the new one", () =>
  Effect.gen(function* () {
    const account = { current: bindingOf("acct-a") as RelayBinding | null };
    const { relay, computer } = yield* makeWorld({ account });
    yield* untilChannel(computer);
    relay.state.channel = "down";
    yield* revoke(computer);
    yield* advance("1 second");
    const sentIds = (request: RelayMessagesSyncRequest) =>
      (request.send as ReadonlyArray<{ readonly id: string }>).map((message) => message.id);
    const queuedForA = new Set(relay.requests.flatMap(sentIds));
    assert.isAbove(queuedForA.size, 0);
    const before = relay.requests.length;
    account.current = bindingOf("acct-b");
    relay.state.channel = "ok";
    yield* computer.channel.wake;
    yield* advance("1 minute");
    const after = relay.requests.slice(before);
    assert.isTrue(after.length > 0);
    assert.isTrue(after.every((request) => request.account === "acct-b"));
    assert.isFalse(after.flatMap(sentIds).some((id) => queuedForA.has(id)));
    // A new binding starts over on the old path, which reconciles; then the channel takes over.
    assert.isFalse(relay.holds(thread, "s1"));
    yield* untilChannel(computer);
  }).pipe(Effect.scoped),
);

it.effect("a slow startup resend never lands after a newer revocation", () =>
  Effect.gen(function* () {
    const relay = yield* makeRelay;
    relay.state.channel = "unsupported";
    const local = yield* makeThreads;
    local.threads.set(thread, { title: "Fix login", shares: [accountShare("s1")] });
    const database = yield* Layer.build(sqlite);
    const computer = yield* startComputer(relay, local, database);
    yield* advance("1 minute");
    relay.state.channel = "ok";
    // The retry after a reconnect reads the thread slowly; the owner revokes meanwhile.
    local.faults.holdRead = thread;
    yield* computer.reconnect;
    yield* advance("15 seconds");
    yield* Deferred.await(local.reading);
    yield* relay.clearLandings;
    // The revocation is read after the read that began earlier: a version above it.
    yield* revoke(computer);
    yield* advance("1 second");
    yield* Deferred.succeed(local.release, undefined);
    yield* relay.nextLanding((landing) => landing.via === "old");
    // Well before the one-time resend after the start could repair it.
    yield* advance("5 seconds");
    assert.isFalse(relay.holds(thread, "s1"));
    assert.deepStrictEqual(relay.landings.at(-1)?.shareIds, []);
  }).pipe(Effect.scoped),
);

it.effect("a grant that could not be written goes again on the next poll", () =>
  Effect.gen(function* () {
    const { relay, local, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    // Past the one-time resend after the start, so only the poll's retry can repair it.
    yield* advance("1 minute");
    local.faults.failReadOnce = true;
    yield* revoke(computer);
    yield* advance("1 second");
    assert.isTrue(relay.holds(thread, "s1"));
    yield* advance("3 minutes");
    assert.isFalse(relay.holds(thread, "s1"));
  }).pipe(Effect.scoped),
);

it.effect("a grant the relay refused goes again on the next poll", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    yield* advance("1 minute");
    relay.state.refuseNextGrants = "full";
    yield* revoke(computer);
    yield* advance("1 second");
    assert.isTrue(relay.holds(thread, "s1"));
    assert.strictEqual(yield* computer.mode, "channel");
    yield* advance("3 minutes");
    assert.isFalse(relay.holds(thread, "s1"));
  }).pipe(Effect.scoped),
);

it.effect("a status that fails once is retried by the channel", () =>
  Effect.gen(function* () {
    const { relay, local, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    local.faults.failStatusOnce = true;
    yield* relay.pushStatus({
      threadId: thread,
      shares: [{ id: ThreadShareId.make("s1"), status: "rejected" }],
      claims: [],
    });
    yield* computer.channel.wake;
    yield* advance("1 second");
    yield* advance("1 second");
    yield* advance("2 seconds");
    assert.strictEqual(yield* Queue.take(local.applied), "s1:rejected");
  }).pipe(Effect.scoped),
);

it.effect("a status naming a version above what this process sent sends the thread again", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    yield* advance("1 minute");
    // A power loss took this computer's versions back below what the relay holds.
    const held = 10 * (relay.versions.get(thread) ?? 0);
    relay.versions.set(thread, held);
    yield* revoke(computer);
    // Left unapplied; the status naming the relay's version brings it again above that.
    assert.isTrue(relay.holds(thread, "s1"));
    // The relay wakes the computer for the status it queued.
    for (let second = 0; second < 5 && relay.holds(thread, "s1"); second++) {
      yield* computer.channel.wake;
      yield* advance("1 second");
    }
    assert.isFalse(relay.holds(thread, "s1"));
    assert.strictEqual(relay.versions.get(thread), held + 1);
  }).pipe(Effect.scoped),
);

it.effect("a status naming the version this process sent last sends nothing again", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld();
    yield* untilChannel(computer);
    yield* advance("1 minute");
    const sent = relay.versions.get(thread)!;
    const landings = relay.landings.length;
    yield* relay.pushStatus({
      threadId: thread,
      shares: [{ id: ThreadShareId.make("s1"), status: "active" }],
      claims: [],
      version: sent,
    });
    yield* computer.channel.wake;
    yield* advance("5 seconds");
    assert.strictEqual(relay.landings.length, landings);
    assert.strictEqual(relay.versions.get(thread), sent);
  }).pipe(Effect.scoped),
);

it.effect("a push the old path delivered signals the thread too", () =>
  Effect.gen(function* () {
    const { computer } = yield* makeWorld({
      before: (relay) => {
        relay.state.channel = "unsupported";
      },
    });
    yield* advance("1 minute");
    yield* Queue.clear(computer.acceptedSignals);
    yield* computer.setShares(other, [accountShare("s2")]);
    assert.strictEqual(yield* Queue.take(computer.acceptedSignals), other);
  }).pipe(Effect.scoped),
);

it.effect(
  "a relay that loses the channel (404) after the switch puts shares back on the old path",
  () =>
    Effect.gen(function* () {
      const { relay, computer } = yield* makeWorld();
      yield* untilChannel(computer);
      relay.state.channel = "notFound";
      // The channel learns it with no share message queued, so it refuses the next on the spot.
      yield* computer.channel.wake;
      yield* advance("1 second");
      yield* relay.clearLandings;
      yield* revoke(computer);
      yield* relay.nextLanding((landing) => landing.via === "old");
      assert.strictEqual(yield* computer.mode, "old");
      assert.isFalse(relay.holds(thread, "s1"));
    }).pipe(Effect.scoped),
);

it.effect("a late push the previous process left is undone after the restart", () =>
  Effect.gen(function* () {
    const relay = yield* makeRelay;
    const local = yield* makeThreads;
    local.threads.set(thread, { title: "Fix login", shares: [accountShare("s1")] });
    const database = yield* Layer.build(sqlite);
    relay.state.old = "late";
    const first = yield* Scope.make();
    const before = yield* startComputer(relay, local, database).pipe(Scope.provide(first));
    yield* advance("1 second");
    // Revoked, then the process dies with its startup PUT still on the way.
    yield* revoke(before);
    yield* advance("1 second");
    yield* Scope.close(first, Exit.void);
    relay.state.old = "ok";
    const after = yield* startComputer(relay, local, database);
    yield* untilChannel(after);
    // The old PUT lands 19.5 s after the first start, after the new process cleaned up.
    yield* advance("10 seconds");
    assert.isTrue(
      relay.landings.some((landing) => landing.via === "old" && landing.shareIds.length > 0),
    );
    yield* advance("1 minute");
    assert.isFalse(relay.holds(thread, "s1"));
  }).pipe(Effect.scoped),
);

it.effect("unlinked, nothing is sent on either path", () =>
  Effect.gen(function* () {
    const { relay, computer } = yield* makeWorld({ account: { current: null } });
    yield* revoke(computer);
    yield* advance("1 hour");
    assert.deepStrictEqual(relay.requests, []);
    assert.strictEqual(relay.state.oldSyncCalls + relay.state.listCalls, 0);
  }).pipe(Effect.scoped),
);
