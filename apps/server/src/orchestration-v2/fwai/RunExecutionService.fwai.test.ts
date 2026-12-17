import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
// fwai: the link block (#37) on provider turns.
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as McpAppModelContext from "../../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../../preview/PreviewAgentActivity.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CheckpointService from "../CheckpointService.ts";
import * as EventSink from "../EventSink.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as RunExecutionService from "../RunExecutionService.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import * as ThreadViewers from "../ThreadViewers.ts";
import * as TurnItemPositionStore from "../TurnItemPositionStore.ts";

const rootAppThread = (id: ThreadId) =>
  ({
    id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  }) as OrchestrationV2AppThread;

const layerTurnItemPositionsTest = Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
  allocate: () => Effect.succeed(1),
});

/** Starts one root turn on a fake provider whose link block is `block`; returns what it got. */
const startWithLinkContext = (input: {
  readonly key: string;
  readonly driver: string;
  readonly text: string;
  readonly block: string | null;
}) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<ProviderAdapter.ProviderAdapterTurnInput>();
    const asked = yield* Ref.make(0);
    const committed = yield* Ref.make(0);
    const threadId = ThreadId.make(`thread:${input.key}`);
    const providerInstanceId = ProviderInstanceId.make(input.driver);
    const attemptId = RunAttemptId.make(`attempt:${input.key}`);
    const session = {
      driver: ProviderDriverKind.make(input.driver),
      events: Stream.never,
      startTurn: (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
        Deferred.succeed(started, turn),
    } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
    yield* RunExecutionService.RunExecutionServiceV2.use((runExecution) =>
      runExecution.startRootRun({
        commandId: CommandId.make(`command:${input.key}`),
        appThread: rootAppThread(threadId),
        providerSessionId: ProviderSessionId.make(`session:${input.key}`),
        session,
        run: {
          id: RunId.make(`run:${input.key}`),
          threadId,
          ordinal: 1,
          providerInstanceId,
        } as OrchestrationV2Run,
        rootNode: { id: NodeId.make(`node:${input.key}`) } as OrchestrationV2ExecutionNode,
        checkpointScope: {
          id: CheckpointScopeId.make(`checkpoint-scope:${input.key}`),
        } as OrchestrationV2CheckpointScope,
        providerThread: {
          id: ProviderThreadId.make(`provider-thread:${input.key}`),
          driver: ProviderDriverKind.make(input.driver),
        } as OrchestrationV2ProviderThread,
        attempt: { id: attemptId, providerTurnId: null } as OrchestrationV2RunAttempt,
        attemptId,
        providerTurnOrdinal: 1,
        message: {
          messageId: MessageId.make(`message:${input.key}`),
          text: input.text,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: { instanceId: providerInstanceId, model: "model" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        },
      }),
    ).pipe(
      Effect.provide(
        RunExecutionService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(LinkTurnContext.LinkTurnContext, {
                forTurn: () =>
                  Ref.update(asked, (count) => count + 1).pipe(
                    Effect.as(
                      input.block === null
                        ? null
                        : {
                            text: input.block,
                            commit: Ref.update(committed, (count) => count + 1),
                          },
                    ),
                  ),
                bind: () => Effect.void,
                contribute: () => Effect.void,
                contributions: () => [],
              }),
              PreviewAgentActivity.layer,
              McpAppModelContext.layerEmpty,
              Layer.mock(CheckpointService.CheckpointServiceV2)({
                captureBaseline: () => Effect.void,
              }),
              layerTurnItemPositionsTest,
              Layer.mock(EventSink.EventSinkV2)({}),
              IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
              ThreadCommandExecutor.layer,
              ThreadViewers.layer,
              Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
                ingestNormalized: () => Effect.succeed([]),
              }),
              ServerSettings.layerTest(),
              NodeServices.layer,
            ),
          ),
        ),
      ),
    );
    const turn = yield* Deferred.await(started);
    return {
      appContext: turn.appContext,
      text: turn.message.text,
      asked: yield* Ref.get(asked),
      committed: yield* Ref.get(committed),
    };
  });

it.effect("gives a linked thread's turn its link block and records it as sent", () =>
  Effect.gen(function* () {
    const codex = yield* startWithLinkContext({
      key: "link-context-codex",
      driver: "codex",
      text: "Add scopes",
      block: "Your peers: gateway",
    });
    assert.deepEqual(codex, {
      appContext: [{ key: "fwai_link", text: "Your peers: gateway" }],
      text: "Add scopes",
      asked: 1,
      committed: 1,
    });

    // Other adapters ignore appContext, so the block leads the prompt they keep in history.
    const claude = yield* startWithLinkContext({
      key: "link-context-claude",
      driver: "claudeAgent",
      text: "Add scopes",
      block: "Your peers: gateway",
    });
    assert.deepEqual(claude, {
      appContext: undefined,
      text: "<fwai_link_context>\nYour peers: gateway\n</fwai_link_context>\n\nAdd scopes",
      asked: 1,
      committed: 1,
    });
  }),
);

it.effect(
  "adds nothing to a turn whose link block did not change, or that opens with a command",
  () =>
    Effect.gen(function* () {
      const unchanged = yield* startWithLinkContext({
        key: "link-context-unchanged",
        driver: "codex",
        text: "Add scopes",
        block: null,
      });
      assert.deepEqual(unchanged, {
        appContext: undefined,
        text: "Add scopes",
        asked: 1,
        committed: 0,
      });

      const command = yield* startWithLinkContext({
        key: "link-context-command",
        driver: "claudeAgent",
        text: "/goal ship scopes",
        block: "Your peers: gateway",
      });
      assert.deepEqual(command, {
        appContext: undefined,
        text: "/goal ship scopes",
        asked: 0,
        committed: 0,
      });
    }),
);
