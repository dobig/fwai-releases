// oxlint-disable effecttsgo/node-builtin-import -- fwai_chat_attach reads real files it was handed.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import {
  type RuntimeMode,
  chatBotConcurrentDeliveriesFields,
  chatBotPresetGrant,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  CHAT_MESSAGE_BODY_MAX_BYTES,
  type ChatBot,
  type ChatBotDeliveryFailure,
  type ChatBotEnvelope,
  type ChatBotMachineCeiling,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  EnvironmentId,
  ProjectId,
  type ModelSelection,
  type RelayChatBotPermissionAskResponse,
  type RelayChatBotSyncResponse,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as FwaiConfirmCards from "../fwai/confirmCards/FwaiConfirmCards.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ChatBotAttachmentFiles from "./ChatBotAttachmentFiles.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotScheduleHook from "./ChatBotScheduleHook.ts";
import * as ReplyFiles from "./ChatBotReplyFiles.ts";
import * as ChatBotService from "./ChatBotService.ts";
import * as ChatBotGrants from "./ChatBotGrants.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";
import * as ChatBotTopicTriage from "./ChatBotTopicTriage.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import { deliveryTabIds, rememberDeliveryTab } from "./chatBotDeliveryTabs.ts";
import { deliveryThreadIdFor, serialKeysOf, topicThreadIdFor } from "./chatBotLanes.ts";
import { BACKGROUND_REPORT_PROMPT } from "./chatBotBackground.ts";
import { wakeDeliveryFields } from "../orchestration-v2/fwai/fwaiWakeIdentity.ts";

// The environment's side of group chat bots, against a fake relay and a fake thread runtime
// that log every call in order, so each test reads what happened in the order it happened.

const threadId = ThreadId.make("thread-bot");
const codexModel = { instanceId: "codex", model: "gpt-5" } as never as ModelSelection;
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
  readonly subagents: Array<{
    id: string;
    childThreadId: ThreadId;
    result: string | null;
    runId?: string;
    link?: unknown;
  }>;
  readonly childRuns: Map<string, ReadonlyArray<OrchestrationV2Run>>;
  /** The request whose work created each thread, and each thread's worktree. */
  readonly threadOrigins: Map<string, string>;
  readonly worktrees: Map<string, string>;
  /** Pull requests linked to each thread, watched or not. */
  readonly pullRequests: Map<string, ReadonlyArray<unknown>>;
  /** Answers the relay gives, in order, before it answers `ok`. */
  readonly replies: Array<ChatBotRelay.ChatBotReplyOutcome>;
  /** The group messages the relay posts replies as, in order; none said when empty. */
  readonly replySeqs: Array<number>;
  /** Answers to uploads, in order, before the relay takes them. */
  readonly uploads: Array<ChatBotRelay.ChatBotRelayCall<never>>;
  /** Answers to `fwai_chat_resolve`, in order, before the relay marks what it is asked. */
  readonly resolves: Array<ChatBotRelay.ChatBotRelayCall<never>>;
  uploadCount: number;
  /** Runs as the relay takes each upload, before it answers. */
  onUpload: ((name: string) => void) | undefined;
  /** `<state>:<deliveryId>` reports the relay does not hear once. */
  readonly unheard: Set<string>;
  /** Why each failed delivery failed, as last reported. */
  readonly failures: Map<string, ChatBotDeliveryFailure | undefined>;
  /** Error items of failed runs, by run id. */
  readonly errors: Map<string, string>;
  readonly pendingRequests: Array<string>;
  /** The text each delivery's dispatch carried. */
  readonly prompts: Map<string, string>;
  /** Deliveries whose next message dispatch fails. */
  readonly failDispatch: Set<string>;
  /** Compaction turn items of each side chat. */
  readonly compactions: Map<string, number>;
  /** Side chats opened from the bot thread, oldest first; `failFork` refuses the next one. */
  readonly forks: Array<{ commandId: string; threadId: ThreadId; title: string; at: number }>;
  failFork: boolean;
  /** Side chats that cannot be opened, by thread id. */
  readonly failForks: Set<string>;
  /** Threads archived, and those whose next archive fails. */
  readonly archived: Set<string>;
  /** Each thread's run mode; unset ones read `auto`. */
  readonly modes: Map<string, RuntimeMode>;
  /** Each thread's saved model; unset ones read `codexModel`. */
  readonly models: Map<string, ModelSelection>;
  readonly failArchive: Set<string>;
  /** How the relay answers the shutdown report; `ok` when unset. */
  reportOffline?: Effect.Effect<ChatBotRelay.ChatBotRelayOutcome>;
  /** The thread each `waiting_for_owner` report named, as last reported. */
  readonly waitingThreads: Map<string, string | undefined>;
  /** Every command dispatched, in order. */
  readonly commands: Array<OrchestrationV2ServerCommand>;
  /** Answers to runtime requests fail, as for a request whose session is gone. */
  failRespond: boolean;
  /** fwai: what each delivery asked its owner for, and how the relay answers. */
  readonly asks: Array<{
    readonly deliveryId: string;
    readonly permissions: ReadonlyArray<string>;
  }>;
  askAnswer: RelayChatBotPermissionAskResponse;
  askFailure: { readonly type: "unreachable"; readonly unsupported?: true } | null;
  /** Moves on every change to the bot thread's runs, tasks or background work. */
  readonly version: SubscriptionRef.SubscriptionRef<number>;
  /** Background work of the side chats' sessions, by thread. */
  readonly backgroundTasks: Map<string, Array<Record<string, unknown>>>;
  /** Answers to progress posts, in order, before the relay takes them. */
  readonly progresses: Array<ChatBotRelay.ChatBotProgressOutcome>;
  /** Runs a restart cut whose continuation is still to come: it names the run that continues. */
  readonly continuations: Map<string, Deferred.Deferred<RunId>>;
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
    threadOrigins: new Map(),
    pullRequests: new Map(),
    worktrees: new Map(),
    replies: [],
    replySeqs: [],
    uploads: [],
    resolves: [],
    uploadCount: 0,
    onUpload: undefined,
    unheard: new Set(),
    failures: new Map(),
    errors: new Map(),
    pendingRequests: [],
    prompts: new Map(),
    failDispatch: new Set(),
    compactions: new Map(),
    forks: [],
    failFork: false,
    failForks: new Set(),
    archived: new Set(),
    modes: new Map(),
    models: new Map(),
    failArchive: new Set(),
    waitingThreads: new Map(),
    commands: [],
    failRespond: false,
    asks: [],
    askAnswer: { outcome: "submitted", requestId: "card-1" },
    askFailure: null,
    version: yield* SubscriptionRef.make(0),
    backgroundTasks: new Map(),
    progresses: [],
    continuations: new Map(),
  };
  return world;
});

type ExtraLayer =
  | Layer.Layer<never>
  | Layer.Layer<ChatBotScheduleHook.ChatBotScheduleHook>
  | Layer.Layer<ChatBotAttachmentFiles.ChatBotAttachmentFiles>
  | Layer.Layer<PreviewManager.PreviewManager>
  | Layer.Layer<ChatBotTopicTriage.ChatBotTopicTriage>
  | Layer.Layer<FwaiConfirmCards.FwaiConfirmCards>
  | Layer.Layer<SqlClient.SqlClient>
  | Layer.Layer<ChatBotGrants.ChatBotGrants>;

const layerFor = (world: World, extra: ExtraLayer = Layer.empty) => {
  const say = (entry: string) => Queue.offerUnsafe(world.log, entry);
  const relay = Layer.succeed(ChatBotRelay.ChatBotRelay, {
    register: () => Effect.succeed({ type: "unreachable" as const }),
    addByBot: () => Effect.succeed({ type: "unreachable" as const }),
    attachment: () => Effect.succeed({ type: "unreachable" as const }),
    group: () => Effect.succeed({ type: "unreachable" as const }),
    askPermissions: (deliveryId, payload) =>
      Effect.sync(() => {
        world.asks.push({
          deliveryId,
          permissions: payload.items.map((item) => item.permission),
        });
        return world.askFailure ?? { type: "ok" as const, value: world.askAnswer };
      }),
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
    progress: (deliveryId, progress) =>
      Effect.sync(() => {
        if (progress.attachmentIds !== undefined) {
          say(`relay:progress-files:${deliveryId}:[${progress.attachmentIds.join(",")}]`);
        }
        say(`relay:progress:${deliveryId}:${progress.round}:${progress.body}`);
        return { outcome: world.progresses.shift() ?? "ok", seq: null };
      }),
    close: (deliveryId, request) =>
      Effect.sync(() => {
        if (request.mentionBotIds !== undefined) {
          say(`relay:close-mentions:${deliveryId}:[${request.mentionBotIds.join(",")}]`);
        }
        say(`relay:close:${deliveryId}`);
        return world.closed.has(deliveryId) ? "closed" : "ok";
      }),
    reportDelivery: (deliveryId, state, failure, reportedThreadId, background) =>
      Effect.sync(() => {
        if (background !== undefined) {
          say(
            background === null
              ? `relay:background-off:${deliveryId}`
              : `relay:background:${deliveryId}:${background.note ?? ""}:${background.tasks ?? 0}`,
          );
          if (state === "running") return world.closed.has(deliveryId) ? "closed" : "ok";
        }
        if (state === "failed") world.failures.set(deliveryId, failure);
        if (state === "waiting_for_owner") world.waitingThreads.set(deliveryId, reportedThreadId);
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
        return { outcome: world.replies.shift() ?? "ok", seq: world.replySeqs.shift() ?? null };
      }),
    reportBotStatus: (botId, status) =>
      Effect.sync(() => {
        say(`relay:bot:${botId}:${status}`);
        return "ok";
      }),
    reportOffline: world.reportOffline ?? Effect.succeed("ok"),
    history: () => Effect.succeed({ type: "unreachable" }),
    resolve: (deliveryId, seqs) =>
      Effect.sync(() => {
        say(`relay:resolve:${deliveryId}:[${seqs.join(",")}]`);
        return (
          world.resolves.shift() ?? {
            type: "ok",
            value: { resolved: [...seqs].toSorted((a, b) => a - b) },
          }
        );
      }),
    putSchedule: () => Effect.succeed({ type: "unreachable" }),
    dropSchedule: () => Effect.succeed("unreachable"),
    fireSchedule: () => Effect.succeed({ type: "unreachable" }),
  });
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    hasReceipt: (commandId) =>
      Effect.succeed(
        world.runs.some((run) => String(run.userMessageId) === String(commandId)) ||
          world.forks.some((fork) => fork.commandId === String(commandId)),
      ),
    getThreadShell: (shellThreadId) =>
      Effect.succeed({
        projectId: ProjectId.make("project-1"),
        deletedAt: null,
        archivedAt: world.archived.has(shellThreadId) ? now : null,
        autoSettleDisabledAt: null,
        runtimeMode: world.modes.get(shellThreadId) ?? "auto",
        modelSelection: world.models.get(shellThreadId) ?? codexModel,
        worktreePath: world.worktrees.get(shellThreadId) ?? null,
        pullRequests: world.pullRequests.get(shellThreadId) ?? [],
      } as never),
    getThreadRecords: (recordsThreadId, _fields, filter) =>
      Effect.succeed({
        thread: { originBotDeliveryId: world.threadOrigins.get(recordsThreadId) },
        subagents: world.subagents,
        runtimeRequests: world.pendingRequests.map((id) => ({ id, status: "pending" })),
        contextTransfers: world.forks.map((fork) => ({
          type: "fork",
          sourceThreadId: threadId,
          targetThreadId: fork.threadId,
          createdAt: DateTime.makeUnsafe(fork.at),
        })),
        runs: [
          ...world.runs.filter((run) => run.threadId === recordsThreadId),
          ...(world.childRuns.get(recordsThreadId) ?? []),
        ].filter(
          (run) =>
            (filter?.runStatuses === undefined || filter.runStatuses.includes(run.status)) &&
            (filter?.runIds === undefined || filter.runIds.includes(run.id)),
        ),
        messages: [],
        providerThreads: [
          { pendingBackgroundTasks: world.backgroundTasks.get(recordsThreadId) ?? [] },
        ],
        turnItems: [
          ...Array.from({ length: world.compactions.get(recordsThreadId) ?? 0 }, (_, index) => ({
            id: `compaction-${index}`,
            type: "compaction",
          })),
          ...world.runs.flatMap((run) => [
            ...(world.answers.has(run.id)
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
              : []),
            ...(world.errors.has(run.id)
              ? [
                  {
                    id: `error-${run.id}`,
                    type: "error",
                    runId: run.id,
                    failure: { message: world.errors.get(run.id) },
                    ordinal: 2,
                  },
                ]
              : []),
          ]),
        ].filter(
          (item) =>
            filter?.turnItemTypes === undefined ||
            filter.turnItemTypes.some((type) => type === item.type),
        ),
      } as never),
    dispatch: (command: OrchestrationV2ServerCommand) =>
      Effect.gen(function* () {
        world.commands.push(command);
        if (command.type === "runtime-request.respond" && world.failRespond) {
          return yield* Effect.fail({ _tag: "OrchestratorDispatchError" } as never);
        }
        if (command.type === "message.dispatch") {
          const deliveryId = command.botDeliveryId ?? "none";
          say(`dispatch:${deliveryId}:${command.actingAccountId}:${command.originBotDeliveryId}`);
          world.prompts.set(deliveryId, command.text);
          if (world.failDispatch.delete(deliveryId)) {
            return yield* Effect.fail({ _tag: "OrchestratorDispatchError" } as never);
          }
          const taken = world.runs.filter((run) => run.botDeliveryId === command.botDeliveryId);
          const run = {
            id: RunId.make(
              taken.length === 0 ? `run-${deliveryId}` : `run-${deliveryId}-${taken.length + 1}`,
            ),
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
          const index = world.runs.findIndex((run) => run.id === command.runId);
          world.runs[index] = { ...world.runs[index]!, status: "interrupted" };
        } else if (command.type === "thread.stop") {
          say(`stop:${command.threadId}`);
        } else if (command.type === "thread.fork") {
          if (world.failFork || world.failForks.has(command.targetThreadId)) {
            world.failFork = false;
            return yield* Effect.fail({ _tag: "OrchestratorDispatchError" } as never);
          }
          assert.strictEqual(command.sourceThreadId, threadId);
          assert.strictEqual(command.sideChat, true);
          world.forks.push({
            commandId: command.commandId,
            threadId: command.targetThreadId,
            title: command.title ?? "",
            at: world.forks.length,
          });
        } else if (command.type === "thread.archive") {
          if (world.failArchive.delete(command.threadId)) {
            return yield* Effect.fail({ _tag: "OrchestratorDispatchError" } as never);
          }
          world.archived.add(command.threadId);
          say(`archive:${command.threadId}`);
        } else if (command.type === "thread.unarchive") {
          world.archived.delete(command.threadId);
          say(`unarchive:${command.threadId}`);
        } else {
          say(command.type);
        }
        return {} as never;
      }),
    getThreadEventSequence: () => Effect.succeed(0),
    streamStoredEventsFrom: (input) => {
      if (input?.eventType === "run.updated") say(`watch:${input.threadId}`);
      return SubscriptionRef.changes(world.version).pipe(Stream.map(() => ({}) as never));
    },
    // Follows a run a restart cut to its continuation, as the real wait does.
    waitForThread: (input) =>
      Effect.gen(function* () {
        let runId = input.runId!;
        while (true) {
          const settle = world.settle.get(runId);
          if (settle !== undefined) yield* Deferred.await(settle);
          const continuation = world.continuations.get(runId);
          if (continuation === undefined) break;
          say(`await-continuation:${runId}`);
          runId = yield* Deferred.await(continuation);
        }
        const run = world.runs.find((candidate) => candidate.id === runId)!;
        return { threadId: input.threadId, run, timedOut: false, resultRun: run };
      }),
    // Stops every task of the thread, the owner's too: a delivery must never call it.
    stopDelegatedTasks: (input) => Effect.sync(() => say(`stopAllTasks:${input.threadId}`)),
  });
  return ChatBotService.layer.pipe(
    Layer.provideMerge(ChatBotStore.layerMemory),
    Layer.provideMerge(ChatBotTopicStore.layerMemory),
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

it.effect(
  "one person's requests to a bot run one at a time, each answering with its own mentions",
  () =>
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
          { id: "task-d1", childThreadId: childOfDelivery, result: null, runId: "run-d1" },
          { id: "task-owner", childThreadId: childOfOwner, result: null },
        );
        world.threadOrigins.set(childOfDelivery, "d1");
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

it.effect("fwai_chat_resolve marks through the delivery's own run, as the relay answers", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        const child = yield* service
          .resolve({ botDeliveryId: undefined, subagent: true, seqs: [14] })
          .pipe(Effect.flip);
        assert.strictEqual(child.code, "not_group_chat_run");
        const marked = yield* service.resolve({
          botDeliveryId: "d1",
          subagent: false,
          seqs: [16, 14],
        });
        assert.deepStrictEqual(marked, { resolved: [14, 16] });
        yield* until(world, "relay:resolve:d1:[16,14]");
        world.resolves.push(
          { type: "refused", code: "not_own_message" },
          { type: "refused", code: "delivery_closed" },
          { type: "refused", code: "not_permitted" },
          { type: "unreachable" },
        );
        const codes = [];
        for (let call = 0; call < 4; call += 1) {
          const failed = yield* service
            .resolve({ botDeliveryId: "d1", subagent: false, seqs: [17] })
            .pipe(Effect.flip);
          codes.push(failed.code);
        }
        assert.deepStrictEqual(codes, [
          "not_own_message",
          "delivery_closed",
          "not_permitted",
          "relay_unavailable",
        ]);
      }),
    );
  }),
);

/** An approval of d1's run, in the side chat it runs in. */
const requestEvent = (status: "pending" | "resolved", deliveryId = "d1") =>
  ({
    sequence: 1,
    event: {
      id: "event-1",
      type: "runtime-request.updated",
      threadId: topicThreadIdFor(deliveryId),
      runId: RunId.make(`run-${deliveryId}`),
      occurredAt: DateTime.makeUnsafe(now),
      payload: { id: "request-1", status },
    },
  }) as unknown as OrchestrationV2StoredEvent;

it.effect(
  "an approval waiting for the owner is reported with its side chat, and declined after an hour",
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
          // The owner's push opens the side chat the approval waits in, not the bound thread.
          assert.strictEqual(world.waitingThreads.get("d1"), topicThreadIdFor("d1"));
          yield* service.onEvent(requestEvent("resolved"));
          yield* until(world, "relay:running:d1");
          yield* service.onEvent(requestEvent("pending"));
          yield* until(world, "relay:waiting_for_owner:d1");
          yield* TestClock.adjust("59 minutes");
          assert.strictEqual(world.runs[0]!.status, "running");
          yield* TestClock.adjust("1 minute");
          // Declined, not interrupted: the run tells the group the owner did not approve it.
          yield* until(world, "runtime-request.respond");
          const answer = world.commands.findLast(
            (command) => command.type === "runtime-request.respond",
          );
          assert.deepStrictEqual(
            answer?.type === "runtime-request.respond"
              ? [String(answer.threadId), String(answer.requestId), answer.decision]
              : undefined,
            [String(topicThreadIdFor("d1")), "request-1", "decline"],
          );
          yield* service.onEvent(requestEvent("resolved"));
          yield* until(world, "relay:running:d1");
          assert.strictEqual(world.runs[0]!.status, "running");
          yield* finishRun(world, "d1", "The owner did not approve opening a PR.");
          const seen = yield* until(world, "dispatch:d2:alice:d2");
          assert.include(seen, "relay:reply:d1:The owner did not approve opening a PR.:[]");
          assert.isFalse(world.failures.has("d1"));
        }),
      );
    }),
);

it.effect("an approval a delegated task waits on sends the owner to that task's thread", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const child = ThreadId.make("thread-task-of-d1");
        world.childRuns.set(child, [
          {
            id: RunId.make("run-task"),
            status: "waiting",
            originBotDeliveryId: "d1",
          } as unknown as OrchestrationV2Run,
        ]);
        yield* service.onEvent({
          sequence: 2,
          event: {
            id: "event-2",
            type: "runtime-request.updated",
            threadId: child,
            runId: RunId.make("run-task"),
            occurredAt: DateTime.makeUnsafe(now),
            payload: { id: "request-task", status: "pending" },
          },
        } as unknown as OrchestrationV2StoredEvent);
        yield* until(world, "relay:waiting_for_owner:d1");
        assert.strictEqual(world.waitingThreads.get("d1"), child);
      }),
    );
  }),
);

it.effect("a request that cannot be declined, or a second wait after one, fails the delivery", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        yield* service.onEvent(requestEvent("pending"));
        yield* until(world, "relay:waiting_for_owner:d1");
        yield* TestClock.adjust("60 minutes");
        yield* service.onEvent(requestEvent("resolved"));
        yield* until(world, "relay:running:d1");
        // It asked again after the owner let the first one go: no second hour.
        yield* service.onEvent(requestEvent("pending"));
        const seen = yield* until(world, "dispatch:d2:alice:d2");
        assert.includeMembers(seen, ["interrupt:run-d1", "relay:failed:d1"]);
        assert.deepStrictEqual(world.failures.get("d1"), { reason: "timeout" });
      }),
    );
  }),
);

it.effect("an approval the server cannot answer fails the delivery after an hour", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.failRespond = true;
        world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        yield* service.onEvent(requestEvent("pending"));
        yield* until(world, "relay:waiting_for_owner:d1");
        yield* TestClock.adjust("60 minutes");
        const seen = yield* until(world, "dispatch:d2:alice:d2");
        assert.deepStrictEqual(seen, [
          "interrupt:run-d1",
          "relay:failed:d1",
          "relay:running:d2",
          "dispatch:d2:alice:d2",
        ]);
        assert.deepStrictEqual(world.failures.get("d1"), { reason: "timeout" });
      }),
    );
  }),
);

it.effect(
  "each request's side chat runs in the bot's mode now, up or down, and narrowing stops a running one",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      // A side chat an earlier full-access request left in full access.
      world.modes.set(topicThreadIdFor("d2"), "full-access");
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(
            syncResponse({
              bots: [{ ...bot, policy: { ...bot.policy, fullAccess: true } }],
              deliveries: [askedBy("d1", "alice", 10)],
            }),
          );
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          // The owner turns full access off and caps the bot: the running request stops.
          world.syncs.push(
            syncResponse({
              bots: [
                {
                  ...bot,
                  policy: {
                    ...bot.policy,
                    fullAccess: false,
                    runtimeModeCeiling: "approval-required",
                  },
                },
              ],
              deliveries: [askedBy("d2", "bob", 11)],
            }),
          );
          yield* service.sync;
          yield* until(world, "dispatch:d2:bob:d2");
          assert.deepStrictEqual(world.failures.get("d1"), {
            reason: "unknown",
            detail: "The AI's owner changed what it may do while it ran.",
          });
          const modes = world.commands.filter(
            (command) => command.type === "thread.runtime-mode.set",
          );
          // Each side chat, never the bound thread: up for d1, back down for d2.
          assert.deepStrictEqual(
            modes.map((command) => [command.threadId, command.runtimeMode]),
            [
              [topicThreadIdFor("d1"), "full-access"],
              [topicThreadIdFor("d2"), "approval-required"],
            ],
          );
          const dispatched = (deliveryId: string) =>
            world.commands.find(
              (command) =>
                command.type === "message.dispatch" && command.botDeliveryId === deliveryId,
            );
          assert.notProperty(dispatched("d1"), "runtimeModeCeiling");
          assert.propertyVal(dispatched("d2"), "runtimeModeCeiling", "approval-required");
          // The mode is set before the request's run is dispatched.
          assert.isBelow(
            world.commands.indexOf(modes[0]!),
            world.commands.indexOf(dispatched("d1")!),
          );
        }),
      );
    }),
);

it.effect(
  "a topic's next request runs on the bot thread's model as it is now, without a message there",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const claude = { instanceId: "claudeAgent", model: "claude-opus-5-5" } as never;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          yield* service.sync;
          world.replySeqs.push(11);
          yield* service.acceptFired(askedBy("d1", "alice", 10));
          yield* until(world, "dispatch:d1:alice:d1");
          yield* finishRun(world, "d1", "Done.");
          yield* until(world, "relay:reply:d1:Done.:[]");
          yield* service.idle;
          // The owner moves the bot thread to another provider and sends nothing there.
          world.models.set(threadId, claude);
          yield* service.acceptFired(askedBy("d2", "bob", 12, { replyToSeq: 11 }));
          yield* until(world, "dispatch:d2:bob:d2");
          const models = world.commands.filter(
            (command) => command.type === "thread.model-selection.set",
          );
          // Only the topic's side chat, only once it differs, before the request's run.
          assert.deepStrictEqual(
            models.map((command) => [command.threadId, command.modelSelection]),
            [[topicThreadIdFor("d1"), claude]],
          );
          const dispatched = world.commands.find(
            (command) => command.type === "message.dispatch" && command.botDeliveryId === "d2",
          );
          assert.isBelow(world.commands.indexOf(models[0]!), world.commands.indexOf(dispatched!));
        }),
      );
    }),
);

it.effect("taking away an MCP server it was granted stops its running request", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const standard = chatBotPresetGrant("standard");
    const withServers = (mcpServers: ReadonlyArray<string>): ChatBot => ({
      ...bot,
      grant: { ...standard, fwai: [...standard.fwai, "fwai.mcp.external"], mcpServers },
    });
    // The owner's ceiling lets it use github.
    const cap = {
      fwai: DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai,
      mcpServers: ["github"],
    } satisfies ChatBotMachineCeiling;
    let synced = withServers(["github"]);
    const grants = Layer.succeed(ChatBotGrants.ChatBotGrants, {
      ceiling: Effect.succeed({ ceiling: cap, isDefault: false }),
      setCeiling: () => Effect.die("unused"),
      addRefusal: () => Effect.succeed(null),
      allowOnce: () => Effect.die("unused"),
      onceAllowed: () => Effect.succeed(new Set()),
      effective: () => Effect.succeed(ChatBotGrants.effectiveOf(synced, cap)),
    });
    yield* withService(
      world,
      (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ bots: [synced], deliveries: [envelope("d1")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          // The same mode, one server fewer: its session started with github, so it stops.
          synced = withServers([]);
          world.syncs.push(syncResponse({ bots: [synced] }));
          yield* service.sync;
          assert.deepStrictEqual(world.failures.get("d1"), {
            reason: "unknown",
            detail: "The AI's owner changed what it may do while it ran.",
          });
        }),
      grants,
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

it.effect(
  "a failure the relay did not hear is reported again at the next sync, with its reason",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          world.unheard.add("failed:d1");
          // A run that fails fails the delivery, with the provider's error, cleaned and cut.
          world.errors.set(
            "run-d1",
            `unknown provider for model gpt-6-astra (config /Users/dev/.codex/config.toml, api_key=sk-live-0123456789abcdef, open '/workspace/acme-internal/.env', https://api.example.com/v1/models?key=abc)\n${"x ".repeat(400)}`,
          );
          yield* finishRun(world, "d1", "", "failed");
          yield* until(world, "relay:failed:d1");
          const store = yield* ChatBotStore.ChatBotStore;
          yield* service.idle;
          assert.strictEqual((yield* store.get("d1"))?.state, "failing");
          world.failures.clear();
          yield* service.sync;
          yield* until(world, "relay:failed:d1");
          assert.strictEqual((yield* store.get("d1"))?.state, "failed");
          // Told again with the same reason.
          const failure = world.failures.get("d1")!;
          assert.strictEqual(failure.reason, "model_error");
          assert.isTrue(
            failure.detail!.startsWith(
              "unknown provider for model gpt-6-astra (config [path], api_key=[redacted], open '[path]', https://api.example.com/v1/models) x x",
            ),
          );
          assert.isAtMost(failure.detail!.length, 300);
          assert.isTrue(failure.detail!.endsWith("…"));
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

it.effect.each(["thread.archived", "thread.deleted"] as const)(
  "every group's binding of a thread is reported invalid on %s",
  (gone) =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          // One thread, an AI in two groups.
          const second: ChatBot = { ...bot, id: "bot-b", conversationId: "group-2" };
          world.syncs.push(syncResponse({ bots: [bot, second] }));
          yield* service.sync;
          yield* until(world, "thread.auto-settle.set");
          yield* service.onEvent({
            sequence: 2,
            event: { id: "event-2", type: gone, threadId, occurredAt: DateTime.makeUnsafe(now) },
          } as unknown as OrchestrationV2StoredEvent);
          yield* untilAll(world, ["relay:bot:bot-1:invalid", "relay:bot:bot-b:invalid"]);
          const store = yield* ChatBotStore.ChatBotStore;
          assert.deepStrictEqual(
            (yield* store.bots).map((one) => one.status),
            ["invalid", "invalid"],
          );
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
          // The request it waits on is known again, and is declined at the hour like any other.
          yield* TestClock.adjust("1 minute");
          yield* until(world, "runtime-request.respond");
          assert.strictEqual(world.runs[0]!.status, "waiting");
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
        // As ChatBotSchedules answers: the confirmed prompt, while the task is here.
        taskPrompt: (trigger: ChatBotScheduleHook.ScheduleTrigger) =>
          Effect.succeed(
            prompts.has(trigger.scheduleId)
              ? (trigger.prompt ?? prompts.get(trigger.scheduleId))
              : undefined,
          ),
        deliveryStarted: (trigger: ChatBotScheduleHook.ScheduleTrigger) =>
          Effect.sync(() => void started.push(trigger.scheduleId)),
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
          assert.deepStrictEqual(world.failures.get("s2"), { reason: "task_gone" });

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

it.effect("fwai_chat_attach uploads now and its last choice goes with the reply", () =>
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

it.effect("fwai_chat_attach reads each file only when it uploads it", () =>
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

it.effect(
  "attaching and replying after its owner took them away: refused, then reported failed",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          const caller = { threadId, botDeliveryId: "d1", subagent: false };
          yield* service.attach({ ...caller, files: [file("a.txt")] });
          world.uploads.push({ type: "refused", code: "not_permitted" });
          const refused = yield* service
            .attach({ ...caller, files: [file("b.txt")] })
            .pipe(Effect.flip);
          assert.strictEqual(refused.code, "not_permitted");
          // The files go first, then the answer alone; neither may be posted any more.
          world.replies.push("not_permitted", "not_permitted");
          yield* finishRun(world, "d1", "Done.");
          yield* until(
            world,
            "relay:reply:d1:Done.\n\n[files not attached: this AI may no longer attach files here]:[]",
          );
          yield* service.idle;
          assert.deepStrictEqual(world.failures.get("d1"), {
            reason: "unknown",
            detail: "The AI's owner no longer lets it post this answer here.",
          });
          const row = yield* ChatBotStore.ChatBotStore.pipe(
            Effect.flatMap((store) => store.get("d1")),
          );
          assert.strictEqual(row?.state, "failed");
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

// Several requests to one bot at once. Each person here asks once unless a test says
// otherwise, so only the bot's limit and the keys a request shares hold one back.

/** `user`'s message `seq` waking the bot; `replyToSeq` answers an earlier message. */
const askedBy = (
  deliveryId: string,
  user: string,
  seq: number,
  extra: { readonly chain?: string; readonly replyToSeq?: number } = {},
): ChatBotEnvelope => ({
  ...envelope(deliveryId),
  chain: { id: extra.chain ?? `chain-${deliveryId}`, hop: 1 },
  triggerSeq: seq,
  trigger: { kind: "user", userId: user, username: user, external: true },
  rootUser: { userId: user, username: user, external: true },
  groupBots: [{ id: "bot-2", name: "Reviewer" }],
  context: [
    {
      seq,
      authorKind: "user",
      authorId: user,
      authorName: user,
      body: `@Helper do ${deliveryId}`,
      replyToSeq: extra.replyToSeq ?? null,
      createdAt: now,
    },
  ],
});

const withLimit = (limit: number): ChatBot => ({
  ...bot,
  policy: { ...bot.policy, ...chatBotConcurrentDeliveriesFields(limit) },
});

const stateOf = (deliveryId: string) =>
  Effect.flatMap(ChatBotStore.ChatBotStore, (store) =>
    Effect.map(store.get(deliveryId), (row) => row?.state),
  );

/** Reads the log until every entry in `entries` was seen, returning everything read. */
const untilAll = (world: World, entries: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const missing = new Set(entries);
    const seen: Array<string> = [];
    while (missing.size > 0) {
      const next = yield* Queue.take(world.log);
      seen.push(next);
      missing.delete(next);
    }
    return seen;
  });

it.effect("three people's requests to one bot run at once, each in its own side chat", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({
            deliveries: [
              askedBy("d1", "alice", 10),
              askedBy("d2", "bob", 11),
              askedBy("d3", "carol", 12),
            ],
          }),
        );
        yield* service.sync;
        yield* untilAll(world, [
          "dispatch:d1:alice:d1",
          "dispatch:d2:bob:d2",
          "dispatch:d3:carol:d3",
        ]);
        // All three run before any has answered.
        for (const id of ["d1", "d2", "d3"]) {
          assert.strictEqual(yield* stateOf(id), "running");
          const run = world.runs.find((candidate) => candidate.id === RunId.make(`run-${id}`))!;
          assert.strictEqual(run.threadId, topicThreadIdFor(id));
        }
        assert.deepStrictEqual(
          world.forks.map((fork) => [fork.threadId, fork.title]),
          [
            [topicThreadIdFor("d1"), "alice: @Helper do d1"],
            [topicThreadIdFor("d2"), "bob: @Helper do d2"],
            [topicThreadIdFor("d3"), "carol: @Helper do d3"],
          ],
        );
        // They answer in whatever order they finish, each with its own answer.
        yield* finishRun(world, "d3", "Three");
        yield* until(world, "relay:reply:d3:Three:[]");
        yield* finishRun(world, "d1", "One");
        yield* until(world, "relay:reply:d1:One:[]");
        yield* finishRun(world, "d2", "Two");
        yield* until(world, "relay:reply:d2:Two:[]");
        yield* service.idle;
        for (const id of ["d1", "d2", "d3"]) assert.strictEqual(yield* stateOf(id), "done");
      }),
    );
  }),
);

it.effect("with a limit of two, four requests run two at a time in the order they came", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({
            bots: [withLimit(2)],
            deliveries: [
              askedBy("d1", "alice", 10),
              askedBy("d2", "bob", 11),
              askedBy("d3", "carol", 12),
              askedBy("d4", "dave", 13),
            ],
          }),
        );
        yield* service.sync;
        const first = yield* untilAll(world, ["dispatch:d1:alice:d1", "dispatch:d2:bob:d2"]);
        assert.isFalse(
          first.some((entry) => /^(relay:running|dispatch):d[34]/u.test(entry)),
          "only two start",
        );
        assert.strictEqual(yield* stateOf("d3"), "queued");
        assert.strictEqual(yield* stateOf("d4"), "queued");
        // The second to finish frees a place: the next to arrive takes it, not the last.
        yield* finishRun(world, "d2", "Two");
        assert.deepStrictEqual(yield* until(world, "dispatch:d3:carol:d3"), [
          "relay:reply:d2:Two:[]",
          "relay:running:d3",
          "dispatch:d3:carol:d3",
        ]);
        assert.strictEqual(yield* stateOf("d4"), "queued");
        yield* finishRun(world, "d1", "One");
        assert.deepStrictEqual(yield* until(world, "dispatch:d4:dave:d4"), [
          "relay:reply:d1:One:[]",
          "relay:running:d4",
          "dispatch:d4:dave:d4",
        ]);
        yield* finishRun(world, "d3", "Three");
        yield* finishRun(world, "d4", "Four");
        yield* untilAll(world, ["relay:reply:d3:Three:[]", "relay:reply:d4:Four:[]"]);
        assert.strictEqual(world.runs.length, 4);
      }),
    );
  }),
);

it.effect("eight run at once under a limit of eight, and lowering it stops none of them", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        const ids = Array.from({ length: 9 }, (_, index) => `d${index + 1}`);
        const running = ids.slice(0, 8);
        const deliveries = ids.map((id, index) => askedBy(id, `person-${id}`, 10 + index));
        world.syncs.push(syncResponse({ bots: [withLimit(8)], deliveries }));
        yield* service.sync;
        yield* untilAll(
          world,
          running.map((id) => `dispatch:${id}:person-${id}:${id}`),
        );
        for (const id of running) assert.strictEqual(yield* stateOf(id), "running");
        assert.strictEqual(yield* stateOf("d9"), "queued");

        world.syncs.push(syncResponse({ bots: [withLimit(1)], deliveries: [] }));
        yield* service.sync;
        for (const id of running) assert.strictEqual(yield* stateOf(id), "running");
        for (const id of running.slice(0, 7)) {
          yield* finishRun(world, id, id);
          yield* until(world, `relay:reply:${id}:${id}:[]`);
        }
        // One still runs, which is all the new limit allows.
        assert.strictEqual(yield* stateOf("d9"), "queued");
        yield* finishRun(world, "d8", "d8");
        yield* until(world, "dispatch:d9:person-d9:d9");
        yield* finishRun(world, "d9", "d9");
        yield* until(world, "relay:reply:d9:d9:[]");
      }),
    );
  }),
);

it.effect("a person's follow-up waits for their request before it, and answers after it", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({
            deliveries: [
              askedBy("d1", "alice", 10),
              askedBy("d2", "alice", 11),
              askedBy("d3", "bob", 12),
            ],
          }),
        );
        yield* service.sync;
        // Bob's request runs beside Alice's first; her second waits although there is room.
        yield* untilAll(world, ["dispatch:d1:alice:d1", "dispatch:d3:bob:d3"]);
        assert.strictEqual(yield* stateOf("d2"), "queued");
        yield* finishRun(world, "d3", "Bob's");
        yield* until(world, "relay:reply:d3:Bob's:[]");
        assert.strictEqual(yield* stateOf("d2"), "queued");
        yield* finishRun(world, "d1", "First");
        assert.deepStrictEqual(yield* until(world, "dispatch:d2:alice:d2"), [
          "relay:reply:d1:First:[]",
          "relay:running:d2",
          "dispatch:d2:alice:d2",
        ]);
        yield* finishRun(world, "d2", "Second");
        yield* until(world, "relay:reply:d2:Second:[]");
      }),
    );
  }),
);

it.effect(
  "a reply to a message still being answered and a chain's next request wait; others do not",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(
            syncResponse({
              deliveries: [
                askedBy("d1", "alice", 10),
                // Bob replies to Alice's question; Carol's request continues d1's chain.
                askedBy("d2", "bob", 11, { replyToSeq: 10 }),
                askedBy("d3", "carol", 12, { chain: "chain-d1" }),
                askedBy("d4", "dave", 13),
              ],
            }),
          );
          yield* service.sync;
          yield* untilAll(world, ["dispatch:d1:alice:d1", "dispatch:d4:dave:d4"]);
          assert.strictEqual(yield* stateOf("d2"), "queued");
          assert.strictEqual(yield* stateOf("d3"), "queued");
          yield* finishRun(world, "d1", "One");
          const after = yield* untilAll(world, ["dispatch:d2:bob:d2", "dispatch:d3:carol:d3"]);
          assert.strictEqual(after[0], "relay:reply:d1:One:[]");
          for (const id of ["d2", "d3", "d4"]) yield* finishRun(world, id, `Answer ${id}`);
          yield* untilAll(world, [
            "relay:reply:d2:Answer d2:[]",
            "relay:reply:d3:Answer d3:[]",
            "relay:reply:d4:Answer d4:[]",
          ]);
        }),
      );
    }),
);

it.effect("cancelling one of a bot's running requests stops only that one", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({
            deliveries: [
              askedBy("d1", "alice", 10),
              askedBy("d2", "bob", 11),
              askedBy("d3", "carol", 12),
            ],
          }),
        );
        yield* service.sync;
        yield* untilAll(world, [
          "dispatch:d1:alice:d1",
          "dispatch:d2:bob:d2",
          "dispatch:d3:carol:d3",
        ]);
        world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d2"] }));
        yield* service.receive({
          type: "sync",
          id: "nudge",
          targetEnvironmentId: "environment-1" as never,
          receivedAt: now,
        });
        yield* until(world, "interrupt:run-d2");
        assert.strictEqual(yield* stateOf("d2"), "cancelled");
        assert.strictEqual(yield* stateOf("d1"), "running");
        assert.strictEqual(yield* stateOf("d3"), "running");
        for (const id of ["d1", "d3"]) {
          const run = world.runs.find((candidate) => candidate.id === RunId.make(`run-${id}`))!;
          assert.strictEqual(run.status, "running");
        }
        yield* finishRun(world, "d3", "Three");
        yield* finishRun(world, "d1", "One");
        const rest = yield* untilAll(world, ["relay:reply:d1:One:[]", "relay:reply:d3:Three:[]"]);
        yield* service.idle;
        assert.isFalse(rest.some((entry) => entry.includes("d2")));
        assert.strictEqual(yield* stateOf("d1"), "done");
        assert.strictEqual(yield* stateOf("d3"), "done");
      }),
    );
  }),
);

it.effect("after a restart mid-run every unfinished request answers once, none twice", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        const store = yield* ChatBotStore.ChatBotStore;
        yield* store.replaceBots([bot]);
        // Before the restart, and before topics: d1 and d2 ran in their own side chats, d3 waited.
        for (const [id, user, seq] of [
          ["d1", "alice", 10],
          ["d2", "bob", 11],
          ["d3", "carol", 12],
        ] as const) {
          yield* store.hold(askedBy(id, user, seq));
        }
        for (const id of ["d1", "d2"]) {
          yield* store.update(id, { state: "running", runId: `run-${id}` });
          world.forks.push({
            commandId: `chat-bot:fork:${id}`,
            threadId: deliveryThreadIdFor(id),
            title: id,
            at: world.forks.length,
          });
          world.runs.push({
            id: RunId.make(`run-${id}`),
            threadId: deliveryThreadIdFor(id),
            ordinal: 1,
            status: "running",
            userMessageId: `chat-bot:${id}`,
            botDeliveryId: id,
            originBotDeliveryId: id,
          } as unknown as OrchestrationV2Run);
          world.settle.set(RunId.make(`run-${id}`), yield* Deferred.make<void>());
        }
        yield* service.recover;
        yield* until(world, "dispatch:d3:carol:d3");
        // A sync meanwhile owes nothing new.
        yield* service.sync;
        yield* finishRun(world, "d2", "Two");
        yield* finishRun(world, "d1", "One");
        yield* finishRun(world, "d3", "Three");
        yield* service.idle;
        yield* service.sync;
        yield* service.idle;
        const log: Array<string> = [];
        while ((yield* Queue.size(world.log)) > 0) log.push(yield* Queue.take(world.log));
        for (const [id, body] of [
          ["d1", "One"],
          ["d2", "Two"],
          ["d3", "Three"],
        ] as const) {
          assert.strictEqual(
            log.filter((entry) => entry === `relay:reply:${id}:${body}:[]`).length,
            1,
            `${id} answered once`,
          );
          assert.strictEqual(yield* stateOf(id), "done");
        }
        assert.strictEqual(world.runs.length, 3, "nothing ran again");
        assert.strictEqual(world.forks.length, 3);
      }),
    );
  }),
);

it.effect("a turn a restart cut waits for its continuation, whose answer is the reply", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        const store = yield* ChatBotStore.ChatBotStore;
        yield* store.replaceBots([bot]);
        yield* store.hold(envelope("d1"));
        yield* store.update("d1", { state: "running", runId: "run-d1" });
        const thread = deliveryThreadIdFor("d1");
        world.forks.push({ commandId: "chat-bot:fork:d1", threadId: thread, title: "d1", at: 0 });
        // Recovery marked the turn interrupted and queued its continuation, not there yet.
        world.runs.push({
          id: RunId.make("run-d1"),
          threadId: thread,
          ordinal: 1,
          status: "interrupted",
          userMessageId: "chat-bot:d1",
          botDeliveryId: "d1",
          originBotDeliveryId: "d1",
        } as unknown as OrchestrationV2Run);
        const continued = yield* Deferred.make<RunId>();
        world.continuations.set("run-d1", continued);
        yield* service.recover;
        let first: string;
        do first = yield* Queue.take(world.log);
        while (first !== "await-continuation:run-d1" && !first.startsWith("relay:failed:d1"));
        assert.strictEqual(first, "await-continuation:run-d1");
        world.runs.push({
          id: RunId.make("run-d1-2"),
          threadId: thread,
          ordinal: 2,
          status: "running",
          userMessageId: "restart:run-d1",
          restartContinuationOfRunId: "run-d1",
          botDeliveryId: "d1",
          originBotDeliveryId: "d1",
        } as unknown as OrchestrationV2Run);
        world.settle.set(RunId.make("run-d1-2"), yield* Deferred.make<void>());
        yield* Deferred.succeed(continued, RunId.make("run-d1-2"));
        world.runs[1] = { ...world.runs[1]!, status: "completed" };
        world.answers.set(RunId.make("run-d1-2"), "Picked up after the restart: done.");
        yield* Deferred.succeed(world.settle.get(RunId.make("run-d1-2"))!, undefined);
        const seen = yield* until(world, "relay:reply:d1:Picked up after the restart: done.:[]");
        assert.isFalse(seen.some((entry) => entry.startsWith("relay:failed:")));
        yield* service.idle;
        assert.strictEqual(yield* stateOf("d1"), "done");
      }),
    );
  }),
);

it.effect("each parallel request's reply carries its own files and mentions", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({ deliveries: [askedBy("d1", "alice", 10), askedBy("d2", "bob", 11)] }),
        );
        yield* service.sync;
        yield* untilAll(world, ["dispatch:d1:alice:d1", "dispatch:d2:bob:d2"]);
        const one = { threadId: topicThreadIdFor("d1"), botDeliveryId: "d1", subagent: false };
        const two = { threadId: topicThreadIdFor("d2"), botDeliveryId: "d2", subagent: false };
        yield* service.attach({ ...one, files: [file("one.txt")] });
        yield* service.attach({ ...two, files: [file("two.txt")] });
        yield* service.mention({ ...two, bots: ["Reviewer"] });
        // A run cannot speak for the request beside it.
        assert.strictEqual(
          (yield* service.attach({ ...one, botDeliveryId: "d2", files: [] }).pipe(Effect.flip))
            .code,
          "delivery_closed",
        );
        assert.strictEqual(
          (yield* service.mention({ ...one, botDeliveryId: "d2", bots: [] }).pipe(Effect.flip))
            .code,
          "delivery_closed",
        );
        yield* finishRun(world, "d2", "Two");
        yield* finishRun(world, "d1", "One");
        const seen = yield* untilAll(world, [
          "relay:reply:d1:One:[]",
          "relay:reply:d2:Two:[bot-2]",
        ]);
        assert.include(seen, "relay:reply-files:d1:[up-0]");
        assert.include(seen, "relay:reply-files:d2:[up-1]");
      }),
    );
  }),
);

it.effect("a request that cannot open a side chat fails, never running in the bound thread", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.failFork = true;
        world.syncs.push(syncResponse({ deliveries: [askedBy("d1", "alice", 10)] }));
        yield* service.sync;
        yield* until(world, "relay:failed:d1");
        assert.strictEqual(world.runs.length, 0);
        assert.strictEqual(world.failures.get("d1")?.reason, "unknown");
        assert.include(world.failures.get("d1")?.detail, "side chat");
      }),
    );
  }),
);

it.effect(
  "finished requests' side chats past the newest ten are archived, a failed one later",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          yield* service.sync;
          // The first archive of d1's side chat fails: a later end tries it again.
          world.failArchive.add(topicThreadIdFor("d1"));
          for (let index = 1; index <= 12; index++) {
            const id = `d${index}`;
            yield* service.acceptFired(askedBy(id, "alice", 100 + index));
            yield* until(world, `dispatch:${id}:alice:${id}`);
            yield* finishRun(world, id, `Answer ${index}`);
            yield* until(world, `relay:reply:${id}:Answer ${index}:[]`);
            yield* service.idle;
          }
          assert.deepStrictEqual([...world.archived].toSorted(), [
            topicThreadIdFor("d1"),
            topicThreadIdFor("d2"),
          ]);
          assert.strictEqual(world.failArchive.size, 0);
        }),
      );
    }),
);

it.effect("a reply waits for the reply it follows up on, along a chain of replies", () =>
  Effect.gen(function* () {
    // 10 ← 11 ← 12: Bob replies to Alice, Carol replies to Bob.
    const keys = [
      serialKeysOf(askedBy("d1", "alice", 10)),
      serialKeysOf(askedBy("d2", "bob", 11, { replyToSeq: 10 })),
      serialKeysOf(askedBy("d3", "carol", 12, { replyToSeq: 11 })),
    ];
    const shares = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
      left.some((key) => right.includes(key));
    assert.isTrue(shares(keys[0]!, keys[1]!));
    assert.isTrue(shares(keys[1]!, keys[2]!));
    assert.isFalse(shares(keys[0]!, keys[2]!));
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({
            deliveries: [
              askedBy("d2", "bob", 11, { replyToSeq: 10 }),
              askedBy("d3", "carol", 12, { replyToSeq: 11 }),
            ],
          }),
        );
        yield* service.sync;
        yield* until(world, "dispatch:d2:bob:d2");
        assert.strictEqual(yield* stateOf("d3"), "queued");
        yield* finishRun(world, "d2", "Two");
        assert.deepStrictEqual(yield* until(world, "dispatch:d3:carol:d3"), [
          "relay:reply:d2:Two:[]",
          "relay:running:d3",
          "dispatch:d3:carol:d3",
        ]);
        yield* finishRun(world, "d3", "Three");
        yield* until(world, "relay:reply:d3:Three:[]");
      }),
    );
  }),
);

it.effect("raising the limit starts requests already waiting at the next sync", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({
            bots: [withLimit(1)],
            deliveries: [
              askedBy("d1", "alice", 10),
              askedBy("d2", "bob", 11),
              askedBy("d3", "carol", 12),
            ],
          }),
        );
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        assert.strictEqual(yield* stateOf("d2"), "queued");
        // The owner raises it to 3 while d1 still runs: the relay's nudge brings the new policy.
        world.syncs.push(syncResponse({ bots: [withLimit(3)] }));
        yield* service.sync;
        yield* untilAll(world, ["dispatch:d2:bob:d2", "dispatch:d3:carol:d3"]);
        assert.strictEqual(yield* stateOf("d1"), "running");
        for (const id of ["d1", "d2", "d3"]) yield* finishRun(world, id, `Answer ${id}`);
        yield* untilAll(world, [
          "relay:reply:d1:Answer d1:[]",
          "relay:reply:d2:Answer d2:[]",
          "relay:reply:d3:Answer d3:[]",
        ]);
      }),
    );
  }),
);

it.effect("a request's tabs, terminals and devices go when it ends; the others' stay", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const say = (entry: string) => Queue.offerUnsafe(world.log, entry);
    const cleanup = Layer.succeed(ResourceCleanupService.ResourceCleanupService, {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: (id) => Effect.sync(() => say(`cleanup:terminals:${id}`)),
      cleanupPreviews: (id) => Effect.sync(() => say(`cleanup:previews:${id}`)),
      cleanupDevices: (id) => Effect.sync(() => say(`cleanup:devices:${id}`)),
      cleanupAttachments: () => Effect.void,
    });
    const previews = Layer.mock(PreviewManager.PreviewManager)({
      close: (input) => Effect.sync(() => say(`preview:close:${input.threadId}:${input.tabId}`)),
    });
    yield* withService(
      world,
      (service) =>
        Effect.gen(function* () {
          world.syncs.push(
            syncResponse({
              deliveries: [
                askedBy("d1", "alice", 10),
                askedBy("d2", "bob", 11),
                askedBy("d3", "carol", 12),
              ],
            }),
          );
          yield* service.sync;
          yield* untilAll(world, [
            "dispatch:d1:alice:d1",
            "dispatch:d2:bob:d2",
            "dispatch:d3:carol:d3",
          ]);
          // d1 opened a tab in the bound thread, the owner's: only that tab goes.
          rememberDeliveryTab("d1", "tab-d1", threadId);
          rememberDeliveryTab("d2", "tab-d2", topicThreadIdFor("d2"));
          rememberDeliveryTab("d3", "tab-d3", topicThreadIdFor("d3"));
          const childOfD2 = ThreadId.make("thread-child-d2");
          world.subagents.push({
            id: "task-d2",
            childThreadId: childOfD2,
            result: "done",
            runId: "run-d2",
          });
          world.threadOrigins.set(childOfD2, "d2");
          world.childRuns.set(childOfD2, [
            { id: "run-child-d2", status: "completed", originBotDeliveryId: "d2" } as never,
          ]);
          yield* finishRun(world, "d2", "Two");
          const afterTwo = yield* untilAll(world, [
            "relay:reply:d2:Two:[]",
            `cleanup:devices:${topicThreadIdFor("d2")}`,
            `cleanup:devices:${childOfD2}`,
          ]);
          yield* finishRun(world, "d1", "One");
          const rest = yield* untilAll(world, [
            "relay:reply:d1:One:[]",
            `preview:close:${threadId}:tab-d1`,
          ]);
          const seen = [...afterTwo, ...rest];
          for (const thread of [topicThreadIdFor("d2"), childOfD2]) {
            assert.include(seen, `cleanup:previews:${thread}`);
            assert.include(seen, `cleanup:terminals:${thread}`);
            assert.include(seen, `cleanup:devices:${thread}`);
          }
          // The bound thread's own tabs, terminals and devices, and d3's, are untouched.
          assert.isFalse(
            seen.some((entry) => entry.startsWith(`cleanup:`) && entry.endsWith(threadId)),
          );
          assert.isFalse(seen.some((entry) => entry.includes("d3")));
          assert.deepStrictEqual([...deliveryTabIds("d3")], ["tab-d3"]);
          assert.strictEqual(deliveryTabIds("d1").size, 0);
          assert.strictEqual(deliveryTabIds("d2").size, 0);
          yield* finishRun(world, "d3", "Three");
          yield* until(world, `cleanup:previews:${topicThreadIdFor("d3")}`);
        }),
      Layer.merge(cleanup, previews),
    );
  }),
);

/** Cleanup and preview closes, logged; and a projection runs table the stop finds threads in. */
const lifecycleLayers = (world: World, sql: SqlClient.SqlClient) => {
  const say = (entry: string) => Queue.offerUnsafe(world.log, entry);
  return Layer.mergeAll(
    Layer.succeed(ResourceCleanupService.ResourceCleanupService, {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: (id) => Effect.sync(() => say(`cleanup:terminals:${id}`)),
      cleanupPreviews: (id) => Effect.sync(() => say(`cleanup:previews:${id}`)),
      cleanupDevices: (id) => Effect.sync(() => say(`cleanup:devices:${id}`)),
      cleanupAttachments: () => Effect.void,
    }),
    Layer.mock(PreviewManager.PreviewManager)({
      close: (input) => Effect.sync(() => say(`preview:close:${input.threadId}:${input.tabId}`)),
    }),
    Layer.succeed(SqlClient.SqlClient, sql),
  ) as unknown as ExtraLayer;
};

const insertRun = (sql: SqlClient.SqlClient, threadId: string, runId: string, deliveryId: string) =>
  sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES (${runId}, ${threadId}, 1, 'codex', 'running', ${now},
      ${JSON.stringify({ originBotDeliveryId: deliveryId })})
  `.pipe(Effect.orDie);

it.effect(
  "a stopped request leaves the threads it only reached to their owners: only its runs stop",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const sql = yield* SqlClient.SqlClient;
      const sideChat = topicThreadIdFor("d1");
      const linked = ThreadId.make("thread-linked");
      const sentTo = ThreadId.make("thread-owner-empty");
      const child = ThreadId.make("thread-child-d1");
      yield* withService(
        world,
        (service) =>
          Effect.gen(function* () {
            world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
            yield* service.sync;
            yield* until(world, "dispatch:d1:alice:d1");
            // A thread it linked to, which the owner also runs in; an owner thread with no run
            // of its own that it sent the first message to; and a task it delegated.
            world.subagents.push(
              {
                id: "task-link",
                childThreadId: linked,
                result: null,
                runId: "run-d1",
                link: { linkId: "link-1" },
              },
              { id: "task-d1", childThreadId: child, result: null, runId: "run-d1" },
            );
            world.childRuns.set(linked, [
              { id: "run-linked-owner", status: "running" } as never,
              { id: "run-linked-d1", status: "running", originBotDeliveryId: "d1" } as never,
            ]);
            world.childRuns.set(sentTo, [
              { id: "run-sent-d1", status: "running", originBotDeliveryId: "d1" } as never,
            ]);
            world.childRuns.set(child, [
              { id: "run-child", status: "running", originBotDeliveryId: "d1" } as never,
            ]);
            yield* insertRun(sql, sentTo, "run-sent-d1", "d1");
            world.threadOrigins.set(child, "d1");
            for (const [thread, path] of [
              [sideChat, "/work/side"],
              [linked, "/work/linked"],
              [sentTo, "/work/owner"],
              [child, "/work/child"],
            ] as const) {
              world.worktrees.set(thread, path);
            }
            // Its reply may carry files only from the task it delegated.
            assert.deepStrictEqual(yield* service.deliveryWorktrees(sideChat, "d1"), [
              "/work/child",
            ]);
            rememberDeliveryTab("d1", "tab-owner", sentTo);
            world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d1"] }));
            yield* service.sync;
            const seen = yield* untilAll(world, [
              "interrupt:run-d1",
              "interrupt:run-sent-d1",
              "interrupt:run-linked-d1",
              "link_task.mark-stopped",
              `stop:${child}`,
              `preview:close:${sentTo}:tab-owner`,
              `cleanup:devices:${child}`,
            ]);
            assert.notInclude(seen, "interrupt:run-linked-owner");
            for (const reached of [linked, sentTo]) {
              assert.notInclude(seen, `stop:${reached}`);
              assert.isFalse(
                seen.some((entry) => entry.startsWith("cleanup:") && entry.endsWith(reached)),
              );
            }
          }),
        lifecycleLayers(world, sql),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a narrowed request forgets the gateway routes only of the threads it owns", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const sql = yield* SqlClient.SqlClient;
    const sideChat = topicThreadIdFor("d1");
    const linked = ThreadId.make("thread-linked");
    const sentTo = ThreadId.make("thread-owner-empty");
    const child = ThreadId.make("thread-child-d1");
    const standard = chatBotPresetGrant("standard");
    const withServers = (mcpServers: ReadonlyArray<string>): ChatBot => ({
      ...bot,
      grant: { ...standard, fwai: [...standard.fwai, "fwai.mcp.external"], mcpServers },
    });
    const cap = {
      fwai: DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai,
      mcpServers: ["github"],
    } satisfies ChatBotMachineCeiling;
    let synced = withServers(["github"]);
    const forgotten: Array<string> = [];
    const extra = Layer.mergeAll(
      lifecycleLayers(world, sql),
      Layer.succeed(ChatBotGrants.ChatBotGrants, {
        ceiling: Effect.succeed({ ceiling: cap, isDefault: false }),
        setCeiling: () => Effect.die("unused"),
        addRefusal: () => Effect.succeed(null),
        allowOnce: () => Effect.die("unused"),
        onceAllowed: () => Effect.succeed(new Set()),
        effective: () => Effect.succeed(ChatBotGrants.effectiveOf(synced, cap)),
      }),
      Layer.mock(McpGateway.McpGateway)({
        forgetThread: (forgetThreadId) => Effect.sync(() => forgotten.push(forgetThreadId)),
      }),
    ) as unknown as ExtraLayer;
    yield* withService(
      world,
      (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ bots: [synced], deliveries: [envelope("d1")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          world.subagents.push(
            {
              id: "task-link",
              childThreadId: linked,
              result: null,
              runId: "run-d1",
              link: { linkId: "link-1" },
            },
            { id: "task-d1", childThreadId: child, result: null, runId: "run-d1" },
          );
          world.childRuns.set(linked, [
            { id: "run-linked-d1", status: "running", originBotDeliveryId: "d1" } as never,
          ]);
          world.childRuns.set(sentTo, [
            { id: "run-sent-d1", status: "running", originBotDeliveryId: "d1" } as never,
          ]);
          world.childRuns.set(child, [
            { id: "run-child", status: "running", originBotDeliveryId: "d1" } as never,
          ]);
          yield* insertRun(sql, sentTo, "run-sent-d1", "d1");
          world.threadOrigins.set(child, "d1");
          synced = withServers([]);
          world.syncs.push(syncResponse({ bots: [synced] }));
          yield* service.sync;
          assert.strictEqual(world.failures.get("d1")?.reason, "unknown");
          // Its side chat and the task it delegated; not the bound thread, nor the owner's.
          assert.sameMembers(forgotten, [sideChat, child]);
        }),
      extra,
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a stopped request stops only its own link task to a thread the owner links to as well",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const sql = yield* SqlClient.SqlClient;
      const sideChat = topicThreadIdFor("d1");
      const linked = ThreadId.make("thread-linked");
      yield* withService(
        world,
        (service) =>
          Effect.gen(function* () {
            world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
            yield* service.sync;
            yield* until(world, "dispatch:d1:alice:d1");
            // A settled task to the linked thread first, as in a reused side chat; then the
            // owner's active link task to it and this request's.
            world.subagents.push(
              {
                id: "task-settled",
                childThreadId: linked,
                result: "done",
                runId: "run-d1",
                link: { linkId: "link-1" },
              },
              {
                id: "task-owner",
                childThreadId: linked,
                result: null,
                runId: "run-owner",
                link: { linkId: "link-1" },
              },
              {
                id: "task-d1",
                childThreadId: linked,
                result: null,
                runId: "run-d1",
                link: { linkId: "link-1" },
              },
            );
            world.childRuns.set(sideChat, [{ id: "run-owner", status: "completed" } as never]);
            world.childRuns.set(linked, [
              { id: "run-linked-d1", status: "running", originBotDeliveryId: "d1" } as never,
            ]);
            world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d1"] }));
            yield* service.sync;
            yield* untilAll(world, ["interrupt:run-d1", "interrupt:run-linked-d1"]);
            const markedStopped = world.commands.flatMap((command) =>
              command.type === "link_task.mark-stopped" ? [command.taskId] : [],
            );
            assert.deepStrictEqual(markedStopped, ["task-d1"]);
          }),
        lifecycleLayers(world, sql),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "pull request watches its work started end with the request, never the bot's thread's",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const sql = yield* SqlClient.SqlClient;
      const sideChat = topicThreadIdFor("d1");
      const child = ThreadId.make("thread-child-d1");
      const watched = (number: number) => ({
        host: "github.com",
        repository: "acme/app",
        number,
        url: `https://github.com/acme/app/pull/${number}`,
        source: "agent",
        watch: { startedAt: now },
      });
      world.pullRequests.set(sideChat, [watched(1)]);
      world.pullRequests.set(child, [watched(2), { ...watched(3), watch: undefined }]);
      world.pullRequests.set(threadId, [watched(4)]);
      yield* withService(
        world,
        (service) =>
          Effect.gen(function* () {
            world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
            yield* service.sync;
            yield* until(world, "dispatch:d1:alice:d1");
            world.subagents.push({
              id: "task-d1",
              childThreadId: child,
              result: "done",
              runId: "run-d1",
            });
            world.childRuns.set(child, [
              { id: "run-child", status: "completed", originBotDeliveryId: "d1" } as never,
            ]);
            world.threadOrigins.set(child, "d1");
            yield* finishRun(world, "d1", "One");
            yield* untilAll(world, ["relay:reply:d1:One:[]", `cleanup:devices:${child}`]);
            const unwatched = world.commands
              .filter((command) => command.type === "thread.pull-request.watch")
              .map((command) => [String(command.threadId), (command as { number: number }).number]);
            assert.sameDeepMembers(unwatched, [
              [sideChat, 1],
              [child, 2],
            ]);
          }),
        lifecycleLayers(world, sql),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

describe("shutting down", () => {
  /** The service with `bots` bound, then its scope closed, as the server stopping closes it. */
  const runAndClose = (world: World, bots: ReadonlyArray<ChatBot>) =>
    withService(world, () =>
      Effect.gen(function* () {
        const store = yield* ChatBotStore.ChatBotStore;
        yield* store.replaceBots(bots);
      }),
    );

  it.effect("tells the relay once that this environment's AIs are offline", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      let reports = 0;
      world.reportOffline = Effect.sync(() => {
        reports++;
        return "ok" as const;
      });
      yield* runAndClose(world, [bot]);
      assert.strictEqual(reports, 1);
    }),
  );

  it.effect("says nothing when no AI is bound here", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      let reports = 0;
      world.reportOffline = Effect.sync(() => {
        reports++;
        return "ok" as const;
      });
      yield* runAndClose(world, [{ ...bot, status: "removed" }]);
      assert.strictEqual(reports, 0);
    }),
  );

  it.effect("finishes when the report fails", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.reportOffline = Effect.die(new Error("relay without the endpoint"));
      yield* runAndClose(world, [bot]);
    }),
  );

  it.effect("waits for a hanging report only briefly", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.reportOffline = Effect.never;
      const closing = yield* runAndClose(world, [bot]).pipe(Effect.forkChild);
      yield* TestClock.adjust(ChatBotService.OFFLINE_REPORT_TIMEOUT);
      yield* Fiber.join(closing);
    }),
  );
});

// Topics (dobig/fwai_code#599): a request joins the topic its reply relation, its scheduled task
// or triage points to, and runs as a new turn of that topic's one side chat.

/** Triage as the real layer answers: the first open topic for a follow-up, else a new one. */
const followUpTriage = (asked: Array<ReadonlyArray<string>>) =>
  Layer.succeed(ChatBotTopicTriage.ChatBotTopicTriage, {
    choose: ({ envelope: request, topics }) =>
      Effect.sync(() => {
        asked.push(topics.map((topic) => topic.topicId));
        const body = request.context.find((message) => message.seq === request.triggerSeq)?.body;
        return body?.includes("more") === true ? (topics[0] ?? null) : null;
      }),
  });

const runOf = (world: World, deliveryId: string) =>
  world.runs.find((run) => run.id === RunId.make(`run-${deliveryId}`))!;

it.effect(
  "a reply to the AI's answer, or to the message that woke it, is a new turn of its topic",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          yield* service.sync;
          // The relay posts d1's answer as message 11.
          world.replySeqs.push(11);
          yield* service.acceptFired(askedBy("d1", "alice", 10));
          yield* until(world, "dispatch:d1:alice:d1");
          yield* finishRun(world, "d1", "Done.");
          yield* until(world, "relay:reply:d1:Done.:[]");
          yield* service.idle;
          yield* service.acceptFired(askedBy("d2", "bob", 12, { replyToSeq: 11 }));
          yield* until(world, "dispatch:d2:bob:d2");
          yield* finishRun(world, "d2", "Also done.");
          yield* until(world, "relay:reply:d2:Also done.:[]");
          yield* service.idle;
          yield* service.acceptFired(askedBy("d3", "carol", 13, { replyToSeq: 10 }));
          yield* until(world, "dispatch:d3:carol:d3");
          for (const id of ["d1", "d2", "d3"]) {
            assert.strictEqual(runOf(world, id).threadId, topicThreadIdFor("d1"), id);
          }
          // One side chat, opened by the topic's first request.
          assert.deepStrictEqual(
            world.forks.map((fork) => [fork.threadId, fork.title]),
            [[topicThreadIdFor("d1"), "alice: @Helper do d1"]],
          );
          // What it replies to is an earlier turn here, so it is not sent to the history tool.
          assert.include(
            world.prompts.get("d2") ?? "",
            "[#12] replies to [#11], which is part of the request and belongs to this topic",
          );
        }),
      );
    }),
);

/** A request replying to `replyToSeq`, after `earlier` group messages from carol. */
const followUp = (
  deliveryId: string,
  seq: number,
  replyToSeq: number,
  earlier: ReadonlyArray<number>,
  extra: Partial<ChatBotEnvelope> = {},
): ChatBotEnvelope => {
  const request = askedBy(deliveryId, "bob", seq, { replyToSeq });
  return {
    ...request,
    context: [
      ...earlier.map((earlierSeq) => ({
        seq: earlierSeq,
        authorKind: "user" as const,
        authorId: "carol",
        authorName: "carol",
        body: `note ${earlierSeq}`,
        replyToSeq: null,
        createdAt: now,
      })),
      ...request.context,
    ],
    ...extra,
  };
};

const BRIEFING = 'You are the AI "Helper" in the group "Team"';

it.effect(
  "a topic's later turns carry only the group messages its side chat was not sent, not the briefing",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          yield* service.sync;
          world.replySeqs.push(11, 13, 15, 17, 19);
          const turn = (envelope: ChatBotEnvelope, answer: string) =>
            Effect.gen(function* () {
              const id = envelope.deliveryId;
              yield* service.acceptFired(envelope);
              yield* until(world, `dispatch:${id}:bob:${id}`);
              yield* finishRun(world, id, answer);
              yield* until(world, `relay:reply:${id}:${answer}:[]`);
              yield* service.idle;
              return world.prompts.get(id) ?? "";
            });
          yield* service.acceptFired({
            ...askedBy("d1", "alice", 10),
            bot: { ...envelope("d1").bot, instructions: "Answer about the router only." },
          });
          yield* until(world, "dispatch:d1:alice:d1");
          yield* finishRun(world, "d1", "Done.");
          yield* until(world, "relay:reply:d1:Done.:[]");
          yield* service.idle;
          const first = world.prompts.get("d1") ?? "";
          assert.include(first, BRIEFING);
          assert.include(first, "Answer about the router only.");

          const second = yield* turn(
            followUp("d2", 12, 11, [10, 11], {
              bot: { ...envelope("d2").bot, instructions: "Answer about the router only." },
            }),
            "Also done.",
          );
          assert.notInclude(second, BRIEFING);
          assert.notInclude(second, "owner-instructions");
          assert.notInclude(second, "Answer about the router only.");
          assert.include(second, 'Answer [#12] from "bob"');
          // Only what the side chat was not sent: #10 went with the first turn.
          assert.notInclude(second, "[#10]");
          assert.include(second, '[#11] "carol": note 11');
          assert.include(second, '[#12] "bob", replying to #11: @Helper do');

          // A permission change is no reason to brief again: the server checks every call.
          const third = yield* turn(
            followUp("d3", 14, 13, [13], {
              bot: {
                ...envelope("d3").bot,
                instructions: "Answer about the router only.",
                policy: { ...bot.policy, mentionPolicy: "selected" },
              },
            }),
            "Third.",
          );
          assert.notInclude(third, BRIEFING);

          // A compaction since the last turn may have summarized the briefing away.
          world.compactions.set(topicThreadIdFor("d1"), 1);
          const compacted = yield* turn(
            followUp("d4", 16, 15, [15], {
              bot: { ...envelope("d4").bot, instructions: "Answer about the router only." },
            }),
            "Fourth.",
          );
          assert.include(compacted, BRIEFING);
          assert.include(compacted, "Answer about the router only.");

          // So does the owner's new role for the bot, or another provider for the side chat.
          const changed = yield* turn(
            followUp("d5", 18, 17, [17], {
              bot: { ...envelope("d5").bot, instructions: "Answer about the API only." },
            }),
            "Fifth.",
          );
          assert.include(changed, "Answer about the API only.");
          world.models.set(topicThreadIdFor("d1"), {
            instanceId: "claudeAgent",
            model: "claude-haiku-5-5",
          } as never as ModelSelection);
          world.models.set(threadId, {
            instanceId: "claudeAgent",
            model: "claude-haiku-5-5",
          } as never as ModelSelection);
          const switched = yield* turn(
            followUp("d6", 20, 19, [19], {
              bot: { ...envelope("d6").bot, instructions: "Answer about the API only." },
            }),
            "Sixth.",
          );
          assert.include(switched, BRIEFING);
        }),
      );
    }),
);

it.effect("a turn whose dispatch failed leaves its messages for the topic's next turn", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        yield* service.sync;
        world.replySeqs.push(11);
        yield* service.acceptFired(askedBy("d1", "alice", 10));
        yield* until(world, "dispatch:d1:alice:d1");
        yield* finishRun(world, "d1", "Done.");
        yield* until(world, "relay:reply:d1:Done.:[]");
        yield* service.idle;

        world.failDispatch.add("d2");
        yield* service.acceptFired(followUp("d2", 13, 11, [12]));
        yield* until(world, "relay:failed:d2");
        yield* service.idle;

        yield* service.acceptFired(followUp("d3", 14, 11, [12, 13]));
        yield* until(world, "dispatch:d3:bob:d3");
        const prompt = world.prompts.get("d3") ?? "";
        assert.notInclude(prompt, BRIEFING);
        assert.include(prompt, '[#12] "carol": note 12');
        assert.include(prompt, '[#13] "carol": note 13');
      }),
    );
  }),
);

it.effect(
  "triage puts a request with no reply relation in the topic it picks, else in a new topic",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const asked: Array<ReadonlyArray<string>> = [];
      yield* withService(
        world,
        (service) =>
          Effect.gen(function* () {
            yield* service.sync;
            yield* service.acceptFired(askedBy("d1", "alice", 10));
            yield* until(world, "dispatch:d1:alice:d1");
            // With no open topic there is nothing to ask.
            assert.deepStrictEqual(asked, []);
            yield* finishRun(world, "d1", "One");
            yield* until(world, "relay:reply:d1:One:[]");
            yield* service.idle;
            yield* service.acceptFired({
              ...askedBy("d2", "bob", 20),
              context: [{ ...askedBy("d2", "bob", 20).context[0]!, body: "@Helper tell me more" }],
            });
            yield* until(world, "dispatch:d2:bob:d2");
            yield* finishRun(world, "d2", "Two");
            yield* until(world, "relay:reply:d2:Two:[]");
            yield* service.idle;
            yield* service.acceptFired(askedBy("d3", "carol", 30));
            yield* until(world, "dispatch:d3:carol:d3");
            assert.deepStrictEqual(asked, [["d1"], ["d1"]]);
            assert.strictEqual(runOf(world, "d2").threadId, topicThreadIdFor("d1"));
            assert.strictEqual(runOf(world, "d3").threadId, topicThreadIdFor("d3"));
          }),
        followUpTriage(asked),
      );
    }),
);

it.effect(
  "one topic's requests run one at a time, the second seeing the first; other topics run beside",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(
        world,
        (service) =>
          Effect.gen(function* () {
            yield* service.sync;
            yield* service.acceptFired(askedBy("d1", "alice", 10));
            yield* until(world, "dispatch:d1:alice:d1");
            // Bob's follow-up shares only the topic with d1; Carol's is a topic of its own.
            yield* service.acceptFired({
              ...askedBy("d2", "bob", 20),
              context: [{ ...askedBy("d2", "bob", 20).context[0]!, body: "@Helper and more?" }],
            });
            yield* service.acceptFired(askedBy("d3", "carol", 30));
            const meanwhile = yield* until(world, "dispatch:d3:carol:d3");
            assert.notInclude(meanwhile, "dispatch:d2:bob:d2");
            assert.strictEqual(yield* stateOf("d2"), "queued");
            yield* finishRun(world, "d1", "One");
            const after = yield* until(world, "dispatch:d2:bob:d2");
            assert.include(after, "relay:reply:d1:One:[]");
            // d2 is the next turn of the side chat that holds d1's.
            const turns = world.runs.filter((run) => run.threadId === topicThreadIdFor("d1"));
            assert.deepStrictEqual(
              turns.map((run) => run.id),
              [RunId.make("run-d1"), RunId.make("run-d2")],
            );
            assert.strictEqual(runOf(world, "d3").threadId, topicThreadIdFor("d3"));
          }),
        followUpTriage([]),
      );
    }),
);

it.effect("every fire of a scheduled task continues its one topic", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    const hook = Layer.mock(ChatBotScheduleHook.ChatBotScheduleHook)({
      runner: Effect.succeed({
        fire: () => Effect.void,
        synced: () => Effect.void,
        mirrorSeq: Effect.succeed(0),
        taskPrompt: () => Effect.succeed("Post the open pull requests."),
        deliveryStarted: () => Effect.void,
      }),
    });
    const fired = (deliveryId: string, seq: number): ChatBotEnvelope => ({
      ...askedBy(deliveryId, "alice", seq),
      trigger: { kind: "schedule", scheduleId: "task-digest", scheduleName: "PR digest" },
    });
    yield* withService(
      world,
      (service) =>
        Effect.gen(function* () {
          yield* service.sync;
          for (const [id, seq] of [
            ["s1", 10],
            ["s2", 20],
            ["s3", 30],
          ] as const) {
            yield* service.acceptFired(fired(id, seq));
            yield* until(world, `dispatch:${id}:alice:${id}`);
            yield* finishRun(world, id, `Digest ${id}`);
            yield* until(world, `relay:reply:${id}:Digest ${id}:[]`);
            yield* service.idle;
            assert.strictEqual(runOf(world, id).threadId, topicThreadIdFor("s1"), id);
          }
          assert.deepStrictEqual(
            world.forks.map((fork) => [fork.threadId, fork.title]),
            [[topicThreadIdFor("s1"), "PR digest"]],
          );
        }),
      hook,
    );
  }),
);

it.effect("topics past the latest active ten are archived; a reply to one opens it again", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        yield* service.sync;
        for (let index = 1; index <= 12; index++) {
          const id = `d${index}`;
          yield* service.acceptFired(askedBy(id, "alice", 100 + index));
          yield* until(world, `dispatch:${id}:alice:${id}`);
          yield* finishRun(world, id, `Answer ${index}`);
          yield* until(world, `relay:reply:${id}:Answer ${index}:[]`);
          yield* service.idle;
        }
        assert.deepStrictEqual([...world.archived].toSorted(), [
          topicThreadIdFor("d1"),
          topicThreadIdFor("d2"),
        ]);
        // Bob replies to the message that started the oldest topic: it is the latest again.
        yield* service.acceptFired(askedBy("d13", "bob", 200, { replyToSeq: 101 }));
        const reopened = yield* until(world, "dispatch:d13:bob:d13");
        assert.include(reopened, `unarchive:${topicThreadIdFor("d1")}`);
        assert.strictEqual(runOf(world, "d13").threadId, topicThreadIdFor("d1"));
        yield* finishRun(world, "d13", "Back on it");
        yield* until(world, "relay:reply:d13:Back on it:[]");
        yield* service.idle;
        assert.deepStrictEqual([...world.archived].toSorted(), [
          topicThreadIdFor("d2"),
          topicThreadIdFor("d3"),
        ]);
      }),
    );
  }),
);

it.effect(
  "a topic with no side chat and nothing to run takes no kept place and is not offered to triage",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const asked: Array<ReadonlyArray<string>> = [];
      const ask = (id: string, user: string, seq: number, body = `@Helper do ${id}`) =>
        Effect.gen(function* () {
          const request = askedBy(id, user, seq);
          yield* service().acceptFired({
            ...request,
            context: [{ ...request.context[0]!, body }],
          });
          yield* until(world, `dispatch:${id}:${user}:${id}`);
          yield* finishRun(world, id, `Answer ${id}`);
          yield* until(world, `relay:reply:${id}:Answer ${id}:[]`);
          yield* service().idle;
        });
      let current: ChatBotService.ChatBotService["Service"] | undefined;
      const service = () => current!;
      yield* withService(
        world,
        (bound) =>
          Effect.gen(function* () {
            current = bound;
            yield* bound.sync;
            for (let index = 2; index <= 11; index++) yield* ask(`d${index}`, "alice", 100 + index);
            // A request whose side chat cannot open fails, and its topic never opened.
            world.failForks.add(topicThreadIdFor("f"));
            const failing = askedBy("f", "bob", 200);
            yield* bound.acceptFired({
              ...failing,
              context: [{ ...failing.context[0]!, body: "@Helper do f" }],
            });
            yield* until(world, "relay:failed:f");
            yield* bound.idle;
            // Triage is offered the ten opened topics, not the one that never opened.
            yield* ask("d12", "carol", 300);
            assert.notInclude(asked.at(-1) ?? [], "f");
            assert.strictEqual(asked.at(-1)?.length, 10);
            // Eleven opened topics: only the oldest is archived; "f" kept no place.
            assert.deepStrictEqual([...world.archived], [topicThreadIdFor("d2")]);
          }),
        followUpTriage(asked),
      );
    }),
);

it.effect(
  "each group of a thread keeps its own topics: another's many neither crowd nor archive them",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const asked: Array<ReadonlyArray<string>> = [];
      const second: ChatBot = { ...bot, id: "bot-b", conversationId: "group-2" };
      for (let index = 0; index < 40; index++) {
        world.syncs.push(syncResponse({ bots: [bot, second] }));
      }
      const inSecond = (request: ChatBotEnvelope): ChatBotEnvelope => ({
        ...request,
        bot: { ...request.bot, id: second.id },
        conversation: { id: "group-2", title: "Other team" },
      });
      yield* withService(
        world,
        (service) =>
          Effect.gen(function* () {
            yield* service.sync;
            const ask = (request: ChatBotEnvelope, user: string) =>
              Effect.gen(function* () {
                yield* service.acceptFired(request);
                yield* until(world, `dispatch:${request.deliveryId}:${user}:${request.deliveryId}`);
                yield* finishRun(world, request.deliveryId, `Answer ${request.deliveryId}`);
                yield* until(
                  world,
                  `relay:reply:${request.deliveryId}:Answer ${request.deliveryId}:[]`,
                );
                yield* service.idle;
              });
            yield* ask(inSecond(askedBy("b1", "bob", 50)), "bob");
            for (let index = 1; index <= 11; index++) {
              yield* ask(askedBy(`d${index}`, "alice", 100 + index), "alice");
            }
            // Group 1 keeps its latest ten; group 2's one topic is not among those it counts.
            assert.deepStrictEqual([...world.archived], [topicThreadIdFor("d1")]);
            const more = askedBy("b2", "bob", 300);
            yield* ask(
              inSecond({
                ...more,
                context: [{ ...more.context[0]!, body: "@Helper more on that" }],
              }),
              "bob",
            );
            assert.deepStrictEqual(asked.at(-1), ["b1"]);
            assert.strictEqual(runOf(world, "b2").threadId, topicThreadIdFor("b1"));
          }),
        followUpTriage(asked),
      );
    }),
);

// Confirm cards (the permissions design §7c, §11 item 1): a card of a delivery's run makes it
// wait for its owner, without its slot but with its serial keys.

const cardsLayer = FwaiConfirmCards.layer;

const withCards = <A, E>(
  world: World,
  body: (
    service: ChatBotService.ChatBotService["Service"],
    cards: FwaiConfirmCards.FwaiConfirmCards["Service"],
  ) => Effect.Effect<A, E, ChatBotStore.ChatBotStore>,
) =>
  Effect.gen(function* () {
    const service = yield* ChatBotService.ChatBotService;
    const cards = yield* FwaiConfirmCards.FwaiConfirmCards;
    yield* cards.waits.pipe(Stream.runForEach(service.onConfirmCard), Effect.forkScoped);
    yield* Effect.yieldNow;
    return yield* body(service, cards);
  }).pipe(
    Effect.scoped,
    Effect.provide(layerFor(world, cardsLayer).pipe(Layer.provideMerge(cardsLayer))),
  );

/** The delivery's run calling a tool that needs its owner; no registry, so it waits 45 s. */
const askCard = (
  cards: FwaiConfirmCards.FwaiConfirmCards["Service"],
  deliveryId: string,
  name = "github",
) =>
  cards.confirm({
    tool: "t3_mcp_server_update",
    args: { name },
    permissions: ["fwai.settings.scripts"],
    caller: { threadId: topicThreadIdFor(deliveryId), deliveryId, accountId: "alice" },
  });

const cardOf = (cards: FwaiConfirmCards.FwaiConfirmCards["Service"], deliveryId: string) =>
  Effect.map(cards.pending, (open) => open.find((card) => card.deliveryId === deliveryId)!);

it.effect(
  "a card frees its delivery's slot but keeps its keys, and it resumes over the limit",
  () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withCards(world, (service, cards) =>
        Effect.gen(function* () {
          world.syncs.push(
            syncResponse({
              bots: [withLimit(1)],
              deliveries: [
                askedBy("d1", "alice", 10),
                askedBy("d2", "bob", 11),
                askedBy("d3", "alice", 12),
              ],
            }),
          );
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          const asking = yield* askCard(cards, "d1").pipe(Effect.forkChild);
          // Waiting for alice's owner, d1 gives bob's request its place; alice's next stays.
          const seen = yield* until(world, "dispatch:d2:bob:d2");
          assert.include(seen, "relay:waiting_for_owner:d1");
          assert.strictEqual(yield* stateOf("d1"), "waiting");
          assert.strictEqual(yield* stateOf("d3"), "queued");
          yield* cards.answer(
            {},
            { cardId: (yield* cardOf(cards, "d1")).cardId, decision: "approve" },
          );
          assert.strictEqual(yield* Fiber.join(asking), "approved");
          // Back over the limit for a while: two run, the queue does not start a third.
          yield* until(world, "relay:running:d1");
          yield* finishRun(world, "d2", "Two");
          yield* until(world, "relay:reply:d2:Two:[]");
          assert.strictEqual(yield* stateOf("d3"), "queued");
          yield* finishRun(world, "d1", "One");
          const after = yield* until(world, "dispatch:d3:alice:d3");
          assert.include(after, "relay:reply:d1:One:[]");
        }),
      );
    }),
);

it.effect("many cards waiting at once start the whole queue, then finish in any order", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withCards(world, (service, cards) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({
            bots: [withLimit(1)],
            deliveries: [
              askedBy("d1", "alice", 10),
              askedBy("d2", "bob", 11),
              askedBy("d3", "carol", 12),
            ],
          }),
        );
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const first = yield* askCard(cards, "d1").pipe(Effect.forkChild);
        yield* until(world, "dispatch:d2:bob:d2");
        const second = yield* askCard(cards, "d2").pipe(Effect.forkChild);
        yield* until(world, "dispatch:d3:carol:d3");
        // Both answered together: both run again beside d3, three at a limit of one.
        for (const card of yield* cards.pending) {
          yield* cards.answer({}, { cardId: card.cardId, decision: "approve" });
        }
        assert.deepStrictEqual(
          [yield* Fiber.join(first), yield* Fiber.join(second)],
          ["approved", "approved"],
        );
        yield* untilAll(world, ["relay:running:d1", "relay:running:d2"]);
        for (const id of ["d1", "d2", "d3"]) assert.strictEqual(yield* stateOf(id), "running");
      }),
    );
  }),
);

it.effect("a delivery that ends or is cancelled takes the cards it left with it", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withCards(world, (service, cards) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({ deliveries: [askedBy("d1", "alice", 10), askedBy("d2", "bob", 11)] }),
        );
        yield* service.sync;
        yield* untilAll(world, ["dispatch:d1:alice:d1", "dispatch:d2:bob:d2"]);
        // An ACP call told to retry: its card stays while the delivery waits on.
        const asking = yield* askCard(cards, "d1").pipe(Effect.forkChild);
        yield* until(world, "relay:waiting_for_owner:d1");
        yield* TestClock.adjust("45 seconds");
        assert.strictEqual(yield* Fiber.join(asking), "pending_retry");
        assert.strictEqual(yield* stateOf("d1"), "waiting");
        assert.lengthOf(yield* cards.pending, 1);
        world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d1"] }));
        yield* service.receive({
          type: "sync",
          id: "nudge",
          targetEnvironmentId: "environment-1" as never,
          receivedAt: now,
        });
        yield* until(world, "interrupt:run-d1");
        assert.deepStrictEqual(yield* cards.pending, []);
        // The other one's run ends with its card still open: the card goes too.
        const other = yield* askCard(cards, "d2").pipe(Effect.forkChild);
        yield* until(world, "relay:waiting_for_owner:d2");
        yield* TestClock.adjust("45 seconds");
        assert.strictEqual(yield* Fiber.join(other), "pending_retry");
        yield* finishRun(world, "d2", "Two");
        yield* until(world, "relay:reply:d2:Two:[]");
        yield* service.idle;
        assert.deepStrictEqual(yield* cards.pending, []);
      }),
    );
  }),
);

it.effect("an hour without an answer: card expiry and the delivery's timer agree", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withCards(world, (service, cards) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1"), envelope("d2")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const asking = yield* askCard(cards, "d1").pipe(Effect.forkChild);
        yield* until(world, "relay:waiting_for_owner:d1");
        yield* TestClock.adjust("45 seconds");
        assert.strictEqual(yield* Fiber.join(asking), "pending_retry");
        // Nobody answers: whichever of the card's hour and the delivery's fires first, the card
        // closes as denied and the delivery runs on, its one hour used.
        yield* TestClock.adjust("60 minutes");
        yield* until(world, "relay:running:d1");
        assert.deepStrictEqual(yield* cards.pending, []);
        // The owner let one hour pass: the next card fails the delivery, no second hour.
        yield* askCard(cards, "d1", "linear").pipe(Effect.forkChild);
        const seen = yield* until(world, "dispatch:d2:alice:d2");
        assert.includeMembers(seen, ["interrupt:run-d1", "relay:failed:d1"]);
        assert.deepStrictEqual(world.failures.get("d1"), { reason: "timeout" });
        assert.deepStrictEqual(yield* cards.pending, []);
      }),
    );
  }),
);

it.effect("a delivery stopped while its cards go stays stopped, never running again", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withCards(world, (service, cards) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [askedBy("d1", "alice", 10)] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const asking = yield* askCard(cards, "d1").pipe(Effect.forkChild);
        yield* until(world, "relay:waiting_for_owner:d1");
        yield* TestClock.adjust("45 seconds");
        assert.strictEqual(yield* Fiber.join(asking), "pending_retry");
        world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d1"] }));
        yield* service.receive({
          type: "sync",
          id: "nudge",
          targetEnvironmentId: "environment-1" as never,
          receivedAt: now,
        });
        yield* until(world, "interrupt:run-d1");
        yield* service.idle;
        assert.notInclude(yield* Queue.clear(world.log), "relay:running:d1");
        assert.strictEqual(yield* stateOf("d1"), "cancelled");
        assert.deepStrictEqual(yield* cards.pending, []);
      }),
    );
  }),
);

it.effect("a second hour that fails the delivery does not report it running", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withCards(world, (service, cards) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [askedBy("d1", "alice", 10)] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const first = yield* askCard(cards, "d1").pipe(Effect.forkChild);
        yield* until(world, "relay:waiting_for_owner:d1");
        yield* service.onEvent(requestEvent("pending"));
        yield* TestClock.adjust("45 seconds");
        assert.strictEqual(yield* Fiber.join(first), "pending_retry");
        // The first hour declines the approval and closes the card; the approval stays open.
        yield* TestClock.adjust("60 minutes");
        yield* until(world, "runtime-request.respond");
        // A card opened then lapses: the second hour fails the delivery.
        const second = yield* askCard(cards, "d1", "linear").pipe(Effect.forkChild);
        yield* TestClock.adjust("45 seconds");
        yield* Fiber.join(second).pipe(Effect.ignore);
        yield* TestClock.adjust("60 minutes");
        const seen = yield* until(world, "relay:failed:d1");
        // The declined approval closing late does not bring it back.
        yield* service.onEvent(requestEvent("resolved"));
        yield* service.idle;
        const after = [...seen, ...(yield* Queue.clear(world.log))];
        assert.notInclude(after, "relay:running:d1");
        assert.include(["failing", "failed", undefined], yield* stateOf("d1"));
        assert.deepStrictEqual(yield* cards.pending, []);
      }),
    );
  }),
);

// fwai: a bot asking its owner (the permissions design §7).

/** A 开发 bot stored before 开发 held pull requests: asking it for `fwai.pulls.merge` means something. */
const developerBot: ChatBot = {
  ...bot,
  grant: { ...chatBotPresetGrant("standard"), preset: "developer" },
};

it.effect("asks the owner only from the request's own run of a 开发 bot, and returns at once", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ bots: [developerBot], deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const ask = { permissions: [{ permission: "fwai.pulls.merge" as const }], reason: "merge" };
        const child = yield* service
          .requestPermissions({ botDeliveryId: undefined, subagent: true, ...ask })
          .pipe(Effect.flip);
        assert.strictEqual(child.code, "not_group_chat_run");
        const asked = yield* service.requestPermissions({
          botDeliveryId: "d1",
          subagent: false,
          ...ask,
        });
        assert.strictEqual(asked.outcome, "submitted");
        assert.include(asked.message, "end this request");
        assert.deepStrictEqual(world.asks, [
          { deliveryId: "d1", permissions: ["fwai.pulls.merge"] },
        ]);
        world.askAnswer = { outcome: "refused", refusal: "already_requested" };
        const again = yield* service.requestPermissions({
          botDeliveryId: "d1",
          subagent: false,
          ...ask,
        });
        assert.strictEqual(again.outcome, "refused");
        assert.include(again.message, "Do not ask again");
        yield* finishRun(world, "d1", "I asked my owner.");
        yield* until(world, "relay:reply:d1:I asked my owner.:[]");
      }),
    );
  }),
);

it.effect("drops names that are not permissions and asks for the rest, or asks nothing", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ bots: [developerBot], deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const none = yield* service.requestPermissions({
          botDeliveryId: "d1",
          subagent: false,
          permissions: [{ permission: "fwai.environment.write" }],
          reason: "theme",
        });
        assert.strictEqual(none.outcome, "not_sent");
        assert.include(none.message, "Nothing was sent to your owner");
        assert.include(none.message, "fwai_tool_permissions");
        assert.deepStrictEqual(world.asks, []);
        const some = yield* service.requestPermissions({
          botDeliveryId: "d1",
          subagent: false,
          permissions: [
            { permission: "fwai.environment.write" },
            { permission: "fwai.environment.configure" },
          ],
          reason: "theme",
        });
        assert.strictEqual(some.outcome, "submitted");
        assert.include(some.message, "fwai.environment.write");
        assert.deepStrictEqual(world.asks, [
          { deliveryId: "d1", permissions: ["fwai.environment.configure"] },
        ]);
      }),
    );
  }),
);

it.effect("never sends what no bot can be granted, and says so", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ bots: [developerBot], deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const ask = (permissions: ReadonlyArray<string>) =>
          service.requestPermissions({
            botDeliveryId: "d1",
            subagent: false,
            permissions: permissions.map((permission) => ({ permission })),
            reason: "work",
          });
        const never = yield* ask(["fwai.workflows.run"]);
        assert.strictEqual(never.outcome, "refused");
        assert.include(never.message, "fwai.workflows.run");
        const neither = yield* ask(["fwai.nope", "fwai.nope", "fwai.workflows.run"]);
        assert.strictEqual(neither.outcome, "not_sent");
        assert.include(neither.message, "fwai.nope is not a permission");
        assert.include(neither.message, "no bot can be granted fwai.workflows.run");
        assert.deepStrictEqual(world.asks, []);
        const some = yield* ask(["fwai.workflows.run", "fwai.environment.configure"]);
        assert.strictEqual(some.outcome, "submitted");
        assert.include(some.message, "no bot can be granted them: fwai.workflows.run");
        assert.deepStrictEqual(world.asks, [
          { deliveryId: "d1", permissions: ["fwai.environment.configure"] },
        ]);
      }),
    );
  }),
);

it.effect("tells a relay without the route from one that cannot be reached", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ bots: [developerBot], deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const ask = service
          .requestPermissions({
            botDeliveryId: "d1",
            subagent: false,
            permissions: [{ permission: "fwai.pulls.merge" }],
            reason: "merge",
          })
          .pipe(Effect.flip);
        world.askFailure = { type: "unreachable" };
        const down = yield* ask;
        assert.strictEqual(down.code, "relay_unavailable");
        assert.include(down.message, "cannot be reached");
        world.askFailure = { type: "unreachable", unsupported: true };
        const old = yield* ask;
        assert.strictEqual(old.code, "relay_unsupported");
        assert.include(old.message, "does not support asking your owner");
      }),
    );
  }),
);

it.effect("a 普通 bot is told it cannot ask, and the relay hears nothing", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        const asked = yield* service.requestPermissions({
          botDeliveryId: "d1",
          subagent: false,
          permissions: [{ permission: "fwai.pulls.merge" }],
          reason: "",
        });
        assert.strictEqual(asked.outcome, "refused");
        assert.deepStrictEqual(world.asks, []);
        yield* finishRun(world, "d1", "Not allowed.");
        yield* until(world, "relay:reply:d1:Not allowed.:[]");
      }),
    );
  }),
);

it.effect("a continuation runs in the side chat of the request it continues", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ bots: [developerBot], deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        yield* finishRun(world, "d1", "I asked my owner.");
        yield* until(world, "relay:reply:d1:I asked my owner.:[]");
        const continued: ChatBotEnvelope = {
          ...envelope("d2"),
          triggerSeq: 10,
          context: envelope("d1").context,
          continuation: {
            requestId: "card-1",
            ofDeliveryId: "d1",
            grantedOnce: ["fwai.pulls.merge"],
            grantedAlways: [],
            afterSeq: 11,
          },
        };
        world.syncs.push(syncResponse({ bots: [developerBot], deliveries: [continued] }));
        yield* service.sync;
        yield* until(world, "dispatch:d2:alice:d2");
        // One side chat: the continuation's turn is in the first request's.
        assert.strictEqual(world.forks.length, 1);
        assert.include(world.prompts.get("d2") ?? "", "This turn continues your earlier work");
        yield* finishRun(world, "d2", "Merged.");
        yield* until(world, "relay:reply:d2:Merged.:[]");
      }),
    );
  }),
);

const continuationOf = (
  deliveryId: string,
  ofDeliveryId: string,
  outcome: "approved" | "denied",
): ChatBotEnvelope => ({
  ...envelope(deliveryId),
  chain: envelope(ofDeliveryId).chain,
  context: envelope(ofDeliveryId).context,
  continuation: {
    requestId: "card-1",
    ofDeliveryId,
    outcome,
    grantedOnce: outcome === "approved" ? ["fwai.pulls.merge"] : [],
    grantedAlways: [],
    afterSeq: 11,
  },
});

it.effect("a continuation waits for the request it continues to end", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(syncResponse({ bots: [developerBot], deliveries: [envelope("d1")] }));
        yield* service.sync;
        yield* until(world, "dispatch:d1:alice:d1");
        world.syncs.push(
          syncResponse({
            bots: [developerBot],
            deliveries: [envelope("d1"), continuationOf("d2", "d1", "approved")],
          }),
        );
        yield* service.sync;
        yield* finishRun(world, "d1", "I asked my owner.");
        const seen = yield* until(world, "dispatch:d2:alice:d2");
        const replied = seen.indexOf("relay:reply:d1:I asked my owner.:[]");
        assert.isAtLeast(replied, 0);
        assert.isBelow(replied, seen.length - 1);
        yield* finishRun(world, "d2", "Merged.");
        yield* until(world, "relay:reply:d2:Merged.:[]");
      }),
    );
  }),
);

it.effect("a continuation told of a denial says so and never asks again", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld;
    yield* withService(world, (service) =>
      Effect.gen(function* () {
        world.syncs.push(
          syncResponse({
            bots: [developerBot],
            deliveries: [continuationOf("d2", "d1", "denied")],
          }),
        );
        yield* service.sync;
        yield* until(world, "dispatch:d2:alice:d2");
        assert.include(world.prompts.get("d2") ?? "", "your owner denied");
        const asked = yield* service.requestPermissions({
          botDeliveryId: "d2",
          subagent: false,
          permissions: [{ permission: "fwai.pulls.merge" }],
          reason: "again",
        });
        assert.strictEqual(asked.outcome, "refused");
        assert.deepStrictEqual(world.asks, []);
        yield* finishRun(world, "d2", "Not allowed.");
        yield* until(world, "relay:reply:d2:Not allowed.:[]");
      }),
    );
  }),
);

describe("a request whose work goes on in the background", () => {
  const sideChat = (topicId: string) => topicThreadIdFor(topicId);
  /** Its turn leaves an awaited command running in its side chat, started by `runId`. */
  const leaveRunning = (world: World, topicId: string, runId: string, description: string) => {
    const tasks = world.backgroundTasks.get(String(sideChat(topicId))) ?? [];
    tasks.push({
      taskId: `task-${tasks.length + 1}`,
      kind: "command",
      awaited: true,
      runId,
      description,
    });
    world.backgroundTasks.set(String(sideChat(topicId)), tasks);
  };
  const changed = (world: World) => SubscriptionRef.update(world.version, (n) => n + 1);
  /** The provider's own wake in the side chat, stamped as the hook stamps it. */
  const wake = (world: World, topicId: string, runId: string) =>
    Effect.gen(function* () {
      const fields = wakeDeliveryFields(sideChat(topicId), world.runs);
      assert.isDefined(fields);
      world.runs.push({
        id: RunId.make(runId),
        threadId: sideChat(topicId),
        ordinal: world.runs.length + 1,
        status: "running",
        userMessageId: `wake:${runId}`,
        ...fields,
      } as unknown as OrchestrationV2Run);
      world.settle.set(RunId.make(runId), yield* Deferred.make<void>());
      return fields!;
    });
  const finishRunId = (world: World, runId: string, text: string) =>
    Effect.gen(function* () {
      const index = world.runs.findIndex((run) => run.id === runId);
      world.runs[index] = { ...world.runs[index]!, status: "completed" };
      world.answers.set(RunId.make(runId), text);
      yield* Deferred.succeed(world.settle.get(RunId.make(runId))!, undefined);
    });
  /** Lets the service reach its wait after `entry`, so a clock moved next is seen there. */
  const waiting = (world: World, topicId: string) =>
    Effect.gen(function* () {
      yield* until(world, `watch:${sideChat(topicId)}`);
      for (let index = 0; index < 20; index++) yield* Effect.yieldNow;
    });
  const drain = (world: World) =>
    Effect.gen(function* () {
      const log: Array<string> = [];
      while ((yield* Queue.size(world.log)) > 0) log.push(yield* Queue.take(world.log));
      return log;
    });

  it.effect(
    "its turn's answer posts as progress at once; the final answer posts when the work ends",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* withService(world, (service) =>
          Effect.gen(function* () {
            world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
            yield* service.sync;
            yield* until(world, "dispatch:d1:alice:d1");
            leaveRunning(world, "d1", "run-d1", "Grab a G4 and run the trial");
            yield* finishRun(world, "d1", "Started the trial; I will report back.");
            const before = yield* until(world, "relay:background:d1:Grab a G4 and run the trial:1");
            assert.include(before, "relay:progress:d1:r1:Started the trial; I will report back.");
            assert.isFalse(before.some((entry) => entry.startsWith("relay:reply:d1")));
            assert.strictEqual(yield* stateOf("d1"), "running");
            yield* waiting(world, "d1");
            // The work ends and wakes the agent: that turn is the request's, and its answer is final.
            world.backgroundTasks.delete(String(sideChat("d1")));
            const fields = yield* wake(world, "d1", "run-d1-wake");
            assert.strictEqual(fields.botDeliveryId, "d1");
            assert.strictEqual(fields.originBotDeliveryId, "d1");
            assert.strictEqual(fields.actingAccountId, "alice");
            yield* changed(world);
            yield* until(world, "relay:background-off:d1");
            // A wake that comes during that turn is still its own.
            assert.strictEqual(wakeDeliveryFields(sideChat("d1"), world.runs)?.botDeliveryId, "d1");
            yield* finishRunId(world, "run-d1-wake", "The trial passed on the G4.");
            yield* until(world, "relay:reply:d1:The trial passed on the G4.:[]");
            yield* service.idle;
            assert.strictEqual(yield* stateOf("d1"), "done");
            assert.isUndefined(wakeDeliveryFields(sideChat("d1"), world.runs));
          }),
        );
      }),
  );

  it.effect("work that ends with no turn after it ends the request without posting it again", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          // Its turn hands on to another AI: that goes out when the request ends.
          yield* service.mention({
            threadId,
            botDeliveryId: "d1",
            subagent: false,
            bots: ["Reviewer"],
          });
          leaveRunning(world, "d1", "run-d1", "Build the release");
          yield* finishRun(world, "d1", "Building; this takes a while.");
          yield* until(world, "relay:background:d1:Build the release:1");
          yield* waiting(world, "d1");
          world.backgroundTasks.delete(String(sideChat("d1")));
          yield* changed(world);
          const ending = yield* until(world, "relay:close:d1");
          assert.strictEqual(ending.at(-2), "relay:close-mentions:d1:[bot-2]");
          yield* service.idle;
          const log = yield* drain(world);
          assert.isFalse(log.some((entry) => entry.startsWith("relay:reply:d1")));
          assert.isFalse(log.some((entry) => entry.startsWith("relay:progress:d1")));
          assert.strictEqual(yield* stateOf("d1"), "done");
        }),
      );
    }),
  );

  it.effect(
    "after a restart its progress is not posted again, and it ends when its work does",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* withService(world, (service) =>
          Effect.gen(function* () {
            const store = yield* ChatBotStore.ChatBotStore;
            yield* store.replaceBots([bot]);
            // Before the restart: its turn ended, its progress posted, its work still running.
            yield* store.hold(envelope("d1"));
            yield* store.update("d1", {
              state: "running",
              runId: "run-d1",
              progressRounds: ["r1"],
              background: { since: "1970-01-01T00:00:00.000Z", note: "Run the trial", tasks: 1 },
              nextReportAt: "1970-01-01T00:30:00.000Z",
            });
            const thread = deliveryThreadIdFor("d1");
            world.forks.push({
              commandId: "chat-bot:fork:d1",
              threadId: thread,
              title: "d1",
              at: 0,
            });
            world.runs.push({
              id: RunId.make("run-d1"),
              threadId: thread,
              ordinal: 1,
              status: "completed",
              userMessageId: "chat-bot:d1",
              botDeliveryId: "d1",
              originBotDeliveryId: "d1",
            } as unknown as OrchestrationV2Run);
            world.answers.set(RunId.make("run-d1"), "Started the trial.");
            world.backgroundTasks.set(String(thread), [
              {
                taskId: "t1",
                kind: "command",
                awaited: true,
                runId: "run-d1",
                description: "Run the trial",
              },
            ]);
            yield* service.recover;
            yield* until(world, "relay:background:d1:Run the trial:1");
            yield* until(world, `watch:${thread}`);
            world.backgroundTasks.delete(String(thread));
            yield* changed(world);
            yield* until(world, "relay:close:d1");
            yield* service.idle;
            const log = yield* drain(world);
            assert.isFalse(log.some((entry) => entry.startsWith("relay:progress:")));
            assert.isFalse(log.some((entry) => entry.startsWith("relay:reply:")));
            assert.strictEqual(yield* stateOf("d1"), "done");
          }),
        );
      }),
  );

  it.effect(
    "a relay without progress keeps today's behaviour: the place held, one reply at the end",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.progresses.push("unsupported");
        yield* withService(world, (service) =>
          Effect.gen(function* () {
            world.syncs.push(
              syncResponse({
                deliveries: [askedBy("d1", "alice", 10), askedBy("d2", "alice", 11)],
              }),
            );
            yield* service.sync;
            yield* until(world, "dispatch:d1:alice:d1");
            leaveRunning(world, "d1", "run-d1", "Run the trial");
            yield* finishRun(world, "d1", "Started the trial.");
            yield* until(world, "relay:progress:d1:r1:Started the trial.");
            yield* waiting(world, "d1");
            world.backgroundTasks.delete(String(sideChat("d1")));
            yield* changed(world);
            const seen = yield* until(world, "dispatch:d2:alice:d2");
            assert.isFalse(seen.some((entry) => entry.startsWith("relay:background")));
            assert.deepStrictEqual(seen.slice(-3), [
              "relay:reply:d1:Started the trial.:[]",
              "relay:running:d2",
              "dispatch:d2:alice:d2",
            ]);
          }),
        );
      }),
  );

  it.effect("reports at 30 minutes, then every 2 hours, and never once it ended", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          leaveRunning(world, "d1", "run-d1", "Wait for a G4");
          yield* finishRun(world, "d1", "Waiting for a G4.");
          yield* waiting(world, "d1");
          yield* TestClock.adjust("29 minutes");
          assert.isFalse((yield* drain(world)).some((entry) => entry.startsWith("dispatch:")));
          yield* TestClock.adjust("1 minute");
          yield* until(world, "dispatch:d1:alice:d1");
          assert.strictEqual(world.prompts.get("d1"), BACKGROUND_REPORT_PROMPT);
          const report = world.commands.findLast((command) => command.type === "message.dispatch");
          assert.strictEqual(
            report?.type === "message.dispatch" && report.dispatchMode.type,
            "queue_after_active",
          );
          yield* until(world, "relay:background-off:d1");
          yield* finishRunId(world, "run-d1-2", "Still no G4 free; the queue is 3 long.");
          yield* until(world, "relay:progress:d1:r2:Still no G4 free; the queue is 3 long.");
          yield* waiting(world, "d1");
          yield* TestClock.adjust("119 minutes");
          assert.isFalse((yield* drain(world)).some((entry) => entry.startsWith("dispatch:")));
          yield* TestClock.adjust("1 minute");
          yield* until(world, "dispatch:d1:alice:d1");
          // The work ends during that report: its answer is the reply, and no report follows.
          world.backgroundTasks.delete(String(sideChat("d1")));
          yield* finishRunId(world, "run-d1-3", "Got a G4; the trial passed.");
          yield* until(world, "relay:reply:d1:Got a G4; the trial passed.:[]");
          yield* service.idle;
          yield* TestClock.adjust("5 hours");
          assert.isFalse((yield* drain(world)).some((entry) => entry.startsWith("dispatch:")));
          assert.strictEqual(yield* stateOf("d1"), "done");
        }),
      );
    }),
  );

  it.effect("a report overdue at a restart is sent once, the next two hours on", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* TestClock.adjust("10 hours");
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          const store = yield* ChatBotStore.ChatBotStore;
          yield* store.replaceBots([bot]);
          yield* store.hold(envelope("d1"));
          yield* store.update("d1", {
            state: "running",
            runId: "run-d1",
            progressRounds: ["r1"],
            background: { since: "1970-01-01T00:00:00.000Z", note: "Run the trial", tasks: 1 },
            // Due long before the restart: several missed, one sent.
            nextReportAt: "1970-01-01T00:30:00.000Z",
          });
          const thread = deliveryThreadIdFor("d1");
          world.forks.push({ commandId: "chat-bot:fork:d1", threadId: thread, title: "d1", at: 0 });
          world.runs.push({
            id: RunId.make("run-d1"),
            threadId: thread,
            ordinal: 1,
            status: "completed",
            userMessageId: "chat-bot:d1",
            botDeliveryId: "d1",
            originBotDeliveryId: "d1",
          } as unknown as OrchestrationV2Run);
          world.backgroundTasks.set(String(thread), [
            {
              taskId: "t1",
              kind: "command",
              awaited: true,
              runId: "run-d1",
              description: "Run the trial",
            },
          ]);
          yield* service.recover;
          yield* until(world, "dispatch:d1:alice:d1");
          const row = yield* store.get("d1");
          assert.strictEqual(row?.reportsSent, 1);
          assert.strictEqual(row?.nextReportAt, "1970-01-01T12:00:00.000Z");
          assert.strictEqual(world.runs.filter((run) => run.botDeliveryId === "d1").length, 2);
        }),
      );
    }),
  );

  it.effect("in the background its place goes: the same person's next request starts at once", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(
            syncResponse({
              deliveries: [
                askedBy("d1", "alice", 10),
                askedBy("d2", "alice", 11, { replyToSeq: 10 }),
              ],
            }),
          );
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          leaveRunning(world, "d1", "run-d1", "Run the trial");
          yield* finishRun(world, "d1", "Started the trial.");
          const seen = yield* until(world, "dispatch:d2:alice:d2");
          assert.include(seen, "relay:background:d1:Run the trial:1");
          // The follow-up runs in the same side chat; the work's wake is still d1's.
          const d2 = world.runs.find((run) => run.botDeliveryId === "d2")!;
          assert.strictEqual(d2.threadId, sideChat("d1"));
          assert.strictEqual(wakeDeliveryFields(sideChat("d1"), world.runs)?.botDeliveryId, "d1");
          yield* finishRun(world, "d2", "Here is the follow-up.");
          yield* until(world, "relay:reply:d2:Here is the follow-up.:[]");
          assert.strictEqual(yield* stateOf("d1"), "running");
          // Stopping d1 now stops nothing of d2's, nor the side chat d2 shares.
          world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d1"] }));
          yield* service.sync;
          yield* service.idle;
          const log = yield* drain(world);
          assert.isFalse(log.some((entry) => entry.startsWith("relay:reply:d1")));
          assert.strictEqual(yield* stateOf("d1"), "cancelled");
          assert.strictEqual(yield* stateOf("d2"), "done");
        }),
      );
    }),
  );

  it.effect("stopping the later request leaves the background work running for the first", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(
            syncResponse({
              deliveries: [
                askedBy("d1", "alice", 10),
                askedBy("d2", "alice", 11, { replyToSeq: 10 }),
              ],
            }),
          );
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          leaveRunning(world, "d1", "run-d1", "Run the trial");
          yield* finishRun(world, "d1", "Started the trial.");
          yield* until(world, "dispatch:d2:alice:d2");
          world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d2"] }));
          yield* service.sync;
          yield* until(world, "interrupt:run-d2");
          assert.strictEqual(yield* stateOf("d2"), "cancelled");
          assert.strictEqual(yield* stateOf("d1"), "running");
          world.backgroundTasks.delete(String(sideChat("d1")));
          yield* changed(world);
          yield* until(world, "relay:close:d1");
          yield* service.idle;
          const log = yield* drain(world);
          assert.isFalse(log.some((entry) => entry.startsWith("stop:")));
          assert.strictEqual(yield* stateOf("d1"), "done");
        }),
      );
    }),
  );

  it.effect("stopping it in the background stops its side chat's work", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* withService(world, (service) =>
        Effect.gen(function* () {
          world.syncs.push(syncResponse({ deliveries: [envelope("d1")] }));
          yield* service.sync;
          yield* until(world, "dispatch:d1:alice:d1");
          leaveRunning(world, "d1", "run-d1", "Run the trial");
          yield* finishRun(world, "d1", "Started the trial.");
          yield* until(world, "relay:background:d1:Run the trial:1");
          world.syncs.push(syncResponse({ cancelledDeliveryIds: ["d1"] }));
          yield* service.sync;
          yield* until(world, `stop:${sideChat("d1")}`);
          yield* service.idle;
          assert.strictEqual(yield* stateOf("d1"), "cancelled");
          assert.isUndefined(wakeDeliveryFields(sideChat("d1"), world.runs));
        }),
      );
    }),
  );
});
