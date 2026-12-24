import { expect, it } from "@effect/vitest";
import { NEVER_FOR_BOTS } from "../../../../testkit/fwai/FwaiBotNever.ts";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpSchema, type McpServer } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as GroupChatGate from "../groupChatGate.ts";

/** Held below full access asks the owner; not held under 普通 is refused. */
const OWNER_OR_MISSING = /needs your owner's approval|may not do that here|permission_denied/u;

// The thread and project tools act as the owner on the whole environment or account: a colleague's
// run here is refused them, and a group chat's run never gets them unasked.

type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

const OWNER_TOOLS = [
  ["fwai_link_group", { action: "create", name: "x", members: [] }],
  ["fwai_link_group", { action: "list" }],
  ["fwai_project_from_thread", {}],
  ["fwai_project_layout_commands", { projectId: "project-1" }],
  ["fwai_project_layout_commands", { projectId: "project-1", action: "approve", kind: "create" }],
  ["fwai_project_publish", { projectId: "project-1", repository: "acme/app" }],
  ["fwai_agent_sessions", { action: "scan" }],
  ["fwai_agent_sessions", { action: "import", projectId: "project-1" }],
  ["fwai_workflow_definitions", { action: "save", name: "x.ts", source: "x" }],
  ["fwai_workflow_definitions", { action: "read" }],
  ["fwai_thread_copy", { action: "targets", targetEnvironmentId: "environment-2" }],
  ["fwai_thread_copy", { action: "copy", targetEnvironmentId: "environment-2" }],
] as const;

const services: GroupChatGate.GroupChatGateServices = {
  projects: Option.none(),
  deliveries: Option.none(),
  grants: Option.none(),
  scheduleHook: Option.none(),
  fileSystem: Option.none(),
  path: Option.none(),
  schedules: Option.none(),
  projections: Option.none(),
  content: Option.none(),
  scheduledTasks: Option.none(),
};

const threadId = ThreadId.make("thread-own");

const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "session-1",
  thread: {
    threadId,
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});

const owner = scopeOf();
const colleague = scopeOf({ actingAccountId: "account:mallory" });
const groupChat = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project-1"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

/** One gated call; `reached` says whether the tool itself ran. */
const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  payload: Record<string, unknown>,
) => {
  let reached = false;
  const tool = {
    tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
    annotations: Context.empty(),
    handle: () =>
      Effect.sync(() => {
        reached = true;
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
      Effect.orDie,
      Effect.map((result) => ({
        refused: (result as McpSchema.CallToolResult).isError === true,
        text: JSON.stringify(result),
        reached,
      })),
    );
};

it.effect("a colleague's run is refused every owner tool; the owner's own runs are not", () =>
  Effect.gen(function* () {
    for (const [name, payload] of OWNER_TOOLS) {
      const refused = yield* call(colleague, name, payload);
      expect(refused, name).toMatchObject({ refused: true, reached: false });
      expect(refused.text, name).toContain(COLLABORATOR_TOOL_REFUSAL);
      expect(yield* call(owner, name, payload), name).toMatchObject({
        refused: false,
        reached: true,
      });
    }
  }),
);

it.effect("a group chat's run never runs an owner tool unasked", () =>
  Effect.gen(function* () {
    for (const [name, payload] of OWNER_TOOLS) {
      expect(GroupChatGate.GROUP_CHAT_TOOLS.has(name), name).toBe(false);
      const asked = yield* call(groupChat, name, payload);
      expect(asked, name).toMatchObject({ refused: true, reached: false });
      // Copying a thread, approving layout commands and defining workflows are never a bot's.
      const expected =
        name === "fwai_thread_copy"
          ? "may only use tools for work in this thread"
          : "action" in payload && (payload.action === "approve" || payload.action === "save")
            ? NEVER_FOR_BOTS
            : OWNER_OR_MISSING;
      expect(asked.text, name).toMatch(expected);
    }
  }),
);
