import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";

import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import {
  ClaudeSdkFrames as F,
  makeFakeClaudeQueryRunner,
  type FakeClaudeQueryOptions,
} from "./ClaudeQueryFake.ts";

const layerAdapterTest = AdapterHarness.testLayer();
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const opus: ModelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-opus-5-5",
};
const sonnet: ModelSelection = { ...opus, model: "claude-sonnet-4-6" };
const NOOP_RESOLVE_SETTINGS: typeof ClaudeSdk.resolveSettings = async () => ({
  effective: {},
  provenance: {},
  sources: [],
});

const makeHarness = Effect.fn("ClaudeAdapter.fwaiSteers.makeHarness")(function* (
  query: FakeClaudeQueryOptions = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const fake = yield* makeFakeClaudeQueryRunner({
    sessionId: "11111111-1111-4111-8111-111111111111",
    manual: true,
    ...query,
  });
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: DEFAULT_CLAUDE_SETTINGS,
    environment: {},
    attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-claude-steers-" }),
    fileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator,
    queryRunner: fake.runner,
    resolveSettings: NOOP_RESOLVE_SETTINGS,
  });
  const threadId = ThreadId.make("thread-claude-steers");
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/workspace",
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-claude-steers"),
    modelSelection: opus,
    runtimePolicy,
  });
  const thread = yield* harness.ensureThread({
    threadId,
    title: "Claude steers",
    modelSelection: opus,
    runtimePolicy,
  });

  const startTurn = Effect.fn("startTurn")(function* (text: string) {
    const attemptId = RunAttemptId.make(`attempt-${threadId}-1`);
    const providerThread = thread.currentProviderThread();
    const appThread: OrchestrationV2AppThread = {
      ...thread.appThread,
      runtimeMode: runtimePolicy.runtimeMode,
      interactionMode: runtimePolicy.interactionMode,
      modelSelection: opus,
      activeProviderThreadId: providerThread.id,
      updatedAt: yield* DateTime.now,
    };
    const input = {
      appThread,
      threadId,
      runId: RunId.make(`run-${attemptId}`),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId,
      rootNodeId: NodeId.make(`node-${attemptId}`),
      providerThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message-${attemptId}`),
        text,
        attachments: [],
      },
      modelSelection: opus,
      runtimePolicy,
    } satisfies ProviderAdapter.ProviderAdapterTurnInput;
    yield* harness.session.startTurn(input);
    return input;
  });

  const steerTurn = (
    turn: ProviderAdapter.ProviderAdapterTurnInput,
    text: string,
    messageId: string,
    modelSelection?: ModelSelection,
  ) =>
    harness.session.steerTurn({
      threadId,
      runId: turn.runId,
      providerThread: turn.providerThread,
      providerTurnId: providerTurnId(turn),
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(messageId),
        text,
        attachments: [],
      },
      ...(modelSelection === undefined ? {} : { modelSelection }),
    });

  const providerTurnId = (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
    idAllocator.derive.providerTurn({
      driver: ClaudeAdapter.CLAUDE_PROVIDER,
      nativeTurnId: `turn:${turn.attemptId}`,
    });

  const awaitTerminal = (count: number) =>
    harness
      .awaitMatchingEvent(() => harness.terminals().length >= count, `terminal #${count}`)
      .pipe(Effect.map(() => harness.terminals()[count - 1]!));

  const steerStatuses = () =>
    harness.eventsOf("steer.updated").map((e) => `${e.messageId} ${e.status}`);

  return {
    harness,
    claude: fake.controller,
    startTurn,
    steerTurn,
    providerTurnId,
    awaitTerminal,
    steerStatuses,
  };
});

describe("ClaudeAdapter steers sent as a turn ends (#1243)", () => {
  it.effect("continues when Claude aborts for a steer that waited behind a held result", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const turn = yield* h.startTurn("Run the slow build.");
      yield* h.steerTurn(turn, "First steer", "message-first");
      yield* h.steerTurn(turn, "Second steer", "message-second");
      const prompt = h.claude.promptUuid(0);
      const first = h.claude.promptUuid(1);
      const second = h.claude.promptUuid(2);
      yield* h.claude.emitAll([
        F.result({ result: "Built.", userMessageUuid: prompt }),
        F.commandLifecycle(first, "started"),
        F.result({ result: "", terminalReason: "aborted_streaming", userMessageUuid: first }),
        F.commandLifecycle(second, "started"),
        F.assistantText("Second steer reply."),
        F.result({ result: "Second steer reply.", userMessageUuid: second }),
      ]);
      assert.equal((yield* h.awaitTerminal(1)).status, "completed");
      assert.include(h.harness.assistantText(), "Second steer reply.");
      assert.deepEqual(h.steerStatuses(), [
        "message-first pending",
        "message-second pending",
        "message-first completed",
        "message-second completed",
      ]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("Stop on a turn held open for a steer settles as interrupted", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const turn = yield* h.startTurn("Run the slow build.");
      yield* h.steerTurn(turn, "Unread steer", "message-unread");
      yield* h.claude.emitAndWait(
        F.result({ result: "Built.", userMessageUuid: h.claude.promptUuid(0) }),
      );
      assert.isEmpty(h.harness.terminals());
      yield* h.harness.session.interruptTurn({
        providerThread: turn.providerThread,
        providerTurnId: h.providerTurnId(turn),
      });
      assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
      assert.deepEqual(h.steerStatuses(), ["message-unread pending", "message-unread cancelled"]);
      assert.lengthOf(h.harness.terminals(), 1);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("declines a steer whose turn ended while it was being prepared", () =>
    Effect.gen(function* () {
      const modelWriteStarted = yield* Deferred.make<void>();
      const releaseModelWrite = yield* Deferred.make<void>();
      const h = yield* makeHarness({
        onSetModel: () =>
          Deferred.succeed(modelWriteStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseModelWrite)),
          ),
      });
      const turn = yield* h.startTurn("Run the slow build.");
      const steer = yield* h
        .steerTurn(turn, "Which model are you?", "message-late", sonnet)
        .pipe(Effect.forkScoped);
      yield* Deferred.await(modelWriteStarted);
      yield* h.claude.emitAndWait(F.result({ result: "Built." }));
      assert.equal((yield* h.awaitTerminal(1)).status, "completed");
      yield* Deferred.succeed(releaseModelWrite, undefined);
      const declined = yield* Fiber.join(steer).pipe(Effect.flip);
      // Declined, the orchestrator runs the message as the next turn instead of losing it.
      assert.equal(declined._tag, "ProviderAdapterSteerDeclinedError");
      assert.lengthOf(h.claude.offers(), 1);
      assert.deepEqual(h.steerStatuses(), []);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("leaves a steer the exited process never read pending for the next turn", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const turn = yield* h.startTurn("Run the slow build.");
      yield* h.steerTurn(turn, "Unread steer", "message-unread");
      yield* h.claude.endStream;
      yield* h.awaitTerminal(1);
      // Still pending, so the orchestrator requeues it once, also after a restart.
      assert.deepEqual(h.steerStatuses(), ["message-unread pending"]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );
});
