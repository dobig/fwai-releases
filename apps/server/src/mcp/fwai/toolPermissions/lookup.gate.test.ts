import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, type McpServer } from "effect/ai";

import { GROUP_SCHEDULE_TOOLS } from "../../../chatBot/groupScheduleTools.ts";
import * as FwaiConfirmCards from "../../../fwai/confirmCards/FwaiConfirmCards.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import type { FwaiCallerRun } from "../callerRun.ts";
import * as GroupChatGate from "../groupChatGate.ts";
import { TOOL_PERMISSIONS, callShapes } from "../permissions/toolPermissions.ts";
import { callerView } from "./handlers.ts";
import { DECLARATION_REFUSALS, FWAI_TOOL_PERMISSIONS_TOOL, lookupTool } from "./lookup.ts";

// The lookup answers from the gates' own decisions: every call shape of every tool, for owners,
// their tasks, outside clients and group chat runs, gets the status the real gate gives it.

type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];
const isToolResult = Schema.is(McpSchema.CallToolResult);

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

const threadScope = (
  fwaiRun: FwaiCallerRun,
  subagent = false,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "session-1",
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(subagent ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  fwaiRun,
});

const ownerRun = (
  runtimeMode: "approval-required" | "full-access",
  interactionMode: "default" | "plan" = "default",
  more: Partial<FwaiCallerRun> = {},
): FwaiCallerRun => ({
  originClientSessionId: "client-1",
  modes: { runtimeMode, interactionMode },
  ...more,
});

const clientScope = (
  access: "read-only" | "approval-required" | "full-access",
): McpInvocationContext.McpInvocationScope => ({
  ...threadScope({}),
  thread: undefined,
  fwaiRun: undefined,
  client: { sessionId: "client-1", label: "Cursor", access },
});

const groupRun = (runtimeMode: "approval-required" | "full-access", subagent = false) =>
  threadScope(
    {
      originBotDeliveryId: "d1",
      ...(subagent ? {} : { botDeliveryId: "d1" }),
      groupChat: {
        threadId: ThreadId.make("thread-1"),
        projectId: null,
        worktreePath: null,
        runtimeMode,
      },
      modes: { runtimeMode, interactionMode: "default" },
    },
    subagent,
  );

const SCOPES: ReadonlyArray<readonly [string, McpInvocationContext.McpInvocationScope]> = [
  ["owner full access", threadScope(ownerRun("full-access"))],
  ["owner supervised", threadScope(ownerRun("approval-required"))],
  ["owner plan", threadScope(ownerRun("full-access", "plan"))],
  ["owner unattended", threadScope(ownerRun("approval-required", "default", { unattended: true }))],
  ["owner's task", threadScope(ownerRun("full-access"), true)],
  ["client full access", clientScope("full-access")],
  ["client supervised", clientScope("approval-required")],
  ["client read-only", clientScope("read-only")],
  ["group run full access", groupRun("full-access")],
  ["group run supervised", groupRun("approval-required")],
  ["group run's task", groupRun("full-access", true)],
];

/**
 * What only a running call shows, which the lookup does not see: a group run's tabs, project,
 * secrets, its delivery's tasks and its bot's own thread, and whether the gateway is connected.
 */
const RUNTIME_ONLY = new Set([
  ...Object.keys(TOOL_PERMISSIONS).filter((name) => name.startsWith("preview_")),
  "t3_preview_close",
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "fwai_issue_update",
  "link_issue",
  "unlink_issue",
  "request_secret",
  "t3_thread_organize",
  "t3_project_delete",
  "t3_thread_transfer",
  "run_scheduled_task_now",
  "fwai_gateway",
  ...GROUP_SCHEDULE_TOOLS,
]);

const cards = {
  confirm: () => Effect.succeed("approved"),
  release: () => Effect.void,
} as unknown as FwaiConfirmCards.FwaiConfirmCards["Service"];

/** The status the real gate gives the call, its handler standing in for the tool. */
const gateStatus = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) => {
  let asked = false;
  const tool = {
    tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
    annotations: Context.empty(),
    handle: () =>
      Effect.succeed(
        new McpSchema.CallToolResult({ isError: false, content: [{ type: "text", text: "ran" }] }),
      ),
  } as unknown as AddToolOptions;
  const confirming = {
    ...cards,
    confirm: () =>
      Effect.sync(() => {
        asked = true;
        return "approved";
      }),
  } as unknown as FwaiConfirmCards.FwaiConfirmCards["Service"];
  return GroupChatGate.groupChatTool(services)(tool)
    .handle(args)
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(FwaiConfirmCards.FwaiConfirmCards, confirming),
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
      Effect.map((result) => {
        const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
        if (result.isError !== true) return asked ? "confirm" : "runs";
        return text.startsWith("permission_denied") ? "missing" : "refused";
      }),
    );
};

/** Every way of calling the tool, its write form included for one that reads without arguments. */
const shapesOf = (name: string): ReadonlyArray<Record<string, unknown>> => {
  const readsWithout = TOOL_PERMISSIONS[name]?.readsWithout;
  return callShapes(name).flatMap((shape) =>
    readsWithout === undefined ? [shape] : [shape, { ...shape, [readsWithout.arguments[0]!]: {} }],
  );
};

const EXTRA: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["fwai_provider_update", { action: "remove", instanceId: "codex" }],
  ["fwai_provider_update", { action: "remove", instanceId: "other" }],
  ["fwai_server_update", { action: "update" }],
  ["fwai_settings_update", { projectId: "p", reset: ["defaultRuntimeMode"] }],
  ["fwai_chat_add_bot", { threadId: "thread-2" }],
  ["fwai_group_ai", { action: "bind" }],
];

describe("fwai_tool_permissions agrees with the gates", () => {
  it.effect("for every tool, call shape and caller", () =>
    Effect.gen(function* () {
      const mismatches: Array<string> = [];
      for (const [label, scope] of SCOPES) {
        const view = yield* callerView(scope);
        const calls = [
          ...Object.keys(TOOL_PERMISSIONS)
            .filter((name) => TOOL_PERMISSIONS[name]?.outsideIam !== true)
            .flatMap((name) => shapesOf(name).map((shape) => [name, shape] as const)),
          ...EXTRA,
        ];
        for (const [name, args] of calls) {
          if (name === FWAI_TOOL_PERMISSIONS_TOOL || RUNTIME_ONLY.has(name)) continue;
          if (view.disabled.has(name)) continue;
          const looked = lookupTool(view, { name, arguments: args }).calls?.[0];
          if (looked === undefined) continue;
          const gate = yield* gateStatus(scope, name, args);
          // The declaration refuses after the gate passed the call.
          const expected =
            looked.reason !== undefined && DECLARATION_REFUSALS.has(looked.reason)
              ? gate === "refused"
                ? "refused"
                : looked.status
              : gate;
          if (looked.status !== expected) {
            mismatches.push(
              `${label}: ${name} ${JSON.stringify(args)} lookup=${looked.status} gate=${gate}`,
            );
          }
        }
      }
      expect(mismatches).toEqual([]);
    }),
  );
});
