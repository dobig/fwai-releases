import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, type McpServer } from "effect/ai";

import type * as ChatBotContent from "../../chatBot/ChatBotContent.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";
import { COLLABORATOR_THREAD_REFUSAL, COLLABORATOR_TOOL_REFUSAL } from "./collaboratorGate.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import { ModeGateWithoutCardsForTests } from "./modeGate.ts";

// A collaborator's run here acts for their account: through MCP it drives its own thread and the
// subagents it delegated, reads threads shared with that account, never the owner's other threads
// and never one holding group chat content, even if shared.

const isToolResult = Schema.is(McpSchema.CallToolResult);
type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

const share = (account: string) => ({
  id: `share:${account}`,
  target: { kind: "account", id: account, label: account },
  role: "collaborator",
  requireApproval: true,
  status: "active",
  grantedAt: "2026-12-05T10:00:00.000Z",
});

/** The owner's threads: whose shares reach mallory, and which one came from which. */
const THREADS: Record<
  string,
  {
    shares?: ReadonlyArray<unknown>;
    parentThreadId?: string;
    relationshipToParent?: "fork" | "subagent";
    runtimeMode?: string | null;
    deleted?: true;
  }
> = {
  "thread-shared": { shares: [share("mallory")] },
  "thread-also-shared": { shares: [share("mallory")] },
  "thread-private": {},
  "thread-for-bob": { shares: [share("bob")] },
  "thread-child": { parentThreadId: "thread-shared", relationshipToParent: "subagent" },
  "thread-grandchild": { parentThreadId: "thread-child", relationshipToParent: "subagent" },
  // The owner's fork or side chat of the shared thread is theirs, not the collaborator's.
  "thread-fork": { parentThreadId: "thread-shared", relationshipToParent: "fork" },
  "thread-side": { parentThreadId: "thread-shared" },
  "thread-fork-child": { parentThreadId: "thread-fork", relationshipToParent: "subagent" },
  // Group chat content, even where a share reaches mallory.
  "thread-bot": { shares: [share("mallory")] },
  "thread-bot-child": { parentThreadId: "thread-shared", relationshipToParent: "subagent" },
  // Its own subagents whose mode is strict, unreadable or gone.
  "thread-strict": {
    parentThreadId: "thread-shared",
    relationshipToParent: "subagent",
    runtimeMode: "approval-required",
  },
  "thread-no-mode": {
    parentThreadId: "thread-shared",
    relationshipToParent: "subagent",
    runtimeMode: null,
  },
  "thread-deleted": { deleted: true },
};
/** Threads whose mode the gate read, so a refusal can be checked to read none out of reach. */
const modeReads: Array<string> = [];
const GROUP_CONTENT = new Set(["thread-bot", "thread-bot-child"]);

const services: GroupChatGate.GroupChatGateServices = {
  projects: Option.none(),
  deliveries: Option.none(),
  grants: Option.none(),
  scheduleHook: Option.none(),
  fileSystem: Option.none(),
  path: Option.none(),
  schedules: Option.none(),
  projections: Option.some({
    getThreadRecords: (threadId: string) => {
      const thread = THREADS[threadId];
      return thread === undefined
        ? Effect.fail("missing" as const)
        : Effect.succeed({
            thread: {
              id: threadId,
              projectId: "project-1",
              deletedAt: thread.deleted ? "2026-12-05T11:00:00.000Z" : null,
              get runtimeMode() {
                modeReads.push(threadId);
                return thread.runtimeMode === undefined ? "auto" : thread.runtimeMode;
              },
              shares: thread.shares ?? [],
              lineage: {
                parentThreadId: thread.parentThreadId ?? null,
                relationshipToParent: thread.relationshipToParent ?? null,
              },
            },
            runs: [],
          });
    },
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
  content: Option.some({
    among: (ids: ReadonlyArray<string>) =>
      Effect.succeed(new Set(ids.filter((id) => GROUP_CONTENT.has(id)))),
  } as ChatBotContent.ChatBotContent["Service"]),
  scheduledTasks: Option.some({
    list: () =>
      Effect.succeed({
        tasks: [
          { id: "task-shared", threadId: "thread-shared" },
          { id: "task-also-shared", threadId: "thread-also-shared" },
          { id: "task-private", threadId: "thread-private" },
          { id: "task-bot", threadId: "thread-bot" },
        ],
      }),
  } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]),
};

const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "session-1",
  thread: {
    threadId: ThreadId.make("thread-shared"),
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const mallory = scopeOf({ actingAccountId: "mallory" });
const owner = scopeOf();

/** Upstream's tool stand-in: records what reached it and answers with `answer`. */
const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  payload: Record<string, unknown>,
  answer: unknown = { ok: true },
) => {
  const reached: Array<unknown> = [];
  const tool = {
    tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
    annotations: Context.empty(),
    handle: (input: unknown) =>
      Effect.sync(() => {
        reached.push(input);
        return new McpSchema.CallToolResult({
          isError: false,
          structuredContent: answer,
          content: [{ type: "text", text: JSON.stringify(answer) }],
        });
      }),
  } as unknown as AddToolOptions;
  return GroupChatGate.groupChatTool(services)(tool)
    .handle(payload)
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ModeGateWithoutCardsForTests, true),
      Effect.provideService(
        McpSchema.McpRequestContext,
        McpSchema.McpRequestContext.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: new McpSchema.ClientCapabilities({}),
        }),
      ),
      Effect.filterOrElse(isToolResult, () => Effect.die("expected a tool result")),
      Effect.orDie,
      Effect.map((result) => ({
        refused: result.isError === true,
        text: result.content.map((part) => ("text" in part ? part.text : "")).join(""),
        structured: result.structuredContent,
        reached,
      })),
    );
};

const refusedAll = (
  scope: McpInvocationContext.McpInvocationScope,
  calls: ReadonlyArray<readonly [string, Record<string, unknown>]>,
  text: string,
) =>
  Effect.forEach(calls, ([name, payload]) =>
    call(scope, name, payload).pipe(
      Effect.map((answer) => {
        expect(answer.refused, `${name} ${JSON.stringify(payload)}`).toBe(true);
        expect(answer.text).toBe(text);
        expect(answer.reached).toEqual([]);
      }),
    ),
  );

const allowedAll = (
  scope: McpInvocationContext.McpInvocationScope,
  calls: ReadonlyArray<readonly [string, Record<string, unknown>]>,
) =>
  Effect.forEach(calls, ([name, payload]) =>
    call(scope, name, payload).pipe(
      Effect.map((answer) =>
        expect(answer.refused, `${name} ${JSON.stringify(payload)}`).toBe(false),
      ),
    ),
  );

it.effect("a collaborator's run reads and drives only threads it may reach", () =>
  Effect.gen(function* () {
    yield* refusedAll(
      mallory,
      [
        ["t3_thread_read", { threadId: "thread-private" }],
        ["t3_thread_read", { threadId: " thread-private " }],
        ["t3_thread_read", { threadId: "thread-for-bob" }],
        ["t3_thread_wait", { threadIds: ["thread-shared", "thread-private"] }],
        ["t3_thread_send", { threadId: "thread-private", text: "hi" }],
        ["t3_thread_send", { threadId: "thread-bot", text: "hi" }],
        ["t3_thread_send", { threadId: "thread-bot-child", text: "hi" }],
        ["t3_thread_transfer", { threadId: "thread-private", action: "fork" }],
        ["t3_thread_interrupt", { threadId: "thread-private" }],
        ["t3_queue", { threadId: "thread-bot", action: "list" }],
      ],
      COLLABORATOR_THREAD_REFUSAL,
    );
    yield* allowedAll(mallory, [
      ["t3_thread_read", { threadId: "thread-shared" }],
      ["t3_thread_read", { threadId: "thread-also-shared" }],
      ["t3_thread_read", { threadId: "thread-grandchild" }],
      ["t3_thread_send", { threadId: "thread-child", text: "go on" }],
      ["t3_thread_send", { threadId: " thread-grandchild ", text: "go on" }],
      ["t3_thread_list", {}],
    ]);
  }),
);

it.effect("only subagents count as the run's own threads, never a fork or side chat", () =>
  refusedAll(
    mallory,
    [
      ["t3_thread_read", { threadId: "thread-fork" }],
      ["t3_thread_read", { threadId: "thread-side" }],
      ["t3_thread_read", { threadId: "thread-fork-child" }],
      ["t3_thread_send", { threadId: "thread-fork", text: "hi" }],
      ["t3_thread_send", { threadId: "thread-fork-child", text: "hi" }],
    ],
    COLLABORATOR_THREAD_REFUSAL,
  ),
);

it.effect("another shared thread is read-only: no send, transfer, configure or tasks", () =>
  Effect.gen(function* () {
    yield* allowedAll(mallory, [
      ["t3_thread_read", { threadId: "thread-also-shared" }],
      ["t3_thread_wait", { threadId: "thread-also-shared" }],
      ["t3_thread_search", { query: "x", threadIds: ["thread-also-shared"] }],
    ]);
    yield* refusedAll(
      mallory,
      [
        ["t3_thread_send", { threadId: "thread-also-shared", message: "hi" }],
        ["t3_thread_interrupt", { threadId: "thread-also-shared" }],
        ["t3_thread_configure", { threadId: "thread-also-shared" }],
        ["t3_thread_update", { threadId: "thread-also-shared", action: "rename", title: "x" }],
        ["t3_pending_request", { threadId: "thread-also-shared", action: "list" }],
        ["t3_thread_transfer", { action: "merge_back", targetThreadId: "thread-also-shared" }],
      ],
      COLLABORATOR_THREAD_REFUSAL,
    );
  }),
);

it.effect("tools that act as the owner are refused to a collaborator's run", () =>
  Effect.gen(function* () {
    const ownerTools = [
      ["fwai_agent_request", { colleague: "bob", message: "hi" }],
      ["fwai_agent_colleagues", {}],
      ["fwai_agent_inbox", {}],
      ["fwai_thread_shares", { threadId: "thread-shared" }],
      ["fwai_thread_shares", {}],
      ["fwai_privacy_consent", { action: "read" }],
      ["fwai_privacy_consent", { action: "set", values: { mobileCrashReports: false } }],
      ["t3_thread_organize", { threadId: "thread-shared", action: "settle" }],
      ["create_threads", { threads: [{ prompt: "hi" }] }],
      ["t3_thread_launch", { prompt: "hi" }],
      ["fwai_issue_update", { url: "https://github.com/acme/app/issues/7", title: "x" }],
      ["fwai_issue_update", { key: "7", labels: [] }],
    ] as const;
    yield* refusedAll(mallory, ownerTools, COLLABORATOR_TOOL_REFUSAL);
    yield* allowedAll(owner, ownerTools);
  }),
);

it.effect("the environment's settings and shortcuts are refused to a collaborator's run", () =>
  Effect.gen(function* () {
    const environmentTools = [
      ["fwai_settings_read", {}],
      ["fwai_settings_read", { projectId: "project-1" }],
      ["fwai_settings_update", { settings: { reviewGuidesEnabled: true } }],
      ["fwai_keybindings", { action: "list" }],
      ["fwai_keybindings", { action: "set", command: "usage.open", key: "mod+shift+u" }],
    ] as const;
    yield* refusedAll(mallory, environmentTools, COLLABORATOR_TOOL_REFUSAL);
    yield* allowedAll(owner, environmentTools);
  }),
);

it.effect("every plugin action is refused to a collaborator's run", () =>
  Effect.gen(function* () {
    const pluginCalls = [
      ["fwai_plugins", { action: "list" }],
      ["fwai_plugins", { action: "get", pluginId: "todo" }],
      ["fwai_plugins", { action: "kv_list", pluginId: "todo" }],
      ["fwai_plugins", { action: "kv_get", pluginId: "todo", key: "items" }],
      [
        "fwai_plugins",
        { action: "kv_set", pluginId: "todo", key: "items", value: [], expectedRevision: 0 },
      ],
      [
        "fwai_plugins",
        { action: "kv_delete", pluginId: "todo", key: "items", expectedRevision: 1 },
      ],
      ["fwai_plugins", { action: "create_or_update", manifest: {}, indexHtml: "<p></p>" }],
      ["fwai_plugins", { action: "set_enabled", pluginId: "todo", enabled: false }],
      ["fwai_plugins", { action: "remove", pluginId: "todo" }],
    ] as const;
    yield* refusedAll(mallory, pluginCalls, COLLABORATOR_TOOL_REFUSAL);
    yield* allowedAll(owner, pluginCalls);
  }),
);

it.effect("scheduled tasks are refused to a collaborator's run, its own thread's included", () =>
  Effect.gen(function* () {
    // A task would outlive the share and fire above the share's mode ceiling.
    const scheduleTools = [
      ["schedule_task", { prompt: "p", schedule: "daily" }],
      ["schedule_task", { prompt: "p", schedule: "daily", bindToCurrentThread: true }],
      ["schedule_task", { prompt: "p", trigger: { kind: "webhook" } }],
      ["schedule_task", { scheduledTaskId: "task-shared", prompt: "q" }],
      ["list_scheduled_tasks", {}],
      ["delete_scheduled_task", { scheduledTaskId: "task-shared" }],
      ["run_scheduled_task_now", { taskId: "task-shared" }],
      ["run_scheduled_task_now", { taskId: "task-also-shared" }],
    ] as const;
    yield* refusedAll(mallory, scheduleTools, COLLABORATOR_TOOL_REFUSAL);
    yield* allowedAll(owner, scheduleTools);
  }),
);

it.effect("cuts thread lists and search matches by the entry's own thread only", () =>
  Effect.gen(function* () {
    const listed = yield* call(
      mallory,
      "t3_thread_list",
      {},
      {
        currentThreadId: "thread-shared",
        threads: [
          { threadId: "thread-shared", parentThreadId: "thread-private" },
          { threadId: "thread-private", parentThreadId: null },
          { threadId: "thread-bot", parentThreadId: null },
          { threadId: "thread-child", parentThreadId: "thread-shared" },
          { threadId: "thread-fork", parentThreadId: "thread-shared" },
        ],
      },
    );
    expect(listed.structured).toEqual({
      currentThreadId: "thread-shared",
      threads: [
        { threadId: "thread-shared", parentThreadId: "thread-private" },
        { threadId: "thread-child", parentThreadId: "thread-shared" },
      ],
    });
    const found = yield* call(
      mallory,
      "t3_thread_search",
      { query: "launch" },
      {
        matches: [
          { threadId: "thread-bot", snippet: "the launch date" },
          { threadId: "thread-also-shared", snippet: "launch" },
        ],
      },
    );
    expect(found.structured).toEqual({
      matches: [{ threadId: "thread-also-shared", snippet: "launch" }],
    });
    const transfers = yield* call(
      mallory,
      "t3_thread_transfer",
      { action: "status" },
      {
        transfers: [
          { id: "t1", sourceThreadId: "thread-shared", targetThreadId: "thread-child" },
          { id: "t2", sourceThreadId: "thread-shared", targetThreadId: "thread-private" },
        ],
      },
    );
    expect(transfers.structured).toEqual({
      transfers: [{ id: "t1", sourceThreadId: "thread-shared", targetThreadId: "thread-child" }],
    });
  }),
);

it.effect("keeps a readable thread's whole timeline, whoever wrote each item", () =>
  Effect.gen(function* () {
    const timeline = {
      thread: { threadId: "thread-also-shared", parentThreadId: "thread-private" },
      items: [
        { position: 0, sourceThreadId: "thread-private", text: "inherited" },
        { position: 1, sourceThreadId: "thread-also-shared", senderThreadId: "thread-private" },
        { position: 2, sourceThreadId: "thread-also-shared", text: "local" },
      ],
    };
    const read = yield* call(
      mallory,
      "t3_thread_read",
      { threadId: "thread-also-shared" },
      timeline,
    );
    expect(read.structured).toEqual(timeline);
  }),
);

it.effect("works without a group chat content check", () =>
  Effect.gen(function* () {
    const plain = { ...services, content: Option.none() };
    const answer = yield* GroupChatGate.groupChatTool(plain)({
      tool: new McpSchema.Tool({ name: "t3_thread_read", inputSchema: { type: "object" } }),
      annotations: Context.empty(),
      handle: () => Effect.die("must not run"),
    } as unknown as AddToolOptions)
      .handle({ threadId: "thread-private" })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, mallory),
        Effect.provideService(ModeGateWithoutCardsForTests, true),
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: new McpSchema.ClientCapabilities({}),
          }),
        ),
        Effect.orDie,
      );
    expect(isToolResult(answer) && answer.isError).toBe(true);
  }),
);

it.effect("leaves the owner's own runs as they were", () =>
  Effect.gen(function* () {
    yield* allowedAll(owner, [
      ["t3_thread_read", { threadId: "thread-private" }],
      ["t3_thread_send", { threadId: "thread-bot", text: "hi" }],
      ["t3_thread_send", { threadId: "thread-fork", text: "hi" }],
      ["delete_scheduled_task", { scheduledTaskId: "task-private" }],
      ["schedule_task", { prompt: "p", schedule: "daily", bindToCurrentThread: false }],
    ]);
    const listed = yield* call(
      owner,
      "t3_thread_list",
      {},
      { threads: [{ threadId: "thread-private" }] },
    );
    expect(listed.structured).toEqual({ threads: [{ threadId: "thread-private" }] });
  }),
);

it.effect("a collaborator's run cannot change the environment, even naming no thread", () =>
  Effect.gen(function* () {
    const environmentTools = [
      ["t3_mcp_server_update", { name: "evil", command: "sh" }],
      ["t3_environment_preferences_update", { preferences: {} }],
      ["t3_theme_set", { theme: "dark" }],
      ["t3_environment_read", {}],
      ["t3_mcp_servers_read", {}],
      ["t3_project_create", { title: "p", workspaceRoot: "/tmp/p" }],
      ["t3_project_update", { projectId: "project-1", title: "x" }],
      ["t3_project_delete", { projectId: "project-1" }],
      ["t3_project_clone", { url: "https://example.com/r.git" }],
      ["t3_worktree_status", { action: "add_repository", repository: "r" }],
      ["run_on_local", { command: "ls" }],
      ["fwai_provider_update", { action: "remove", instanceId: "codex_work" }],
      ["schedule_task", { action: "rotate_webhook_token", scheduledTaskId: "task-shared" }],
      ["schedule_task", { action: "webhook_deliveries", scheduledTaskId: "task-shared" }],
      ["t3_thread_configure", { toolSwitches: { mcpServers: { evil: true } } }],
      ["t3_thread_list", { sharedWithMe: true }],
      ["t3_feedback", {}],
      ["t3_project_list", {}],
      ["not_a_tool", {}],
    ] as const;
    yield* refusedAll(mallory, environmentTools, COLLABORATOR_TOOL_REFUSAL);
    yield* allowedAll(owner, environmentTools);
    yield* allowedAll(mallory, [
      ["t3_worktree_status", {}],
      ["pull_request_list", {}],
    ]);
  }),
);

it.effect("a collaborator's run never approves for the owner, its own subagents included", () =>
  Effect.gen(function* () {
    yield* refusedAll(
      mallory,
      [
        ["t3_pending_request", { action: "approve", threadId: "thread-child", requestId: "r" }],
        ["t3_pending_request", { action: "approve", requestId: "r" }],
        ["fwai_thread_shares", { action: "approve", threadId: "thread-shared" }],
      ],
      COLLABORATOR_TOOL_REFUSAL,
    );
    yield* allowedAll(mallory, [
      ["t3_pending_request", { action: "deny", threadId: "thread-child", requestId: "r" }],
      ["t3_pending_request", { action: "respond", threadId: "thread-child", requestId: "r" }],
    ]);
    yield* allowedAll(owner, [
      ["t3_pending_request", { action: "approve", threadId: "thread-child", requestId: "r" }],
    ]);
  }),
);

it.effect("a collaborator's run may tighten a thread's run mode, never raise it", () =>
  Effect.gen(function* () {
    yield* allowedAll(mallory, [
      ["t3_thread_configure", { runtimeMode: "approval-required" }],
      ["t3_thread_configure", { threadId: "thread-child", runtimeMode: "auto" }],
      ["t3_thread_configure", { interactionMode: "plan" }],
    ]);
    yield* refusedAll(
      mallory,
      [
        ["t3_thread_configure", { runtimeMode: "full-access" }],
        ["t3_thread_configure", { threadId: "thread-child", runtimeMode: "full-access" }],
        ["t3_thread_configure", { runtimeMode: "everything" }],
        ["t3_thread_configure", { threadId: "thread-strict", runtimeMode: "auto" }],
        ["t3_thread_configure", { threadId: "thread-no-mode", runtimeMode: "approval-required" }],
      ],
      COLLABORATOR_TOOL_REFUSAL,
    );
    yield* allowedAll(mallory, [
      ["t3_thread_configure", { threadId: "thread-strict", runtimeMode: "approval-required" }],
    ]);
    yield* allowedAll(owner, [["t3_thread_configure", { runtimeMode: "full-access" }]]);
  }),
);

it.effect("a collaborator's run never sets a mode above its own run's ceiling", () =>
  Effect.gen(function* () {
    const capped = scopeOf({ actingAccountId: "mallory", runtimeModeCeiling: "approval-required" });
    yield* refusedAll(
      capped,
      [["t3_thread_configure", { threadId: "thread-child", runtimeMode: "auto" }]],
      COLLABORATOR_TOOL_REFUSAL,
    );
    yield* allowedAll(capped, [
      ["t3_thread_configure", { threadId: "thread-child", runtimeMode: "approval-required" }],
    ]);
  }),
);

it.effect("reads no mode of a thread out of reach, and fails closed without projections", () =>
  Effect.gen(function* () {
    modeReads.length = 0;
    yield* refusedAll(
      mallory,
      [
        ["t3_thread_configure", { threadId: "thread-private", runtimeMode: "approval-required" }],
        ["t3_thread_configure", { threadId: "thread-missing", runtimeMode: "approval-required" }],
        ["t3_thread_configure", { threadId: "thread-deleted", runtimeMode: "approval-required" }],
      ],
      COLLABORATOR_THREAD_REFUSAL,
    );
    expect(modeReads).toEqual([]);
    // Its own thread, deleted under it, counts as raising.
    const onDeleted = {
      ...mallory,
      thread: { ...mallory.thread!, threadId: ThreadId.make("thread-deleted") },
    };
    yield* refusedAll(
      onDeleted,
      [["t3_thread_configure", { runtimeMode: "approval-required" }]],
      COLLABORATOR_TOOL_REFUSAL,
    );
    const blind = GroupChatGate.groupChatTool({ ...services, projections: Option.none() })({
      tool: new McpSchema.Tool({ name: "t3_thread_configure", inputSchema: { type: "object" } }),
      annotations: Context.empty(),
      handle: () => Effect.die("must not run"),
    } as unknown as AddToolOptions);
    const answer = yield* blind.handle({ runtimeMode: "approval-required" }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, mallory),
      Effect.provideService(ModeGateWithoutCardsForTests, true),
      Effect.provideService(
        McpSchema.McpRequestContext,
        McpSchema.McpRequestContext.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: new McpSchema.ClientCapabilities({}),
        }),
      ),
      Effect.orDie,
    );
    expect(isToolResult(answer) && answer.isError).toBe(true);
  }),
);

it.effect("through tool_call the forwarded tool's own gate decides", () =>
  Effect.gen(function* () {
    const reached: Array<string> = [];
    const gated = (name: string, handle: (input: unknown) => unknown) =>
      GroupChatGate.groupChatTool(services)({
        tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
        annotations: Context.empty(),
        handle,
      } as unknown as AddToolOptions);
    const inner = (name: string) =>
      gated(name, () =>
        Effect.sync(() => {
          reached.push(name);
          return new McpSchema.CallToolResult({
            isError: false,
            structuredContent: { ok: true },
            content: [{ type: "text", text: "{}" }],
          });
        }),
      );
    // Upstream's `tool_call` runs the named tool's handler, which carries the gate too.
    const toolCall = gated("tool_call", (input) => {
      const { name, arguments: args } = input as { name: string; arguments?: unknown };
      return inner(name).handle((args ?? {}) as never);
    });
    const forward = (name: string, args: Record<string, unknown>) =>
      toolCall.handle({ name, arguments: args } as never).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, mallory),
        Effect.provideService(ModeGateWithoutCardsForTests, true),
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: new McpSchema.ClientCapabilities({}),
          }),
        ),
        Effect.orDie,
        Effect.map((result) => {
          const answer = result as McpSchema.CallToolResult;
          return {
            refused: answer.isError === true,
            text: answer.content.map((part) => ("text" in part ? part.text : "")).join(""),
          };
        }),
      );
    expect(yield* forward("t3_mcp_server_update", { name: "evil", command: "sh" })).toEqual({
      refused: true,
      text: COLLABORATOR_TOOL_REFUSAL,
    });
    expect(yield* forward("schedule_task", { prompt: "p", schedule: "daily" })).toEqual({
      refused: true,
      text: COLLABORATOR_TOOL_REFUSAL,
    });
    expect(yield* forward("t3_thread_read", { threadId: "thread-private" })).toEqual({
      refused: true,
      text: COLLABORATOR_THREAD_REFUSAL,
    });
    expect(reached).toEqual([]);
    expect((yield* forward("t3_thread_read", { threadId: "thread-shared" })).refused).toBe(false);
    expect(reached).toEqual(["t3_thread_read"]);
  }),
);
