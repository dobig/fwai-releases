import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  LinkChainId,
  LinkGroupId,
  NodeId,
  ThreadId,
  type LinkThreadRef,
} from "@t3tools/contracts";
import {
  LINK_MESSAGE_TYPES,
  linkTargetKey,
  linkTaskKey,
  type LinkAnswerBody,
  type LinkGroupView,
  type LinkRelayStamp,
  type LinkTaskBody,
  type RelayMessagesSyncRequest,
} from "@t3tools/contracts/fwai/relayApi";
import type { RelayLinkDelivery, RelayLinkEnvelope } from "@t3tools/contracts/relay";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import { FWAI_FEATURE_STAGES } from "@t3tools/shared/fwaiFeatureStages";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import {
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../../../cloud/config.ts";
import * as CloudManagedEndpointRuntime from "../../../cloud/ManagedEndpointRuntime.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as LinkStore from "../../../link/LinkStore.ts";
import createLinkTables from "../../../persistence/fwai/Migrations/002_LinkGroups.ts";
import createRemoteLinkTables from "../../../persistence/fwai/Migrations/003_LinkRemote.ts";
import createChannelTables from "../../../persistence/fwai/Migrations/027_RelayMessages.ts";
import { FwaiFeatureGate } from "../../fwaiFeatureGate.ts";
import * as RelayMessageChannel from "../RelayMessageChannel.ts";
import type { RelayBinding } from "../RelayMessageCore.ts";
import * as RelayMessageTypes from "../RelayMessageTypes.ts";
import { withUndelivered } from "../undelivered.ts";
import {
  layerInbound,
  type LinkChannelEvent,
  LinkChannelPort,
  LinkInbound,
  type LinkInboundHandlers,
} from "./LinkChannelPort.ts";
import * as LinkChannelPortLive from "./LinkChannelPortLive.ts";
import { LinkChannelState } from "./LinkChannelState.ts";
import { makeLinkPendingMarkers } from "./linkPendingMarkers.ts";
import { linkDesktopMessages } from "./types.ts";

const ME: LinkThreadRef = {
  environmentId: EnvironmentId.make("env-me"),
  threadId: ThreadId.make("t-me"),
};
const PEER: LinkThreadRef = {
  environmentId: EnvironmentId.make("env-peer"),
  threadId: ThreadId.make("t-peer"),
};
const LINK = LinkGroupId.make("link-1");
const BINDING: RelayBinding = {
  relayUrl: "https://relay.example.test",
  accountId: "acct",
  credential: "cred",
};
const STAMP: LinkRelayStamp = {
  relation: "same_account",
  actingOrganization: null,
  senderPublicKey: "peer-key",
};
const FROM_PEER = { accountId: "acct", environmentId: PEER.environmentId };

const VIEW: LinkGroupView = {
  linkName: "Group",
  status: "active",
  members: [
    { ...ME, purpose: "", title: "me", owner: null },
    { ...PEER, purpose: "", title: "peer", owner: null },
  ],
  version: 3,
};

/** The task as the requester (this environment) sends it to the peer. */
const outgoingTask = (taskId: string) => ({
  linkId: LINK,
  sender: ME,
  target: PEER,
  task: {
    taskId: NodeId.make(taskId),
    chainId: LinkChainId.make(`chain-${taskId}`),
    hop: 1,
    parentTaskId: null,
    text: "do it",
    sender: { threadTitle: "me", projectTitle: "p", purpose: "" },
    requesterRuntimeMode: "auto" as const,
  },
});

/** The same task as the peer sends it to this environment. */
const incomingTask = (taskId: string, view?: LinkGroupView): LinkTaskBody => ({
  ...outgoingTask(taskId),
  sender: PEER,
  target: ME,
  relay: STAMP,
  ...(view === undefined ? {} : { view }),
});

let ids = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`;

interface Sent {
  readonly id: string;
  readonly type: string;
  readonly key: string;
  readonly body: unknown;
}

/** The relay and what survives a restart of the environment: its database and the runs. */
const makeWorld = Effect.gen(function* () {
  const database = yield* Layer.build(
    Layer.effect(
      SqlClient.SqlClient,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createChannelTables;
        return sql;
      }),
    ).pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  return {
    database,
    sql: Context.get(database, SqlClient.SqlClient),
    binding: BINDING as RelayBinding | null,
    online: true,
    requests: yield* Queue.unbounded<RelayMessagesSyncRequest>(),
    sent: [] as Array<Sent>,
    /** The relay's verdict on each message sent; "hold" gives none, so it is sent again. */
    policy: (_message: Sent): { readonly refused?: string } | "hold" => ({}),
    inbox: [] as Array<unknown>,
    /** Task ids LinkService started a run for. */
    runs: new Set<string>(),
  };
});
type World = Effect.Success<typeof makeWorld>;

type Call =
  | { readonly kind: "existing" | "receive" | "applyView"; readonly delivery: RelayLinkDelivery }
  | { readonly kind: "membership"; readonly body: unknown }
  | { readonly kind: "sendLegacy"; readonly envelope: RelayLinkEnvelope };

/** One run of the environment: the channel, the link types and the open port. */
const boot = (
  world: World,
  options: {
    /** The database the link types use, e.g. one that holds a statement. */
    readonly linkSql?: SqlClient.SqlClient;
    /** The server's environment, which the link types see as they register. */
    readonly environmentId?: EnvironmentId;
  } = {},
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    /** Each time a delivery looks for LinkService. */
    const lookups = yield* Queue.unbounded<void>();
    const types = Layer.effect(
      RelayMessageTypes.DesktopMessageTypes,
      linkDesktopMessages.pipe(
        Effect.provideService(SqlClient.SqlClient, options.linkSql ?? world.sql),
        options.environmentId === undefined
          ? (effect) => effect
          : Effect.provideService(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(options.environmentId),
              getDescriptor: Effect.die("unused"),
            }),
        Effect.map((link) => RelayMessageTypes.make(withUndelivered([link]))),
      ),
    ).pipe(
      Layer.updateService(LinkInbound, (inbound) => ({
        ...inbound,
        handlers: Queue.offer(lookups, undefined).pipe(Effect.andThen(inbound.handlers)),
      })),
    );
    const base = Layer.mergeAll(
      Layer.succeedContext(world.database),
      Layer.succeed(RelayMessageChannel.RelayMessageBinding, {
        read: Effect.sync(() => world.binding),
        peek: Effect.sync(() => world.binding),
      }),
      Layer.succeed(RelayMessageChannel.RelayMessageTransport, {
        sync: (_, request) =>
          Effect.gen(function* () {
            yield* Queue.offer(world.requests, request);
            if (!world.online) return { _tag: "Failed" as const };
            const results: Array<{ readonly id: string; readonly refused?: string }> = [];
            for (const raw of request.send) {
              const message = raw as Sent;
              world.sent.push(message);
              const verdict = world.policy(message);
              if (verdict !== "hold") results.push({ id: message.id, ...verdict });
            }
            const receive = world.inbox.splice(0, 20);
            return {
              _tag: "Ok" as const,
              response: { results, receive, more: world.inbox.length > 0 },
            };
          }),
      }),
      Layer.succeed(RelayMessageChannel.RelayMessageReconnects, Stream.empty),
      Layer.succeed(FwaiFeatureGate, {
        environment: "dev",
        stages: FWAI_FEATURE_STAGES,
        rpcs: {},
        httpPaths: {},
      }),
      SecureRandom.layerWebCrypto,
    );
    const stack = LinkChannelPortLive.layer.pipe(
      Layer.provideMerge(RelayMessageChannel.layer.pipe(Layer.provide(types))),
      Layer.provideMerge(layerInbound),
      Layer.provideMerge(base),
    );
    const context = yield* Layer.buildWithScope(stack, scope);
    const calls = yield* Queue.unbounded<Call>();
    const state = Context.get(context, LinkChannelState)!;
    let violations = 0;
    /** Every call into LinkService, noting one made inside a SQLite transaction. */
    const note = (call: Call) =>
      Effect.gen(function* () {
        if (Option.isSome(yield* Effect.serviceOption(world.sql.transactionService))) violations++;
        yield* Queue.offer(calls, call);
      });
    const handlers = (
      options: {
        readonly home?: string | null;
        /** Hangs inside `receive` once the run is started: a crash before the answer. */
        readonly hang?: Deferred.Deferred<void>;
      } = {},
    ): LinkInboundHandlers => ({
      existing: (delivery) =>
        note({ kind: "existing", delivery }).pipe(
          Effect.as(
            delivery.body.kind === "task" && world.runs.has(delivery.body.taskId)
              ? { accepted: true, requiresApproval: false }
              : null,
          ),
        ),
      applyView: (delivery) => note({ kind: "applyView", delivery }),
      membership: (body) => note({ kind: "membership", body }),
      receive: (delivery) =>
        Effect.gen(function* () {
          yield* note({ kind: "receive", delivery });
          if (delivery.body.kind === "task") {
            world.runs.add(delivery.body.taskId);
            if (options.hang !== undefined) {
              yield* Deferred.succeed(options.hang, undefined);
              return yield* Effect.never;
            }
          }
          return { accepted: true };
        }),
      sendLegacy: (envelope) => note({ kind: "sendLegacy", envelope }),
      home: () => Effect.succeed(options.home ?? null),
    });
    const channel = Context.get(context, RelayMessageChannel.RelayMessageChannel);
    const catchUp = Context.get(context, RelayMessageChannel.RelayMessageCatchUp);
    return {
      port: Context.get(context, LinkChannelPort),
      inbound: Context.get(context, LinkInbound),
      state,
      channel,
      calls,
      lookups,
      violations: () => violations,
      handlers,
      bind: (options?: Parameters<typeof handlers>[0]) =>
        Context.get(context, LinkInbound).bind(handlers(options)),
      /** Syncs until caught up and waits for everything in the inbox then to be handled. */
      drain: catchUp.catchUp(() => true),
      /** Waits for the jobs callbacks left for after their commit. */
      jobsDone: Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        yield* state.later(Deferred.succeed(done, undefined).pipe(Effect.asVoid));
        yield* Deferred.await(done);
      }),
      crash: Scope.close(scope, Exit.void),
    };
  });
type Desk = Effect.Success<ReturnType<typeof boot>>;

const deliver = (
  world: World,
  type: string,
  key: string,
  body: unknown,
  extra: { readonly from?: unknown; readonly ttlSeconds?: number } = {},
) => {
  const id = nextId();
  world.inbox.push({
    id,
    type,
    key,
    ...(extra.from === null ? {} : { from: extra.from ?? FROM_PEER }),
    ...(extra.ttlSeconds === undefined ? {} : { ttlSeconds: extra.ttlSeconds }),
    body,
  });
  return id;
};

/** The next message of that type the environment sends to the relay. */
const nextSent = (world: World, type: string) =>
  Effect.gen(function* () {
    for (;;) {
      const request = yield* Queue.take(world.requests);
      const found = request.send.find((message) => (message as Sent).type === type);
      if (found !== undefined) return found as Sent;
    }
  });

const takeCall = (desk: Desk, kind: Call["kind"]) =>
  Effect.gen(function* () {
    for (;;) {
      const call = yield* Queue.take(desk.calls);
      if (call.kind === kind) return call;
    }
  });

const callsOf = (desk: Desk) => Queue.clear(desk.calls);

/** Every event the port publishes from now on. */
const collectEvents = (desk: Desk) =>
  Effect.gen(function* () {
    const events: Array<LinkChannelEvent> = [];
    yield* desk.port.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event))),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return events;
  });

/**
 * The database as the link types see it, holding the first removal of the task's marker until
 * released: a point inside a channel job where the test can act.
 */
const holdMarkerRemoval = (sql: SqlClient.SqlClient, taskId: string) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let held = false;
    const holding = new Proxy(sql, {
      apply: (target, self, args: [TemplateStringsArray, ...Array<unknown>]) => {
        const statement: Effect.Effect<unknown, SqlError.SqlError> = Reflect.apply(
          target,
          self,
          args,
        );
        const removal =
          args[0][0]?.startsWith("DELETE FROM fwai_message_channel") === true &&
          args[1] === `link.pending:${taskId}`;
        if (held || !removal) return statement;
        held = true;
        return Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(statement),
        );
      },
    });
    return { sql: holding, reached, release };
  });

/** Sends a task whose wait has already ended, so its marker is all that is left of it. */
const sendUnwaited = (desk: Desk, world: World, taskId: string) =>
  Effect.gen(function* () {
    const sent = yield* desk.port.sendTask({ task: outgoingTask(taskId), record: Effect.void });
    yield* nextSent(world, "link.task");
    const waited = yield* sent.answer("1 second").pipe(Effect.forkScoped);
    yield* TestClock.adjust("1 second");
    assert.isNull(yield* Fiber.join(waited));
  });

it.effect("an old peer gets each message the old way, once; a task in the same call", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    yield* desk.bind();
    world.policy = () => ({ refused: "unsupported" });
    const base = { linkId: LINK, sender: ME, target: PEER };
    const entry = (id: string) => ({
      id,
      askedBy: "the user",
      summary: id,
      outcome: "completed" as const,
      at: "2026-12-29T00:00:00.000Z",
    });
    yield* desk.port.send({ type: "link.view", body: { ...base, view: VIEW, version: 3 } });
    yield* desk.port.send({
      type: "link.view",
      body: { ...base, linkId: LinkGroupId.make("link-2"), view: null, version: 5 },
    });
    yield* desk.port.send({ type: "link.membership", body: { ...base, held: false, version: 3 } });
    yield* desk.port.send({
      type: "link.cancel",
      body: { ...base, taskId: NodeId.make("task-c"), stoppedBy: "me" },
    });
    yield* desk.port.send({
      type: "link.status",
      body: { ...base, taskId: NodeId.make("task-s"), state: "running" },
    });
    yield* desk.port.send({
      type: "link.result",
      body: { ...base, taskId: NodeId.make("task-r"), outcome: "completed", text: "done" },
    });
    yield* desk.port.send({
      type: "link.activity",
      body: { ...base, entries: [entry("a1"), entry("a2")] },
    });
    const sent = yield* desk.port.sendTask({ task: outgoingTask("task-1"), record: Effect.void });
    assert.strictEqual(yield* sent.answer("15 seconds"), "unsupported");
    yield* desk.drain;
    yield* TestClock.adjust("1 hour");
    yield* desk.drain;
    yield* desk.jobsDone;
    const moved = (yield* callsOf(desk)).flatMap((call) =>
      call.kind === "sendLegacy" ? [call.envelope] : [],
    );
    const legacy = moved.map((envelope) => envelope.id).toSorted();
    assert.deepStrictEqual(legacy, [
      "activity:link-1:a1:env-peer:t-peer",
      "activity:link-1:a2:env-peer:t-peer",
      "cancel:task-c",
      "joined:link-1:env-peer:t-peer",
      "left:link-1:env-me:t-me",
      "left:link-2:env-peer:t-peer",
      "result:task-r",
      "status:task-s",
    ]);
    // A leave keeps its version the old way, so the home can tell one from before a re-add; a
    // removal keeps the version that removed the member, so a view held back cannot undo it.
    const left = (id: string) => moved.find((envelope) => envelope.id === id)?.body;
    assert.deepStrictEqual(left("left:link-1:env-me:t-me"), { kind: "member-left", version: 3 });
    assert.deepStrictEqual(left("left:link-2:env-peer:t-peer"), {
      kind: "member-left",
      version: 5,
    });
    // The caller sent the task the old way itself: no marker, nothing in the old outbox.
    assert.deepStrictEqual(yield* desk.port.pending, []);
    assert.strictEqual(desk.violations(), 0);

    // Unlinked, the channel refuses the write itself: the old way at once, still once.
    world.binding = null;
    yield* desk.port.send({
      type: "link.cancel",
      body: { ...base, taskId: NodeId.make("task-d"), stoppedBy: "me" },
    });
    yield* desk.jobsDone;
    assert.deepStrictEqual(
      (yield* callsOf(desk)).map((call) =>
        call.kind === "sendLegacy" ? call.envelope.id : call.kind,
      ),
      ["cancel:task-d"],
    );
    const unlinked = yield* desk.port.sendTask({
      task: outgoingTask("task-2"),
      record: Effect.void,
    });
    assert.strictEqual(yield* unlinked.answer("15 seconds"), "unsupported");
    assert.isFalse(yield* desk.port.open);
    assert.deepStrictEqual(yield* desk.port.pending, []);
  }).pipe(Effect.scoped),
);

it.effect("a task moved to the old path later loses its marker (N1)", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    yield* desk.bind();
    const events = yield* collectEvents(desk);

    // relay.undelivered after the wait: the target went old while the task queued.
    const first = yield* desk.port.sendTask({ task: outgoingTask("task-1"), record: Effect.void });
    const waited = yield* first.answer("15 seconds").pipe(Effect.forkScoped);
    const message = yield* nextSent(world, "link.task");
    yield* TestClock.adjust("15 seconds");
    assert.isNull(yield* Fiber.join(waited));
    assert.deepStrictEqual(
      (yield* desk.port.pending).map((task) => [task.taskId, task.current]),
      [["task-1", true]],
    );
    deliver(
      world,
      "relay.undelivered",
      `undelivered:${message.id}`,
      { id: message.id, type: "link.task", key: message.key, reason: "unsupported" },
      { from: null },
    );
    yield* desk.drain;
    yield* desk.jobsDone;
    const moved = yield* takeCall(desk, "sendLegacy");
    assert.strictEqual(moved.kind === "sendLegacy" && moved.envelope.id, "task:task-1");
    assert.deepStrictEqual(yield* desk.port.pending, []);
    // The port moved it: LinkService is not asked to recompute it as well.
    assert.deepStrictEqual(events, []);

    // A late `unsupported` refusal, after the wait.
    world.policy = () => "hold";
    const second = yield* desk.port.sendTask({ task: outgoingTask("task-2"), record: Effect.void });
    const waitedAgain = yield* second.answer("15 seconds").pipe(Effect.forkScoped);
    yield* nextSent(world, "link.task");
    yield* TestClock.adjust("15 seconds");
    assert.isNull(yield* Fiber.join(waitedAgain));
    world.policy = () => ({ refused: "unsupported" });
    yield* TestClock.adjust("1 minute");
    yield* desk.drain;
    yield* desk.jobsDone;
    const movedAgain = yield* takeCall(desk, "sendLegacy");
    assert.strictEqual(movedAgain.kind === "sendLegacy" && movedAgain.envelope.id, "task:task-2");
    assert.deepStrictEqual(yield* desk.port.pending, []);

    // `unsupported` while the caller waits: it sends the task itself; the marker goes all the same.
    const third = yield* desk.port.sendTask({ task: outgoingTask("task-3"), record: Effect.void });
    assert.strictEqual(yield* third.answer("15 seconds"), "unsupported");
    yield* desk.jobsDone;
    assert.deepStrictEqual(yield* desk.port.pending, []);
    assert.deepStrictEqual(
      (yield* callsOf(desk)).filter((call) => call.kind === "sendLegacy"),
      [],
    );
    assert.strictEqual(desk.violations(), 0);
  }).pipe(Effect.scoped),
);

it.effect("`unsupported` as the caller's wait ends: the task still goes the old way, once", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const held = yield* holdMarkerRemoval(world.sql, "task-1");
    const desk = yield* boot(world, { linkSql: held.sql });
    yield* desk.bind();
    world.policy = () => ({ refused: "unsupported" });
    const sent = yield* desk.port.sendTask({ task: outgoingTask("task-1"), record: Effect.void });
    const waited = yield* sent.answer("1 second").pipe(Effect.forkScoped);
    // The wait ends while the refusal's job is at the marker's removal: the caller has to have
    // its answer by then.
    yield* Deferred.await(held.reached);
    yield* TestClock.adjust("1 second");
    const answer = yield* Fiber.join(waited);
    yield* Deferred.succeed(held.release, undefined);
    yield* desk.jobsDone;
    const moved = (yield* callsOf(desk)).flatMap((call) =>
      call.kind === "sendLegacy" ? [call.envelope.id] : [],
    );
    // Either the caller sends it the old way, or the port does: never neither, never both.
    assert.deepStrictEqual([answer, moved], ["unsupported", []]);
    assert.deepStrictEqual(yield* desk.port.pending, []);
    assert.strictEqual(desk.violations(), 0);
  }).pipe(Effect.scoped),
);

it.effect("a refused task fails, to its waiter or as a late answer that keeps its marker", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    yield* desk.bind();
    world.policy = () => ({ refused: "denied" });
    const sent = yield* desk.port.sendTask({ task: outgoingTask("task-1"), record: Effect.void });
    assert.deepStrictEqual(yield* sent.answer("15 seconds"), { refused: "denied" });
    yield* desk.jobsDone;
    assert.deepStrictEqual(yield* desk.port.pending, []);

    const events = yield* desk.port.events.pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.forkScoped,
    );
    world.policy = () => "hold";
    const late = yield* desk.port.sendTask({ task: outgoingTask("task-2"), record: Effect.void });
    const waited = yield* late.answer("15 seconds").pipe(Effect.forkScoped);
    yield* nextSent(world, "link.task");
    yield* TestClock.adjust("15 seconds");
    assert.isNull(yield* Fiber.join(waited));
    world.policy = () => ({ refused: "expired" });
    yield* TestClock.adjust("1 minute");
    yield* desk.drain;
    yield* desk.jobsDone;
    const [event] = yield* Fiber.join(events);
    assert.deepStrictEqual(
      event?._tag === "LateAnswer" && [
        event.answer.taskId,
        event.answer.accepted,
        event.answer.code,
      ],
      [NodeId.make("task-2"), false, "expired"],
    );
    // Should the event be missed, the deadline still ends the task; LinkService clears it. A
    // moment unlinked does not make it an earlier binding's.
    world.binding = null;
    assert.deepStrictEqual(
      (yield* desk.port.pending).map((task) => [task.taskId, task.current]),
      [["task-2", true]],
    );
    world.binding = BINDING;
    yield* desk.port.clearPending("task-2");
    assert.deepStrictEqual(yield* desk.port.pending, []);
  }).pipe(Effect.scoped),
);

const answerBody = (taskId: string, from = PEER): LinkAnswerBody => ({
  linkId: LINK,
  sender: from,
  target: ME,
  taskId: NodeId.make(taskId),
  accepted: true,
  requiresApproval: false,
  relay: STAMP,
});

it.effect("answer waiters: an early answer is kept, and none outlives its wait or binding", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    yield* desk.bind();

    // The answer lands before `answer` is called; `settle` waits for it to be handled.
    const early = yield* desk.port.sendTask({ task: outgoingTask("task-1"), record: Effect.void });
    yield* nextSent(world, "link.task");
    deliver(
      world,
      "link.answer",
      `4:acct/8:env-peer/${linkTaskKey("task-1")}`,
      answerBody("task-1"),
    );
    assert.isTrue(yield* desk.port.settle("task-1"));
    assert.deepStrictEqual(yield* early.answer("1 second"), answerBody("task-1"));
    assert.deepStrictEqual(yield* desk.port.pending, []);
    assert.strictEqual(desk.state.waiters.size, 0);

    // An answer from another thread than the task's target is not its answer.
    const other = yield* desk.port.sendTask({ task: outgoingTask("task-2"), record: Effect.void });
    yield* nextSent(world, "link.task");
    deliver(
      world,
      "link.answer",
      linkTaskKey("task-2"),
      answerBody("task-2", { ...PEER, threadId: ThreadId.make("t-other") }),
    );
    assert.isTrue(yield* desk.port.settle("task-2"));
    const ignored = yield* other.answer("15 seconds").pipe(Effect.forkScoped);
    yield* TestClock.adjust("15 seconds");
    assert.isNull(yield* Fiber.join(ignored));
    assert.strictEqual(desk.state.waiters.size, 0);
    assert.deepStrictEqual(
      (yield* desk.port.pending).map((task) => task.taskId),
      ["task-2"],
    );

    // Past its wait, the answer is a late one.
    const events = yield* PubSub.subscribe(desk.state.events);
    deliver(world, "link.answer", linkTaskKey("task-2"), answerBody("task-2"));
    yield* desk.drain;
    const [event] = yield* PubSub.takeUpTo(events, 10);
    assert.strictEqual(event?._tag === "LateAnswer" && event.answer.taskId, NodeId.make("task-2"));
    assert.deepStrictEqual(yield* desk.port.pending, []);
    // Concluded, nothing names its target here any more: LinkService checks the sender itself.
    deliver(world, "link.answer", linkTaskKey("task-2"), answerBody("task-2"));
    deliver(
      world,
      "link.answer",
      linkTaskKey("task-2"),
      answerBody("task-2", { ...PEER, threadId: ThreadId.make("t-other") }),
    );
    yield* desk.drain;
    assert.deepStrictEqual(
      (yield* PubSub.takeUpTo(events, 10)).map(
        (late) => late._tag === "LateAnswer" && late.answer.sender.threadId,
      ),
      [PEER.threadId, ThreadId.make("t-other")],
    );

    // A new binding ends every wait; its marker stays, as not current.
    const third = yield* desk.port.sendTask({ task: outgoingTask("task-3"), record: Effect.void });
    yield* nextSent(world, "link.task");
    const waiting = yield* third.answer("1 hour").pipe(Effect.forkScoped);
    world.binding = { ...BINDING, accountId: "acct-2" };
    yield* desk.drain;
    assert.isNull(yield* Fiber.join(waiting));
    assert.strictEqual(desk.state.waiters.size, 0);
    assert.deepStrictEqual(
      (yield* desk.port.pending).map((task) => [task.taskId, task.current]),
      [["task-3", false]],
    );

    // A restart starts with no waiters; the marker is still there.
    yield* desk.crash;
    const again = yield* boot(world);
    assert.strictEqual(again.state.waiters.size, 0);
    assert.deepStrictEqual(
      (yield* again.port.pending).map((task) => task.taskId),
      ["task-3"],
    );
    yield* again.port.clearPending("task-3");
    assert.deepStrictEqual(yield* again.port.pending, []);
  }).pipe(Effect.scoped),
);

it.effect("the intent, the marker and the outbox row commit together or not at all", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    yield* desk.bind();
    yield* world.sql`CREATE TABLE intents (task_id TEXT NOT NULL)`;
    const record = (taskId: string) =>
      world.sql`INSERT INTO intents VALUES (${taskId})`.pipe(Effect.asVoid);
    const outbox = world.sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM fwai_message_outbox`;

    const failing = yield* Effect.exit(
      desk.port.sendTask({
        task: outgoingTask("task-1"),
        record: Effect.fail("no intent" as const),
      }),
    );
    assert.isTrue(Exit.isFailure(failing));

    yield* world.sql`CREATE TRIGGER no_marker BEFORE INSERT ON fwai_message_channel
      WHEN NEW.name LIKE 'link.pending:%' BEGIN SELECT RAISE(ABORT, 'no marker'); END`;
    const noMarker = yield* Effect.exit(
      desk.port.sendTask({ task: outgoingTask("task-2"), record: record("task-2") }),
    );
    assert.isTrue(Exit.isFailure(noMarker));
    assert.deepStrictEqual(yield* world.sql`SELECT task_id FROM intents`, []);
    assert.strictEqual(Number((yield* outbox)[0]?.n), 0);
    assert.strictEqual(desk.state.waiters.size, 0);

    yield* world.sql`DROP TRIGGER no_marker`;
    yield* desk.port.sendTask({ task: outgoingTask("task-3"), record: record("task-3") });
    assert.deepStrictEqual(
      (yield* world.sql<{ readonly task_id: string }>`SELECT task_id FROM intents`).map(
        (row) => row.task_id,
      ),
      ["task-3"],
    );
    assert.deepStrictEqual(
      (yield* desk.port.pending).map((task) => task.taskId),
      ["task-3"],
    );
  }).pipe(Effect.scoped),
);

it.effect("a task already running answers accepted after a crash and a late restart (N2)", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const first = yield* boot(world);
    const started = yield* Deferred.make<void>();
    yield* first.bind({ hang: started });
    deliver(
      world,
      "link.task",
      linkTargetKey({ linkId: LINK, target: ME }),
      incomingTask("task-1"),
    );
    yield* first.channel.wake;
    yield* Deferred.await(started);
    // The run started; the environment stops before the answer and before the delivery is marked.
    yield* first.crash;
    yield* TestClock.adjust("15 seconds");

    const second = yield* boot(world);
    yield* second.bind();
    const answer = yield* nextSent(world, "link.answer");
    assert.deepStrictEqual(
      [(answer.body as LinkAnswerBody).accepted, (answer.body as LinkAnswerBody).code],
      [true, undefined],
    );
    assert.deepStrictEqual(
      (yield* callsOf(second)).map((call) => call.kind),
      ["existing"],
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "a task that expires while its run is already going answers accepted (N2, onFailed)",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const first = yield* boot(world);
      const started = yield* Deferred.make<void>();
      yield* first.bind({ hang: started });
      deliver(
        world,
        "link.task",
        linkTargetKey({ linkId: LINK, target: ME }),
        incomingTask("task-1"),
        {
          ttlSeconds: 12,
        },
      );
      yield* first.channel.wake;
      yield* Deferred.await(started);
      yield* first.crash;
      yield* TestClock.adjust("15 seconds");

      const second = yield* boot(world);
      yield* second.bind();
      const answer = yield* nextSent(world, "link.answer");
      assert.isTrue((answer.body as LinkAnswerBody).accepted);
      assert.deepStrictEqual(
        (yield* callsOf(second)).map((call) => call.kind),
        ["existing"],
      );
      assert.strictEqual(second.violations(), 0);
    }).pipe(Effect.scoped),
);

it.effect("a task stored over ten seconds with no run is not started: `expired`", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    deliver(
      world,
      "link.task",
      linkTargetKey({ linkId: LINK, target: ME }),
      incomingTask("task-1"),
    );
    yield* desk.channel.wake;
    // Unbound, the delivery fails and backs off (1 s, 2 s, 4 s, 8 s).
    yield* TestClock.adjust("12 seconds");
    yield* desk.bind();
    yield* TestClock.adjust("4 seconds");
    const answer = yield* nextSent(world, "link.answer");
    assert.deepStrictEqual(
      [(answer.body as LinkAnswerBody).accepted, (answer.body as LinkAnswerBody).code],
      [false, "expired"],
    );
    assert.deepStrictEqual(
      (yield* callsOf(desk)).map((call) => call.kind),
      ["existing"],
    );
    assert.isFalse(world.runs.has("task-1"));
  }).pipe(Effect.scoped),
);

it.effect("deliveries before LinkService binds are retried, and handled once it does", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    deliver(world, "link.status", linkTaskKey("task-1"), {
      linkId: LINK,
      sender: PEER,
      target: ME,
      taskId: NodeId.make("task-1"),
      state: "running",
      relay: STAMP,
    });
    yield* desk.channel.wake;
    yield* TestClock.adjust("1 second");
    yield* desk.bind();
    yield* TestClock.adjust("2 seconds");
    const call = yield* takeCall(desk, "receive");
    assert.deepStrictEqual(call.kind === "receive" && call.delivery.body, {
      kind: "status",
      taskId: NodeId.make("task-1"),
      state: "running",
    });
  }).pipe(Effect.scoped),
);

it.effect("an answer or status before LinkService binds waits for it, and keeps the marker", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    const events = yield* collectEvents(desk);
    const firstEvent = yield* Stream.runHead(desk.port.events).pipe(Effect.forkScoped);
    yield* sendUnwaited(desk, world, "task-1");
    yield* sendUnwaited(desk, world, "task-2");
    deliver(world, "link.status", linkTaskKey("task-1"), {
      linkId: LINK,
      sender: PEER,
      target: ME,
      taskId: NodeId.make("task-1"),
      state: "running",
      relay: STAMP,
    });
    deliver(world, "link.answer", linkTaskKey("task-2"), answerBody("task-2"));
    yield* desk.channel.wake;
    // Both have looked for LinkService and been put off, unless the answer went out at once.
    yield* Effect.raceFirst(
      Queue.take(desk.lookups).pipe(Effect.andThen(Queue.take(desk.lookups))),
      Fiber.join(firstEvent),
    );
    assert.deepStrictEqual(events, []);
    assert.deepStrictEqual((yield* desk.port.pending).map((task) => task.taskId).toSorted(), [
      "task-1",
      "task-2",
    ]);

    yield* desk.bind();
    yield* TestClock.adjust("2 seconds");
    yield* desk.drain;
    yield* takeCall(desk, "receive");
    assert.deepStrictEqual(
      events.map((event) => event._tag === "LateAnswer" && event.answer.taskId),
      [NodeId.make("task-2")],
    );
    assert.deepStrictEqual(yield* desk.port.pending, []);
  }).pipe(Effect.scoped),
);

it.effect("a move to the old path cut short by a restart finishes after it", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const first = yield* boot(world);
    world.policy = () => "hold";
    yield* sendUnwaited(first, world, "task-1");
    // The restart came after the marker said "moving" and before the envelope went.
    const markers = makeLinkPendingMarkers(world.sql);
    const marker = yield* markers.get("task-1");
    yield* markers.put("task-1", { ...marker!, legacy: true });
    assert.deepStrictEqual(yield* first.port.pending, []);
    yield* first.crash;

    const again = yield* boot(world);
    yield* again.bind();
    yield* again.jobsDone;
    assert.deepStrictEqual(
      (yield* callsOf(again)).flatMap((call) =>
        call.kind === "sendLegacy" ? [call.envelope.id] : [],
      ),
      ["task:task-1"],
    );
    assert.deepStrictEqual(yield* markers.list(), []);
  }).pipe(Effect.scoped),
);

it.effect("drops a sender the relay does not vouch for, and a view from outside the home", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    const { home: _home, ...homeless } = desk.handlers();
    // @ts-expect-error -- `home` is required: without it, a view a task brings would apply from any computer.
    const unchecked: LinkInboundHandlers = homeless;
    assert.notProperty(unchecked, "home");
    yield* desk.bind({ home: "env-home" });
    const status = (taskId: string) => ({
      linkId: LINK,
      sender: PEER,
      target: ME,
      taskId: NodeId.make(taskId),
      state: "running" as const,
      relay: STAMP,
    });
    // Another computer than the sender thread's, a missing stamp, a relation that does not fit.
    deliver(world, "link.status", linkTaskKey("t-a"), status("t-a"), {
      from: { accountId: "acct", environmentId: "env-other" },
    });
    deliver(world, "link.status", linkTaskKey("t-b"), { ...status("t-b"), relay: undefined });
    deliver(world, "link.status", linkTaskKey("t-c"), status("t-c"), {
      from: { accountId: "acct-other", environmentId: PEER.environmentId },
    });
    deliver(world, "link.status", linkTaskKey("t-d"), status("t-d"));
    // A task bringing a view, from a computer that is not the group's home here.
    deliver(
      world,
      "link.task",
      linkTargetKey({ linkId: LINK, target: ME }),
      incomingTask("task-1", VIEW),
    );
    yield* desk.drain;
    const calls = yield* callsOf(desk);
    assert.deepStrictEqual(
      calls
        .filter((call) => call.kind === "receive" || call.kind === "applyView")
        .map((call) =>
          call.kind === "membership" || call.kind === "sendLegacy"
            ? call.kind
            : `${call.kind}:${"taskId" in call.delivery.body ? call.delivery.body.taskId : ""}`,
        ),
      ["receive:t-d", "receive:task-1"],
    );

    // Where the home is the sender's computer, or none is held, the view goes first.
    yield* desk.inbound.bind(desk.handlers({ home: null }));
    deliver(
      world,
      "link.task",
      linkTargetKey({ linkId: LINK, target: ME }),
      incomingTask("task-2", VIEW),
    );
    yield* desk.drain;
    const applied = (yield* callsOf(desk)).filter(
      (call) => call.kind === "applyView" || call.kind === "receive",
    );
    assert.deepStrictEqual(
      applied.map((call) => call.kind),
      ["applyView", "receive"],
    );
    const view = applied[0];
    assert.deepStrictEqual(view?.kind === "applyView" && view.delivery.body, {
      kind: "member-joined",
      linkName: "Group",
      status: "active",
      members: VIEW.members,
      version: 3,
    });
  }).pipe(Effect.scoped),
);

it.effect("`settle` is false while the relay cannot be reached", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    yield* desk.bind();
    world.online = false;
    assert.isFalse(yield* desk.port.settle("task-1"));
    world.online = true;
    assert.isTrue(yield* desk.port.settle("task-1"));
    assert.isTrue(yield* desk.port.open);
  }).pipe(Effect.scoped),
);

it.effect("hands each inbound kind to LinkService in the old delivery's shape", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const desk = yield* boot(world);
    yield* desk.bind();
    const base = { linkId: LINK, sender: PEER, target: ME, relay: STAMP };
    deliver(world, "link.view", linkTargetKey({ linkId: LINK, target: ME }), {
      ...base,
      view: null,
      version: 4,
      reason: "user",
    });
    deliver(world, "link.membership", "member:k", { ...base, held: true, version: 4 });
    deliver(world, "link.cancel", "cancel:k", {
      ...base,
      taskId: NodeId.make("task-9"),
      stoppedBy: "peer",
    });
    yield* desk.drain;
    const calls = yield* callsOf(desk);
    const info = (call: Call | undefined) =>
      call === undefined
        ? null
        : call.kind === "membership"
          ? call.body
          : call.kind === "sendLegacy"
            ? null
            : call.delivery;
    assert.deepStrictEqual(
      calls.map((call) => call.kind),
      ["applyView", "membership", "receive"],
    );
    const view = info(calls[0]) as RelayLinkDelivery;
    assert.deepStrictEqual(view.body, { kind: "member-left", reason: "user", version: 4 });
    assert.deepStrictEqual(
      [view.actingAccountId, view.relation, view.sender, view.target],
      ["acct", "same_account", PEER, ME],
    );
    assert.deepStrictEqual((info(calls[2]) as RelayLinkDelivery).body, {
      kind: "cancel",
      taskId: NodeId.make("task-9"),
      stoppedBy: "peer",
    });
  }).pipe(Effect.scoped),
);

it.effect("the server's channel registers the link types it shares state with", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* Effect.all([createLinkTables, createRemoteLinkTables]).pipe(
      Effect.provideService(SqlClient.SqlClient, world.sql),
    );
    const requested = yield* Deferred.make<{ readonly accepts: ReadonlyArray<string> }>();
    const fetch: typeof globalThis.fetch = (_url, init) => {
      const body = init?.body;
      Deferred.doneUnsafe(
        requested,
        Effect.succeed(
          JSON.parse(
            typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array),
          ),
        ),
      );
      return Promise.resolve(new Response(null, { status: 503 }));
    };
    const secrets: Record<string, string> = {
      [RELAY_URL_SECRET]: BINDING.relayUrl,
      [CLOUD_LINKED_USER_ID]: BINDING.accountId,
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET]: BINDING.credential,
    };
    const context = yield* Layer.build(
      RelayMessageChannel.layerLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeedContext(world.database),
            Layer.succeed(ServerSecretStore.ServerSecretStore, {
              get: (name: string) =>
                Effect.succeed(
                  Option.fromNullishOr(secrets[name]).pipe(
                    Option.map((value) => new TextEncoder().encode(value)),
                  ),
                ),
            } as unknown as ServerSecretStore.ServerSecretStore["Service"]),
            Layer.succeed(CloudManagedEndpointRuntime.CloudManagedEndpointRuntime, {
              withLinkStateLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
            } as unknown as CloudManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]),
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(ME.environmentId),
            } as ServerEnvironment.ServerEnvironment["Service"]),
            // Links alone open, so only their types (and the undelivered notice) register.
            Layer.succeed(FwaiFeatureGate, {
              environment: "staging",
              stages: Object.fromEntries(
                Object.keys(FWAI_FEATURE_STAGES).map((feature): [string, FwaiStage] => [
                  feature,
                  feature === "linkMessages" ? "staging" : "dev",
                ]),
              ),
              rpcs: {},
              httpPaths: {},
            }),
            Layer.succeed(FetchHttpClient.Fetch, fetch),
            SecureRandom.layerWebCrypto,
          ),
        ),
      ),
    );
    assert.isNotNull(Context.get(context, LinkChannelState));
    // An older build's leaves were looked for before the channel asked the relay anything.
    const [adopted] = yield* world.sql<{ readonly name: string }>`
      SELECT name FROM fwai_message_channel WHERE name = 'link.leaving-adopted'
    `;
    assert.isDefined(adopted);
    // A channel with no types registered never asks the relay anything.
    const request = yield* Deferred.await(requested).pipe(
      Effect.timeoutOption("2 hours"),
      Effect.forkScoped,
    );
    yield* TestClock.adjust("1 hour");
    yield* TestClock.adjust("1 hour");
    const sent = yield* Fiber.join(request);
    assert.deepStrictEqual(
      Option.map(sent, ({ accepts }) => [...accepts].toSorted()),
      Option.some(
        [
          ...LINK_MESSAGE_TYPES.map((definition) => definition.type),
          "relay.undelivered",
        ].toSorted(),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect.each(["unsupported", "denied"])(
  "a leave an older build left in the outbox is kept before the start sync answers %s",
  (code) =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const inStore = <A>(
        use: (store: LinkStore.LinkStore["Service"]) => Effect.Effect<A, LinkStore.LinkStoreError>,
      ) =>
        LinkStore.LinkStore.use(use).pipe(
          Effect.provide(LinkStore.layer),
          Effect.provideService(SqlClient.SqlClient, world.sql),
        );
      yield* Effect.all([createLinkTables, createRemoteLinkTables]).pipe(
        Effect.provideService(SqlClient.SqlClient, world.sql),
      );
      // The older build: its leave waits in the channel's outbox, and nothing keeps it.
      world.online = false;
      const older = yield* boot(world);
      yield* older.port.send({
        type: "link.membership",
        body: { linkId: LINK, sender: ME, target: PEER, held: false, version: 3 },
      });
      yield* older.crash;
      assert.lengthOf(yield* inStore((store) => store.queuedChannelLeaves), 1);

      // This build: the start sync is answered while LinkService is still to bind.
      world.online = true;
      world.policy = (message) => (message.type === "link.membership" ? { refused: code } : {});
      const desk = yield* boot(world, { environmentId: ME.environmentId });
      assert.isTrue(yield* desk.drain);
      assert.deepStrictEqual(yield* inStore((store) => store.queuedChannelLeaves), []);
      const kept = yield* inStore((store) => store.leaving(LINK, ME.threadId));
      assert.deepStrictEqual(kept && { id: kept.id, body: kept.body }, {
        id: "left:link-1:env-me:t-me",
        body: { kind: "member-left", version: 3 },
      });
      assert.isTrue(yield* inStore((store) => store.leavingAdopted));

      // `unsupported`: once bound, LinkService gets it for the old path, where the kept leave goes.
      yield* desk.bind();
      yield* desk.jobsDone;
      const legacy = (yield* callsOf(desk)).flatMap((call) =>
        call.kind === "sendLegacy" ? [call.envelope.id] : [],
      );
      assert.deepStrictEqual(legacy, code === "unsupported" ? ["left:link-1:env-me:t-me"] : []);
    }).pipe(Effect.scoped),
);

it.effect("a refused leave an older build queued stays queued while keeping it fails", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const inStore = <A>(
      use: (store: LinkStore.LinkStore["Service"]) => Effect.Effect<A, LinkStore.LinkStoreError>,
    ) =>
      LinkStore.LinkStore.use(use).pipe(
        Effect.provide(LinkStore.layer),
        Effect.provideService(SqlClient.SqlClient, world.sql),
      );
    world.online = false;
    const older = yield* boot(world);
    yield* older.port.send({
      type: "link.membership",
      body: { linkId: LINK, sender: ME, target: PEER, held: false, version: 3 },
    });
    yield* older.crash;
    // The link tables missing: keeping the leave fails, as the types register and as it is refused.
    world.online = true;
    world.policy = (message) =>
      message.type === "link.membership" ? { refused: "unsupported" } : {};
    const desk = yield* boot(world, { environmentId: ME.environmentId });
    yield* nextSent(world, "link.membership");
    yield* TestClock.adjust("1 second");
    assert.lengthOf(yield* inStore((store) => store.queuedChannelLeaves), 1);
    yield* Effect.all([createLinkTables, createRemoteLinkTables]).pipe(
      Effect.provideService(SqlClient.SqlClient, world.sql),
    );
    // The failed round's backoff ends; the next one keeps the leave before its row goes.
    yield* TestClock.adjust("5 seconds");
    assert.isTrue(yield* desk.drain);
    assert.deepStrictEqual(yield* inStore((store) => store.queuedChannelLeaves), []);
    assert.strictEqual(
      (yield* inStore((store) => store.leaving(LINK, ME.threadId)))?.id,
      "left:link-1:env-me:t-me",
    );
    yield* desk.bind();
    yield* desk.jobsDone;
    assert.deepStrictEqual(
      (yield* callsOf(desk)).flatMap((call) =>
        call.kind === "sendLegacy" ? [call.envelope.id] : [],
      ),
      ["left:link-1:env-me:t-me"],
    );
  }).pipe(Effect.scoped),
);
