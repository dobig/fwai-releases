import { expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  type RuntimeMode,
  RuntimeRequestId,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as CheckpointDiffQuery from "../../checkpointing/CheckpointDiffQuery.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { newOpenedThread } from "../../personalAgent/agentOpenedThreads.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as ThreadWorkspaceService from "../../project/ThreadWorkspaceService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as ThreadRollback from "./threadRollback.ts";
import { _forTests } from "./threadToolActions.ts";

const environmentId = EnvironmentId.make("fwai-thread-tools-environment");
const targetId = ThreadId.make("fwai-thread-tools-target");
const instanceId = ProviderInstanceId.make("codex");
const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const scopeFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `fwai-thread-tools:${threadId}`,
  thread: { threadId, providerSessionId: `session:${threadId}`, providerInstanceId: instanceId },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "fwai-thread-tools", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fwai-thread-tools", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const idleShell = (
  id: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null }),
  status: "idle",
  ...overrides,
});

const codex: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: ["gpt-5", "gpt-5.1"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
};

const diffCalls: Array<unknown> = [];

const layerDiffQuery = Layer.succeed(
  CheckpointDiffQuery.CheckpointDiffQuery,
  CheckpointDiffQuery.CheckpointDiffQuery.of({
    getTurnDiff: (input) =>
      Effect.sync(() => {
        diffCalls.push({ kind: "turn", ...input });
        return { ...input, diff: `diff ${input.fromTurnCount}..${input.toTurnCount}` };
      }),
    getFullThreadDiff: (input) =>
      Effect.sync(() => {
        diffCalls.push({ kind: "full", ...input });
        return {
          threadId: input.threadId,
          fromTurnCount: 0,
          toTurnCount: input.toTurnCount,
          diff: `diff 0..${input.toTurnCount}`,
        };
      }),
  }),
);

const layerSupport = Layer.mergeAll(layerDiffQuery, FetchHttpClient.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(DocumentText.layer, ThreadWorkspaceService.layer).pipe(
      Layer.provideMerge(
        McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "fwai-thread-tools-",
          name: "fwai-thread-tools",
          providerRegistry: ProviderRegistryMock.layer([codex]),
          environmentDescriptor: {
            environmentId,
            label: "Test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          },
        }),
      ),
    ),
  ),
);

/** The project every seeded thread belongs to, which in-thread search reads its folder from. */
const layerProject = Layer.effectDiscard(
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:fwai-thread-tools"),
      aggregateKind: "project",
      aggregateId: McpToolAccessTestkit.liveThreadShell(ThreadId.make("any")).projectId,
      occurredAt: "2026-01-01T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: McpToolAccessTestkit.liveThreadShell(ThreadId.make("any")).projectId,
        title: "acme",
        workspaceRoot: "/home/user/acme",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
  }),
);

const layerServer = Layer.mergeAll(
  McpHttpServer.layerThreadToolkit,
  McpHttpServer.layerOrchestratorToolkit,
  McpHttpServer.toolkitRegistration(ThreadRollback.ThreadRollbackToolkit, ThreadRollback.layer),
  layerProject,
).pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer), Layer.provideMerge(layerSupport));

let activeCaller = ThreadId.make("fwai-thread-tools-no-caller");

const call = Effect.fn("test.call")(function* (
  name: string,
  args: Record<string, unknown>,
  caller: ThreadId = activeCaller,
  fwaiRun?: McpInvocationContext.McpInvocationScope["fwaiRun"],
) {
  const server = yield* McpServer.McpServer;
  return yield* server.callTool({ name: agentMcpToolName(name), arguments: args }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      ...scopeFor(caller),
      fwaiRun,
    }),
    Effect.provideService(McpSchema.McpServerClient, client),
  );
});

/** The structured result of a call that must succeed. */
const ok = Effect.fn("test.ok")(function* (
  name: string,
  args: Record<string, unknown>,
  caller?: ThreadId,
) {
  const result = yield* call(name, args, caller);
  expect(result.isError, JSON.stringify(result.content)).toBe(false);
  return result.structuredContent as Record<string, unknown>;
});

const failure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? text.text : undefined;
};

const write = Effect.fn("test.write")(function* (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({ events });
});

let seedCount = 0;
const seedThreads = Effect.fn("test.seedThreads")(function* (
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
) {
  yield* write(
    shells.map((shell) => ({
      id: EventId.make(`seed:thread:${shell.id}:${seedCount++}`),
      type: "thread.created" as const,
      threadId: shell.id,
      occurredAt: shell.createdAt,
      payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
    })),
  );
});

/** A calling thread whose run is live, as an agent's own thread is while it calls a tool. */
const liveCaller = Effect.fn("test.liveCaller")(function* (
  name: string,
  runtimeMode: RuntimeMode = "full-access",
) {
  const id = ThreadId.make(`fwai-thread-tools-caller-${name}`);
  const runId = RunId.make(`run:caller:${name}`);
  const shell = McpToolAccessTestkit.liveThreadShell(id, { runtimeMode, activeRunId: runId });
  yield* seedThreads([shell]);
  yield* write([
    {
      id: EventId.make(`seed:caller-run:${name}`),
      type: "run.created",
      threadId: id,
      runId,
      occurredAt: EPOCH,
      payload: {
        id: runId,
        threadId: id,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`msg:caller:${name}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: EPOCH,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
  ]);
  activeCaller = id;
  return id;
});

const shellOf = Effect.fn("test.shellOf")(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId);
  if (shell === null) return yield* Effect.die(`no shell for ${threadId}`);
  return shell;
});

const projectionOf = Effect.fn("test.projectionOf")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  return yield* projections.getThreadProjection(threadId);
});

it.layer(layerServer)("fwai thread tool actions", (it) => {
  it.effect("agents see the new tool and the extended tools by their fwai_code_ names", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name);
      expect(ThreadRollback.FWAI_THREAD_ROLLBACK_TOOL).toBe("fwai_thread_rollback");
      expect(names).toContain("fwai_code_thread_rollback");
      expect(names).not.toContain("fwai_thread_rollback");
      for (const extended of [
        "fwai_code_thread_organize",
        "fwai_code_thread_configure",
        "fwai_code_queue",
        "fwai_code_pending_request",
        "fwai_code_thread_read",
        "fwai_code_thread_search",
        "schedule_task",
      ]) {
        expect(names).toContain(extended);
      }
    }),
  );

  it.effect("organize tags, toggles auto-settle, marks read and shows it in status", () =>
    Effect.gen(function* () {
      yield* liveCaller("organize");
      yield* seedThreads([idleShell(targetId)]);
      // mark_unread needs a finished run to point the unread marker at.
      yield* write([
        {
          id: EventId.make("seed:organize:run"),
          type: "run.created",
          threadId: targetId,
          runId: RunId.make("run:organize"),
          occurredAt: EPOCH,
          payload: {
            id: RunId.make("run:organize"),
            threadId: targetId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg:organize"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: EPOCH,
            startedAt: EPOCH,
            completedAt: EPOCH,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ]);
      const status = () => ok("t3_thread_organize", { action: "status", threadId: targetId });
      expect(yield* status()).toMatchObject({ tags: [], autoSettle: true, lastVisitedAt: null });

      yield* ok("t3_thread_organize", { action: "tag", threadId: targetId, tag: "release" });
      expect((yield* status()).tags).toEqual(["release"]);
      yield* ok("t3_thread_organize", { action: "untag", threadId: targetId, tag: "release" });
      expect((yield* status()).tags).toEqual([]);

      yield* ok("t3_thread_organize", { action: "disable_auto_settle", threadId: targetId });
      expect((yield* status()).autoSettle).toBe(false);
      yield* ok("t3_thread_organize", { action: "enable_auto_settle", threadId: targetId });
      expect((yield* status()).autoSettle).toBe(true);

      yield* ok("t3_thread_organize", { action: "mark_read", threadId: targetId });
      const visited = (yield* status()).lastVisitedAt;
      expect(visited).not.toBeNull();
      expect((yield* shellOf(targetId)).lastVisitedAt).not.toBeNull();
      yield* ok("t3_thread_organize", { action: "mark_unread", threadId: targetId });
      expect((yield* status()).lastVisitedAt).not.toBe(visited);

      const missingTag = yield* call("t3_thread_organize", { action: "tag", threadId: targetId });
      expect(failure(missingTag)).toContain("`tag`");
    }),
  );

  it.effect("organize reorders pinned and active threads next to a named thread", () =>
    Effect.gen(function* () {
      const a = ThreadId.make("fwai-thread-tools-pin-a");
      const b = ThreadId.make("fwai-thread-tools-pin-b");
      const x = ThreadId.make("fwai-thread-tools-active-x");
      const y = ThreadId.make("fwai-thread-tools-active-y");
      yield* liveCaller("reorder");
      yield* seedThreads([
        idleShell(a),
        idleShell(b),
        idleShell(x, { createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z") }),
        idleShell(y, { createdAt: DateTime.makeUnsafe("2026-01-03T00:00:00.000Z") }),
      ]);
      yield* ok("t3_thread_organize", { action: "pin", threadId: a });
      yield* ok("t3_thread_organize", { action: "pin", threadId: b });
      const pinKey = (id: ThreadId) => shellOf(id).pipe(Effect.map((shell) => shell.pinOrderKey!));
      const above = (upper: ThreadId, lower: ThreadId) =>
        Effect.gen(function* () {
          return (yield* pinKey(upper)) < (yield* pinKey(lower));
        });
      expect(yield* above(b, a)).toBe(true);

      yield* ok("t3_thread_organize", { action: "reorder", threadId: a, placeBeforeThreadId: b });
      expect(yield* above(a, b)).toBe(true);
      yield* ok("t3_thread_organize", { action: "reorder", threadId: a, placeAfterThreadId: b });
      expect(yield* above(b, a)).toBe(true);

      // y is newer, so it sorts above x until x is moved.
      const yKey = _forTests.impliedActiveOrderKey(yield* shellOf(y));
      expect(_forTests.impliedActiveOrderKey(yield* shellOf(x)) > yKey).toBe(true);
      yield* ok("t3_thread_organize", { action: "reorder", threadId: x, placeBeforeThreadId: y });
      expect((yield* shellOf(x)).activeOrderKey! < yKey).toBe(true);

      const acrossLists = yield* call("t3_thread_organize", {
        action: "reorder",
        threadId: x,
        placeBeforeThreadId: a,
      });
      expect(failure(acrossLists)).toContain("not in its list (Active)");
    }),
  );

  it.effect("organize moves the workspace through the workspace service and deletes", () =>
    Effect.gen(function* () {
      const doomed = ThreadId.make("fwai-thread-tools-doomed");
      yield* liveCaller("delete");
      yield* seedThreads([idleShell(doomed)]);
      const moved = yield* ok("t3_thread_organize", {
        action: "move_workspace",
        threadId: doomed,
        workspace: { type: "scratch" },
      });
      const shell = yield* shellOf(doomed);
      expect(shell.projectId).toBe(moved.projectId);
      expect(shell.projectId).not.toBe(McpToolAccessTestkit.liveThreadShell(doomed).projectId);

      yield* ok("t3_thread_organize", { action: "delete", threadId: doomed });
      const threads = yield* ThreadManagement.ThreadManagementService;
      expect((yield* threads.getThreadShell(doomed))?.deletedAt ?? "gone").not.toBeNull();
      const after = yield* call("t3_thread_organize", { action: "status", threadId: doomed });
      expect(failure(after)).toContain("not found");
    }),
  );

  it.effect("organize stops the thread's provider session, and then has none to stop", () =>
    Effect.gen(function* () {
      const live = ThreadId.make("fwai-thread-tools-live-session");
      yield* liveCaller("session");
      yield* seedThreads([idleShell(live)]);
      const now = yield* DateTime.now;
      yield* write([
        {
          id: EventId.make("seed:session:live"),
          type: "provider-session.attached",
          threadId: live,
          occurredAt: now,
          payload: {
            id: ProviderSessionId.make("session:live"),
            driver: "codex",
            providerInstanceId: instanceId,
            status: "ready",
            cwd: "/home/user/acme",
            model: "gpt-5",
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        } as OrchestrationV2DomainEvent,
      ]);
      expect(
        (yield* ok("t3_thread_organize", { action: "status", threadId: live })).providerSessions,
      ).toBe(1);
      expect(yield* ok("t3_thread_organize", { action: "stop_session", threadId: live })).toEqual({
        stoppedSessions: 1,
      });
      const sessions = (yield* projectionOf(live)).providerSessions;
      expect(sessions.every((session) => session.status === "stopped")).toBe(true);
      expect(yield* ok("t3_thread_organize", { action: "stop_session", threadId: live })).toEqual({
        stoppedSessions: 0,
      });
    }),
  );

  it.effect("configure switches modes, tools and the Gateway project, and reads them back", () =>
    Effect.gen(function* () {
      yield* liveCaller("configure");
      const configured = ThreadId.make("fwai-thread-tools-configured");
      yield* seedThreads([idleShell(configured)]);
      const read = () => ok("t3_thread_configure", { threadId: configured });
      expect(yield* read()).toMatchObject({
        runtimeMode: "full-access",
        interactionMode: "default",
        gatewayProjectId: null,
        limitRecovery: null,
      });

      yield* ok("t3_thread_configure", {
        threadId: configured,
        runtimeMode: "auto",
        interactionMode: "plan",
      });
      expect(yield* read()).toMatchObject({ runtimeMode: "auto", interactionMode: "plan" });
      yield* ok("t3_thread_configure", {
        threadId: configured,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      expect(yield* read()).toMatchObject({
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      yield* ok("t3_thread_configure", {
        threadId: configured,
        toolSwitches: { mcpServers: { github: false }, skills: { review: true } },
      });
      expect((yield* read()).toolOverrides).toEqual({
        mcpServers: { github: false },
        skills: { review: true },
      });
      yield* ok("t3_thread_configure", {
        threadId: configured,
        toolSwitches: { mcpServers: { github: null } },
      });
      expect((yield* read()).toolOverrides).toEqual({ skills: { review: true } });

      yield* ok("t3_thread_configure", { threadId: configured, gatewayProjectId: "proj-a" });
      expect((yield* read()).gatewayProjectId).toBe("proj-a");
      yield* ok("t3_thread_configure", { threadId: configured, gatewayProjectId: null });
      expect((yield* read()).gatewayProjectId).toBeNull();
    }),
  );

  it.effect("a configure call that fails leaves the window's permissions as they were", () =>
    Effect.gen(function* () {
      const window = yield* liveCaller("window");
      const runId = RunId.make("run:caller:window");
      yield* write([
        {
          id: EventId.make("seed:window:word"),
          type: "message.updated",
          threadId: window,
          occurredAt: EPOCH,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: MessageId.make("msg:window:word"),
            threadId: window,
            runId,
            nodeId: null,
            role: "user",
            text: "Approve it for me.",
            attachments: [],
            streaming: false,
            createdAt: EPOCH,
            updatedAt: EPOCH,
          },
        },
      ]);
      const opened = ThreadId.make("fwai-thread-tools-opened");
      yield* seedThreads([idleShell(opened, { runtimeMode: "approval-required" })]);
      const changes: Array<string> = [];
      const configure = (args: Record<string, unknown>) =>
        call("t3_thread_configure", { threadId: opened, ...args }, window, { runId }).pipe(
          Effect.provideService(PersonalAgentService.PersonalAgentService, {
            currentWindow: Effect.succeed(window),
            openedThread: () =>
              Effect.succeed(newOpenedThread({ threadId: opened, windowId: window, runId })),
            setManaged: () => Effect.sync(() => void changes.push("managed")),
            setTaskGrant: () => Effect.sync(() => void changes.push("grant")),
          } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
        );
      const word = { managed: true, approveForUser: true };
      for (const failing of [
        { limitRecovery: { autoResume: true } },
        {
          modelSelection: { instanceId: "no-such-provider", model: "gpt-5" },
          runtimeMode: "auto-accept-edits",
        },
      ]) {
        const failed = yield* configure({ ...word, ...failing });
        expect(failed.isError, JSON.stringify(failing)).toBe(true);
        expect(changes, JSON.stringify(failing)).toEqual([]);
        expect((yield* shellOf(opened)).runtimeMode).toBe("approval-required");
      }
      expect((yield* configure({ ...word, interactionMode: "plan" })).isError).toBe(false);
      expect(changes).toEqual(["managed", "grant"]);
    }),
  );

  it.effect("configure never sets a mode above the caller's", () =>
    Effect.gen(function* () {
      const cautious = ThreadId.make("fwai-thread-tools-caller-cautious");
      const low = ThreadId.make("fwai-thread-tools-low");
      yield* liveCaller("cautious", "auto");
      yield* seedThreads([idleShell(low, { runtimeMode: "approval-required" })]);
      const raised = yield* call(
        "t3_thread_configure",
        { threadId: low, runtimeMode: "full-access" },
        cautious,
      );
      expect(raised.isError).toBe(true);
      expect((yield* shellOf(low)).runtimeMode).toBe("approval-required");
    }),
  );

  it.effect("configure sets and clears usage-limit recovery on the run the limit stopped", () =>
    Effect.gen(function* () {
      const limited = ThreadId.make("fwai-thread-tools-limited");
      const runId = RunId.make("run:limited");
      const resetAt = "2099-01-01T00:00:00.000Z";
      yield* liveCaller("limited");
      yield* seedThreads([idleShell(limited)]);
      const notLimited = yield* call("t3_thread_configure", {
        threadId: limited,
        limitRecovery: { autoResume: true },
      });
      expect(failure(notLimited)).toContain("not stopped by a usage limit");

      yield* write([
        {
          id: EventId.make("seed:run:limited"),
          type: "run.created",
          threadId: limited,
          runId,
          occurredAt: EPOCH,
          payload: {
            id: runId,
            threadId: limited,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg:limited"),
            rootNodeId: NodeId.make("node:limited"),
            activeAttemptId: null,
            status: "failed",
            requestedAt: EPOCH,
            startedAt: EPOCH,
            completedAt: EPOCH,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make("seed:error:limited"),
          type: "turn-item.updated",
          threadId: limited,
          occurredAt: EPOCH,
          payload: {
            id: TurnItemId.make("item:limited"),
            threadId: limited,
            runId,
            nodeId: NodeId.make("node:limited"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: null,
            startedAt: EPOCH,
            completedAt: EPOCH,
            updatedAt: EPOCH,
            type: "error",
            failure: {
              class: "usage_limit",
              message: "Usage limit reached.",
              code: null,
              retryable: false,
              resetAt,
            },
          },
        } as OrchestrationV2DomainEvent,
      ]);
      yield* ok("t3_thread_configure", { threadId: limited, limitRecovery: { autoResume: true } });
      expect((yield* ok("t3_thread_configure", { threadId: limited })).limitRecovery).toMatchObject(
        {
          runId,
          resetAt,
          autoResume: true,
        },
      );
      yield* ok("t3_thread_configure", { threadId: limited, limitRecovery: null });
      expect((yield* ok("t3_thread_configure", { threadId: limited })).limitRecovery).toBeNull();
    }),
  );

  it.effect("thread_read view diff reads one run's turn or the whole thread", () =>
    Effect.gen(function* () {
      const changed = ThreadId.make("fwai-thread-tools-diff");
      const scopeId = CheckpointScopeId.make("scope:diff");
      yield* liveCaller("diff");
      yield* seedThreads([idleShell(changed)]);
      const runs = [1, 2].map((ordinal) => RunId.make(`run:diff:${ordinal}`));
      yield* write([
        {
          id: EventId.make("seed:diff:scope"),
          type: "checkpoint-scope.created",
          threadId: changed,
          occurredAt: EPOCH,
          payload: {
            id: scopeId,
            threadId: changed,
            runId: null,
            nodeId: NodeId.make("node:diff"),
            parentScopeId: null,
            providerThreadId: null,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: "/home/user/acme",
            createdAt: EPOCH,
          },
        },
        ...runs.flatMap((runId, index): ReadonlyArray<OrchestrationV2DomainEvent> => [
          {
            id: EventId.make(`seed:diff:run:${index}`),
            type: "run.created",
            threadId: changed,
            runId,
            occurredAt: EPOCH,
            payload: {
              id: runId,
              threadId: changed,
              ordinal: index + 1,
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "gpt-5" },
              providerThreadId: null,
              userMessageId: MessageId.make(`msg:diff:${index}`),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: EPOCH,
              startedAt: EPOCH,
              completedAt: EPOCH,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make(`seed:diff:checkpoint:${index}`),
            type: "checkpoint.captured",
            threadId: changed,
            occurredAt: EPOCH,
            payload: {
              id: CheckpointId.make(`checkpoint:diff:${index + 1}`),
              threadId: changed,
              scopeId,
              runId,
              nodeId: NodeId.make("node:diff"),
              parentCheckpointId: null,
              ordinalWithinScope: index + 1,
              appRunOrdinal: index + 1,
              ref: CheckpointRef.make(`refs/t3/checkpoints/diff/${index + 1}`),
              status: "ready",
              files: [],
              capturedAt: EPOCH,
            },
          } as OrchestrationV2DomainEvent,
        ]),
      ]);
      diffCalls.length = 0;
      const turn = yield* ok("t3_thread_read", { threadId: changed, view: "diff", runId: runs[1] });
      expect(turn).toMatchObject({ view: "diff", runId: runs[1], diff: "diff 1..2" });
      const whole = yield* ok("t3_thread_read", { threadId: changed, view: "diff" });
      expect(whole).toMatchObject({ view: "diff", runId: null, diff: "diff 0..2" });
      expect(diffCalls).toEqual([
        { kind: "turn", threadId: changed, fromTurnCount: 1, toTurnCount: 2 },
        { kind: "full", threadId: changed, toTurnCount: 2 },
      ]);

      const list = yield* ok("fwai_thread_rollback", { action: "list", threadId: changed });
      expect(list.checkpoints).toMatchObject([
        { turnCount: 1, conversationOnly: false },
        { turnCount: 2, conversationOnly: false },
      ]);
      // The rewind reaches the orchestrator, whose own checks need a live provider thread here.
      const rolledBack = yield* call("fwai_thread_rollback", {
        action: "rollback",
        threadId: changed,
        turnCount: 1,
        restoreFiles: false,
      });
      expect(failure(rolledBack)).toContain("No active provider thread exists for rollback.");
      const missing = yield* call("fwai_thread_rollback", {
        action: "rollback",
        threadId: changed,
        turnCount: 9,
      });
      expect(failure(missing)).toContain("no turn 9");
    }),
  );

  it.effect("rollback restores files by default only when the turn kept them", () =>
    Effect.gen(function* () {
      const rewound = ThreadId.make("fwai-thread-tools-rewind-default");
      const scopeId = CheckpointScopeId.make("scope:rewind-default");
      yield* liveCaller("rewind-default");
      yield* seedThreads([idleShell(rewound)]);
      const checkpoint = (
        ordinal: number,
        fields: { status: "ready" | "missing"; appRunOrdinal: number | null },
        conversationOnly?: true,
      ) =>
        ({
          id: EventId.make(`seed:rewind-default:checkpoint:${ordinal}`),
          type: "checkpoint.captured",
          threadId: rewound,
          occurredAt: EPOCH,
          payload: {
            id: CheckpointId.make(`checkpoint:rewind-default:${ordinal}`),
            threadId: rewound,
            scopeId,
            runId: null,
            nodeId: NodeId.make("node:rewind-default"),
            parentCheckpointId: null,
            ordinalWithinScope: ordinal,
            ref: CheckpointRef.make(`refs/t3/checkpoints/rewind-default/${ordinal}`),
            files: [],
            capturedAt: EPOCH,
            ...fields,
            ...(conversationOnly ? { conversationOnly } : {}),
          },
        }) as OrchestrationV2DomainEvent;
      yield* write([
        {
          id: EventId.make("seed:rewind-default:scope"),
          type: "checkpoint-scope.created",
          threadId: rewound,
          occurredAt: EPOCH,
          payload: {
            id: scopeId,
            threadId: rewound,
            runId: null,
            nodeId: NodeId.make("node:rewind-default"),
            parentScopeId: null,
            providerThreadId: null,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: "/home/user/acme",
            createdAt: EPOCH,
          },
        },
        checkpoint(0, { status: "missing", appRunOrdinal: null }),
        checkpoint(1, { status: "ready", appRunOrdinal: 1 }, true),
        checkpoint(2, { status: "ready", appRunOrdinal: 2 }),
      ]);
      const threads = yield* ThreadManagement.ThreadManagementService;
      const dispatched: Array<boolean | undefined> = [];
      const recording = ThreadManagement.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          if (command.type === "checkpoint.rollback") dispatched.push(command.restoreFiles);
          return threads.dispatch(command);
        },
      });
      const rollback = (args: Record<string, unknown>) =>
        call("fwai_thread_rollback", { action: "rollback", threadId: rewound, ...args }).pipe(
          Effect.provideService(ThreadManagement.ThreadManagementService, recording),
          Effect.map(failure),
        );

      // Each dispatched rewind stops at the orchestrator's live provider thread check.
      expect(yield* rollback({ turnCount: 0 })).toContain("No active provider thread");
      expect(yield* rollback({ turnCount: 1 })).toContain("No active provider thread");
      expect(yield* rollback({ turnCount: 2 })).toContain("No active provider thread");
      expect(yield* rollback({ turnCount: 0, restoreFiles: true })).toContain(
        "No active provider thread",
      );
      expect(yield* rollback({ turnCount: 1, restoreFiles: true })).toContain(
        "kept only the conversation",
      );
      expect(dispatched).toEqual([false, false, true, true]);
    }),
  );

  it.effect("thread_search with threadId finds matches inside that thread", () =>
    Effect.gen(function* () {
      const talky = ThreadId.make("fwai-thread-tools-search");
      yield* liveCaller("search");
      yield* seedThreads([idleShell(talky)]);
      const messageId = MessageId.make("msg:search");
      yield* write([
        {
          id: EventId.make("seed:search:message"),
          type: "message.updated",
          threadId: talky,
          occurredAt: EPOCH,
          payload: {
            id: messageId,
            threadId: talky,
            runId: null,
            nodeId: null,
            role: "user",
            text: "Please fix the flaky checkout test before Friday.",
            attachments: [],
            streaming: false,
            createdAt: EPOCH,
            updatedAt: EPOCH,
            createdBy: "user",
            creationSource: "web",
          },
        },
        {
          id: EventId.make("seed:search:item"),
          type: "turn-item.updated",
          threadId: talky,
          occurredAt: EPOCH,
          payload: {
            id: TurnItemId.make("item:search"),
            threadId: talky,
            runId: null,
            nodeId: NodeId.make("node:search"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: EPOCH,
            completedAt: EPOCH,
            updatedAt: EPOCH,
            type: "user_message",
            messageId,
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Please fix the flaky checkout test before Friday.",
            attachments: [],
          },
        } as OrchestrationV2DomainEvent,
      ]);
      const found = yield* ok("t3_thread_search", { threadId: talky, query: "flaky checkout" });
      expect(found.inThread).toMatchObject({
        threadId: talky,
        totalMatches: 1,
        matches: [{ entryId: messageId, count: 1, snippet: expect.stringContaining("flaky") }],
      });
      const none = yield* ok("t3_thread_search", { threadId: talky, query: "deploy" });
      expect(none.inThread).toMatchObject({ totalMatches: 0, matches: [] });
    }),
  );

  it.effect("pending_request lists approvals, denies one and dismisses a question", () =>
    Effect.gen(function* () {
      const asking = ThreadId.make("fwai-thread-tools-asking");
      const sessionId = ProviderSessionId.make("session:asking");
      const approval = RuntimeRequestId.make("request:approval");
      const question = RuntimeRequestId.make("request:question");
      const allowed = RuntimeRequestId.make("request:allowed");
      yield* liveCaller("pending");
      yield* seedThreads([idleShell(asking, { runtimeMode: "auto" })]);
      const now = yield* DateTime.now;
      const request = (id: RuntimeRequestId, kind: "command" | "user_input") =>
        ({
          id: EventId.make(`seed:request:${id}`),
          type: "runtime-request.updated",
          threadId: asking,
          occurredAt: now,
          payload: {
            id,
            nodeId: NodeId.make("node:asking"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind,
            status: "pending",
            // A question asked by message can be dismissed; a live one waits for an answer.
            responseCapability:
              kind === "user_input"
                ? { type: "message" }
                : { type: "live", providerSessionId: sessionId, supportsFeedback: true },
            createdAt: now,
            resolvedAt: null,
          },
        }) as OrchestrationV2DomainEvent;
      yield* write([
        {
          id: EventId.make("seed:session:asking"),
          type: "provider-session.attached",
          threadId: asking,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver: "codex",
            providerInstanceId: instanceId,
            status: "ready",
            cwd: "/home/user/acme",
            model: "gpt-5",
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        } as OrchestrationV2DomainEvent,
        request(approval, "command"),
        request(allowed, "command"),
        request(question, "user_input"),
        {
          id: EventId.make("seed:approval:item"),
          type: "turn-item.updated",
          threadId: asking,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:approval"),
            threadId: asking,
            runId: null,
            nodeId: NodeId.make("node:asking"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "approval_request",
            requestId: approval,
            requestKind: "command",
            prompt: "SHOP_TOKEN=hunter2 rm -rf build",
          },
        } as OrchestrationV2DomainEvent,
      ]);
      const listed = yield* ok("t3_pending_request", { action: "list", threadId: asking });
      expect(listed).toMatchObject({
        requestIds: [question],
        approvals: expect.arrayContaining([
          { requestId: approval, kind: "command", prompt: "SHOP_TOKEN=hunter2 rm -rf build" },
          { requestId: allowed, kind: "command" },
        ]),
      });
      // The agent's window repeats what it reads in its conversation, so it gets no secret.
      const told = yield* ok("t3_pending_request", { action: "list", threadId: asking }).pipe(
        Effect.provideService(PersonalAgentService.PersonalAgentService, {
          currentWindow: Effect.succeed(activeCaller),
          isAgentThread: () => Effect.succeed(true),
          openedThread: () => Effect.undefined,
        } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
      );
      expect(JSON.stringify(told)).toContain("SHOP_TOKEN=[hidden] rm -rf build");
      expect(JSON.stringify(told)).not.toContain("hunter2");
      const approve = {
        action: "approve",
        threadId: asking,
        requestId: allowed,
        forSession: true,
      };
      // Asked again at the last moment: the agent's window has no part in this thread any more.
      for (const [on, why] of [
        [true, "no longer yours to approve"],
        [false, "turned fwai Bot off"],
      ] as const) {
        const late = yield* call("t3_pending_request", approve).pipe(
          Effect.provideService(PersonalAgentService.PersonalAgentService, {
            currentWindow: Effect.succeed(on ? activeCaller : null),
            isAgentThread: () => Effect.succeed(true),
            openedThread: () => Effect.undefined,
          } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
        );
        expect(failure(late)).toContain(why);
      }
      yield* ok("t3_pending_request", approve);
      expect(
        (yield* projectionOf(asking)).runtimeRequests.find((entry) => entry.id === allowed),
      ).toMatchObject({ decision: "acceptForSession" });

      const wrongKind = yield* call("t3_pending_request", {
        action: "dismiss",
        threadId: asking,
        requestId: approval,
      });
      expect(failure(wrongKind)).toContain("deny an approval");

      yield* ok("t3_pending_request", {
        action: "deny",
        threadId: asking,
        requestId: approval,
        feedback: "Not the build folder.",
      });
      yield* ok("t3_pending_request", { action: "dismiss", threadId: asking, requestId: question });
      const requests = (yield* projectionOf(asking)).runtimeRequests;
      expect(requests.find((entry) => entry.id === approval)).toMatchObject({
        decision: "decline",
        feedback: "Not the build folder.",
      });
      expect(requests.find((entry) => entry.id === question)?.status).not.toBe("pending");
      const after = yield* ok("t3_pending_request", { action: "list", threadId: asking });
      expect(after).toMatchObject({ requestIds: [], approvals: [] });
    }),
  );

  it.effect("queue shows and edits a queued message's model and attachments", () =>
    Effect.gen(function* () {
      yield* liveCaller("queue");
      const busy = ThreadId.make("fwai-thread-tools-busy");
      const queuedRunId = RunId.make("run:queued");
      const messageId = MessageId.make("msg:queued");
      yield* seedThreads([idleShell(busy)]);
      yield* write([
        {
          id: EventId.make("seed:queued:message"),
          type: "message.updated",
          threadId: busy,
          occurredAt: EPOCH,
          payload: {
            id: messageId,
            threadId: busy,
            runId: queuedRunId,
            nodeId: null,
            role: "user",
            text: "Then update the changelog.",
            attachments: [
              {
                type: "image",
                id: "screen-1",
                name: "screen.png",
                mimeType: "image/png",
                sizeBytes: 10,
              },
            ],
            streaming: false,
            createdAt: EPOCH,
            updatedAt: EPOCH,
            createdBy: "user",
            creationSource: "web",
          },
        },
        {
          id: EventId.make("seed:queued:run"),
          type: "run.created",
          threadId: busy,
          runId: queuedRunId,
          occurredAt: EPOCH,
          payload: {
            id: queuedRunId,
            threadId: busy,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5" },
            providerThreadId: null,
            userMessageId: messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "queued",
            requestedAt: EPOCH,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ]);
      const read = () => ok("t3_queue", { action: "read", threadId: busy, queuedRunId });
      expect(yield* read()).toMatchObject({
        text: "Then update the changelog.",
        model: "gpt-5",
        attachmentNames: ["screen.png"],
      });

      yield* ok("t3_queue", {
        action: "edit",
        threadId: busy,
        queuedRunId,
        modelSelection: { instanceId: "codex", model: "gpt-5.1" },
        attachments: [],
      });
      const edited = yield* read();
      expect(edited).toMatchObject({ text: "Then update the changelog.", model: "gpt-5.1" });
      expect(edited.attachmentNames).toBeUndefined();
      yield* ok("t3_queue", {
        action: "edit",
        threadId: busy,
        queuedRunId,
        modelSelection: { instanceId: "codex", model: "gpt-5" },
      });
      expect((yield* read()).model).toBe("gpt-5");

      const unknown = yield* call("t3_queue", {
        action: "edit",
        threadId: busy,
        queuedRunId,
        modelSelection: { instanceId: "nowhere", model: "x" },
      });
      expect(failure(unknown)).toContain("not available here");

      expect(yield* ok("t3_queue", { action: "cancel_setup", threadId: busy })).toEqual({
        cancelled: false,
      });
      const missingRun = yield* call("t3_queue", { action: "start_now", threadId: busy });
      expect(failure(missingRun)).toContain("`queuedRunId`");
      for (const action of ["start_now", "retry_prepare", "resume"] as const) {
        const result = yield* call("t3_queue", { action, threadId: busy, queuedRunId });
        // Each reaches the orchestrator; the seeded thread has no provider to run it.
        expect(failure(result) ?? "accepted").not.toContain("needs `");
      }
    }),
  );

  it.effect("schedule_task sets its runs' model and workspace and manages its webhook", () =>
    Effect.gen(function* () {
      const caller = yield* liveCaller("schedule");
      const created = yield* ok(
        "schedule_task",
        {
          prompt: "Triage new issues.",
          schedule: { type: "webhook" },
          bindToCurrentThread: false,
          modelSelection: { instanceId: "codex", model: "gpt-5.1" },
          workspace: "project_root",
        },
        caller,
      );
      expect(created).toMatchObject({
        providerInstanceId: "codex",
        model: "gpt-5.1",
        workspace: "project_root",
      });
      const scheduledTaskId = ScheduledTaskId.make(String(created.scheduledTaskId));
      const scheduler = yield* ScheduledTaskService.ScheduledTaskService;
      const stored = () =>
        scheduler
          .list()
          .pipe(Effect.map(({ tasks }) => tasks.find((task) => task.id === scheduledTaskId)!));
      expect((yield* stored()).workspaceStrategy).toEqual({ type: "root" });

      yield* ok("schedule_task", {
        scheduledTaskId,
        modelSelection: { instanceId: "codex", model: "gpt-5" },
      });
      expect((yield* stored()).modelSelection.model).toBe("gpt-5");
      const listed = yield* ok("list_scheduled_tasks", { scheduledTaskId });
      expect(listed.tasks).toMatchObject([{ model: "gpt-5", workspace: "project_root" }]);

      const unknown = yield* call("schedule_task", {
        scheduledTaskId,
        modelSelection: { instanceId: "nowhere", model: "x" },
      });
      expect(failure(unknown)).toContain("not available here");

      expect(yield* ok("schedule_task", { action: "webhook_deliveries", scheduledTaskId })).toEqual(
        { scheduledTaskId, deliveries: [] },
      );
      const before = (yield* stored()).webhook?.path;
      yield* ok("schedule_task", { action: "rotate_webhook_token", scheduledTaskId });
      const after = (yield* stored()).webhook?.path;
      expect(after).toBeDefined();
      expect(after).not.toBe(before);

      const noTask = yield* call("schedule_task", { action: "webhook_deliveries" });
      expect(failure(noTask)).toContain("`scheduledTaskId`");
    }),
  );
});
