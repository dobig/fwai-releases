import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, type McpServer } from "effect/ai";

import type * as ChatBotSchedules from "../../chatBot/ChatBotSchedules.ts";
import type * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "./collaboratorGate.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import { GROUP_SCHEDULE_OWNER_REFUSAL } from "./groupChatGate.ts";
import { FWAI_THREAD_ROLLBACK_TOOL } from "./threadRollback.ts";
import { botNeverRefusal } from "./permissions/botNever.ts";
import { ModeGateWithoutCardsForTests } from "./modeGate.ts";

// The owner-level actions fwai adds to the thread tools: another account's run and a group
// chat's run never reach them, while the owner's own run does.

const isToolResult = Schema.is(McpSchema.CallToolResult);
type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

const threadId = ThreadId.make("thread-own");
const projectId = ProjectId.make("project-own");

const services: GroupChatGate.GroupChatGateServices = {
  projects: Option.none(),
  deliveries: Option.none(),
  grants: Option.none(),
  scheduleHook: Option.none(),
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
        runs: [],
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
  gateServices: GroupChatGate.GroupChatGateServices = services,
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
  return GroupChatGate.groupChatTool(gateServices)(tool)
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
      // Reaching past the thread too: refused, not asked about, as no answer makes it work.
      { action: "webhook_deliveries", scheduledTaskId: "task-1", projectId: "other" },
      { action: "rotate_webhook_token", scheduledTaskId: "task-1", threadId: "thread-other" },
      { action: "webhook_deliveries", scheduledTaskId: "task-1", environmentId: "other" },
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

it.effect("a group chat's run is refused a tool the permission table does not cover", () =>
  Effect.gen(function* () {
    for (const name of ["changes_environment", "t3_feedback"]) {
      const answer = yield* call(groupRun, name, {});
      expect(answer.refused, name).toBe(true);
      expect(answer.text, name).toContain("may only use tools for work in this thread");
      expect(answer.reached).toEqual([]);
    }
  }),
);

it.effect(
  "a group chat's run told of an action the table does not know learns only what it lacks",
  () =>
    Effect.gen(function* () {
      // It holds no action of the tool: what it lacks, never the tool's arguments.
      for (const payload of [
        { action: "teleport", threadId },
        { action: 7, threadId },
        { threadId },
      ]) {
        const answer = yield* call(groupRun, "t3_thread_transfer", payload);
        expect(answer.refused, JSON.stringify(payload)).toBe(true);
        expect(answer.text).toContain("permission_denied");
        expect(answer.text).not.toContain("fix it per the tool's schema");
        expect(answer.reached).toEqual([]);
      }
    }),
);

const gatewayIn = (status: "connected" | "signed-out"): GroupChatGate.GroupChatGateServices => ({
  ...services,
  gatewayAuth: Option.some({
    state: Stream.make(status === "connected" ? { status, username: "owner" } : { status }),
  } as unknown as FwaiGatewayAuth.FwaiGatewayAuth["Service"]),
});

it.effect("a group chat's run cannot connect a gateway that is not connected", () =>
  Effect.gen(function* () {
    const never = botNeverRefusal("account.gateway");
    for (const gate of [gatewayIn("signed-out"), services]) {
      const answer = yield* call(groupRun, "fwai_gateway", { action: "connect" }, gate);
      expect(answer.text).toBe(never);
      expect(answer.reached).toEqual([]);
    }
    // Connected, it only turns routing on: the owner may be asked.
    const connected = yield* call(
      groupRun,
      "fwai_gateway",
      { action: "connect" },
      gatewayIn("connected"),
    );
    expect(connected.text).not.toBe(never);
    const owner_ = yield* call(
      owner,
      "fwai_gateway",
      { action: "connect" },
      gatewayIn("signed-out"),
    );
    expect(owner_.reached).toEqual([{ action: "connect" }]);
  }),
);

it.effect("a group chat's run cannot reset a project's security or script overrides", () =>
  Effect.gen(function* () {
    for (const [reset, permission] of [
      [["defaultRuntimeMode"], "fwai.settings.security"],
      [["reviewGuidesEnabled", "enableAgentBrowserAccess"], "fwai.settings.security"],
      [["defaultProjectScripts"], "fwai.settings.scripts"],
    ] as const) {
      const answer = yield* call(groupRun, "fwai_settings_update", { projectId, reset });
      expect(answer.text, reset.join()).toBe(botNeverRefusal(permission));
      expect(answer.reached).toEqual([]);
    }
    const ordinary = yield* call(groupRun, "fwai_settings_update", {
      projectId,
      reset: ["reviewGuidesEnabled"],
    });
    expect(ordinary.text).not.toContain("A group chat bot cannot do this");
  }),
);
