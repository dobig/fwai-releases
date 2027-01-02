import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  type ChatBot,
  type ChatBotEnvelope,
  type ChatBotSchedule,
  ProjectId,
  type ScheduledTask,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import {
  ChatBotDeliveryMessage,
  ChatBotScheduleFireMessage,
  ChatBotScheduleFireResultMessage,
  ChatBotScheduleMirrorMessage,
} from "@t3tools/contracts/fwai/relayApi";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ServerActivation } from "../serverActivation.ts";
import { ChatBotChannelSignals } from "./ChatBotChannel.ts";
import {
  channelLayer,
  type ChannelWorld,
  makeChannelWorld,
  reconnect,
  relayRound,
  type SentMessage,
  untilLogged,
} from "./ChatBotChannel.testkit.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotScheduleHook from "./ChatBotScheduleHook.ts";
import * as ChatBotSchedules from "./ChatBotSchedules.ts";
import * as ChatBotService from "./ChatBotService.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";

// Group tasks on the message channel: the real ScheduledTaskService, the schedules and the
// channel's callbacks on one database, with a relay each test scripts. `http:` lines are the old
// path, which only a relay without the channel sees.

const now = "2026-12-27T10:00:00.000Z";
const botThread = ThreadId.make("thread-bot");
const project = ProjectId.make("project-bot");

const bot: ChatBot = {
  id: "bot-1",
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: "environment-1" as ChatBot["environmentId"],
  threadId: botThread,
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

const envelope = (deliveryId: string, scheduleId?: string): ChatBotEnvelope => ({
  deliveryId,
  bot: { id: bot.id, name: "Helper", threadId: botThread, policy: bot.policy },
  conversation: { id: "group-1", title: "Team" },
  chain: { id: `chain-${deliveryId}`, hop: 1 },
  triggerSeq: 10,
  trigger:
    scheduleId === undefined
      ? { kind: "user", userId: "alice", username: "alice", external: false }
      : { kind: "schedule", scheduleId, scheduleName: "x" },
  rootUser: { userId: "alice", username: "alice", external: false },
  context: [],
  omittedCount: 0,
  expiresAt: "2099-01-01T00:00:00.000Z",
});

const layerFor = (channel: ChannelWorld) => {
  const say = (entry: string) => Effect.sync(() => Queue.offerUnsafe(channel.log, entry));
  const relay = Layer.succeed(ChatBotRelay.ChatBotRelay, {
    putSchedule: (botId, scheduleId, request) =>
      say(`http:put:${scheduleId}`).pipe(
        Effect.as({
          type: "ok" as const,
          value: {
            id: scheduleId,
            botId,
            creatorUserId: request.creatorUserId,
            name: request.name,
            schedule: request.schedule,
            enabled: request.enabled,
            nextAt: request.nextAt,
            updatedAt: now,
          } as ChatBotSchedule,
        }),
      ),
    dropSchedule: (_botId, scheduleId) =>
      say(`http:drop:${scheduleId}`).pipe(Effect.as("ok" as const)),
    fireSchedule: (_botId, scheduleId, fireKey) =>
      say(`http:fire:${scheduleId}:${fireKey}`).pipe(
        Effect.as({ type: "ok" as const, value: { outcome: "accepted" as const } }),
      ),
    reportOffline: Effect.succeed("ok" as const),
  } satisfies Partial<
    ChatBotRelay.ChatBotRelay["Service"]
  > as unknown as ChatBotRelay.ChatBotRelay["Service"]);
  const chatBots = Layer.succeed(ChatBotService.ChatBotService, {
    acceptFired: () => Effect.void,
  } satisfies Partial<
    ChatBotService.ChatBotService["Service"]
  > as unknown as ChatBotService.ChatBotService["Service"]);
  const threads = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (threadId) =>
      Effect.succeed({
        id: threadId,
        projectId: project,
        deletedAt: null,
        archivedAt: null,
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as never),
    getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
    getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
    sendToThread: () => Effect.die("a group task never posts to its thread itself"),
  } satisfies Partial<
    ThreadManagementService.ThreadManagementService["Service"]
  > as unknown as ThreadManagementService.ThreadManagementService["Service"]);
  const deps = Layer.mergeAll(
    ChatBotScheduleHook.layer,
    ChatBotStore.layer,
    relay,
    chatBots,
    threads,
    NodeCrypto.layer,
    Scheduler.layer,
    ManagedPolicy.layerTest(),
    Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
      launch: () => Effect.die("a group task never launches a thread"),
      isNonGitProject: () => Effect.succeed(false),
    } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]),
    Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
    Layer.succeed(
      SecretRequests.SecretRequests,
      {} as unknown as SecretRequests.SecretRequests["Service"],
    ),
    Layer.succeed(
      ScheduledTaskService.ScheduledTaskWebhookOrigin,
      Effect.succeed({ relayHookBaseUrl: "https://hooks.example.test/h" }),
    ),
  );
  return ChatBotSchedules.layer.pipe(
    Layer.provideMerge(ScheduledTaskService.layer),
    Layer.provideMerge(channelLayer(channel)),
    Layer.provideMerge(deps),
    Layer.provideMerge(ChatBotTopicStore.layer),
  );
};

type Services =
  | SqlClient.SqlClient
  | ChatBotSchedules.ChatBotSchedules
  | ScheduledTaskService.ScheduledTaskService
  | ChatBotStore.ChatBotStore
  | ChatBotScheduleHook.ChatBotScheduleHook
  | ChatBotChannelSignals;

/** One run of the server on the test's database; it stops when `body` ends, as a restart. */
const serve = <A, E>(channel: ChannelWorld, body: Effect.Effect<A, E, Services>) =>
  Effect.scoped(
    body.pipe(
      Effect.provide(layerFor(channel)),
      Effect.provideService(ServerActivation, Effect.never),
    ),
  );

const withDatabase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    return yield* effect;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const tasks = Effect.service(ScheduledTaskService.ScheduledTaskService);
const allTasks = tasks.pipe(
  Effect.flatMap((scheduled) => scheduled.list()),
  Effect.map((result) => result.tasks),
);
const taskOf = (id: string) =>
  allTasks.pipe(Effect.map((list) => list.find((task) => task.id === id)));

/** A one-time task alice's request makes, due in an hour. */
const aliceMakesOnce = (prompt: string) =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    yield* store.replaceBots([bot]);
    yield* store.hold(envelope(`d-make-${prompt}`));
    const schedules = yield* ChatBotSchedules.ChatBotSchedules;
    const made = yield* schedules.save(
      { originBotDeliveryId: `d-make-${prompt}`, subagent: false, requestNamespace: "s" },
      { prompt, schedule: { type: "once", runAt: "2026-12-27T11:00:00Z" } },
    );
    return ScheduledTaskId.make(made.scheduledTaskId);
  });

/** Its time comes: the run waits for the relay's answer to its fire. */
const due = (id: ScheduledTaskId) =>
  Effect.gen(function* () {
    const scheduled = yield* tasks;
    return yield* scheduled.runNow({ id }).pipe(Effect.forkChild);
  });

const fireResult = (scheduleId: string, fireKey: string, body: Record<string, unknown>) => ({
  type: ChatBotScheduleFireResultMessage.type,
  key: `${bot.id}/${scheduleId}`,
  body: { botId: bot.id, scheduleId, fireKey, ...body },
});
const scheduledDelivery = (deliveryId: string, scheduleId: string) => ({
  type: ChatBotDeliveryMessage.type,
  key: deliveryId,
  body: { envelope: envelope(deliveryId, scheduleId) },
});

const firesOf = (channel: ChannelWorld, scheduleId: string) =>
  [...channel.seen.values()].filter(
    (message: SentMessage) =>
      message.type === ChatBotScheduleFireMessage.type && message.body.scheduleId === scheduleId,
  );
const pendingFires = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly schedule_id: string;
    readonly state: string;
    readonly binding: string;
  }>`SELECT schedule_id, state, binding FROM fwai_chat_bot_pending_fires`;
});
const runner = Effect.gen(function* () {
  return (yield* (yield* ChatBotScheduleHook.ChatBotScheduleHook).runner)!;
});
/** A delivery of the task, its prompt read and run, reaching `state`. */
const ran = (deliveryId: string, scheduleId: string) =>
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    const run = yield* runner;
    yield* store.update(deliveryId, { state: "running" });
    // The task is still there for it: never `task_gone`.
    assert.isDefined(yield* run.taskPrompt({ scheduleId }));
    yield* run.deliveryStarted({ scheduleId });
    assert.isDefined(yield* taskOf(scheduleId), "kept while its delivery runs");
    yield* store.update(deliveryId, { state: "done" });
    yield* (yield* ChatBotChannelSignals).taskWake;
  });
/** Waits for `entry`, the relay taking each task mirror written on the way (a fire waits for it). */
const untilSent = (channel: ChannelWorld, entry: string) =>
  Effect.gen(function* () {
    for (;;) {
      const next = yield* Queue.take(channel.log);
      if (next === entry) return;
      if (next.startsWith(`send:${ChatBotScheduleMirrorMessage.type}:`)) yield* relayRound(channel);
    }
  });

/** The group is told the task is gone: its delete reaches the relay, which takes it. */
const mirrorDropped = (channel: ChannelWorld, scheduleId: string) =>
  Effect.gen(function* () {
    for (;;) {
      yield* untilLogged(
        channel,
        `send:${ChatBotScheduleMirrorMessage.type}:${bot.id}/${scheduleId}`,
      );
      const sent = yield* relayRound(channel);
      if (
        sent.some(
          (message) =>
            message.type === ChatBotScheduleMirrorMessage.type &&
            message.body.scheduleId === scheduleId &&
            message.body.upsert === null,
        )
      ) {
        return;
      }
    }
  });

describe("a one-time group task on the message channel", () => {
  it.effect("is held from its fire until its delivery ran, whichever comes first", () =>
    withDatabase(
      Effect.gen(function* () {
        const channel = yield* makeChannelWorld;
        yield* serve(
          channel,
          Effect.gen(function* () {
            const first = yield* aliceMakesOnce("first");
            const second = yield* aliceMakesOnce("second");
            yield* TestClock.adjust("1 hour");

            // The fire's answer comes before its delivery.
            const firstRun = yield* due(first);
            yield* untilSent(channel, `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${first}`);
            yield* relayRound(channel);
            const key = String(firesOf(channel, first)[0]!.body.fireKey);
            yield* relayRound(channel, {
              receive: [fireResult(first, key, { outcome: "fired", deliveryId: "d-first" })],
            });
            yield* Fiber.join(firstRun);
            assert.strictEqual((yield* taskOf(first))?.lastRunStatus, "succeeded");
            assert.deepStrictEqual(
              (yield* pendingFires).map((row) => [row.schedule_id, row.state]),
              [[first, "awaiting_delivery"]],
            );
            assert.isDefined(yield* taskOf(first), "spent, but held for its delivery");
            yield* relayRound(channel, { receive: [scheduledDelivery("d-first", first)] });
            assert.deepStrictEqual(yield* pendingFires, []);
            yield* ran("d-first", first);
            yield* mirrorDropped(channel, first);
            assert.isUndefined(yield* taskOf(first));

            // Its delivery comes before the fire's answer.
            const secondRun = yield* due(second);
            yield* untilSent(
              channel,
              `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${second}`,
            );
            yield* relayRound(channel, { receive: [scheduledDelivery("d-second", second)] });
            const secondKey = String(firesOf(channel, second)[0]!.body.fireKey);
            yield* relayRound(channel, {
              receive: [
                fireResult(second, secondKey, { outcome: "fired", deliveryId: "d-second" }),
              ],
            });
            yield* Fiber.join(secondRun);
            assert.deepStrictEqual(yield* pendingFires, []);
            assert.isDefined(yield* taskOf(second), "held by its queued delivery");
            yield* ran("d-second", second);
            yield* mirrorDropped(channel, second);
          }),
        );
      }),
    ),
  );

  it.effect("waiting for its delivery, survives a restart on the same account and runs once", () =>
    withDatabase(
      Effect.gen(function* () {
        const channel = yield* makeChannelWorld;
        const database = yield* Effect.context<SqlClient.SqlClient>();
        const id = yield* serve(
          channel,
          Effect.gen(function* () {
            const made = yield* aliceMakesOnce("restart");
            yield* TestClock.adjust("1 hour");
            const run = yield* due(made);
            yield* untilSent(channel, `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${made}`);
            yield* relayRound(channel);
            const key = String(firesOf(channel, made)[0]!.body.fireKey);
            yield* relayRound(channel, {
              receive: [fireResult(made, key, { outcome: "fired", deliveryId: "d-later" })],
            });
            yield* Fiber.join(run);
            return made;
          }),
        ).pipe(Effect.provideContext(database));
        yield* serve(
          channel,
          Effect.gen(function* () {
            assert.deepStrictEqual(
              (yield* pendingFires).map((row) => row.state),
              ["awaiting_delivery"],
            );
            assert.isDefined(yield* taskOf(id));
            yield* relayRound(channel, { receive: [scheduledDelivery("d-later", id)] });
            const store = yield* ChatBotStore.ChatBotStore;
            assert.strictEqual(
              (yield* store.open).filter((row) => row.deliveryId === "d-later").length,
              1,
            );
            yield* ran("d-later", id);
            yield* mirrorDropped(channel, id);
            assert.isUndefined(yield* taskOf(id));
          }),
        ).pipe(Effect.provideContext(database));
      }),
    ),
  );

  it.effect(
    "fired after its run stopped waiting, it counts as run and goes after its delivery",
    () =>
      withDatabase(
        Effect.gen(function* () {
          const channel = yield* makeChannelWorld;
          yield* serve(
            channel,
            Effect.gen(function* () {
              const id = yield* aliceMakesOnce("late");
              yield* TestClock.adjust("1 hour");
              const run = yield* due(id);
              yield* untilSent(channel, `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${id}`);
              yield* relayRound(channel);
              // No answer before the hold ends: the run fails and the task stays.
              yield* TestClock.adjust("151 seconds");
              yield* Fiber.join(run);
              assert.strictEqual((yield* taskOf(id))?.lastRunStatus, "failed");
              assert.deepStrictEqual(
                (yield* pendingFires).map((row) => row.state),
                ["unanswered"],
              );
              // Run again by hand, unanswered too: an answer to the first run says nothing of it.
              const again = yield* due(id);
              yield* untilSent(channel, `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${id}`);
              yield* relayRound(channel);
              yield* TestClock.adjust("151 seconds");
              yield* Fiber.join(again);
              const [first, second] = firesOf(channel, id).map((fire) => String(fire.body.fireKey));
              assert.notStrictEqual(first, second);
              yield* relayRound(channel, {
                receive: [fireResult(id, first!, { outcome: "fired", deliveryId: "d-first" })],
              });
              assert.strictEqual((yield* taskOf(id))?.lastRunStatus, "failed");

              // The relay had fired the last run: it succeeded, and the task waits for its delivery.
              yield* relayRound(channel, {
                receive: [fireResult(id, second!, { outcome: "fired", deliveryId: "d-late" })],
              });
              assert.strictEqual((yield* taskOf(id))?.lastRunStatus, "succeeded");
              assert.deepStrictEqual(
                (yield* pendingFires).map((row) => [row.schedule_id, row.state]),
                [[id, "awaiting_delivery"]],
              );
              assert.isDefined(yield* taskOf(id));
              yield* relayRound(channel, { receive: [scheduledDelivery("d-late", id)] });
              yield* ran("d-late", id);
              yield* mirrorDropped(channel, id);
              assert.isUndefined(yield* taskOf(id));
            }),
          );
        }),
      ),
  );

  it.effect(
    "stays when the group skips or pauses it, and a local delete reaches the group at once",
    () =>
      withDatabase(
        Effect.gen(function* () {
          const channel = yield* makeChannelWorld;
          yield* serve(
            channel,
            Effect.gen(function* () {
              const skipped = yield* aliceMakesOnce("skipped");
              const paused = yield* aliceMakesOnce("paused");
              const deleted = yield* aliceMakesOnce("deleted");
              yield* TestClock.adjust("1 hour");
              for (const [id, outcome] of [
                [skipped, { outcome: "skipped" }],
                [paused, { outcome: "paused", reason: "bot_inactive" }],
              ] as const) {
                const run = yield* due(id);
                yield* untilSent(
                  channel,
                  `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${id}`,
                );
                yield* relayRound(channel);
                const key = String(firesOf(channel, id)[0]!.body.fireKey);
                yield* relayRound(channel, { receive: [fireResult(id, key, outcome)] });
                yield* Fiber.join(run);
                const task = yield* taskOf(id);
                assert.strictEqual(task?.lastRunStatus, "failed");
              }
              assert.deepStrictEqual(yield* pendingFires, []);
              // Neither was spent: both stay.
              assert.isDefined(yield* taskOf(skipped));
              assert.isDefined(yield* taskOf(paused));

              // Deleted here while its fire is still open: the group hears at once.
              yield* due(deleted);
              yield* untilSent(
                channel,
                `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${deleted}`,
              );
              const scheduled = yield* tasks;
              yield* scheduled.delete({ id: deleted });
              yield* mirrorDropped(channel, deleted);
            }),
          );
        }),
      ),
  );

  it.effect(
    "on another account its open fire goes and its run fails; unlinked for a moment, nothing goes",
    () =>
      withDatabase(
        Effect.gen(function* () {
          const channel = yield* makeChannelWorld;
          yield* serve(
            channel,
            Effect.gen(function* () {
              const id = yield* aliceMakesOnce("switch");
              yield* TestClock.adjust("1 hour");
              const run = yield* due(id);
              yield* untilSent(channel, `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${id}`);
              yield* Ref.set(channel.binding, null);
              yield* relayRound(channel);
              assert.strictEqual((yield* pendingFires).length, 1, "kept while unlinked");
              yield* Ref.set(channel.binding, {
                relayUrl: "https://relay.example.test",
                accountId: "account-other",
                credential: "credential-2",
              });
              yield* relayRound(channel);
              yield* Fiber.join(run);
              assert.deepStrictEqual(yield* pendingFires, []);
              assert.strictEqual((yield* taskOf(id))?.lastRunStatus, "failed");
            }),
          );
        }),
      ),
  );

  it.effect("a fire the relay has no channel for is settled by the old fire", () =>
    withDatabase(
      Effect.gen(function* () {
        const channel = yield* makeChannelWorld;
        yield* serve(
          channel,
          Effect.gen(function* () {
            const id = yield* aliceMakesOnce("old");
            yield* TestClock.adjust("1 hour");
            const run = yield* due(id);
            yield* untilSent(channel, `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${id}`);
            yield* relayRound(channel, { notFound: true });
            const key = String(firesOf(channel, id)[0]!.body.fireKey);
            yield* untilLogged(channel, `http:fire:${id}:${key}`);
            yield* Fiber.join(run);
            assert.deepStrictEqual(yield* pendingFires, []);
            assert.strictEqual((yield* taskOf(id))?.lastRunStatus, "succeeded");
            yield* reconnect(channel);
          }),
        );
      }),
    ),
  );
});

describe("a group webhook task on the message channel", () => {
  const HOOK_PROMPT = "Summarize the push: {{body.head_commit.message}}";
  const makeHook = Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    yield* store.replaceBots([bot]);
    yield* store.hold(envelope("d-hook"));
    const schedules = yield* ChatBotSchedules.ChatBotSchedules;
    const made = yield* schedules.save(
      { originBotDeliveryId: "d-hook", subagent: false, requestNamespace: "s" },
      { prompt: HOOK_PROMPT, schedule: { type: "webhook" } },
    );
    return (yield* taskOf(made.scheduledTaskId))!;
  });
  const push = (task: ScheduledTask, message: string) => {
    const bodyText = JSON.stringify({ head_commit: { message } });
    return tasks.pipe(
      Effect.flatMap((scheduled) =>
        scheduled.triggerWebhook({
          hookId: task.id,
          token: task.webhook!.path.split("/").at(-1)!,
          method: "POST",
          path: `/api/hooks/${task.id}`,
          query: "",
          headers: { "content-type": "application/json" },
          body: new TextEncoder().encode(bodyText),
          bodyText,
        }),
      ),
    );
  };
  const finishedRuns = (id: string, runs: number) =>
    tasks.pipe(
      Effect.flatMap((scheduled) =>
        scheduled.subscribeList().pipe(
          Stream.map((result) => result.tasks.find((task) => task.id === id)),
          Stream.filter(
            (task): task is ScheduledTask =>
              task !== undefined && task.runCount >= runs && task.lastRunStatus !== "running",
          ),
          Stream.runHead,
        ),
      ),
    );
  const lastError = (id: string, error: string) =>
    tasks.pipe(
      Effect.flatMap((scheduled) =>
        scheduled.subscribeList().pipe(
          Stream.filter((result) =>
            result.tasks.some((task) => task.id === id && task.lastRunError === error),
          ),
          Stream.runHead,
        ),
      ),
    );
  const events = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly relay_key: string;
      readonly state: string;
      readonly awaiting_result: number;
    }>`SELECT relay_key, state, awaiting_result FROM fwai_chat_bot_webhook_events ORDER BY seq`;
  });

  it.effect(
    "requests are kept and their runs end at once, each queued once across a restart, in order",
    () =>
      withDatabase(
        Effect.gen(function* () {
          const channel = yield* makeChannelWorld;
          const database = yield* Effect.context<SqlClient.SqlClient>();
          const taskId = yield* serve(
            channel,
            Effect.gen(function* () {
              const task = yield* makeHook;
              // The relay is not reached at all here: both runs still end, succeeded.
              const queued = `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${task.id}`;
              yield* push(task, "one");
              yield* finishedRuns(task.id, 1);
              yield* untilSent(channel, queued);
              yield* push(task, "two");
              const second = yield* finishedRuns(task.id, 2);
              assert.strictEqual(second._tag === "Some" && second.value.lastRunStatus, "succeeded");
              yield* untilSent(channel, queued);
              assert.deepStrictEqual(
                (yield* events).map((event) => [event.state, event.awaiting_result]),
                [
                  ["waiting", 1],
                  ["waiting", 1],
                ],
              );
              return task.id;
            }),
          ).pipe(Effect.provideContext(database));
          yield* serve(
            channel,
            Effect.gen(function* () {
              const sent = yield* relayRound(channel);
              const fires = sent.filter(
                (message) => message.type === ChatBotScheduleFireMessage.type,
              );
              assert.strictEqual(fires.length, 2, "queued once each, not again after the restart");
              const [one, two] = (yield* events).map((event) => event.relay_key);
              assert.deepStrictEqual(
                fires.map((message) => message.body.fireKey),
                [one, two],
              );
              // The first one's run read its request before the late answer: it stays started.
              yield* (yield* runner).deliveryStarted({ scheduleId: taskId, fireKey: one! });
              yield* relayRound(channel, {
                receive: [
                  fireResult(taskId, one!, { outcome: "fired", deliveryId: "d-one" }),
                  fireResult(taskId, two!, { outcome: "accepted" }),
                ],
              });
              assert.deepStrictEqual(
                (yield* events).map((event) => [event.state, event.awaiting_result]),
                [
                  ["started", 1],
                  ["sent", 0],
                ],
              );
            }),
          ).pipe(Effect.provideContext(database));
        }),
      ),
  );

  it.effect("one request past its day goes alone; another account sends the rest again", () =>
    withDatabase(
      Effect.gen(function* () {
        const channel = yield* makeChannelWorld;
        yield* serve(
          channel,
          Effect.gen(function* () {
            const task = yield* makeHook;
            const queued = `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${task.id}`;
            yield* push(task, "old");
            yield* finishedRuns(task.id, 1);
            yield* untilSent(channel, queued);
            yield* TestClock.adjust("25 hours");
            yield* push(task, "new");
            yield* finishedRuns(task.id, 2);
            yield* untilSent(channel, queued);
            // The old one expires unsent: only it goes, and its task says why.
            const sent = yield* relayRound(channel, { answer: () => "hold" });
            assert.strictEqual(sent.length, 1);
            const left = yield* events;
            assert.strictEqual(left.length, 1);
            assert.strictEqual(left[0]?.relay_key, sent[0]?.body.fireKey);
            assert.strictEqual(
              (yield* taskOf(task.id))?.lastRunError,
              "fwai Connect did not take this request in time.",
            );
            // Another account: its outbox row went with the old binding; it is queued again.
            yield* Ref.set(channel.binding, {
              relayUrl: "https://relay.example.test",
              accountId: "account-other",
              credential: "credential-2",
            });
            yield* relayRound(channel);
            yield* untilSent(
              channel,
              `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${task.id}`,
            );
            const again = yield* relayRound(channel);
            assert.deepStrictEqual(
              again.map((message) => message.body.fireKey),
              [left[0]?.relay_key],
            );
          }),
        );
      }),
    ),
  );

  it.effect("one the relay took but whose answer never came goes after its day, not later", () =>
    withDatabase(
      Effect.gen(function* () {
        const channel = yield* makeChannelWorld;
        yield* serve(
          channel,
          Effect.gen(function* () {
            const task = yield* makeHook;
            const queued = `send:${ChatBotScheduleFireMessage.type}:${bot.id}/${task.id}`;
            yield* push(task, "lost");
            yield* finishedRuns(task.id, 1);
            yield* untilSent(channel, queued);
            // Taken by the relay, but its result is lost: it still waits for it.
            const [taken] = yield* relayRound(channel);
            assert.deepStrictEqual(
              (yield* events).map((event) => [event.state, event.awaiting_result]),
              [["waiting", 1]],
            );
            yield* TestClock.adjust("25 hours");
            // The next look at the group's tasks lets it go and says why.
            yield* (yield* ChatBotChannelSignals).taskWake;
            yield* lastError(task.id, "fwai Connect never answered this request.");
            assert.lengthOf(yield* events, 0);
            // The one behind it goes on to the relay.
            yield* push(task, "next");
            yield* finishedRuns(task.id, 2);
            yield* untilSent(channel, queued);
            const left = yield* events;
            assert.lengthOf(left, 1);
            assert.notStrictEqual(left[0]?.relay_key, taken?.body.fireKey);
            const sent = yield* relayRound(channel);
            assert.deepStrictEqual(
              sent.map((message) => message.body.fireKey),
              [left[0]?.relay_key],
            );
          }),
        );
      }),
    ),
  );
});
