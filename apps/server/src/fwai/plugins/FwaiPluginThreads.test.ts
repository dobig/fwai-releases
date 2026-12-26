// fwai: the plugin bridge's threads against the real projection — listed threads only (no
// subagents, side chats or scheduled task threads), ISO times, and bounded message pages.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { FwaiPluginThreads, layer as threadsLayer } from "./FwaiPluginThreads.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const projectId = ProjectId.make("project:plugins");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerThreadManagement = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "fwai-plugin-threads" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);
const layerTest = threadsLayer.pipe(
  Layer.provideMerge(layerThreadManagement),
  Layer.provide(
    Layer.mergeAll(
      SecureRandom.layerWebCrypto,
      Layer.succeed(
        ThreadLaunch.ThreadLaunchService,
        ThreadLaunch.ThreadLaunchService.of({
          launch: () => Effect.die("unused"),
        } as unknown as ThreadLaunch.ThreadLaunchService["Service"]),
      ),
    ),
  ),
);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/u;

const createThread = (id: string, scheduledTaskId?: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: ThreadId.make(id),
      projectId,
      title: id,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      ...(scheduledTaskId === undefined
        ? {}
        : {
            initialMessage: {
              messageId: MessageId.make(`first:${id}`),
              text: "scheduled run",
              attachments: [],
              scheduledTaskId: ScheduledTaskId.make(scheduledTaskId),
            },
          }),
    });
  });

const startRun = (threadId: ThreadId, text: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}`),
      messageId: MessageId.make(`message:${threadId}`),
      threadId,
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
    });
    return (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
  });

const replies = (threadId: ThreadId, texts: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    for (const [index, text] of texts.entries()) {
      const id = TurnItemId.make(`reply:${threadId}:${index}`);
      const item: OrchestrationV2TurnItem = {
        id,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "assistant_message",
        messageId: MessageId.make(`reply-message:${threadId}:${index}`),
        text,
        streaming: false,
      };
      yield* eventSink.write({
        moveTurnItemToEnd: id,
        events: [
          {
            id: EventId.make(`event:${id}`),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: item,
          },
        ],
      });
    }
  });

it.layer(layerTest)("FwaiPluginThreads", (it) => {
  it.effect("lists only listed threads, newest first, with ISO times, and pages messages", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* FwaiPluginThreads;
      // Ids sort the other way, so only the real update time puts "main" first.
      yield* createThread("thread:older");
      yield* TestClock.adjust("1 minute");
      yield* createThread("thread:main");
      yield* createThread("thread:scheduled", "task-1");
      const main = ThreadId.make("thread:main");
      const parentRun = yield* startRun(main, "hello");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork:side"),
        sourceThreadId: main,
        targetThreadId: ThreadId.make("thread:side"),
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate:child"),
        parentThreadId: main,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "child task",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* replies(main, ["first", "second", "third"]);
      const all = yield* orchestrator.getShellSnapshot();
      assert.isAtLeast(all.threads.length, 5);

      const listed = yield* threads.list(100);
      assert.deepStrictEqual(
        listed.map((thread) => thread.id),
        ["thread:main", "thread:older"],
      );
      for (const thread of listed) assert.match(thread.updatedAt!, ISO);
      assert.deepStrictEqual(
        (yield* threads.list(1)).map((thread) => thread.id),
        ["thread:main"],
      );

      const history = yield* threads.messages(main, 10);
      assert.deepStrictEqual(history.map((message) => message.text).toSorted(), [
        "first",
        "hello",
        "second",
        "third",
      ]);
      assert.deepStrictEqual(yield* threads.messages(main, 2), history.slice(-2));
      for (const hidden of ["thread:scheduled", "thread:side"]) {
        const exit = yield* Effect.exit(threads.messages(ThreadId.make(hidden), 10));
        assert.isTrue(Exit.isFailure(exit), hidden);
      }
    }),
  );
});
