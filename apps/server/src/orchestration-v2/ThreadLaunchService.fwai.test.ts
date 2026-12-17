import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  FwaiLocalDeviceId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapter.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { layerProviderEventIngestor } from "./fwai/fwaiIngestor.testkit.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";

// fwai (#20): a thread launched for a collaborator (a scheduled task they saved, a linked task)
// commits its first run acting for them and under their ceiling, in the same thread.create.

const projectId = ProjectId.make("project:launch-acting");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1-codex" };
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;
const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
  { name: "thread-launch-acting" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
);
const layerSettings = ServerSettings.layerTest();
const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
const layerThreads = ThreadManagement.layer.pipe(
  Layer.provide(layerOrchestrator),
  Layer.provide(layerSettings),
  Layer.provide(layerReceipts),
);
const layerTest = Layer.mergeAll(
  ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorktreeSetupTracker.layer,
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
        Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(true),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome(project),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          repositoryRoot: () => Effect.succeed(project.workspaceRoot),
          currentBranch: () => Effect.succeed(null),
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
        }),
        Layer.mock(TextGeneration.TextGeneration)({}),
        Layer.mock(TaskFolders.TaskFolders)({
          plan: () => Effect.succeed(null),
          find: () => Effect.succeed(null),
        }),
        layerSettings,
        ProviderRegistryMock.layer(),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
        }),
        layerThreads,
        layerReceipts,
        layerOrchestrator,
        ProjectionStore.layer.pipe(Layer.provide(Layer.merge(layerDatabase, NodeCrypto.layer))),
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        layerProviderEventIngestor("thread-launch-acting").pipe(
          Layer.provide(Layer.merge(layerOrchestrator, layerDatabase)),
        ),
        NodeServices.layer,
      ),
    ),
  ),
  layerThreads,
).pipe(Layer.provideMerge(NodeCrypto.layer));

const launch = (thread: string, acting: Partial<ThreadLaunch.ThreadLaunchInput>) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make(thread);
    yield* (yield* ThreadLaunch.ThreadLaunchService).launch({
      commandId: CommandId.make(`launch:${thread}`),
      threadId,
      projectId,
      title: "Launched",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { messageId: MessageId.make(`first:${thread}`), text: "Go", attachments: [] },
      createdBy: "agent",
      creationSource: "mcp",
      ...acting,
    });
    return yield* (yield* ThreadManagement.ThreadManagementService).getThreadRecords(threadId, [
      "runs",
    ]);
  });

it.effect("commits a collaborator's launched thread with a first run acting for them", () =>
  Effect.gen(function* () {
    const { runs } = yield* launch("thread:launch-collaborator", {
      actingAccountId: "gateway-user-1",
      runtimeModeCeiling: "approval-required",
    });
    assert.deepEqual(
      runs.map((run) => [run.actingAccountId, run.runtimeModeCeiling]),
      [["gateway-user-1", "approval-required"]],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves an owner's launched thread acting for the owner", () =>
  Effect.gen(function* () {
    const { runs } = yield* launch("thread:launch-owner", {});
    assert.deepEqual(
      runs.map((run) => [run.actingAccountId, run.runtimeModeCeiling]),
      [[undefined, undefined]],
    );
  }).pipe(Effect.provide(layerTest)),
);

// fwai: a phone's new cloud thread names the computer for its first turn at launch.
it.effect("runs a launched thread's first turn on the computer it names, and remembers it", () =>
  Effect.gen(function* () {
    const mac = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
    const picked = yield* launch("thread:launch-local-target", { localTarget: mac });
    assert.deepEqual(
      picked.runs.map((run) => run.localTarget),
      [mac],
    );
    assert.strictEqual(picked.thread.fwaiLocalTarget, mac);
    const none = yield* launch("thread:launch-no-local-target", {});
    assert.deepEqual(
      none.runs.map((run) => run.localTarget),
      [undefined],
    );
    assert.strictEqual(none.thread.fwaiLocalTarget, undefined);
  }).pipe(Effect.provide(layerTest)),
);
