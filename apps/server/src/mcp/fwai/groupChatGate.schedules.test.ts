import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, type McpServer } from "effect/ai";

import type * as ChatBotSchedules from "../../chatBot/ChatBotSchedules.ts";
import type * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "./collaboratorGate.ts";
import * as GroupChatGate from "./groupChatGate.ts";

// Upstream's schedule tools as another account's run here (a collaborator in a shared thread)
// reaches them: group chat tasks are refused by name, and the collaborator role holds no
// schedules, so its own tasks are refused too.

const GROUP_TASK = "scheduled-task:group";
const OWN_TASK = "scheduled-task:collaborator";

const isToolResult = Schema.is(McpSchema.CallToolResult);

type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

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
const collaborator = scopeOf({ actingAccountId: "mallory" });
const owner = scopeOf();

const result = (structuredContent: unknown) =>
  new McpSchema.CallToolResult({
    isError: false,
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  });

/** A stand-in for upstream's tool: records what reached it and lists both tasks. */
const upstreamTool = (name: string, reached: Array<string>): AddToolOptions =>
  ({
    tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.sync(() => {
        reached.push(`${name}:${JSON.stringify(payload)}`);
        return name === "list_scheduled_tasks"
          ? result({
              tasks: [{ scheduledTaskId: GROUP_TASK }, { scheduledTaskId: OWN_TASK }],
            })
          : result({ ok: true });
      }),
  }) as unknown as AddToolOptions;

const services: GroupChatGate.GroupChatGateServices = {
  projects: Option.none(),
  deliveries: Option.none(),
  grants: Option.none(),
  scheduleHook: Option.none(),
  fileSystem: Option.none(),
  path: Option.none(),
  schedules: Option.some({
    groupTaskIds: Effect.succeed(new Set([GROUP_TASK])),
  } as unknown as ChatBotSchedules.ChatBotSchedules["Service"]),
  // The collaborator's own task runs in its shared thread, which its run may reach.
  projections: Option.none(),
  content: Option.none(),
  scheduledTasks: Option.some({
    list: () =>
      Effect.succeed({
        tasks: [
          { id: OWN_TASK, threadId: "thread-shared" },
          { id: GROUP_TASK, threadId: "thread-bot" },
        ],
      }),
  } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]),
};

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  payload: Record<string, unknown>,
  reached: Array<string>,
) =>
  GroupChatGate.groupChatTool(services)(upstreamTool(name, reached))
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
      Effect.map((answer) => ({
        isError: answer.isError === true,
        structured: answer.structuredContent,
        text: answer.content.map((part) => ("text" in part ? part.text : "")).join(""),
      })),
    );

it.effect("another account's run never lists a group chat's tasks", () =>
  Effect.gen(function* () {
    const reached: Array<string> = [];
    const listed = yield* call(collaborator, "list_scheduled_tasks", {}, reached);
    expect(listed.isError).toBe(true);
    expect(listed.text).toBe(COLLABORATOR_TOOL_REFUSAL);
    expect(reached).toEqual([]);
    // The owner's own runs see every task.
    const ownerListed = yield* call(owner, "list_scheduled_tasks", {}, reached);
    expect(JSON.stringify(ownerListed.structured)).toContain(GROUP_TASK);
  }),
);

it.effect("another account's run cannot change, delete or run a group chat's task", () =>
  Effect.gen(function* () {
    const reached: Array<string> = [];
    for (const [name, argument] of [
      ["schedule_task", "scheduledTaskId"],
      ["delete_scheduled_task", "scheduledTaskId"],
      ["run_scheduled_task_now", "taskId"],
    ] as const) {
      const refused = yield* call(collaborator, name, { [argument]: GROUP_TASK }, reached);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("belongs to a group chat");
      // Its own tasks, and new ones, are refused by the role.
      const own = yield* call(collaborator, name, { [argument]: OWN_TASK }, reached);
      expect(own.text).toBe(COLLABORATOR_TOOL_REFUSAL);
    }
    expect((yield* call(collaborator, "schedule_task", { prompt: "x" }, reached)).text).toBe(
      COLLABORATOR_TOOL_REFUSAL,
    );
    expect(reached).toEqual([]);
    // The owner's own runs keep upstream's behaviour.
    expect(
      (yield* call(owner, "delete_scheduled_task", { scheduledTaskId: GROUP_TASK }, reached))
        .isError,
    ).toBe(false);
  }),
);

it.effect("padding a group task's id does not get another account's run past the gate", () =>
  Effect.gen(function* () {
    const reached: Array<string> = [];
    for (const [name, argument] of [
      ["schedule_task", "scheduledTaskId"],
      ["delete_scheduled_task", "scheduledTaskId"],
      ["run_scheduled_task_now", "taskId"],
    ] as const) {
      const padded = yield* call(collaborator, name, { [argument]: `  ${GROUP_TASK}\n` }, reached);
      expect(padded.isError).toBe(true);
      expect(padded.text).toContain("belongs to a group chat");
    }
    expect(reached).toEqual([]);
  }),
);
