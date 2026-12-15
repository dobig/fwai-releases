import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as PayloadSigner from "../../auth/PayloadSigner.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import { CODEX_MODEL_SELECTION } from "../../orchestration-v2/testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as ThreadCopy from "./ThreadCopy.ts";

// A copy's first turn on a Codex-shaped provider gets the copied conversation, through the real
// orchestrator: run-less imported history, as upstream's handoff import writes it.

const owner = {
  principal: { accountId: "user-alice", organization: null },
  sessionId: AuthSessionId.make("session-alice"),
};
const source = ThreadId.make("thread:source");
const sourceProject = ProjectId.make("project:source");
const targetProject = ProjectId.make("project:target");

const layerFor = (workspace: string, captured: Ref.Ref<ReadonlyArray<CapturedTurn>>) => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database)),
  );
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    {
      name: "fwai-thread-copy-first-turn",
      runtimePolicyOverride: {
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerSingle(
      makeCapturingCodexAdapter(captured, {
        response: "PERSIMMON",
        modelSelection: CODEX_MODEL_SELECTION,
      }),
    ),
    { databaseLayer: database },
  );
  const threads = ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    Layer.provideMerge(Layer.merge(orchestration, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(stores))),
    Layer.provideMerge(stores),
  );
  return ThreadCopy.layer.pipe(
    Layer.provideMerge(ThreadImportService.layer),
    Layer.provideMerge(threads),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({
          getById: (projectId) =>
            Effect.succeedSome({
              id: projectId,
              workspaceRoot: workspace,
              deletedAt: null,
            } as never),
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () => Effect.succeed(null),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:laptop")),
        }),
        Layer.effect(AssetSigner.AssetSigner, PayloadSigner.fromSecret(new Uint8Array(32))),
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-copy-turn-" })),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
};

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(
      (projection: OrchestrationV2ThreadProjection) =>
        projection.runs.length > 0 &&
        projection.runs.every(
          (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
        ),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

const send = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  text: string,
) =>
  orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:send:${threadId}:${text.length}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}:${text.length}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });

it.live("gives a copy's first Codex turn the copied conversation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-copy-turn-" });
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const copies = yield* ThreadCopy.ThreadCopy;
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:create:source"),
          threadId: source,
          projectId: sourceProject,
          title: "Flaky login test",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* send(orchestrator, source, "SOURCE_QUESTION: remember the codeword PERSIMMON.");
        yield* idle(orchestrator, source);

        const exported = yield* copies.exportThread(owner, { threadId: source, withCode: false });
        const { threadId } = yield* copies.importThread(owner, {
          source: exported.source,
          copyId: "copy-codex",
          projectId: targetProject,
          title: exported.title,
          modelSelection: exported.modelSelection,
          runtimeMode: exported.runtimeMode,
          interactionMode: exported.interactionMode,
          messages: exported.messages,
        });
        const before = (yield* Ref.get(captured)).length;
        yield* send(orchestrator, threadId, "What was the codeword?");
        const copy = yield* idle(orchestrator, threadId);

        expect(copy.thread.historyOrigin).toBe("v1_import");
        expect(copy.runs.at(-1)?.status).toBe("completed");
        const [firstTurn] = (yield* Ref.get(captured)).slice(before);
        expect(firstTurn?.threadId).toBe(threadId);
        expect(firstTurn?.text).toContain("SOURCE_QUESTION: remember the codeword PERSIMMON.");
        expect(firstTurn?.text).toContain("What was the codeword?");
      }).pipe(Effect.provide(layerFor(workspace, captured)));
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
