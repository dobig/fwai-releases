import { assert, describe, it } from "@effect/vitest";
import {
  type ChatBot,
  type ChatBotEnvelope,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  ProjectId,
  type RelayChatBotDelivery,
  type RelayChatBotSyncResponse,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  ChatBotBotMessage,
  ChatBotCloseMessage,
  ChatBotDeliveryEndedMessage,
  ChatBotDeliveryMessage,
  ChatBotDeliveryPostedMessage,
  ChatBotDeliveryStateMessage,
  ChatBotProgressMessage,
  ChatBotReplyMessage,
  ChatBotReportMessage,
} from "@t3tools/contracts/fwai/relayApi";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import { FwaiFeatureGate } from "../fwai/fwaiFeatureGate.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  channelLayer,
  type ChannelWorld,
  makeChannelWorld,
  reconnect,
  relayRound,
  type SentMessage,
  untilLogged,
} from "./ChatBotChannel.testkit.ts";
import { makeChatBotChannelRows } from "./chatBotChannelRows.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotService from "./ChatBotService.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";
import { topicThreadIdFor } from "./chatBotLanes.ts";
import * as SqlClient from "effect/sql/SqlClient";

// Group AIs on the message channel: the real service, store, core and callbacks on one database,
// a relay each test scripts round by round, and a fake thread runtime. The log interleaves what
// the service wrote to the channel (`send:`), asked over the old HTTP path (`http:`), ran
// (`dispatch:`, `interrupt:`) and recorded (`state:`), in the order it happened.

const threadId = ThreadId.make("thread-bot");
const now = "2026-12-27T10:00:00.000Z";
const codexModel = { instanceId: "codex", model: "gpt-5" } as never as ModelSelection;

const bot: ChatBot = {
  id: "bot-1",
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: "environment-1" as ChatBot["environmentId"],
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

const seqs = new Map<string, number>();
const seqOf = (deliveryId: string) => {
  const known = seqs.get(deliveryId);
  if (known !== undefined) return known;
  const next = 10 + seqs.size;
  seqs.set(deliveryId, next);
  return next;
};

/** Each request from its own member and message, so none waits for another's. */
const envelope = (deliveryId: string): ChatBotEnvelope => ({
  deliveryId,
  bot: { id: bot.id, name: bot.name, threadId, policy: bot.policy },
  conversation: { id: "group-1", title: "Team" },
  chain: { id: `chain-${deliveryId}`, hop: 1 },
  triggerSeq: seqOf(deliveryId),
  trigger: { kind: "user", userId: `user-${deliveryId}`, username: deliveryId, external: false },
  rootUser: { userId: `user-${deliveryId}`, username: deliveryId, external: false },
  context: [
    {
      seq: seqOf(deliveryId),
      authorKind: "user",
      authorId: `user-${deliveryId}`,
      authorName: deliveryId,
      body: `@Helper do ${deliveryId}`,
      replyToSeq: null,
      createdAt: now,
    },
  ],
  omittedCount: 0,
  expiresAt: "2099-01-01T00:00:00.000Z",
});

const botMessage = { type: ChatBotBotMessage.type, key: bot.id, body: { botId: bot.id, bot } };
const deliveryMessage = (deliveryId: string) => ({
  type: ChatBotDeliveryMessage.type,
  key: deliveryId,
  body: { envelope: envelope(deliveryId) },
});
const endedMessage = (deliveryId: string) => ({
  type: ChatBotDeliveryEndedMessage.type,
  key: deliveryId,
  body: { deliveryId, botId: bot.id, reason: "cancelled" },
});

interface World {
  readonly runs: Array<OrchestrationV2Run>;
  readonly settle: Map<string, Deferred.Deferred<void>>;
  readonly answers: Map<string, string>;
  readonly backgroundTasks: Map<string, Array<Record<string, unknown>>>;
  readonly version: SubscriptionRef.SubscriptionRef<number>;
  readonly commands: Array<OrchestrationV2ServerCommand>;
  /** Interrupts wait here while set, so a test sees the delivery mid-stop. */
  holdInterrupts: Deferred.Deferred<void> | undefined;
  /** What the old sync answers; null as if the relay could not be reached. */
  synced: RelayChatBotSyncResponse | null;
  /** The next read of the bots waits here once, so a test sees a report mid-write. */
  holdBots:
    | { readonly reading: Deferred.Deferred<void>; readonly go: Deferred.Deferred<void> }
    | undefined;
}

const makeWorld = Effect.gen(function* () {
  const world: World = {
    runs: [],
    settle: new Map(),
    answers: new Map(),
    backgroundTasks: new Map(),
    version: yield* SubscriptionRef.make(0),
    commands: [],
    holdInterrupts: undefined,
    synced: null,
    holdBots: undefined,
  };
  return world;
});

const layerFor = (world: World, channel: ChannelWorld) => {
  const say = (entry: string) => Queue.offerUnsafe(channel.log, entry);
  const relay = Layer.succeed(ChatBotRelay.ChatBotRelay, {
    sync: Effect.sync(() => {
      say("http:sync");
      return world.synced;
    }),
    reportDelivery: (deliveryId, state) =>
      Effect.sync(() => {
        say(`http:${state}:${deliveryId}`);
        return "ok" as const;
      }),
    reply: (deliveryId) =>
      Effect.sync(() => {
        say(`http:reply:${deliveryId}`);
        return { outcome: "ok" as const, seq: null };
      }),
    reportBotStatus: () => Effect.succeed("ok" as const),
    reportOffline: Effect.succeed("ok" as const),
  } satisfies Partial<
    ChatBotRelay.ChatBotRelay["Service"]
  > as unknown as ChatBotRelay.ChatBotRelay["Service"]);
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
        providerThreads: [
          { pendingBackgroundTasks: world.backgroundTasks.get(recordsThreadId) ?? [] },
        ],
        turnItems: world.runs.flatMap((run) =>
          world.answers.has(run.id)
            ? [
                {
                  id: `item-${run.id}`,
                  type: "assistant_message",
                  runId: run.id,
                  text: world.answers.get(run.id),
                  ordinal: 1,
                  messageId: null,
                },
              ]
            : [],
        ),
      } as never),
    dispatch: (command: OrchestrationV2ServerCommand) =>
      Effect.gen(function* () {
        world.commands.push(command);
        if (command.type === "message.dispatch") {
          const deliveryId = command.botDeliveryId ?? "none";
          say(`dispatch:${deliveryId}`);
          const run = {
            id: RunId.make(`run-${deliveryId}`),
            threadId: command.threadId,
            ordinal: world.runs.length + 1,
            status: "running",
            userMessageId: command.commandId,
            actingAccountId: command.actingAccountId,
            originBotDeliveryId: command.originBotDeliveryId,
            botDeliveryId: command.botDeliveryId,
          } as unknown as OrchestrationV2Run;
          world.runs.push(run);
          world.settle.set(run.id, yield* Deferred.make<void>());
        } else if (command.type === "run.interrupt") {
          say(`interrupt:${command.runId}`);
          if (world.holdInterrupts !== undefined) yield* Deferred.await(world.holdInterrupts);
          const index = world.runs.findIndex((run) => run.id === command.runId);
          world.runs[index] = { ...world.runs[index]!, status: "interrupted" };
        }
        return {} as never;
      }),
    getThreadEventSequence: () => Effect.succeed(0),
    streamStoredEventsFrom: () =>
      SubscriptionRef.changes(world.version).pipe(Stream.map(() => ({}) as never)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        const settle = world.settle.get(input.runId!);
        if (settle !== undefined) yield* Deferred.await(settle);
        const run = world.runs.find((candidate) => candidate.id === input.runId)!;
        return { threadId: input.threadId, run, timedOut: false, resultRun: run };
      }),
  } satisfies Partial<
    ThreadManagementService.ThreadManagementService["Service"]
  > as unknown as ThreadManagementService.ThreadManagementService["Service"]);
  // Every state the service writes, logged with what it sent.
  const store = Layer.effect(
    ChatBotStore.ChatBotStore,
    Effect.gen(function* () {
      const base = yield* ChatBotStore.ChatBotStore;
      return ChatBotStore.ChatBotStore.of({
        ...base,
        bots: Effect.suspend(() => {
          const hold = world.holdBots;
          if (hold === undefined) return base.bots;
          world.holdBots = undefined;
          return Deferred.succeed(hold.reading, undefined).pipe(
            Effect.andThen(Deferred.await(hold.go)),
            Effect.andThen(base.bots),
          );
        }),
        update: (deliveryId, patch) =>
          base
            .update(deliveryId, patch)
            .pipe(
              Effect.tap(() =>
                patch.state === undefined
                  ? Effect.void
                  : Effect.sync(() => say(`state:${deliveryId}:${patch.state}`)),
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(ChatBotStore.layer));
  const watcherDeps = Layer.mergeAll(
    Layer.succeed(EventSink.EventSinkV2, {
      latestSequence: () => Effect.succeed(0),
      stream: () => Stream.never,
    } as unknown as EventSink.EventSinkV2["Service"]),
    Layer.succeed(
      CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
      {} as CloudManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"],
    ),
  );
  return ChatBotService.layerWatchers.pipe(
    Layer.provideMerge(ChatBotService.layer),
    Layer.provideMerge(channelLayer(channel)),
    Layer.provideMerge(Layer.mergeAll(store, ChatBotTopicStore.layer)),
    Layer.provide(Layer.mergeAll(relay, threads, watcherDeps)),
  );
};

/** One run of the server on the test's database; it stops when `body` ends, as a restart. */
const serve = <A, E>(
  world: World,
  channel: ChannelWorld,
  body: Effect.Effect<
    A,
    E,
    | ChatBotStore.ChatBotStore
    | ChatBotService.ChatBotService
    | ChatBotTopicStore.ChatBotTopicStore
    | SqlClient.SqlClient
  >,
) => Effect.scoped(body.pipe(Effect.provide(layerFor(world, channel))));

/** The server's first report, which every start sends, accepted. */
const reported = (channel: ChannelWorld) =>
  untilLogged(channel, `send:${ChatBotReportMessage.type}:report`).pipe(
    Effect.andThen(relayRound(channel)),
  );

const stateOf = (deliveryId: string) =>
  Effect.flatMap(ChatBotStore.ChatBotStore, (store) => store.get(deliveryId)).pipe(
    Effect.map((row) => row?.state),
  );

const refuseRunning =
  (code: string) =>
  (message: SentMessage): string =>
    message.type === ChatBotDeliveryStateMessage.type && message.body.state === "running"
      ? code
      : "accept";

const withDatabase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(SqlitePersistence.layerMemory));

describe("a group AI's request on the message channel", () => {
  it.effect(
    "starts its model only once the relay confirmed running, and asks again after a restart",
    () =>
      withDatabase(
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const channel = yield* makeChannelWorld;
          const database = yield* Effect.context<SqlClient.SqlClient>();
          yield* serve(
            world,
            channel,
            Effect.gen(function* () {
              yield* reported(channel);
              // Refused as closed: cancelled, and no model call at all.
              yield* relayRound(channel, { receive: [botMessage, deliveryMessage("d1")] });
              yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:d1:running`);
              assert.strictEqual(yield* stateOf("d1"), "starting");
              yield* relayRound(channel, { answer: refuseRunning("closed") });
              yield* untilLogged(channel, "state:d1:cancelled");
              assert.isFalse(world.commands.some((command) => command.type === "message.dispatch"));

              // Confirmed: its model starts only then.
              yield* relayRound(channel, { receive: [deliveryMessage("d2")] });
              const before = yield* untilLogged(
                channel,
                `send:${ChatBotDeliveryStateMessage.type}:d2:running`,
              );
              assert.notInclude(before, "dispatch:d2");
              yield* relayRound(channel);
              yield* untilLogged(channel, "dispatch:d2");

              // Asked, then the server stops before the relay answers.
              yield* relayRound(channel, { receive: [deliveryMessage("d3")] });
              yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:d3:running`);
            }),
          ).pipe(Effect.provideContext(database));
          yield* serve(
            world,
            channel,
            Effect.gen(function* () {
              // Still `starting`: it asks again, and runs once the relay confirms.
              const asked = yield* untilLogged(
                channel,
                `send:${ChatBotDeliveryStateMessage.type}:d3:running`,
              );
              assert.notInclude(asked, "dispatch:d3");
              assert.strictEqual(yield* stateOf("d3"), "starting");
              yield* relayRound(channel);
              yield* untilLogged(channel, "dispatch:d3");
              assert.strictEqual(world.runs.filter((run) => run.botDeliveryId === "d3").length, 1);
            }),
          ).pipe(Effect.provideContext(database));
        }),
      ),
  );

  it.effect("one stopped here while it waits for running gives up its bot's place at once", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            yield* relayRound(channel, { receive: [botMessage, deliveryMessage("d1")] });
            yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:d1:running`);
            // Unbound before the relay answers: cancelled here, its `running` still unanswered.
            yield* relayRound(channel, {
              answer: refuseRunning("hold"),
              receive: [{ ...botMessage, body: { botId: bot.id, bot: null } }],
            });
            yield* untilLogged(channel, "state:d1:cancelled");
            // Bound again: the same member's next request starts without waiting for that answer.
            const first = envelope("d1");
            yield* relayRound(channel, {
              answer: refuseRunning("hold"),
              receive: [
                botMessage,
                {
                  ...deliveryMessage("d2"),
                  body: {
                    envelope: {
                      ...envelope("d2"),
                      trigger: first.trigger,
                      rootUser: first.rootUser,
                    },
                  },
                },
              ],
            });
            yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:d2:running`);
          }),
        );
      }),
    ),
  );

  it.effect(
    "an end that comes before its delivery keeps it from running; one that comes while it runs stops it first",
    () =>
      withDatabase(
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const channel = yield* makeChannelWorld;
          yield* serve(
            world,
            channel,
            Effect.gen(function* () {
              yield* reported(channel);
              yield* relayRound(channel, { receive: [botMessage, endedMessage("early")] });
              yield* relayRound(channel, { receive: [deliveryMessage("early")] });
              assert.isUndefined(yield* stateOf("early"));

              yield* relayRound(channel, { receive: [deliveryMessage("d1")] });
              yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:d1:running`);
              yield* relayRound(channel);
              yield* untilLogged(channel, "dispatch:d1");
              const release = yield* Deferred.make<void>();
              world.holdInterrupts = release;
              yield* relayRound(channel, { receive: [endedMessage("d1")] });
              yield* untilLogged(channel, "interrupt:run-d1");
              // Its run is still being stopped: not cancelled yet.
              assert.strictEqual(yield* stateOf("d1"), "stopping");
              yield* Deferred.succeed(release, undefined);
              yield* untilLogged(channel, "state:d1:cancelled");
              assert.isFalse(
                [...channel.seen.values()].some(
                  (message) => message.key === "early" || message.type === ChatBotReplyMessage.type,
                ),
              );
            }),
          );
        }),
      ),
  );
});

describe("a group AI's request the relay ended", () => {
  const threadDeleted = {
    sequence: 2,
    event: {
      id: "event-deleted",
      type: "thread.deleted",
      threadId,
      occurredAt: DateTime.makeUnsafe(now),
    },
  } as unknown as OrchestrationV2StoredEvent;

  it.effect("ends cancelled when this computer cancels it before taking up the end", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            yield* relayRound(channel, { receive: [botMessage, deliveryMessage("d1")] });
            yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:d1:running`);
            yield* relayRound(channel);
            yield* untilLogged(channel, "dispatch:d1");
            // The relay's end is written, and the service has not taken it up yet ...
            const rows = makeChatBotChannelRows(yield* SqlClient.SqlClient);
            yield* rows.deliveries.setState("d1", "stopping", Date.parse(now));
            // ... when the AI's thread is deleted here, which cancels its requests.
            const service = yield* ChatBotService.ChatBotService;
            yield* service.onEvent(threadDeleted);
            yield* untilLogged(channel, "interrupt:run-d1");
            yield* untilLogged(channel, "state:d1:cancelled");
          }),
        );
      }),
    ),
  );

  it.effect("left stopping is settled by a server started without the channel", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* Effect.gen(function* () {
          const store = yield* ChatBotStore.ChatBotStore;
          yield* store.replaceBots([bot]);
          yield* store.hold(envelope("d1"));
          yield* store.update("d1", { state: "stopping" });
        }).pipe(Effect.provide(ChatBotStore.layer));
        yield* serve(world, channel, untilLogged(channel, "state:d1:cancelled")).pipe(
          Effect.provideService(FwaiFeatureGate, {
            environment: "dev",
            stages: {},
            rpcs: {},
            httpPaths: {},
          }),
        );
      }),
    ),
  );
});

describe("a group AI's progress on the message channel", () => {
  const leaveRunning = (world: World, deliveryId: string) =>
    world.backgroundTasks.set(String(topicThreadIdFor(deliveryId)), [
      {
        taskId: "task-1",
        kind: "command",
        awaited: true,
        runId: `run-${deliveryId}`,
        description: "Trial",
      },
    ]);
  const finishRun = (world: World, deliveryId: string, text: string) =>
    Effect.gen(function* () {
      const id = RunId.make(`run-${deliveryId}`);
      const index = world.runs.findIndex((run) => run.id === id);
      world.runs[index] = { ...world.runs[index]!, status: "completed" };
      world.answers.set(id, text);
      yield* Deferred.succeed(world.settle.get(id)!, undefined);
    });
  /** Running in its side chat, its turn just ended with work left: its progress is sent. */
  const toProgress = (world: World, channel: ChannelWorld, deliveryId: string) =>
    Effect.gen(function* () {
      yield* relayRound(channel, { receive: [botMessage, deliveryMessage(deliveryId)] });
      yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:${deliveryId}:running`);
      yield* relayRound(channel);
      yield* untilLogged(channel, `dispatch:${deliveryId}`);
      leaveRunning(world, deliveryId);
      yield* finishRun(world, deliveryId, "Started the trial.");
      yield* untilLogged(channel, `send:${ChatBotProgressMessage.type}:${deliveryId}`);
    });
  const progressOf = (message: SentMessage) => message.type === ChatBotProgressMessage.type;
  const progresses = (channel: ChannelWorld, deliveryId: string) =>
    [...channel.seen.values()].filter(
      (message) => progressOf(message) && message.key === deliveryId,
    );
  const roundsOf = (deliveryId: string) =>
    Effect.flatMap(ChatBotStore.ChatBotStore, (store) => store.get(deliveryId)).pipe(
      Effect.map((row) => row?.progressRounds),
    );

  it.effect("every answer to a progress lets the request go on, and its seq leads back to it", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            const store = yield* ChatBotStore.ChatBotStore;
            yield* reported(channel);

            // Accepted: counted, its files cleared; then it shows in the background.
            yield* toProgress(world, channel, "taken");
            yield* relayRound(channel);
            yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:taken:running`);
            assert.deepStrictEqual(yield* roundsOf("taken"), ["r1"]);
            // The relay posted it as message 77: a reply to that continues its topic.
            yield* relayRound(channel, {
              receive: [
                {
                  type: ChatBotDeliveryPostedMessage.type,
                  key: "taken/progress/r1",
                  body: { deliveryId: "taken", kind: "progress", round: "r1", seq: 77 },
                },
              ],
            });
            const topics = yield* ChatBotTopicStore.ChatBotTopicStore;
            assert.strictEqual((yield* topics.ofMessage(bot.id, 77))?.topicId, "taken");
            // Its line joined the topic once, when the relay took it; an earlier round's seq that
            // comes only now still leads back to it.
            yield* relayRound(channel, {
              receive: [
                {
                  type: ChatBotDeliveryPostedMessage.type,
                  key: "taken/progress/r0",
                  body: { deliveryId: "taken", kind: "progress", round: "r0", seq: 76 },
                },
              ],
            });
            assert.strictEqual((yield* topics.ofMessage(bot.id, 76))?.topicId, "taken");
            assert.deepStrictEqual(
              (yield* topics.get("taken"))?.recent.filter((line) => line.who === bot.name),
              [{ who: bot.name, text: "Started the trial." }],
            );

            // Its files refused: sent once more without them, saying so, then counted.
            yield* relayRound(channel, { receive: [deliveryMessage("files")] });
            yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:files:running`);
            yield* relayRound(channel);
            yield* untilLogged(channel, "dispatch:files");
            yield* store.update("files", {
              attachments: [
                { id: "up-1", kind: "file", name: "a.txt", mimeType: "text/plain", sizeBytes: 1 },
              ],
            });
            leaveRunning(world, "files");
            yield* finishRun(world, "files", "Started the trial.");
            yield* untilLogged(channel, `send:${ChatBotProgressMessage.type}:files`);
            yield* relayRound(channel, {
              answer: (message) => (progressOf(message) ? "attachments_gone" : "accept"),
            });
            yield* untilLogged(channel, `send:${ChatBotProgressMessage.type}:files`);
            yield* relayRound(channel);
            yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:files:running`);
            const [withFiles, without] = progresses(channel, "files");
            assert.deepStrictEqual(withFiles?.body.attachmentIds, ["up-1"]);
            assert.isUndefined(without?.body.attachmentIds);
            assert.include(String(without?.body.body), "files not attached");
            assert.deepStrictEqual(yield* roundsOf("files"), [String(without?.body.round)]);

            // Closed: the request stops and is cancelled.
            yield* toProgress(world, channel, "closed");
            yield* relayRound(channel, {
              answer: (message) => (progressOf(message) ? "closed" : "accept"),
            });
            yield* untilLogged(channel, "state:closed:cancelled");

            // Refused for good, with no files: not counted, and the reply still goes at the end.
            yield* toProgress(world, channel, "refused");
            yield* relayRound(channel, {
              answer: (message) => (progressOf(message) ? "not_permitted" : "accept"),
            });
            yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:refused:running`);
            assert.deepStrictEqual(yield* roundsOf("refused"), []);
            world.backgroundTasks.delete(String(topicThreadIdFor("refused")));
            yield* SubscriptionRef.update(world.version, (n) => n + 1);
            yield* untilLogged(channel, `send:${ChatBotReplyMessage.type}:refused`);
            yield* relayRound(channel);
            assert.strictEqual(yield* stateOf("refused"), "done");
            // Its reply is group message 88: a reply to that continues its topic.
            yield* relayRound(channel, {
              receive: [
                {
                  type: ChatBotDeliveryPostedMessage.type,
                  key: "refused/reply",
                  body: { deliveryId: "refused", kind: "reply", seq: 88 },
                },
              ],
            });
            assert.strictEqual((yield* topics.ofMessage(bot.id, 88))?.topicId, "refused");
          }),
        );
      }),
    ),
  );

  it.effect(
    "a progress the relay takes only after a restart is posted once, counted, and then closed",
    () =>
      withDatabase(
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const channel = yield* makeChannelWorld;
          const database = yield* Effect.context<SqlClient.SqlClient>();
          yield* serve(
            world,
            channel,
            Effect.gen(function* () {
              yield* reported(channel);
              yield* toProgress(world, channel, "held");
              // The relay has it but has not answered when the server stops.
              yield* relayRound(channel, {
                answer: (message) => (progressOf(message) ? "hold" : "accept"),
              });
            }),
          ).pipe(Effect.provideContext(database));
          yield* serve(
            world,
            channel,
            Effect.gen(function* () {
              yield* untilLogged(channel, `send:${ChatBotReportMessage.type}:report`);
              // The same account: the progress still waits, and the relay now takes the original.
              yield* relayRound(channel);
              yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:held:running`);
              const [original, ...again] = progresses(channel, "held");
              assert.lengthOf(again, 0);
              assert.deepStrictEqual(yield* roundsOf("held"), [String(original?.body.round)]);
              // Its work ends: the group already read the answer, so the request only closes.
              world.backgroundTasks.delete(String(topicThreadIdFor("held")));
              yield* SubscriptionRef.update(world.version, (n) => n + 1);
              yield* untilLogged(channel, `send:${ChatBotCloseMessage.type}:held`);
              yield* relayRound(channel);
              assert.strictEqual(yield* stateOf("held"), "done");
              assert.lengthOf(progresses(channel, "held"), 1);
              assert.isFalse(
                [...channel.seen.values()].some(
                  (message) => message.type === ChatBotReplyMessage.type,
                ),
              );
            }),
          ).pipe(Effect.provideContext(database));
        }),
      ),
  );

  it.effect("a progress waiting when the account changes is let go, not waited on for good", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            yield* toProgress(world, channel, "moved");
            // Its message went with the old account's outbox: the request goes on without it.
            yield* Ref.set(channel.binding, {
              relayUrl: "https://relay.example.test",
              accountId: "account-other",
              credential: "credential-2",
            });
            yield* relayRound(channel);
            yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:moved:running`);
            assert.deepStrictEqual(yield* roundsOf("moved"), []);
          }),
        );
      }),
    ),
  );

  it.effect("a reply the relay takes after this computer cancelled its request ends it done", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        const database = yield* Effect.context<SqlClient.SqlClient>();
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            yield* relayRound(channel, { receive: [botMessage, deliveryMessage("d1")] });
            yield* untilLogged(channel, `send:${ChatBotDeliveryStateMessage.type}:d1:running`);
            yield* relayRound(channel);
            yield* untilLogged(channel, "dispatch:d1");
            yield* finishRun(world, "d1", "Done.");
            yield* untilLogged(channel, `send:${ChatBotReplyMessage.type}:d1`);
            // The relay takes the reply, but its answer has not come when the AI's thread is
            // deleted: cancelled here.
            yield* relayRound(channel, {
              answer: (message) => (message.type === ChatBotReplyMessage.type ? "hold" : "accept"),
            });
            const service = yield* ChatBotService.ChatBotService;
            yield* service.onEvent({
              sequence: 2,
              event: {
                id: "event-deleted",
                type: "thread.deleted",
                threadId,
                occurredAt: DateTime.makeUnsafe(now),
              },
            } as unknown as OrchestrationV2StoredEvent);
            yield* untilLogged(channel, "state:d1:cancelled");
          }),
        ).pipe(Effect.provideContext(database));
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* untilLogged(channel, `send:${ChatBotReportMessage.type}:report`);
            // The relay posted the reply: done here too, as the group shows.
            yield* relayRound(channel);
            assert.strictEqual(yield* stateOf("d1"), "done");
          }),
        ).pipe(Effect.provideContext(database));
      }),
    ),
  );
});

describe("a relay without the channel for group AIs", () => {
  it.effect("is used the old way, and probed again when the tunnel comes back", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* untilLogged(channel, `send:${ChatBotReportMessage.type}:report`);
            yield* relayRound(channel, { notFound: true });
            yield* untilLogged(channel, "http:sync");
            const rows = makeChatBotChannelRows(yield* SqlClient.SqlClient);
            assert.strictEqual(yield* rows.flags.get("fallback"), "1");
            yield* reconnect(channel);
            yield* untilLogged(channel, `send:${ChatBotReportMessage.type}:report`);
            assert.isNull(yield* rows.flags.get("fallback"));
          }),
        );
      }),
    ),
  );

  it.effect("with its stage closed nothing goes on the channel", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* Effect.gen(function* () {
          const store = yield* ChatBotStore.ChatBotStore;
          yield* store.replaceBots([bot]);
        }).pipe(Effect.provide(ChatBotStore.layer));
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* untilLogged(channel, "http:sync");
            assert.isFalse(
              (yield* Queue.clear(channel.log)).some((entry) => entry.startsWith("send:")),
            );
          }),
        ).pipe(
          Effect.provideService(FwaiFeatureGate, {
            environment: "dev",
            stages: {},
            rpcs: {},
            httpPaths: {},
          }),
        );
      }),
    ),
  );
});

describe("a relay that goes back to the old path while this computer is on the channel", () => {
  const report = `send:${ChatBotReportMessage.type}:report`;
  const running = (deliveryId: string) =>
    `send:${ChatBotDeliveryStateMessage.type}:${deliveryId}:running`;
  /** The relay with its switch for group AIs off: every one of their messages is unsupported. */
  const chatBotsOff = () => "unsupported";
  const oldSync = (cancelledDeliveryIds: ReadonlyArray<string> = []) =>
    ({
      bots: [bot],
      deliveries: [],
      hasMore: false,
      cancelledDeliveryIds,
      schedules: [],
    }) as unknown as RelayChatBotSyncResponse;
  const post = (deliveryId: string) =>
    Effect.flatMap(ChatBotService.ChatBotService, (service) =>
      service.receive({
        type: "delivery",
        id: `post-${deliveryId}`,
        targetEnvironmentId: bot.environmentId,
        envelope: envelope(deliveryId),
        receivedAt: now,
      } as RelayChatBotDelivery),
    );
  const syncPost = Effect.flatMap(ChatBotService.ChatBotService, (service) =>
    service.receive({
      type: "sync",
      id: "post-sync",
      targetEnvironmentId: bot.environmentId,
      receivedAt: now,
    } as RelayChatBotDelivery),
  );
  const runsOf = (world: World, deliveryId: string) =>
    world.runs.filter((run) => run.botDeliveryId === deliveryId).length;
  const reportsSeen = (channel: ChannelWorld) =>
    [...channel.seen.values()].filter((message) => message.type === ChatBotReportMessage.type)
      .length;
  /** Reads the log until every entry came, in any order. */
  const untilAll = (channel: ChannelWorld, entries: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const left = new Set(entries);
      while (left.size > 0) left.delete(yield* Queue.take(channel.log));
    });
  const fallbackFlag = Effect.flatMap(SqlClient.SqlClient, (sql) =>
    makeChatBotChannelRows(sql).flags.get("fallback"),
  );

  const postedThenRefused = (local: ChatBot | undefined) =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        // The old sync still lists the bot, active.
        world.synced = oldSync();
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            if (local !== undefined) {
              yield* relayRound(channel, {
                receive: [{ ...botMessage, body: { botId: bot.id, bot: local } }],
              });
            }
            yield* post("d1");
            // Held, and the relay is asked whether it still has the channel.
            yield* untilAll(
              channel,
              local?.status === "active" ? [report, running("d1")] : [report],
            );
            assert.strictEqual(
              yield* stateOf("d1"),
              local?.status === "active" ? "starting" : "queued",
            );
            yield* relayRound(channel, { answer: chatBotsOff });
            yield* untilLogged(channel, "dispatch:d1");
            assert.strictEqual(yield* fallbackFlag, "1");
            // Another sync finds it running: it is not run again.
            yield* Effect.flatMap(ChatBotService.ChatBotService, (service) => service.sync);
            assert.strictEqual(runsOf(world, "d1"), 1);
          }),
        );
      }),
    );

  it.effect("a post with its bot here runs once after the relay refuses the report", () =>
    postedThenRefused(bot),
  );
  it.effect("a post for a bot not here yet runs once the old sync brings it", () =>
    postedThenRefused(undefined),
  );
  it.effect("a post for a bot not active here runs once the old sync says it is", () =>
    postedThenRefused({ ...bot, status: "paused", pausedReason: "owner" }),
  );

  it.effect("a sync post reports once; refused, the old sync stops a cancelled request", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            yield* relayRound(channel, { receive: [botMessage, deliveryMessage("d1")] });
            yield* untilLogged(channel, running("d1"));
            yield* relayRound(channel);
            yield* untilLogged(channel, "dispatch:d1");
            // The relay's switch went off, and the request was cancelled in the group since.
            world.synced = oldSync(["d1"]);
            yield* syncPost;
            yield* untilLogged(channel, report);
            const sent = yield* relayRound(channel, { answer: chatBotsOff });
            assert.lengthOf(
              sent.filter((message) => message.type === ChatBotReportMessage.type),
              1,
            );
            yield* untilLogged(channel, "http:sync");
            yield* untilAll(channel, ["interrupt:run-d1", "state:d1:cancelled"]);
          }),
        );
      }),
    ),
  );

  it.effect("the same request by post and on the channel runs once; an ended one never", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            yield* relayRound(channel, { receive: [botMessage] });
            yield* post("d1");
            yield* untilAll(channel, [report, running("d1")]);
            // The relay has the channel after all: the same delivery comes on it too.
            yield* relayRound(channel, { receive: [deliveryMessage("d1")] });
            yield* untilLogged(channel, "dispatch:d1");
            yield* relayRound(channel);
            assert.strictEqual(runsOf(world, "d1"), 1);
            assert.lengthOf(
              [...channel.seen.values()].filter(
                (message) =>
                  message.type === ChatBotDeliveryStateMessage.type && message.key === "d1",
              ),
              1,
            );

            // Ended on the channel before its post came: it is never held.
            yield* relayRound(channel, { receive: [endedMessage("gone")] });
            yield* post("gone");
            yield* untilLogged(channel, report);
            assert.isUndefined(yield* stateOf("gone"));
            assert.strictEqual(runsOf(world, "gone"), 0);
          }),
        );
      }),
    ),
  );

  it.effect("back on the channel, a delivery clears the old path, reports and runs once", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* untilLogged(channel, report);
            yield* relayRound(channel, { answer: chatBotsOff });
            yield* untilLogged(channel, "http:sync");
            assert.strictEqual(yield* fallbackFlag, "1");
            // The relay's switch is on again: no restart and no reconnect.
            yield* relayRound(channel, { receive: [botMessage, deliveryMessage("d1")] });
            yield* untilAll(channel, [report, running("d1")]);
            assert.isNull(yield* fallbackFlag);
            yield* relayRound(channel);
            yield* untilLogged(channel, "dispatch:d1");
            assert.strictEqual(runsOf(world, "d1"), 1);
            assert.strictEqual(reportsSeen(channel), 2);
          }),
        );
      }),
    ),
  );

  it.effect("fallen back while a post's report is read, it syncs at once and writes none", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            yield* relayRound(channel, { receive: [botMessage, deliveryMessage("d0")] });
            yield* untilLogged(channel, running("d0"));
            yield* relayRound(channel);
            yield* untilLogged(channel, "dispatch:d0");
            yield* relayRound(channel, { receive: [deliveryMessage("d1")] });
            yield* untilLogged(channel, running("d1"));
            // The relay's switch went off, and d0 was cancelled in the group since.
            world.synced = oldSync(["d0"]);
            const hold = {
              reading: yield* Deferred.make<void>(),
              go: yield* Deferred.make<void>(),
            };
            world.holdBots = hold;
            const posting = yield* syncPost.pipe(Effect.forkChild);
            yield* Deferred.await(hold.reading);
            // While the post's report is read: d1's `running` is refused, which queues no sync.
            yield* relayRound(channel, { answer: refuseRunning("unsupported") });
            assert.strictEqual(yield* fallbackFlag, "1");
            yield* Deferred.succeed(hold.go, undefined);
            yield* Fiber.join(posting);
            // Synced before any answer to a report, and none is written for the relay to refuse.
            const logged = yield* Queue.clear(channel.log);
            assert.include(logged, "http:sync");
            assert.notInclude(logged, report);
            yield* untilAll(
              channel,
              ["interrupt:run-d0", "state:d0:cancelled"].filter((entry) => !logged.includes(entry)),
            );
          }),
        );
      }),
    ),
  );

  it.effect("a post ended just as its delivery is held still asks, and runs once refused", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        world.synced = oldSync();
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            const gate = {
              reached: yield* Deferred.make<void>(),
              go: yield* Deferred.make<void>(),
            };
            channel.wakeGate = gate;
            const posting = yield* post("d1").pipe(Effect.forkChild);
            yield* Deferred.await(gate.reached);
            // The relay's timeout ends the post once its delivery is written, before the probe.
            yield* Effect.sync(() => posting.interruptUnsafe());
            yield* Deferred.succeed(gate.go, undefined);
            yield* Fiber.await(posting);
            // Held for a bot not here: only the probe can find the relay went back to the old path.
            yield* untilLogged(channel, report);
            assert.strictEqual(yield* stateOf("d1"), "queued");
            yield* relayRound(channel, { answer: chatBotsOff });
            yield* untilLogged(channel, "dispatch:d1");
            assert.strictEqual(runsOf(world, "d1"), 1);
          }),
        );
      }),
    ),
  );

  it.effect("many posts while a report is unanswered send no second one", () =>
    withDatabase(
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const channel = yield* makeChannelWorld;
        yield* serve(
          world,
          channel,
          Effect.gen(function* () {
            yield* reported(channel);
            yield* syncPost;
            yield* syncPost;
            yield* syncPost;
            const holdReport = (message: SentMessage) =>
              message.type === ChatBotReportMessage.type ? "hold" : "accept";
            const sent = yield* relayRound(channel, { answer: holdReport });
            assert.lengthOf(
              sent.filter((message) => message.type === ChatBotReportMessage.type),
              1,
            );
            yield* Queue.clear(channel.log);
            // Still unanswered: more posts write no other report.
            yield* syncPost;
            yield* post("d1");
            yield* relayRound(channel, { answer: holdReport });
            assert.strictEqual(reportsSeen(channel), 2);
            assert.notInclude(yield* Queue.clear(channel.log), report);
          }),
        );
      }),
    ),
  );
});
