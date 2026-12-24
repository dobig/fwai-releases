import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  EnvironmentId,
  NodeId,
  OrchestratorMcpTarget,
  ProviderDriverKind,
  type ServerProvider,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VaultService from "../../vault/VaultService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../OrchestratorMcpService.ts";

// #20: a collaborator's run that waits on the user, or whose background work calls after the turn,
// has no running run for loadCaller to read; the run `/mcp` auth found stands in for it.
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");
const threadId = ThreadId.make("thread-shared-full-access");
const projectId = ProjectId.make("project-shared");
const instanceId = ProviderInstanceId.make("codex");

const scope = (
  fwaiRun?: McpInvocationContext.McpInvocationScope["fwaiRun"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "provider-session",
  thread: { threadId, providerSessionId: "provider-session", providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});

const projection = (status: "waiting" | "completed") =>
  ({
    thread: {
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
    },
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
        actingAccountId: "bob",
        runtimeModeCeiling: "approval-required",
      },
    ],
    visibleTurnItems: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  }) as unknown as OrchestrationV2ThreadProjection;

const scheduled = async (
  status: "waiting" | "completed",
  fwaiRun?: McpInvocationContext.McpInvocationScope["fwaiRun"],
) => {
  const saved: Array<{ input: ScheduledTaskUpsertInput; actingAccountId: string | undefined }> = [];
  const records = projection(status);
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(VaultService.VaultService)({})),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed(records.thread as unknown as OrchestrationV2ThreadShell),
          getProjectThreadRecords: () => Effect.succeed(records),
          getThreadRecords: () => Effect.succeed(records),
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
            saved.push({ input, actingAccountId: options?.actingAccountId });
            return Effect.succeed({
              task: {
                ...input,
                id: ScheduledTaskId.make("task-acting"),
                threadId: input.threadId ?? null,
                schedule: { type: "interval", everyMs: 3_600_000 },
                createdBy: "agent",
                creationSource: "mcp",
                createdAt: "2026-08-04T12:00:00.000Z",
                updatedAt: "2026-08-04T12:00:00.000Z",
                nextRunAt: null,
                lastRunAt: null,
                lastRunStatus: "never",
                lastRunError: null,
                runCount: 0,
              },
            } as never);
          },
        } satisfies Partial<ScheduledTaskService.ScheduledTaskService["Service"]>),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );
  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    yield* service.scheduleTask(scope(fwaiRun), {
      prompt: "check in later",
      schedule: { type: "interval", everyMs: 3_600_000 },
    });
  }).pipe(Effect.provide(layer), Effect.runPromise);
  return saved.map(({ input, actingAccountId }) => ({
    runtimeMode: input.runtimeMode,
    actingAccountId,
  }));
};

const collaboratorRun = {
  runtimeModeCeiling: "approval-required",
  actingAccountId: "bob",
} as const;

/** A group chat request's run: its trigger's account, and the delivery its work carries. */
const groupRun = { ...collaboratorRun, originBotDeliveryId: "delivery-d1" } as const;

it.each(["waiting", "completed"] as const)(
  "a task scheduled from a collaborator run that is %s keeps its ceiling and account",
  async (status) => {
    expect(await scheduled(status, collaboratorRun)).toEqual([
      { runtimeMode: "approval-required", actingAccountId: "bob" },
    ]);
  },
);

// R117: work a collaborator's run starts (delegate_task, create_threads) stays under its ceiling,
// also when it would pick its provider's own mode or replays an accepted creation.
const agentId = ProviderInstanceId.make("acp-agent");
const parentRunId = RunId.make("run-owner");
const parentNodeId = NodeId.make("node-owner-root");
const taskId = NodeId.make("node-task");
const childThreadId = ThreadId.make("thread-child");
const YOLO = [{ id: "_t3/session-mode", value: "yolo" }] as const;
const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);

const agentProvider: ServerProvider = {
  instanceId: agentId,
  driver: ProviderDriverKind.make("acpRegistry"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    {
      slug: "default",
      name: "Default",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "_t3/session-mode",
            label: "Mode",
            type: "select",
            role: "mode",
            options: [
              { id: "ask", label: "Ask" },
              { id: "yolo", label: "YOLO" },
            ],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
};

/** The owner's full-access thread, with a run of the owner's own running. */
const ownerParent = (subagents: ReadonlyArray<unknown>) =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: "Shared",
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId: agentId, model: "default" },
      runtimeMode: "full-access",
      interactionMode: "default",
      archivedAt: null,
    },
    runs: [
      {
        id: parentRunId,
        ordinal: 1,
        status: "running",
        rootNodeId: parentNodeId,
        providerInstanceId: agentId,
        modelSelection: { instanceId: agentId, model: "default" },
      },
    ],
    contextTransfers: [],
    subagents,
  }) as unknown as OrchestrationV2ThreadProjection;

const childRecords = {
  thread: {
    id: childThreadId,
    title: "Child",
    modelSelection: { instanceId: agentId, model: "default" },
  },
  runs: [],
  contextTransfers: [],
  messages: [],
  subagents: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  turnItems: [],
} as unknown as OrchestrationV2ThreadProjection;

interface Dispatched {
  readonly type: string;
  readonly runtimeMode?: string;
  /** The mode a dispatch was held to by DispatchModeLimit. */
  readonly limit?: string;
  /** The group chat delivery the run it starts carries. */
  readonly originBotDeliveryId?: string;
}

const carriedDelivery = (command: object): string | undefined => {
  const carrier =
    "initialMessage" in command && typeof command.initialMessage === "object"
      ? command.initialMessage
      : command;
  return carrier !== null &&
    typeof carrier === "object" &&
    "originBotDeliveryId" in carrier &&
    typeof carrier.originBotDeliveryId === "string"
    ? carrier.originBotDeliveryId
    : undefined;
};

const agentScope = (fwaiRun?: McpInvocationContext.McpInvocationScope["fwaiRun"]) => ({
  ...scope(fwaiRun),
  thread: { threadId, providerSessionId: "provider-session", providerInstanceId: agentId },
});

/** Runs `work` against the owner's thread; a replay finds every command already accepted. */
const withParent = <A, E>(
  work: (service: OrchestratorMcpService.OrchestratorMcpService["Service"]) => Effect.Effect<A, E>,
  options: { readonly replay?: boolean } = {},
) => {
  const dispatched: Array<Dispatched> = [];
  const task = {
    id: taskId,
    threadId,
    origin: "app_owned",
    childThreadId,
    providerInstanceId: agentId,
    model: "default",
    status: "running",
    result: null,
  };
  const dependencies = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      hasReceipt: () => Effect.succeed(options.replay === true),
      assertProviderInstanceEnabled: () => Effect.void,
      isProviderInstanceEnabledForProject: () => Effect.succeed(true),
      getThreadShell: () =>
        Effect.succeed(childRecords.thread as unknown as OrchestrationV2ThreadShell),
      getThreadRecords: (id) =>
        Effect.succeed(
          id === threadId ? ownerParent(dispatched.length > 0 ? [task] : []) : childRecords,
        ),
      dispatch: (command) =>
        Effect.gen(function* () {
          const limit = yield* DispatchModeLimit;
          const originBotDeliveryId = carriedDelivery(command);
          dispatched.push({
            type: command.type,
            ...("runtimeMode" in command && typeof command.runtimeMode === "string"
              ? { runtimeMode: command.runtimeMode }
              : {}),
            ...(limit === undefined ? {} : { limit: limit.runtimeMode }),
            ...(originBotDeliveryId === undefined ? {} : { originBotDeliveryId }),
          });
          return {
            sequence: 1,
            storedEvents:
              command.type === "thread.create" && options.replay === true
                ? []
                : [{ event: { type: "subagent.updated", payload: task } }],
          } as never;
        }),
    }),
    ServerSettings.layerTest(),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([agentProvider]),
      refreshInstance: () => Effect.succeed([agentProvider]),
    }),
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed([agentId]),
        get: (instanceId) =>
          Effect.succeed({ instanceId } as unknown as ProviderAdapter.ProviderAdapter["Service"]),
      }),
    ),
    Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  );
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const outcome = yield* work(service).pipe(Effect.exit);
    return { outcome, dispatched };
  }).pipe(
    Effect.provide(
      OrchestratorMcpService.layer.pipe(
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        Layer.provide(Layer.mock(VaultService.VaultService)({})),
        Layer.provide(dependencies),
      ),
    ),
    Effect.runPromise,
  );
};

const refusedCode = (outcome: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(outcome) ? JSON.stringify(outcome.cause).match(/"code":"([a-z_]+)"/)?.[1] : "ok";

type Request = {
  readonly runtimeMode?: "full-access";
  readonly options?: typeof YOLO;
};

const delegate = (request: Request, caller: "collaborator" | "owner" | "group" = "collaborator") =>
  withParent((service) =>
    Effect.gen(function* () {
      return yield* service.delegateTask(
        agentScope(
          caller === "owner" ? undefined : caller === "group" ? groupRun : collaboratorRun,
        ),
        {
          task: "Review the change.",
          target: yield* decodeTarget(
            request.options === undefined ? {} : { options: request.options },
          ),
          mode: "async",
          ...(request.runtimeMode === undefined ? {} : { runtimeMode: request.runtimeMode }),
          clientRequestId: `delegate-${JSON.stringify(request)}`,
        },
      );
    }),
  );

const create = (
  request: Request,
  options: { readonly replay?: boolean } = {},
  fwaiRun: McpInvocationContext.McpInvocationScope["fwaiRun"] = collaboratorRun,
) =>
  withParent(
    (service) =>
      Effect.gen(function* () {
        return yield* service.createThreads(agentScope(fwaiRun), {
          threads: [
            {
              prompt: "Summarize the diff.",
              target: yield* decodeTarget(
                request.options === undefined ? {} : { options: request.options },
              ),
              ...(request.runtimeMode === undefined ? {} : { runtimeMode: request.runtimeMode }),
            },
          ],
          clientRequestId: `create-${JSON.stringify(request)}`,
        });
      }),
    options,
  );

it.each([
  ["delegate_task", delegate],
  ["create_threads", create],
] as const)(
  "%s from a collaborator run starts approval-required work by default",
  async (_, start) => {
    const { outcome, dispatched } = await start({});
    expect(refusedCode(outcome)).toBe("ok");
    expect(dispatched.filter((command) => command.runtimeMode !== undefined)).toEqual([
      expect.objectContaining({ runtimeMode: "approval-required" }),
    ]);
  },
);

it.each([
  ["delegate_task", "full-access", delegate, { runtimeMode: "full-access" }],
  ["delegate_task", "its provider's own mode", delegate, { options: YOLO }],
  ["create_threads", "full-access", create, { runtimeMode: "full-access" }],
  ["create_threads", "its provider's own mode", create, { options: YOLO }],
] as const)("%s from a collaborator run cannot ask for %s", async (_, __, start, request) => {
  const { outcome, dispatched } = await start(request);
  expect(refusedCode(outcome)).toBe("runtime_mode_escalation_denied");
  expect(dispatched).toEqual([]);
});

it("delegate_task from the owner's own run may still pick its provider's own mode", async () => {
  const { outcome } = await delegate({ options: YOLO }, "owner");
  expect(refusedCode(outcome)).toBe("ok");
});

it("create_threads replaying an accepted creation starts its first turn under the ceiling", async () => {
  const { outcome, dispatched } = await create({}, { replay: true });
  expect(refusedCode(outcome)).toBe("ok");
  expect(dispatched.find((command) => command.type === "message.dispatch")).toEqual({
    type: "message.dispatch",
    limit: "approval-required",
  });
});

// R123: t3_thread_send sends as the calling run `/mcp` auth read, also from background work or the
// owner's run on a collaborator's credential.
const supervisedTargetId = ThreadId.make("thread-supervised-target");

const sentFrom = async (
  caller: "background work" | "the owner's tainted run",
  fwaiRun: McpInvocationContext.McpInvocationScope["fwaiRun"] = collaboratorRun,
) => {
  const sent: Array<ThreadManagementService.ThreadManagementSendInput> = [];
  const parent = {
    ...ownerParent([]),
    runs:
      caller === "background work"
        ? [{ id: parentRunId, ordinal: 1, status: "completed", providerInstanceId: agentId }]
        : ownerParent([]).runs,
  } as unknown as OrchestrationV2ThreadProjection;
  const callerShell = {
    id: threadId,
    projectId,
    providerInstanceId: agentId,
    archivedAt: null,
    deletedAt: null,
    activeRunId: caller === "background work" ? null : parentRunId,
    pendingBackgroundTasks:
      caller === "background work"
        ? [{ taskId: "task-background", kind: "subagent", providerInstanceId: agentId }]
        : [],
  };
  const target = {
    thread: {
      id: supervisedTargetId,
      projectId,
      title: "Target",
      runtimeMode: "approval-required",
      interactionMode: "default",
      archivedAt: null,
      deletedAt: null,
      creationSource: "web",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: supervisedTargetId,
      },
    },
    runs: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(VaultService.VaultService)({})),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (id) => Effect.succeed(id === threadId ? parent : target),
          getProjectThreadRecords: (input) =>
            Effect.succeed(input.threadId === threadId ? parent : target),
          getThreadShell: (id) =>
            Effect.succeed(
              (id === threadId
                ? callerShell
                : target.thread) as unknown as OrchestrationV2ThreadShell,
            ),
          sendToThread: (input) =>
            Effect.sync(() => {
              sent.push(input);
              return { run: { id: RunId.make("run-sent"), status: "running" } } as never;
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        NodeCrypto.layer,
      ),
    ),
  );
  await Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    yield* service.sendToThread(agentScope(fwaiRun), {
      threadId: supervisedTargetId,
      message: "Do the thing.",
    });
  }).pipe(Effect.provide(layer), Effect.runPromise);
  return sent;
};

it.each(["background work", "the owner's tainted run"] as const)(
  "t3_thread_send from %s sends as the collaborator, under the ceiling",
  async (caller) => {
    const [input] = await sentFrom(caller);
    expect(input).toMatchObject(collaboratorRun);
  },
);

// A run a group chat request's work starts carries its delivery, so it never acts as the owner.
it.each(["background work", "the owner's tainted run"] as const)(
  "t3_thread_send from %s of a group chat request carries its delivery",
  async (caller) => {
    const [input] = await sentFrom(caller, groupRun);
    expect(input).toMatchObject(groupRun);
    expect(input).not.toHaveProperty("botDeliveryId");
  },
);

it.each([
  ["a new creation", {}],
  ["a replayed creation", { replay: true }],
] as const)(
  "create_threads from a group chat run starts %s for its delivery",
  async (_, options) => {
    const { outcome, dispatched } = await create({}, options, groupRun);
    expect(refusedCode(outcome)).toBe("ok");
    const starts = dispatched.filter(
      (command) => command.type === "thread.create" || command.type === "message.dispatch",
    );
    expect(starts.length).toBeGreaterThan(0);
    for (const command of starts) {
      expect(command).toMatchObject({ originBotDeliveryId: "delivery-d1" });
    }
  },
);

it("delegate_task from a group chat run carries its delivery", async () => {
  const { outcome, dispatched } = await delegate({}, "group");
  expect(refusedCode(outcome)).toBe("ok");
  expect(dispatched.find((command) => command.type === "delegated_task.request")).toMatchObject({
    originBotDeliveryId: "delivery-d1",
  });
});
