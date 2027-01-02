import { assert, it } from "@effect/vitest";
import { CodexSettings, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../../../config.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import * as CodexSampleUsage from "../../../usage/CodexSampleUsage.ts";
import * as CodexAdapter from "../CodexAdapter.ts";
import { makeFakeCodexClient } from "../CodexFakeClient.ts";

const CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const CHILD_THREAD_ID = "native-child-network-change";
const CHILD_TURN_ID = "child-turn-network-change";

// fwai: a network change unloads an idle Codex thread, which would stop a subagent it started.
it.effect("a Codex thread whose subagent outlives its parent turn still has work", () =>
  Effect.gen(function* () {
    const scenario = "codex-network-change";
    const fake = yield* makeFakeCodexClient({
      onTurnStart: ({ threadId, turnId, controller }) =>
        Effect.gen(function* () {
          yield* controller.emitSubagentStarted({
            parentThreadId: threadId,
            parentTurnId: turnId,
            childThreadId: CHILD_THREAD_ID,
            childTurnId: CHILD_TURN_ID,
          });
          yield* controller.completeTurn({ threadId, turnId, status: "completed" });
        }),
    });
    const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
      Effect.orDie,
    );
    const adapter = yield* CodexAdapter.makeCodexAdapter({
      instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
      settings: CODEX_SETTINGS,
      environment: {},
      clientFactory: { open: () => Effect.succeed(fake.client) },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig,
      sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
        Effect.provide(CodexSampleUsage.layer),
        Effect.provideService(ServerConfig, serverConfig),
      ),
    });
    const harness = yield* AdapterHarness.open(adapter, {
      threadId: ThreadId.make(`thread-${scenario}`),
      providerSessionId: ProviderSessionId.make(`provider-session-${scenario}`),
      modelSelection: { instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID, model: "gpt-5.4" },
    });
    const thread = yield* harness.ensureThread();
    assert.isTrue(yield* harness.session.releaseOnNetworkChange!);

    yield* thread.turn("Spawn.");
    const stillWorks = harness.session.hasPendingBackgroundWorkForThread!(
      thread.currentProviderThread(),
    );
    assert.isTrue(yield* stillWorks);

    yield* fake.controller.completeTurn({
      threadId: CHILD_THREAD_ID,
      turnId: CHILD_TURN_ID,
      status: "completed",
    });
    yield* harness.awaitEventOf(
      "provider_turn.updated",
      (e) =>
        e.providerTurn.nativeTurnRef?.nativeId === CHILD_TURN_ID &&
        e.providerTurn.status === "completed",
    );
    assert.isFalse(yield* stillWorks);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);
