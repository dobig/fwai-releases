import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VaultService from "../vault/VaultService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

// A delegated child of a run under a ceiling (a group chat's, or a collaborator's) gets no
// broader runtime mode than that ceiling, though the parent thread itself runs in full access.

const parentThreadId = ThreadId.make("thread:ceiling-parent");
const childThreadId = ThreadId.make("thread:ceiling-child");
const parentRunId = RunId.make("run:ceiling-parent");
const parentNodeId = NodeId.make("node:ceiling-root");
const taskId = NodeId.make("node:ceiling-task");
const projectId = ProjectId.make("project:ceiling");
const codexInstanceId = ProviderInstanceId.make("codex");
const workspaceRoot = "/work/ceiling";

const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:ceiling"),
  requestNamespace: "provider-session:ceiling",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:ceiling",
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  fwaiRun: {
    originBotDeliveryId: "delivery-1",
    runtimeModeCeiling: "approval-required",
    groupChat: {
      threadId: parentThreadId,
      projectId,
      worktreePath: null,
      runtimeMode: "approval-required",
    },
  },
};

const codex: ServerProvider = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-05T00:00:00.000Z",
  models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  // Already scanned, so capabilities read it as is.
  workspaceSnapshots: [
    {
      cwd: workspaceRoot,
      checkedAt: "2026-12-05T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
    },
  ],
};

const parentProjection = (subagents: ReadonlyArray<unknown>) =>
  ({
    thread: {
      id: parentThreadId,
      projectId,
      title: "Parent",
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      worktreePath: null,
    },
    runs: [
      {
        id: parentRunId,
        ordinal: 1,
        status: "running",
        rootNodeId: parentNodeId,
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      },
    ],
    contextTransfers: [],
    subagents,
  }) as unknown as OrchestrationV2ThreadProjection;

const childProjection = {
  thread: { id: childThreadId, title: "Child" },
  runs: [],
  contextTransfers: [],
  messages: [],
  subagents: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  turnItems: [],
} as unknown as OrchestrationV2ThreadProjection;

const harness = (commands: Array<unknown>) => {
  const task = {
    id: taskId,
    threadId: parentThreadId,
    origin: "app_owned",
    childThreadId,
    providerInstanceId: codexInstanceId,
    model: "gpt-5.4",
    status: "running",
    result: null,
  };
  return OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(commands.length > 0 ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([codex]),
          refreshInstance: () => Effect.succeed([codex]),
          refreshWorkspaceSnapshot: () => Effect.succeed([codex]),
        }),
        Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            list: () => Effect.succeed([codexInstanceId]),
            get: (instanceId) =>
              Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"]),
          }),
        ),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ id: projectId, workspaceRoot } as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(VaultService.VaultService)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ),
    ),
  );
};

it.effect("a delegated child of a run under a ceiling starts no broader than it", () =>
  Effect.gen(function* () {
    const commands: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      yield* service.delegateTask(scope, {
        task: "Review the change.",
        mode: "async",
        clientRequestId: "ceiling-child",
      });
      assert.strictEqual(
        (commands[0] as { readonly runtimeMode: string }).runtimeMode,
        "approval-required",
      );
      const broader = yield* service
        .delegateTask(scope, {
          task: "Review the change in full access.",
          mode: "async",
          runtimeMode: "full-access",
          clientRequestId: "ceiling-broader",
        })
        .pipe(Effect.flip);
      assert.include(broader.message, "full-access");
    }).pipe(Effect.provide(harness(commands)));
  }),
);

it.effect("capabilities report the calling run's ceiling, not the thread's full access", () =>
  Effect.gen(function* () {
    const commands: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const capabilities = yield* service.capabilities(scope, {});
      assert.strictEqual(capabilities.runtimeMode, "approval-required");
    }).pipe(Effect.provide(harness(commands)));
  }),
);
