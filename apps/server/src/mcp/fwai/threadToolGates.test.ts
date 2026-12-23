import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, type McpServer } from "effect/ai";

import type * as ChatBotSchedules from "../../chatBot/ChatBotSchedules.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "./collaboratorGate.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import { GROUP_SCHEDULE_OWNER_REFUSAL } from "./groupChatGate.ts";
import { FWAI_THREAD_ROLLBACK_TOOL } from "./threadRollback.ts";

// The owner-level actions fwai adds to the thread tools: another account's run and a group
// chat's run never reach them, while the owner's own run does.

const isToolResult = Schema.is(McpSchema.CallToolResult);
type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

const threadId = ThreadId.make("thread-own");
const projectId = ProjectId.make("project-own");

const services: GroupChatGate.GroupChatGateServices = {
  projects: Option.none(),
  deliveries: Option.none(),
  // No session can show the owner an approval, so a call that needs one is refused.
  sessions: Option.none(),
  fileSystem: Option.none(),
  path: Option.none(),
  schedules: Option.some({} as ChatBotSchedules.ChatBotSchedules["Service"]),
  projections: Option.some({
    getThreadRecords: (id: string) =>
      Effect.succeed({
        thread: {
          id,
          projectId,
          deletedAt: null,
          shares: [],
          lineage: { parentThreadId: null, relationshipToParent: null },
        },
      }),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
  content: Option.none(),
  scheduledTasks: Option.none(),
};

const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-gates"),
  requestNamespace: "session-gates",
  thread: {
    threadId,
    providerSessionId: "session-gates",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const owner = scopeOf();
const collaborator = scopeOf({ actingAccountId: "mallory" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: { threadId, projectId, worktreePath: null, runtimeMode: "full-access" },
});

/** Upstream's tool stand-in, behind the gates: records what reached it. */
const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  payload: Record<string, unknown>,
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
          structuredContent: { ok: true },
          content: [{ type: "text", text: "{}" }],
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
        reached,
      })),
    );
};

const OWNER_LEVEL_CALLS = [
  [FWAI_THREAD_ROLLBACK_TOOL, { action: "rollback", threadId, turnCount: 1 }],
  [FWAI_THREAD_ROLLBACK_TOOL, { action: "list", threadId }],
  ["t3_thread_organize", { action: "delete", threadId }],
  ["t3_thread_organize", { action: "move_workspace", threadId, workspace: { type: "scratch" } }],
  ["t3_thread_organize", { action: "stop_session", threadId }],
] as const;

it.effect("another account's run is refused the owner-level thread actions", () =>
  Effect.gen(function* () {
    for (const [name, payload] of OWNER_LEVEL_CALLS) {
      const answer = yield* call(collaborator, name, payload);
      expect(answer.refused, `${name} ${JSON.stringify(payload)}`).toBe(true);
      expect(answer.text).toBe(COLLABORATOR_TOOL_REFUSAL);
      expect(answer.reached).toEqual([]);
    }
  }),
);

it.effect("a group chat's run never reaches the owner-level thread actions", () =>
  Effect.gen(function* () {
    for (const [name, payload] of OWNER_LEVEL_CALLS) {
      const answer = yield* call(groupRun, name, payload);
      expect(answer.refused, `${name} ${JSON.stringify(payload)}`).toBe(true);
      expect(answer.reached).toEqual([]);
    }
    expect(GroupChatGate.GROUP_CHAT_TOOLS.has(FWAI_THREAD_ROLLBACK_TOOL)).toBe(false);
  }),
);

it.effect("a group chat's run cannot set a task's model or workspace, or see its webhook", () =>
  Effect.gen(function* () {
    for (const payload of [
      { action: "webhook_deliveries", scheduledTaskId: "task-1" },
      { action: "rotate_webhook_token", scheduledTaskId: "task-1" },
      { prompt: "Daily digest", modelSelection: { instanceId: "codex", model: "gpt-5" } },
      { prompt: "Daily digest", workspace: "worktree" },
    ]) {
      const answer = yield* call(groupRun, "schedule_task", payload);
      expect(answer.refused, JSON.stringify(payload)).toBe(true);
      expect(answer.text).toBe(GROUP_SCHEDULE_OWNER_REFUSAL);
      expect(answer.reached).toEqual([]);
    }
  }),
);

it.effect("the owner's own run reaches every new action", () =>
  Effect.gen(function* () {
    for (const [name, payload] of [
      ...OWNER_LEVEL_CALLS,
      ["schedule_task", { action: "rotate_webhook_token", scheduledTaskId: "task-1" }],
    ] as const) {
      const answer = yield* call(owner, name, payload);
      expect(answer.refused, `${name} ${JSON.stringify(payload)}`).toBe(false);
      expect(answer.reached).toEqual([payload]);
    }
  }),
);
