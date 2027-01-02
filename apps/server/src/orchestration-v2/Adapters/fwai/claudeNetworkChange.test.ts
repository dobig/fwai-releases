import { assert, describe, it } from "@effect/vitest";
import { ClaudeSettings, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";

import * as ClaudeAdapter from "../ClaudeAdapter.ts";
import { ClaudeSdkFrames as F, makeFakeClaudeQueryRunner } from "../ClaudeQueryFake.ts";

const CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const TASK_ID = "network-change-task";
const TOOL_USE_ID = "toolu_network_change_task";

const makeHarness = Effect.fn("claudeNetworkChange.test.makeHarness")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const fake = yield* makeFakeClaudeQueryRunner({ manual: true });
  let continuations = 0;
  const continuationChanges = yield* PubSub.unbounded<void>();
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: CLAUDE_SETTINGS,
    environment: {},
    attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-claude-network-" }),
    fileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator,
    queryRunner: fake.runner,
    resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
    continuationRequests: {
      offer: () =>
        Effect.sync(() => {
          continuations += 1;
        }).pipe(Effect.andThen(PubSub.publish(continuationChanges, undefined)), Effect.asVoid),
    },
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make("thread-claude-network-change"),
    providerSessionId: ProviderSessionId.make("provider-session-claude-network-change"),
    modelSelection: {
      instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      model: "claude-sonnet-4-6",
    },
  });
  const thread = yield* harness.ensureThread();
  const awaitTerminal = (count: number) =>
    harness.awaitMatchingEvent(() => harness.terminals().length >= count, `terminal #${count}`);
  const awaitContinuation = (count: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* PubSub.subscribe(continuationChanges);
        while (continuations < count) yield* PubSub.take(changes);
      }),
    );
  return {
    claude: fake.controller,
    releaseOnNetworkChange: harness.session.releaseOnNetworkChange!,
    hasPendingBackgroundWork: harness.session.hasPendingBackgroundWork!,
    startTurn: (text: string) => thread.startTurn(text, { providerTurnOrdinal: 1 }),
    startWakeTurn: (providerTurnOrdinal: number) =>
      thread.startTurn("Background task completed.", {
        createdBy: "agent",
        creationSource: "provider",
        providerTurnOrdinal,
      }),
    awaitTerminal,
    awaitContinuation,
  };
});

describe("Claude after a network change", () => {
  it.effect("may reopen an idle session whose last turn owes nothing", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.startTurn("Say hi.");
      yield* h.claude.emitAll([F.assistantText("hi"), F.result({ result: "hi" })]);
      yield* h.awaitTerminal(1);
      assert.isTrue(yield* h.releaseOnNetworkChange);
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect.each(["local_bash", "local_agent"] as const)(
    "keeps a session that owes a wake for a %s task until the wake answers",
    (taskType) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.startTurn("Run it in the background, then reply.");
        yield* h.claude.emitAll([
          F.taskStarted({
            taskId: TASK_ID,
            toolUseId: TOOL_USE_ID,
            description: "Background work",
            isBackgrounded: true,
            taskType,
          }),
          // Finishes during the last model request, so no request carried it.
          F.taskNotification({ taskId: TASK_ID, toolUseId: TOOL_USE_ID, summary: "done" }),
          F.assistantText("Started."),
          F.result({ result: "Started." }),
        ]);
        yield* h.awaitTerminal(1);
        // A subagent's report leaves no background work, yet Claude still wakes up for it.
        assert.equal(yield* h.hasPendingBackgroundWork, taskType === "local_bash");
        assert.isFalse(yield* h.releaseOnNetworkChange);

        yield* h.claude.emitAndWait(F.init());
        yield* h.claude.emitAndWait(F.assistantText("Woke."));
        yield* h.awaitContinuation(1);
        assert.isFalse(yield* h.releaseOnNetworkChange);
        yield* h.startWakeTurn(2);
        yield* h.claude.emitAndWait(
          F.result({ result: "Woke.", origin: { kind: "task-notification" } }),
        );
        yield* h.awaitTerminal(2);
        assert.isTrue(yield* h.releaseOnNetworkChange);
      }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("may reopen a session whose next tool round carried the report", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.startTurn("Run it in the background, then read the file.");
      yield* h.claude.emitAll([
        F.taskStarted({
          taskId: TASK_ID,
          toolUseId: TOOL_USE_ID,
          description: "Background work",
          isBackgrounded: true,
          taskType: "local_agent",
        }),
        F.taskNotification({ taskId: TASK_ID, toolUseId: TOOL_USE_ID, summary: "done" }),
        F.assistantToolUse({ id: "toolu_read_after_report", name: "Read", input: {} }),
        F.toolResult({ toolUseId: "toolu_read_after_report", content: "one" }),
        F.result({ result: "Read it." }),
      ]);
      yield* h.awaitTerminal(1);
      assert.isTrue(yield* h.releaseOnNetworkChange);
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );
});
