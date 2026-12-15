import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vite-plus/test";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VaultService from "../vault/VaultService.ts";
import type { FwaiCallerRun } from "./fwai/chatBotCaller.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

// fwai: who work an agent starts acts for. A collaborator's run (#20) is not always running when
// its session calls: it may wait on an approval, or its background work may call after the turn.

const projectId = ProjectId.make("project-fwai-caller");
const threadId = ThreadId.make("thread-fwai-caller");
const instanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-12-05T12:00:00.000Z");

const thread = {
  id: threadId,
  projectId,
  title: "Shared",
  createdBy: "user",
  creationSource: "mcp",
  modelSelection: { instanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  archivedAt: null,
  deletedAt: null,
  providerInstanceId: instanceId,
  createdAt: now,
  updatedAt: now,
};

const scopeOf = (fwaiRun: FwaiCallerRun | undefined): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-fwai-caller"),
  requestNamespace: "session-fwai-caller",
  thread: { threadId, providerSessionId: "session-fwai-caller", providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});

/** The account `schedule_task` saved the task for, with the thread's runs as given. */
const savedAccount = async (
  status: "waiting" | "completed",
  fwaiRun: FwaiCallerRun | undefined,
) => {
  const projection = {
    thread,
    runs: [
      {
        id: RunId.make("run-collaborator"),
        ordinal: 1,
        status,
        modelSelection: { instanceId, model: "gpt-5.4" },
        providerInstanceId: instanceId,
        requestedAt: now,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
        actingAccountId: "mallory",
      },
    ],
    visibleTurnItems: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  const saved: Array<string | undefined> = [];
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(VaultService.VaultService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(thread as unknown as OrchestrationV2ThreadShell),
          getProjectThreadRecords: () => Effect.succeed(projection),
          getThreadRecords: () => Effect.succeed(projection),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ id: projectId } as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          upsert: (input, options) => {
            saved.push(options?.actingAccountId);
            return Effect.succeed({
              task: {
                ...input,
                sendMode: input.sendMode ?? "queue",
                gateScript: input.gateScript ?? undefined,
                id: ScheduledTaskId.make("task-fwai-caller"),
                threadId: input.threadId ?? null,
                schedule: { type: "interval", everyMs: 3_600_000 },
                createdBy: "agent",
                creationSource: "mcp",
                createdAt: "2026-12-05T12:00:00.000Z",
                updatedAt: "2026-12-05T12:00:00.000Z",
                nextRunAt: null,
                lastRunAt: null,
                lastRunStatus: "never",
                lastRunError: null,
                runCount: 0,
              },
            });
          },
        } satisfies Partial<ScheduledTaskService.ScheduledTaskService["Service"]>),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        NodeCrypto.layer,
      ),
    ),
  );
  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    yield* service.scheduleTask(scopeOf(fwaiRun), {
      prompt: "check in later",
      schedule: { type: "interval", everyMs: 3_600_000 },
    });
  }).pipe(Effect.provide(layer), Effect.runPromise);
  return saved;
};

it("a collaborator's task stays theirs while their run waits on an approval", async () => {
  expect(await savedAccount("waiting", { actingAccountId: "mallory" })).toEqual(["mallory"]);
});

it("a collaborator's task stays theirs when their background work calls after the turn", async () => {
  expect(await savedAccount("completed", { actingAccountId: "mallory" })).toEqual(["mallory"]);
});

it("the owner's own calls still save tasks for nobody but the owner", async () => {
  expect(await savedAccount("completed", undefined)).toEqual([undefined]);
});
