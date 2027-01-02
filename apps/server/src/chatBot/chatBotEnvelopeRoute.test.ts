import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import {
  type ChatBot,
  type ChatBotEnvelope,
  EnvironmentId,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  ProjectId,
  RELAY_CHAT_BOT_ENVELOPE_ROUTE,
  type RelayChatBotDelivery,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  RELAY_LINK_DELIVERY_HEADER,
  RELAY_LINK_DELIVERY_TYP,
  signRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_PUBLIC_KEY, RELAY_ISSUER_SECRET } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { sha256Hex } from "../link/linkEnvelopeRoute.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { handlePost, verifyChatBotDelivery } from "./chatBotEnvelopeRoute.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotService from "./ChatBotService.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";

const environmentId = EnvironmentId.make("env-server");
const relayIssuer = "https://relay.example.test";
const mintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const secrets: ReadonlyMap<string, string> = new Map([
  [CLOUD_MINT_PUBLIC_KEY, mintKeys.publicKey],
  [RELAY_ISSUER_SECRET, relayIssuer],
]);

const layer = Layer.mergeAll(
  PlatformNodeCrypto.layer,
  Layer.mock(ServerSecretStore.ServerSecretStore)({
    get: (name) =>
      Effect.succeed(
        Option.map(Option.fromUndefinedOr(secrets.get(name)), (value) =>
          new TextEncoder().encode(value),
        ),
      ),
  }),
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getEnvironmentId: Effect.succeed(environmentId),
  }),
);

const delivery: RelayChatBotDelivery = {
  type: "sync",
  id: "sync-1",
  targetEnvironmentId: environmentId,
  receivedAt: "2026-12-05T00:00:00.000Z",
};

const proofFor = (
  body: string,
  claims: { readonly environmentId?: string; readonly envelopeId?: string } = {},
) =>
  Effect.gen(function* () {
    const at = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    return yield* signRelayJwt({
      privateKey: mintKeys.privateKey,
      typ: RELAY_LINK_DELIVERY_TYP,
      payload: {
        iss: relayIssuer,
        aud: `t3-env:${claims.environmentId ?? environmentId}`,
        sub: environmentId,
        jti: "proof-1",
        iat: at,
        exp: at + 300,
        environmentId: claims.environmentId ?? environmentId,
        envelopeId: claims.envelopeId ?? delivery.id,
        bodySha256: yield* sha256Hex(body),
      },
    });
  });

// Only a body the relay signed for this environment reaches the group chat service.
it.effect("takes only a chat bot post the relay signed for this exact body and environment", () =>
  Effect.gen(function* () {
    const body = JSON.stringify(delivery);
    const accepted = yield* verifyChatBotDelivery({ proof: yield* proofFor(body), body });
    assert.strictEqual(Option.getOrUndefined(accepted)?.id, "sync-1");
    const other = JSON.stringify({ ...delivery, targetEnvironmentId: "env-other" });
    assert.isTrue(
      Option.isNone(yield* verifyChatBotDelivery({ proof: yield* proofFor(body), body: other })),
    );
    assert.isTrue(Option.isNone(yield* verifyChatBotDelivery({ proof: undefined, body })));
    assert.isTrue(
      Option.isNone(
        yield* verifyChatBotDelivery({
          proof: yield* proofFor(body, { environmentId: "env-other" }),
          body,
        }),
      ),
    );
    assert.isTrue(
      Option.isNone(
        yield* verifyChatBotDelivery({ proof: yield* proofFor(body, { envelopeId: "x" }), body }),
      ),
    );
  }).pipe(Effect.provide(layer)),
);

// A group AI's delivery pushed over the old path, through the real route, into the real service
// and store on one database. The relay here keeps its own state as the real one does: a 2xx
// answer makes a delivery `delivered`, and its sync lists only `queued` ones. A test can stop the
// server mid-way and start it again on the same database, as a crash and restart.

const threadId = ThreadId.make("thread-bot");
const now = "2026-12-29T10:00:00.000Z";
const codexModel = { instanceId: "codex", model: "gpt-5" } as never as ModelSelection;

const bot: ChatBot = {
  id: "bot-1",
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId,
  threadId,
  status: "active",
  pausedReason: null,
  policy: {
    mentionPolicy: "all_members",
    selectedUserIds: [],
    runtimeModeCeiling: null,
    allowSchedules: true,
  },
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: now,
};
const paused: ChatBot = { ...bot, status: "paused", pausedReason: "owner" };

const envelope = (deliveryId: string, expiresAt = "2099-01-01T00:00:00.000Z"): ChatBotEnvelope => ({
  deliveryId,
  bot: { id: bot.id, name: bot.name, threadId, policy: bot.policy },
  conversation: { id: "group-1", title: "Team" },
  chain: { id: `chain-${deliveryId}`, hop: 1 },
  triggerSeq: 10,
  trigger: { kind: "user", userId: "alice", username: "alice", external: false },
  rootUser: { userId: "alice", username: "alice", external: false },
  context: [
    {
      seq: 10,
      authorKind: "user",
      authorId: "alice",
      authorName: "alice",
      body: `@Helper do ${deliveryId}`,
      replyToSeq: null,
      createdAt: now,
    },
  ],
  omittedCount: 0,
  expiresAt,
});

interface World {
  /** What the relay, the computer's outside, has seen and holds; it outlives a restart. */
  readonly log: Queue.Queue<string>;
  /** The bots the relay's sync lists. */
  relayBots: ReadonlyArray<ChatBot>;
  readonly deliveries: Map<
    string,
    { readonly envelope: ChatBotEnvelope; state: "queued" | "delivered" | "cancelled" | "other" }
  >;
  /** The route's answers never reach the relay, as on a cut connection. */
  answersLost: boolean;
  attempts: number;
  readonly commands: Array<OrchestrationV2ServerCommand>;
  readonly runs: Array<OrchestrationV2Run>;
  /**
   * The next hold waits here: before it writes anything, or, `writing`, as a write already sent
   * to the database that commits whatever happens to the caller.
   */
  holdGate:
    | {
        readonly reached: Deferred.Deferred<void>;
        readonly go: Deferred.Deferred<void>;
        readonly writing?: boolean;
      }
    | undefined;
  failHold: boolean;
  /** `delivered` reports wait here while set. */
  reportGate: Deferred.Deferred<void> | undefined;
}

const makeWorld = Effect.gen(function* () {
  const world: World = {
    log: yield* Queue.unbounded<string>(),
    relayBots: [bot],
    deliveries: new Map(),
    answersLost: false,
    attempts: 0,
    commands: [],
    runs: [],
    holdGate: undefined,
    failHold: false,
    reportGate: undefined,
  };
  return world;
});

const dispatches = (world: World, deliveryId: string) =>
  world.commands.filter(
    (command) => command.type === "message.dispatch" && command.botDeliveryId === deliveryId,
  ).length;

const layerFor = (world: World) => {
  const say = (entry: string) => Queue.offerUnsafe(world.log, entry);
  const relay = Layer.succeed(ChatBotRelay.ChatBotRelay, {
    sync: Effect.sync(() => {
      say("relay:sync");
      return {
        bots: world.relayBots,
        deliveries: [...world.deliveries.values()]
          .filter((delivery) => delivery.state === "queued")
          .map((delivery) => delivery.envelope),
        hasMore: false,
        cancelledDeliveryIds: [...world.deliveries]
          .filter(([, delivery]) => delivery.state === "cancelled")
          .map(([id]) => id),
        schedules: [],
      };
    }),
    reportDelivery: (deliveryId, state) =>
      Effect.gen(function* () {
        say(`relay:${state}:${deliveryId}`);
        if (state === "delivered" && world.reportGate !== undefined) {
          yield* Deferred.await(world.reportGate);
        }
        const held = world.deliveries.get(deliveryId);
        if (held?.state === "cancelled") return "closed" as const;
        if (held !== undefined) held.state = state === "delivered" ? "delivered" : "other";
        return "ok" as const;
      }),
    reply: (deliveryId) =>
      Effect.sync(() => {
        say(`relay:reply:${deliveryId}`);
        return { outcome: "ok" as const, seq: null };
      }),
    progress: () => Effect.succeed({ outcome: "ok" as const, seq: null }),
    close: () => Effect.succeed("ok" as const),
    reportBotStatus: () => Effect.succeed("ok" as const),
    reportOffline: Effect.succeed("ok" as const),
  } satisfies Partial<
    ChatBotRelay.ChatBotRelay["Service"]
  > as unknown as ChatBotRelay.ChatBotRelay["Service"]);
  // Every run ends at once with an answer, so `idle` sees the whole delivery through.
  const threads = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    hasReceipt: (commandId) =>
      Effect.succeed(world.commands.some((command) => command.commandId === commandId)),
    getThreadShell: () =>
      Effect.succeed({
        projectId: ProjectId.make("project-1"),
        deletedAt: null,
        archivedAt: null,
        autoSettleDisabledAt: null,
        runtimeMode: "auto",
        modelSelection: codexModel,
        worktreePath: null,
        pullRequests: [],
      } as never),
    getThreadRecords: (recordsThreadId, _fields, filter) =>
      Effect.succeed({
        thread: {},
        subagents: [],
        runtimeRequests: [],
        contextTransfers: [],
        runs: world.runs.filter(
          (run) =>
            run.threadId === recordsThreadId &&
            (filter?.runStatuses === undefined || filter.runStatuses.includes(run.status)) &&
            (filter?.runIds === undefined || filter.runIds.includes(run.id)),
        ),
        messages: [],
        providerThreads: [{ pendingBackgroundTasks: [] }],
        turnItems: world.runs.map((run) => ({
          id: `item-${run.id}`,
          type: "assistant_message",
          runId: run.id,
          text: "Done.",
          ordinal: 1,
          messageId: null,
        })),
      } as never),
    dispatch: (command: OrchestrationV2ServerCommand) =>
      Effect.sync(() => {
        world.commands.push(command);
        if (command.type === "message.dispatch") {
          say(`dispatch:${command.botDeliveryId}`);
          world.runs.push({
            id: RunId.make(`run-${command.botDeliveryId}-${world.runs.length}`),
            threadId: command.threadId,
            ordinal: world.runs.length + 1,
            status: "completed",
            userMessageId: command.commandId,
            actingAccountId: command.actingAccountId,
            originBotDeliveryId: command.originBotDeliveryId,
            botDeliveryId: command.botDeliveryId,
          } as unknown as OrchestrationV2Run);
        }
        return {} as never;
      }),
    getThreadEventSequence: () => Effect.succeed(0),
    streamStoredEventsFrom: () => Stream.never,
    waitForThread: (input) =>
      Effect.sync(() => {
        const run = world.runs.find((candidate) => candidate.id === input.runId)!;
        return { threadId: input.threadId, run, timedOut: false, resultRun: run };
      }),
  } satisfies Partial<
    ThreadManagementService.ThreadManagementService["Service"]
  > as unknown as ThreadManagementService.ThreadManagementService["Service"]);
  const store = Layer.effect(
    ChatBotStore.ChatBotStore,
    Effect.gen(function* () {
      const base = yield* ChatBotStore.ChatBotStore;
      return ChatBotStore.ChatBotStore.of({
        ...base,
        hold: (held) =>
          Effect.gen(function* () {
            const write = Effect.suspend(() =>
              world.failHold ? Effect.die(new Error("database is locked")) : base.hold(held),
            );
            const gate = world.holdGate;
            if (gate === undefined) return yield* write;
            world.holdGate = undefined;
            const wait = Deferred.succeed(gate.reached, undefined).pipe(
              Effect.andThen(Deferred.await(gate.go)),
            );
            if (gate.writing) return yield* Effect.uninterruptible(Effect.andThen(wait, write));
            // Nothing written yet: the post may still be ended here.
            yield* Effect.interruptible(wait);
            return yield* write;
          }),
      });
    }),
  ).pipe(Layer.provide(ChatBotStore.layer));
  return ChatBotService.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(store, ChatBotTopicStore.layer)),
    Layer.provide(Layer.mergeAll(relay, threads)),
  );
};

/**
 * The relay posts the delivery to the route, signed as it signs it, and moves it to `delivered`
 * on a 2xx answer that reaches it. Returns the route's status.
 */
const push = (world: World, sent: ChatBotEnvelope) =>
  Effect.gen(function* () {
    const delivery: RelayChatBotDelivery = {
      type: "delivery",
      id: `chat-bot:${sent.deliveryId}:${++world.attempts}`,
      targetEnvironmentId: environmentId,
      envelope: sent,
      receivedAt: now,
    };
    const body = JSON.stringify(delivery);
    const proof = yield* proofFor(body, { envelopeId: delivery.id });
    const request = new Request(`http://localhost${RELAY_CHAT_BOT_ENVELOPE_ROUTE}`, {
      method: "POST",
      headers: { [RELAY_LINK_DELIVERY_HEADER]: proof, "content-type": "application/json" },
      body,
    });
    const response = yield* handlePost.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(request),
      ),
    );
    const held = world.deliveries.get(sent.deliveryId);
    if (response.status < 300 && !world.answersLost && held?.state === "queued") {
      held.state = "delivered";
    }
    return response.status;
  }).pipe(Effect.provide(layer), Effect.orDie);

/** The relay has a new request for the bot, queued until a post of it is answered. */
const queue = (world: World, sent: ChatBotEnvelope) =>
  world.deliveries.set(sent.deliveryId, { envelope: sent, state: "queued" });

/** One run of the server on the test's database, started as a process start does. */
const serve = <A>(
  world: World,
  body: (
    service: ChatBotService.ChatBotService["Service"],
  ) => Effect.Effect<A, never, ChatBotStore.ChatBotStore | ChatBotService.ChatBotService>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = yield* ChatBotService.ChatBotService;
      yield* service.recover;
      yield* service.idle;
      return yield* body(service);
    }).pipe(Effect.provide(layerFor(world))),
  );

/** The computer knows `bots` from an earlier sync. */
const knownBots = (bots: ReadonlyArray<ChatBot>) =>
  Effect.flatMap(ChatBotStore.ChatBotStore, (store) => store.replaceBots(bots)).pipe(
    Effect.provide(ChatBotStore.layer),
  );

const testing = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    return yield* effect;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

describe("a group AI's delivery pushed over the old path", () => {
  it.effect("is answered only once held: a crash before that leaves it queued to run once", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* knownBots([bot]);
        yield* serve(world, () =>
          Effect.gen(function* () {
            queue(world, envelope("d1"));
            const gate = {
              reached: yield* Deferred.make<void>(),
              go: yield* Deferred.make<void>(),
            };
            world.holdGate = gate;
            const posting = yield* push(world, envelope("d1")).pipe(Effect.forkChild);
            yield* Deferred.await(gate.reached);
            for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
            // Not answered while the write waits: the relay's timeout ends the post.
            assert.isUndefined(posting.pollUnsafe());
            yield* Fiber.interrupt(posting);
          }),
        );
        assert.strictEqual(world.deliveries.get("d1")?.state, "queued");
        // Started again on the same database: the sync lists it, and it runs once.
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            yield* service.sync;
            yield* service.idle;
          }),
        );
        assert.strictEqual(dispatches(world, "d1"), 1);
        assert.notStrictEqual(world.deliveries.get("d1")?.state, "queued");
      }),
    ),
  );

  it.effect("held but stopped before it ran, it runs once after a restart", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* knownBots([bot]);
        yield* serve(world, () =>
          Effect.gen(function* () {
            queue(world, envelope("d1"));
            world.reportGate = yield* Deferred.make<void>();
            assert.strictEqual(yield* push(world, envelope("d1")), 202);
            // Held and answered; the process stops while confirming, before any model call.
            yield* Queue.take(world.log).pipe(
              Effect.repeat({ until: (entry) => entry === "relay:delivered:d1" }),
            );
            assert.strictEqual(dispatches(world, "d1"), 0);
          }),
        );
        world.reportGate = undefined;
        assert.strictEqual(world.deliveries.get("d1")?.state, "delivered");
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            yield* service.sync;
            yield* service.idle;
          }),
        );
        assert.strictEqual(dispatches(world, "d1"), 1);
      }),
    ),
  );

  it.effect("ended while its write commits, it still runs once, with no restart or sync", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* knownBots([bot]);
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            queue(world, envelope("d1"));
            const gate = {
              reached: yield* Deferred.make<void>(),
              go: yield* Deferred.make<void>(),
              writing: true,
            };
            world.holdGate = gate;
            const posting = yield* push(world, envelope("d1")).pipe(Effect.forkChild);
            yield* Deferred.await(gate.reached);
            // The relay's timeout ends the post while the write is under way; the write commits.
            yield* Effect.sync(() => posting.interruptUnsafe());
            yield* Deferred.succeed(gate.go, undefined);
            yield* Fiber.await(posting);
            yield* service.idle;
            assert.strictEqual(dispatches(world, "d1"), 1);
          }),
        );
      }),
    ),
  );

  it.effect("a failed write is not answered as taken, and the next sync runs it once", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* knownBots([bot]);
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            queue(world, envelope("d1"));
            world.failHold = true;
            assert.strictEqual(yield* push(world, envelope("d1")), 503);
            yield* service.idle;
            assert.strictEqual(world.deliveries.get("d1")?.state, "queued");
            assert.strictEqual(dispatches(world, "d1"), 0);
            world.failHold = false;
            yield* service.sync;
            yield* service.idle;
            assert.strictEqual(dispatches(world, "d1"), 1);
          }),
        );
      }),
    ),
  );

  it.effect("for a bot not here yet, it is held and runs once a sync brings the bot", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.relayBots = [];
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            queue(world, envelope("d1"));
            assert.strictEqual(yield* push(world, envelope("d1")), 202);
            yield* service.idle;
            // The sync the post started does not list the bot either: held, not run.
            assert.strictEqual(dispatches(world, "d1"), 0);
            world.relayBots = [bot];
            yield* service.sync;
            yield* service.idle;
            assert.strictEqual(dispatches(world, "d1"), 1);
            yield* service.sync;
            yield* service.idle;
            assert.strictEqual(dispatches(world, "d1"), 1);
          }),
        );
      }),
    ),
  );

  it.effect("for a bot paused here, it waits held and runs once its bot is active again", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.relayBots = [paused];
        yield* knownBots([paused]);
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            queue(world, envelope("d1"));
            assert.strictEqual(yield* push(world, envelope("d1")), 202);
            yield* service.idle;
            // Still paused at the relay: held, not run.
            assert.strictEqual(dispatches(world, "d1"), 0);
            world.relayBots = [bot];
            yield* service.sync;
            yield* service.idle;
            assert.strictEqual(dispatches(world, "d1"), 1);
            yield* service.sync;
            yield* service.idle;
            assert.strictEqual(dispatches(world, "d1"), 1);
          }),
        );
      }),
    ),
  );

  it.effect("for a bot this computer still thinks paused, it runs once the sync says active", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.relayBots = [paused];
        yield* knownBots([paused]);
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            // Resumed at the relay, which posts its waiting request before this computer synced.
            world.relayBots = [bot];
            queue(world, envelope("d1"));
            assert.strictEqual(yield* push(world, envelope("d1")), 202);
            yield* service.idle;
            assert.strictEqual(dispatches(world, "d1"), 1);
          }),
        );
      }),
    ),
  );

  it.effect("posted again after a lost answer and listed by a sync, it runs once", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* knownBots([bot]);
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            queue(world, envelope("d1"));
            world.answersLost = true;
            assert.strictEqual(yield* push(world, envelope("d1")), 202);
            assert.strictEqual(yield* push(world, envelope("d1")), 202);
            yield* service.idle;
            // Neither the answers nor the report reached the relay: its sync lists it again.
            world.deliveries.get("d1")!.state = "queued";
            yield* service.sync;
            yield* service.idle;
            assert.strictEqual(dispatches(world, "d1"), 1);
          }),
        );
      }),
    ),
  );

  it.effect("an expired or cancelled one is answered and never runs", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.relayBots = [paused];
        yield* knownBots([paused]);
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            const expired = envelope("old", "2026-12-29T09:00:00.000Z");
            queue(world, expired);
            assert.strictEqual(yield* push(world, expired), 202);
            // Held while its bot is paused, then cancelled in the group.
            queue(world, envelope("d1"));
            assert.strictEqual(yield* push(world, envelope("d1")), 202);
            yield* service.idle;
            world.deliveries.get("d1")!.state = "cancelled";
            world.relayBots = [bot];
            yield* service.sync;
            yield* service.idle;
            // A late post of the cancelled one changes nothing.
            assert.strictEqual(yield* push(world, envelope("d1")), 202);
            yield* service.idle;
            const store = yield* ChatBotStore.ChatBotStore;
            assert.isUndefined(yield* store.get("old"));
            assert.strictEqual((yield* store.get("d1"))?.state, "cancelled");
          }),
        );
        assert.strictEqual(dispatches(world, "old"), 0);
        assert.strictEqual(dispatches(world, "d1"), 0);
      }),
    ),
  );

  it.effect("is answered once held, without waiting for a slow report to the relay", () =>
    testing(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* knownBots([bot]);
        yield* serve(world, (service) =>
          Effect.gen(function* () {
            queue(world, envelope("d1"));
            const report = yield* Deferred.make<void>();
            world.reportGate = report;
            assert.strictEqual(yield* push(world, envelope("d1")), 202);
            const store = yield* ChatBotStore.ChatBotStore;
            assert.strictEqual((yield* store.get("d1"))?.state, "queued");
            assert.strictEqual(dispatches(world, "d1"), 0);
            yield* Deferred.succeed(report, undefined);
            yield* service.idle;
            assert.strictEqual(dispatches(world, "d1"), 1);
          }),
        );
      }),
    ),
  );
});
