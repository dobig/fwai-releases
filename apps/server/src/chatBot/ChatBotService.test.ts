// @effect-diagnostics nodeBuiltinImport:off -- t3_chat_attach reads real files it was handed.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, it } from "@effect/vitest";
import {
  CHAT_MESSAGE_BODY_MAX_BYTES,
  type ChatBot,
  type ChatBotEnvelope,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  EnvironmentId,
  ProjectId,
  type RelayChatBotSyncResponse,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ChatBotAttachmentFiles from "./ChatBotAttachmentFiles.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotScheduleHook from "./ChatBotScheduleHook.ts";
import * as ReplyFiles from "./ChatBotReplyFiles.ts";
import * as ChatBotService from "./ChatBotService.ts";
import * as ChatBotStore from "./ChatBotStore.ts";

// The environment's side of group chat bots, against a fake relay and a fake thread runtime
// that log every call in order, so each test reads what happened in the order it happened.

const threadId = ThreadId.make("thread-bot");
const now = "2026-12-05T10:00:00.000Z";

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

const envelope = (deliveryId: string): ChatBotEnvelope => ({
  deliveryId,
  bot: { id: bot.id, name: bot.name, threadId, policy: bot.policy },
  conversation: { id: "group-1", title: "Team" },
  chain: { id: `chain-${deliveryId}`, hop: 1 },
  triggerSeq: 10,
  trigger: { kind: "user", userId: "alice", username: "alice", external: true },
  rootUser: { userId: "alice", username: "alice", external: true },
  context: [
    {
      seq: 9,
      authorKind: "bot",
      authorId: "bot-2",
      authorName: "Reviewer",
      body: "I can review.",
      replyToSeq: null,
      createdAt: now,
    },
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
  expiresAt: "2099-01-01T00:00:00.000Z",
});

const syncResponse = (input: Partial<RelayChatBotSyncResponse> = {}): RelayChatBotSyncResponse => ({
  bots: [bot],
  deliveries: [],
  hasMore: false,
  cancelledDeliveryIds: [],
  schedules: [],
  ...input,
});

interface World {
  readonly log: Queue.Queue<string>;
  readonly syncs: Array<RelayChatBotSyncResponse>;
  readonly closed: Set<string>;
  readonly runs: Array<OrchestrationV2Run>;
  readonly settle: Map<string, Deferred.Deferred<void>>;
  readonly answers: Map<string, string>;
  /** Delegated tasks of the bot thread, and the runs of each child thread. */
  readonly subagents: Array<{ id: string; childThreadId: ThreadId; result: string | null }>;
  readonly childRuns: Map<string, ReadonlyArray<OrchestrationV2Run>>;
  /** Answers the relay gives, in order, before it answers `ok`. */
  readonly replies: Array<ChatBotRelay.ChatBotReplyOutcome>;
  /** Answers to uploads, in order, before the relay takes them. */
  readonly uploads: Array<ChatBotRelay.ChatBotRelayCall<never>>;
  uploadCount: number;
  /** Runs as the relay takes each upload, before it answers. */
  onUpload: ((name: string) => void) | undefined;
  /** `<state>:<deliveryId>` reports the relay does not hear once. */
  readonly unheard: Set<string>;
  readonly pendingRequests: Array<string>;
  /** The text each delivery's dispatch carried. */
  readonly prompts: Map<string, string>;
}

const makeWorld = Effect.gen(function* () {
  const world: World = {
    log: yield* Queue.unbounded<string>(),
    syncs: [],
    closed: new Set(),
    runs: [],
    settle: new Map(),
    answers: new Map(),
    subagents: [],
    childRuns: new Map(),
    replies: [],
    uploads: [],
    uploadCount: 0,
    onUpload: undefined,
    unheard: new Set(),
    pendingRequests: [],
    prompts: new Map(),
  };
  return world;
});

type ExtraLayer =
  | Layer.Layer<never>
  | Layer.Layer<ChatBotScheduleHook.ChatBotScheduleHook>
  | Layer.Layer<ChatBotAttachmentFiles.ChatBotAttachmentFiles>;

const layerFor = (world: World, extra: ExtraLayer = Layer.empty) => {
  const say = (entry: string) => Queue.offerUnsafe(world.log, entry);
  const relay = Layer.succeed(ChatBotRelay.ChatBotRelay, {
    register: () => Effect.succeed({ type: "unreachable" as const }),
    attachment: () => Effect.succeed({ type: "unreachable" as const }),
    download: () => Effect.succeed(null),
    uploadAttachment: (deliveryId, name, bytes) =>
      Effect.sync(() => {
        say(`relay:upload:${deliveryId}:${name}:${bytes.length}`);
        world.onUpload?.(name);
        const answer = world.uploads.shift();
        if (answer !== undefined) return answer;
        const taken = world.uploadCount++;
        return {
          type: "ok" as const,
          value: {
            attachment: {
              id: `up-${taken}`,
              kind: name.endsWith(".png") ? ("image" as const) : ("file" as const),
              name,
              mimeType: "text/plain",
              sizeBytes: bytes.length,
            },
            expiresAt: "2099-01-01T00:00:00.000Z",
            uploadsLeft: 19 - taken,
          },
        };
      }),
    sync: Effect.sync(() => {
      say("relay:sync");
      return world.syncs.shift() ?? syncResponse();
    }),
    reportDelivery: (deliveryId, state) =>
      Effect.sync(() => {
        say(`relay:${state}:${deliveryId}`);
        if (world.unheard.delete(`${state}:${deliveryId}`)) return "unreachable";
        return world.closed.has(deliveryId) ? "closed" : "ok";
      }),
    reply: (deliveryId, reply) =>
      Effect.sync(() => {
        if (reply.attachmentIds !== undefined) {
          say(`relay:reply-files:${deliveryId}:[${reply.attachmentIds.join(",")}]`);
        }
        say(`relay:reply:${deliveryId}:${reply.body}:[${reply.mentionBotIds.join(",")}]`);
        return world.replies.shift() ?? "ok";
      }),
    reportBotStatus: (botId, status) =>
      Effect.sync(() => {
        say(`relay:bot:${botId}:${status}`);
        return "ok";
      }),
    history: () => Effect.succeed({ type: "unreachable" }),
    putSchedule: () => Effect.succeed({ type: "unreachable" }),
    dropSchedule: () => Effect.succeed("unreachable"),
    fireSchedule: () => Effect.succeed({ type: "unreachable" }),
  });
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    hasReceipt: (commandId) =>
      Effect.succeed(world.runs.some((run) => String(run.userMessageId) === String(commandId))),
    getThreadShell: () =>
      Effect.succeed({
        projectId: ProjectId.make("project-1"),
        deletedAt: null,
        archivedAt: null,
        autoSettleDisabledAt: null,
      } as never),
    getThreadRecords: (recordsThreadId, _fields, filter) =>
      Effect.succeed({
        subagents: world.subagents,
        runtimeRequests: world.pendingRequests.map((id) => ({ id, status: "pending" })),
        runs: (recordsThreadId === threadId
          ? world.runs
          : (world.childRuns.get(recordsThreadId) ?? [])
        ).filter(
          (run) =>
            (filter?.runStatuses === undefined || filter.runStatuses.includes(run.status)) &&
            (filter?.runIds === undefined || filter.runIds.includes(run.id)),
        ),
        messages: [],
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
        if (command.type === "message.dispatch") {
          const deliveryId = command.botDeliveryId ?? "none";
          say(`dispatch:${deliveryId}:${command.actingAccountId}:${command.originBotDeliveryId}`);
          world.prompts.set(deliveryId, command.text);
          const run = {
            id: RunId.make(`run-${deliveryId}`),
            threadId,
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
          const index = world.runs.findIndex((run) => run.id === command.runId);
          world.runs[index] = { ...world.runs[index]!, status: "interrupted" };
        } else if (command.type === "thread.stop") {
          say(`stop:${command.threadId}`);
        } else {
          say(command.type);
        }
        return {} as never;
      }),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Deferred.await(world.settle.get(input.runId!)!);
        const run = world.runs.find((candidate) => candidate.id === input.runId)!;
        return { threadId, run, timedOut: false, resultRun: run };
      }),
    // Stops every task of the thread, the owner's too: a delivery must never call it.
    stopDelegatedTasks: (input) => Effect.sync(() => say(`stopAllTasks:${input.threadId}`)),
  });
  return ChatBotService.layer.pipe(
    Layer.provideMerge(ChatBotStore.layerMemory),
    Layer.provide(Layer.mergeAll(relay, threads, extra)),
  );
};

/** Reads the log up to the first entry matching, returning what came before it too. */
const until = (world: World, entry: string) =>
  Effect.gen(function* () {
    const seen: Array<string> = [];
    while (true) {
      const next = yield* Queue.take(world.log);
      seen.push(next);
      if (next === entry) return seen;
    }
  });

/** Ends the delivery's run with `text` as its answer. */
const finishRun = (
  world: World,
  deliveryId: string,
  text: string,
  status: OrchestrationV2Run["status"] = "completed",
) =>
  Effect.gen(function* () {
    const id = RunId.make(`run-${deliveryId}`);
    const index = world.runs.findIndex((run) => run.id === id);
    world.runs[index] = { ...world.runs[index]!, status };
    world.answers.set(id, text);
    yield* Deferred.succeed(world.settle.get(id)!, undefined);
  });

const delivery = (deliveryId: string) =>
  ({
    type: "delivery",
    id: `post-${deliveryId}`,
    targetEnvironmentId: EnvironmentId.make("environment-1"),
    envelope: envelope(deliveryId),
    receivedAt: now,
  }) as const;

const withService = <A, E>(
  world: World,
  body: (
    service: ChatBotService.ChatBotService["Service"],
  ) => Effect.Effect<A, E, ChatBotStore.ChatBotStore>,
  extra?: ExtraLayer,
) =>
  Effect.gen(function* () {
    const service = yield* ChatBotService.ChatBotService;
    return yield* body(service);
  }).pipe(Effect.provide(layerFor(world, extra)));

it.effect("a delivery posted and synced again runs once, confirmed before it runs", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        // Not bound yet: the post starts a sync, which returns the delivery.
        yield* service.receive(delivery("d1"));
        const seen = yield* until(world, "dispatch:d1:alice:d1");
        assert.deepStrictEqual(seen, [
          "relay:sync",
          "thread.auto-settle.set",
          "relay:delivered:d1",
          "relay:running:d1",
          "dispatch:d1:alice:d1",
        ]);
        // The same delivery again, by post and by sync, while it runs and after.
        yield* service.receive(delivery("d1"));
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* finishRun(world, "d1", "Done.");
        const after = yield* until(world, "relay:reply:d1:Done.:[]");
        assert.isFalse(after.some((entry) => entry.startsWith("dispatch:")));
        assert.isFalse(after.some((entry) => entry === "relay:delivered:d1"));
        yield* service.receive(delivery("d1"));
        assert.strictEqual(world.runs.length, 1);
      }),
    );
  }),
);

it.effect("a delivery the relay closed before it ran never starts the model", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        yield* service.sync;
        yield* until(world, "thread.auto-settle.set");
        world.closed.add("d1");
        world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
        yield* service.sync;
        // d1 is refused at `delivered`; d2 is refused at `running`, after it was confirmed.
        world.closed.add("d2");
        const seen = yield* until(world, "relay:running:d2");
        assert.deepStrictEqual(seen, [
          "relay:sync",
          "relay:delivered:d1",
          "relay:delivered:d2",
          "relay:running:d2",
        ]);
        yield* service.idle;
        assert.strictEqual(world.runs.length, 0);
      }),
    );
  }),
);

it.effect("one bot runs its deliveries one at a time, each answering with its own mentions", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
        yield* service.sync;
        const first = yield* until(world, "dispatch:d1:alice:d1");
        assert.isFalse(first.includes("relay:running:d2"));
        yield* service.mention({
          threadId,
          botDeliveryId: "d1",
          subagent: false,
          bots: ["Reviewer"],
        });
        // A later round of the same delivery replaces the choice; the other delivery is untouched.
        yield* service.mention({
          threadId,
          botDeliveryId: "d1",
          subagent: false,
          bots: ["@reviewer"],
        });
        assert.strictEqual(world.runs.length, 1);
        yield* finishRun(world, "d1", "Answer one");
        const between = yield* until(world, "dispatch:d2:alice:d2");
        assert.deepStrictEqual(between, [
          "relay:reply:d1:Answer one:[bot-2]",
          "relay:running:d2",
          "dispatch:d2:alice:d2",
        ]);
        yield* finishRun(world, "d2", "Answer two");
        yield* until(world, "relay:reply:d2:Answer two:[]");
      }),
    );
  }),
);

it.effect("a cancelled delivery stops its run and its delegated tasks, and posts nothing", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        // d1 delegated one task; the owner's earlier task in the same thread is still running.
        const childOfDelivery = ThreadId.make("thread-child-d1");
        const childOfOwner = ThreadId.make("thread-child-owner");
        world.subagents.push(
          { id: "task-d1", childThreadId: childOfDelivery, result: null },
          { id: "task-owner", childThreadId: childOfOwner, result: null },
        );
        world.childRuns.set(childOfDelivery, [
          { id: "run-child", status: "running", originBotDeliveryId: "d1" } as never,
        ]);
        world.childRuns.set(childOfOwner, [{ id: "run-owner-child", status: "running" } as never]);
        world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d1"] }));
        yield* service.receive({
          type: "sync",
          id: "nudge",
          targetEnvironmentId: "environment-1" as never,
          receivedAt: now,
        });
        const seen = yield* until(world, "dispatch:d2:alice:d2");
        assert.deepStrictEqual(seen, [
          "relay:sync",
          "interrupt:run-d1",
          "stop:thread-child-d1",
          "relay:running:d2",
          "dispatch:d2:alice:d2",
        ]);
        yield* finishRun(world, "d2", "Two");
        const rest = yield* until(world, "relay:reply:d2:Two:[]");
        assert.isFalse(rest.some((entry) => entry.startsWith("relay:reply:d1")));
      }),
    );
  }),
);

it.effect("only the delivery's own run may mention, and never itself", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const child = yield* service
          .mention({ threadId, botDeliveryId: undefined, subagent: true, bots: ["Reviewer"] })
          .pipe(Effect.flip);
        assert.strictEqual(child.code, "not_group_chat_run");
        const self = yield* service
          .mention({ threadId, botDeliveryId: "d1", subagent: false, bots: ["Helper"] })
          .pipe(Effect.flip);
        assert.strictEqual(self.code, "self_mention");
        const unknown = yield* service
          .mention({ threadId, botDeliveryId: "d1", subagent: false, bots: ["Nobody"] })
          .pipe(Effect.flip);
        assert.strictEqual(unknown.code, "unknown_bot");
        yield* service.mention({
          threadId,
          botDeliveryId: "d1",
          subagent: false,
          bots: ["Reviewer"],
        });
        yield* service.mention({ threadId, botDeliveryId: "d1", subagent: false, bots: [] });
        yield* finishRun(world, "d1", "Done");
        yield* until(world, "relay:reply:d1:Done:[]");
      }),
    );
  }),
);

const requestEvent = (status: "pending" | "resolved") =>
  ({
    sequence: 1,
    event: {
      id: "event-1",
      type: "runtime-request.updated",
      threadId,
      runId: RunId.make("run-d1"),
      occurredAt: DateTime.makeUnsafe(now),
      payload: { id: "request-1", status },
    },
  }) as unknown as OrchestrationV2StoredEvent;

it.effect(
  "an approval waiting for the owner is reported, and fails the delivery after an hour",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          yield* service.onEvent(requestEvent("pending"));
          yield* until(world, "relay:waiting_for_owner:d1");
          yield* service.onEvent(requestEvent("resolved"));
          yield* until(world, "relay:running:d1");
          yield* service.onEvent(requestEvent("pending"));
          yield* until(world, "relay:waiting_for_owner:d1");
          yield* TestClock.adjust("59 minutes");
          assert.strictEqual(world.runs[0]!.status, "running");
          yield* TestClock.adjust("1 minute");
          const seen = yield* until(world, "dispatch:d2:alice:d2");
          assert.deepStrictEqual(seen, [
            "interrupt:run-d1",
            "relay:failed:d1",
            "relay:running:d2",
            "dispatch:d2:alice:d2",
          ]);
        }),
      );
    }),
);

it.effect("a bot gone from the relay's list is unbound and its queue dropped", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        world.syncs.push(syncResponse({ bots: [] }));
        yield* service.sync;
        yield* until(world, "interrupt:run-d1");
        yield* service.idle;
        assert.strictEqual(world.runs.length, 1);
        assert.strictEqual(world.runs[0]!.status, "interrupted");
      }),
    );
  }),
);

it.effect("an answer the relay did not take is posted again at the next sync", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        world.replies.push(
          "unreachable",
          "unreachable",
          "unreachable",
          "unreachable",
          "unreachable",
        );
        yield* finishRun(world, "d1", "Late answer");
        for (let attempt = 0; attempt < 5; attempt++) {
          yield* until(world, "relay:reply:d1:Late answer:[]");
          yield* TestClock.adjust("1 minute");
        }
        const store = yield* ChatBotStore.ChatBotStore;
        assert.strictEqual((yield* store.get("d1"))?.state, "running");
        // fwai Connect is back: the sync posts what it still owes.
        yield* service.sync;
        yield* until(world, "relay:reply:d1:Late answer:[]");
        yield* service.idle;
        assert.strictEqual((yield* store.get("d1"))?.state, "done");
      }),
    );
  }),
);

it.effect("a failure the relay did not hear is reported again at the next sync", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        world.unheard.add("failed:d1");
        // A run that fails fails the delivery.
        yield* finishRun(world, "d1", "", "failed");
        yield* until(world, "relay:failed:d1");
        const store = yield* ChatBotStore.ChatBotStore;
        yield* service.idle;
        assert.strictEqual((yield* store.get("d1"))?.state, "failing");
        yield* service.sync;
        yield* until(world, "relay:failed:d1");
        assert.strictEqual((yield* store.get("d1"))?.state, "failed");
      }),
    );
  }),
);

it.effect(
  "a held delivery the relay lists again is confirmed again, and a stuck page ends the sync",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          // d2 waits behind d1; the relay never heard its `delivered` and keeps listing it.
          const stuck = syncResponse({ deliveries: [envelope("d2")], hasMore: true });
          world.syncs.push(stuck, stuck, stuck, stuck);
          yield* service.sync;
          const seen: Array<string> = [];
          while (seen.filter((entry) => entry === "relay:delivered:d2").length < 2) {
            seen.push(yield* Queue.take(world.log));
          }
          assert.strictEqual(seen.filter((entry) => entry === "relay:sync").length, 2);
          assert.strictEqual(world.syncs.length, 2, "it stopped after the page did not move");
          assert.strictEqual(world.runs.length, 1);
        }),
      );
    }),
);

it.effect("every bot bound to an archived thread is reported invalid", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        // The relay keeps one live bot per thread; two here stand for a stale local list.
        world.syncs.push(syncResponse({ bots: [bot, { ...bot, id: "bot-old" }] }));
        yield* service.sync;
        yield* until(world, "thread.auto-settle.set");
        yield* service.onEvent({
          sequence: 2,
          event: {
            id: "event-2",
            type: "thread.archived",
            threadId,
            occurredAt: DateTime.makeUnsafe(now),
          },
        } as unknown as OrchestrationV2StoredEvent);
        yield* until(world, "relay:bot:bot-1:invalid");
        yield* until(world, "relay:bot:bot-old:invalid");
      }),
    );
  }),
);

const restartWaiting = (world: World, waitedBeforeRestart: Duration.Input) =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    yield* store.hold(envelope("d1"));
    yield* store.update("d1", { state: "waiting", runId: "run-d1" });
    world.runs.push({
      id: RunId.make("run-d1"),
      threadId,
      ordinal: 1,
      status: "waiting",
      userMessageId: "chat-bot:d1",
      botDeliveryId: "d1",
      originBotDeliveryId: "d1",
    } as unknown as OrchestrationV2Run);
    world.settle.set(RunId.make("run-d1"), yield* Deferred.make<void>());
    world.pendingRequests.push("request-1");
    yield* TestClock.adjust(waitedBeforeRestart);
  });

it.effect(
  "after a restart a delivery waiting for its owner times out an hour after it started waiting",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          yield* restartWaiting(world, "40 minutes");
          yield* service.recover;
          yield* TestClock.adjust("19 minutes");
          assert.strictEqual(world.runs[0]!.status, "waiting");
          // The request it waits on is known again: answering it would report running.
          yield* TestClock.adjust("1 minute");
          yield* until(world, "interrupt:run-d1");
          yield* until(world, "relay:failed:d1");
        }),
      );
    }),
);

it.effect("after a restart a delivery that waited past the hour fails at once", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        yield* restartWaiting(world, "61 minutes");
        yield* service.recover;
        yield* until(world, "interrupt:run-d1");
        yield* until(world, "relay:failed:d1");
      }),
    );
  }),
);

it.effect("a scheduled delivery runs like any group delivery, with its task's request", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const prompts = new Map([["task-alive", "Post the open pull requests."]]);
    const started: Array<string> = [];
    const hook = Layer.mock(ChatBotScheduleHook.ChatBotScheduleHook)({
      runner: Effect.succeed({
        fire: () => Effect.void,
        synced: () => Effect.void,
        mirrorSeq: Effect.succeed(0),
        taskPrompt: (taskId: string) => Effect.succeed(prompts.get(taskId)),
        deliveryStarted: (taskId: string) => Effect.sync(() => void started.push(taskId)),
      }),
    });
    const scheduled = (deliveryId: string, scheduleId: string): ChatBotEnvelope => ({
      ...envelope(deliveryId),
      trigger: { kind: "schedule", scheduleId, scheduleName: "PR digest" },
    });
    yield* withService(
      world,
      (service) =>
        Effect.gen(function* () {
          yield* service.sync;
          yield* until(world, "thread.auto-settle.set");
          yield* service.acceptFired(scheduled("s1", "task-alive"));
          // Same path as a member's message: confirmed, run as its creator, marked as a group
          // run so the allowlist and the ceiling hold.
          const seen = yield* until(world, "dispatch:s1:alice:s1");
          assert.deepStrictEqual(seen, [
            "relay:delivered:s1",
            "relay:running:s1",
            "dispatch:s1:alice:s1",
          ]);
          const prompt = world.prompts.get("s1") ?? "";
          assert.include(prompt, `scheduled task "PR digest", made by "alice"`);
          assert.include(
            prompt,
            "<<<scheduled-task s1>>>\nPost the open pull requests.\n<<<end scheduled-task s1>>>",
          );
          yield* finishRun(world, "s1", "Two PRs open.");
          yield* until(world, "relay:reply:s1:Two PRs open.:[]");

          // Its task deleted since it fired: it does not run.
          yield* service.acceptFired(scheduled("s2", "task-deleted"));
          yield* until(world, "relay:failed:s2");
          assert.isFalse(world.prompts.has("s2"));

          // The relay sends the prompt a group admin confirmed: that one runs, not a newer one here.
          yield* service.acceptFired({
            ...scheduled("s3", "task-alive"),
            trigger: {
              kind: "schedule",
              scheduleId: "task-alive",
              scheduleName: "PR digest",
              prompt: "Post the merged pull requests.",
            },
          });
          yield* until(world, "dispatch:s3:alice:s3");
          assert.include(world.prompts.get("s3") ?? "", "Post the merged pull requests.");
          assert.notInclude(world.prompts.get("s3") ?? "", "Post the open pull requests.");
        }),
      hook,
    );
  }),
);

it.effect("a delivery's saved attachments go when it ends or is cancelled (R144)", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const files = Layer.succeed(ChatBotAttachmentFiles.ChatBotAttachmentFiles, {
      forget: (deliveryId) =>
        Effect.sync(() => Queue.offerUnsafe(world.log, `files:forget:${deliveryId}`)),
      prepare: () => Effect.undefined,
    });
    yield* withService(
      world,
      (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          assert.isTrue(yield* service.isDeliveryActive("d1"));
          assert.isFalse(yield* service.isDeliveryActive("d2"));
          yield* finishRun(world, "d1", "Done.");
          const finished = yield* until(world, "files:forget:d1");
          assert.isFalse(yield* service.isDeliveryActive("d1"));
          assert.isTrue(finished.includes("relay:reply:d1:Done.:[]"));
          yield* until(world, "dispatch:d2:alice:d2");
          world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d2"] }));
          yield* service.receive({
            type: "sync",
            id: "nudge",
            targetEnvironmentId: "environment-1" as never,
            receivedAt: now,
          });
          const cancelled = yield* until(world, "files:forget:d2");
          assert.isFalse(yield* service.isDeliveryActive("d2"));
          assert.isTrue(cancelled.includes("interrupt:run-d2"));
        }),
      files,
    );
  }),
);

const filesDir = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "chat-bot-attach-")),
);
afterAll(() => NodeFS.rmSync(filesDir, { recursive: true, force: true }));
let filesWritten = 0;

/** A file on disk, as the tool's check pass hands it over; it holds its own name. */
const file = (name: string): ReplyFiles.CheckedReplyFile => {
  const resolved = NodePath.join(filesDir, `${filesWritten++}-${name}`);
  NodeFS.writeFileSync(resolved, name);
  const info = NodeFS.statSync(resolved, { bigint: true });
  return {
    name,
    resolved,
    limit: 1024,
    identity: { device: info.dev.toString(), inode: info.ino.toString() },
  };
};

it.effect("t3_chat_attach uploads now and its last choice goes with the reply", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const caller = { threadId, botDeliveryId: "d1", subagent: false };
        const first = yield* service.attach({
          ...caller,
          files: [file("a.txt"), file("chart.png")],
        });
        assert.deepStrictEqual(
          first.attached.map((attached) => attached.id),
          ["up-0", "up-1"],
        );
        assert.strictEqual(first.uploadsLeft, 18);
        // Each call replaces the choice; a file the relay refuses changes nothing.
        const second = yield* service.attach({ ...caller, files: [file("b.md")] });
        assert.deepStrictEqual(
          second.attached.map((attached) => attached.id),
          ["up-2"],
        );
        world.uploads.push({ type: "refused", code: "attachment_type" });
        const refused = yield* service
          .attach({ ...caller, files: [file("fake.png")] })
          .pipe(Effect.flip);
        assert.strictEqual(refused.code, "attachment_rejected");
        // Not for a delegated task, nor for another delivery.
        assert.strictEqual(
          (yield* service.attach({ ...caller, subagent: true, files: [] }).pipe(Effect.flip)).code,
          "not_group_chat_run",
        );
        assert.strictEqual(
          (yield* service.attach({ ...caller, botDeliveryId: "d9", files: [] }).pipe(Effect.flip))
            .code,
          "delivery_closed",
        );
        yield* finishRun(world, "d1", "Here.");
        const seen = yield* until(world, "relay:reply:d1:Here.:[]");
        assert.include(seen, "relay:reply-files:d1:[up-2]");
        // Ended: nothing more may be attached.
        assert.strictEqual(
          (yield* service.attach({ ...caller, files: [file("late.txt")] }).pipe(Effect.flip)).code,
          "delivery_closed",
        );
      }),
    );
  }),
);

it.effect("an upload allowance used up is remembered, and the choice so far stays", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const caller = { threadId, botDeliveryId: "d1", subagent: false };
        yield* service.attach({ ...caller, files: [file("a.txt")] });
        world.uploads.push({ type: "refused", code: "attachment_limit" });
        const limited = yield* service
          .attach({ ...caller, files: [file("b.txt")] })
          .pipe(Effect.flip);
        assert.strictEqual(limited.code, "attachment_limit");
        const row = yield* ChatBotStore.ChatBotStore.pipe(
          Effect.flatMap((store) => store.get("d1")),
        );
        assert.strictEqual(row?.uploadsLeft, 0);
        assert.deepStrictEqual(
          row?.attachments?.map((attached) => attached.id),
          ["up-0"],
        );
        // An empty choice attaches none and reports what is left without uploading.
        const cleared = yield* service.attach({ ...caller, files: [] });
        assert.deepStrictEqual(cleared, { attached: [], uploadsLeft: 0 });
      }),
    );
  }),
);

it.effect("t3_chat_attach reads each file only when it uploads it", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const caller = { threadId, botDeliveryId: "d1", subagent: false };
        const files = [file("a.txt"), file("b.txt"), file("c.txt")];
        // While the first uploads, the second grows past its limit: it is read only after.
        world.onUpload = (name) => {
          if (name === "a.txt") NodeFS.truncateSync(files[1]!.resolved, 2048);
        };
        const refused = yield* service.attach({ ...caller, files }).pipe(Effect.flip);
        world.onUpload = undefined;
        assert.strictEqual(refused.code, "attachment_rejected");
        assert.include(refused.message, "too large");
        yield* until(world, "relay:upload:d1:a.txt:5");
        const after = yield* Queue.clear(world.log);
        assert.isFalse(after.some((entry) => entry.startsWith("relay:upload:")));
        // The choice before stays; the upload the relay counted is remembered.
        const row = yield* ChatBotStore.ChatBotStore.pipe(
          Effect.flatMap((store) => store.get("d1")),
        );
        assert.deepStrictEqual(row?.attachments ?? [], []);
        assert.strictEqual(row?.uploadsLeft, 19);
      }),
    );
  }),
);

it.effect("files gone by the time the reply posts: the answer still goes, saying so", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        yield* service.attach({
          threadId,
          botDeliveryId: "d1",
          subagent: false,
          files: [file("a.txt")],
        });
        world.replies.push("attachments_gone", "unreachable");
        yield* finishRun(world, "d1", "Done.");
        const seen = yield* until(
          world,
          "relay:reply:d1:Done.\n\n[files not attached: they are no longer available]:[]",
        );
        // The first try named the file; the retry after one unreachable answer names none.
        assert.include(seen, "relay:reply-files:d1:[up-0]");
        assert.strictEqual(seen.filter((entry) => entry.startsWith("relay:reply-files")).length, 1);
        // That retry backs off like any reply, then posts.
        yield* TestClock.adjust("1 minute");
        yield* until(
          world,
          "relay:reply:d1:Done.\n\n[files not attached: they are no longer available]:[]",
        );
        yield* service.idle;
        const row = yield* ChatBotStore.ChatBotStore.pipe(
          Effect.flatMap((store) => store.get("d1")),
        );
        assert.strictEqual(row?.state, "done");
      }),
    );
  }),
);

it("the note about lost files survives a reply cut to the limit", () => {
  const note = "\n\n[files not attached: they are no longer available]";
  const body = "界".repeat(20_000);
  const posted = ChatBotService.appendReplyNote(body, note);
  assert.isTrue(posted.endsWith(note));
  assert.isAtMost(new TextEncoder().encode(posted).length, CHAT_MESSAGE_BODY_MAX_BYTES);
  assert.strictEqual(posted.split("[cut:").length - 1, 1);
  assert.strictEqual(ChatBotService.appendReplyNote("short", note), `short${note}`);
});
