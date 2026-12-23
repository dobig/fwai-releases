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
};
const GROUP_CONTENT = new Set(["thread-bot", "thread-bot-child"]);

const services: GroupChatGate.GroupChatGateServices = {
  projects: Option.none(),
  deliveries: Option.none(),
  sessions: Option.none(),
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
              deletedAt: null,
              shares: thread.shares ?? [],
              lineage: {
                parentThreadId: thread.parentThreadId ?? null,
                relationshipToParent: thread.relationshipToParent ?? null,
              },
            },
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
        ["t3_thread_update", { threadId: "thread-also-shared", title: "x" }],
        ["t3_pending_request", { threadId: "thread-also-shared" }],
        ["t3_thread_transfer", { action: "merge_back", targetThreadId: "thread-also-shared" }],
        ["delete_scheduled_task", { scheduledTaskId: "task-also-shared" }],
        ["run_scheduled_task_now", { taskId: "task-also-shared" }],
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

it.effect("a collaborator's new scheduled task stays on its own thread and project", () =>
  Effect.gen(function* () {
    yield* refusedAll(
      mallory,
      [
        ["schedule_task", { prompt: "p", schedule: "daily", bindToCurrentThread: false }],
        ["schedule_task", { prompt: "p", schedule: "daily", projectId: "project-2" }],
        ["schedule_task", { scheduledTaskId: "task-shared", bindToCurrentThread: false }],
      ],
      COLLABORATOR_THREAD_REFUSAL,
    );
    yield* allowedAll(mallory, [
      ["schedule_task", { prompt: "p", schedule: "daily" }],
      ["schedule_task", { prompt: "p", schedule: "daily", projectId: " project-1 " }],
      ["schedule_task", { prompt: "p", schedule: "daily", bindToCurrentThread: true }],
    ]);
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

it.effect("hides and refuses scheduled tasks bound to threads out of reach", () =>
  Effect.gen(function* () {
    const listed = yield* call(
      mallory,
      "list_scheduled_tasks",
      {},
      {
        tasks: [
          { scheduledTaskId: "task-shared", boundThreadId: "thread-shared" },
          { scheduledTaskId: "task-also-shared", boundThreadId: "thread-also-shared" },
          { scheduledTaskId: "task-private", boundThreadId: "thread-private" },
          { scheduledTaskId: "task-new-thread", boundThreadId: null },
          { scheduledTaskId: "task-bot", boundThreadId: "thread-bot" },
        ],
      },
    );
    expect(listed.structured).toEqual({
      tasks: [
        { scheduledTaskId: "task-shared", boundThreadId: "thread-shared" },
        { scheduledTaskId: "task-also-shared", boundThreadId: "thread-also-shared" },
      ],
    });
    yield* refusedAll(
      mallory,
      [
        ["delete_scheduled_task", { scheduledTaskId: "task-private" }],
        ["schedule_task", { scheduledTaskId: " task-bot " }],
        ["run_scheduled_task_now", { taskId: "task-private" }],
        ["run_scheduled_task_now", { taskId: "task-unknown" }],
      ],
      COLLABORATOR_THREAD_REFUSAL,
    );
    yield* allowedAll(mallory, [["delete_scheduled_task", { scheduledTaskId: "task-shared" }]]);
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
