import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import * as ClaudeAdapter from "../ClaudeAdapter.ts";

import * as FwaiClaude from "./claudeAdapter.ts";
import * as FwaiCodex from "./codexAdapter.ts";

// A group chat run's schedule tools ask nobody; every other approval still reaches the owner.

const flagged = { approveGroupScheduleTools: true };
const elicitation = (meta: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  mode: "form",
  serverName: FwaiCodex.MCP_SERVER_NAME,
  message: 'Allow the fwai-code MCP server to run tool "schedule_task"?',
  _meta: { codex_approval_kind: "mcp_tool_call", ...meta },
  ...overrides,
});

it("accepts Codex's tool approval for a group schedule tool on fwai's server in a group run", () => {
  for (const tool of [
    "schedule_task",
    "delete_scheduled_task",
    "list_scheduled_tasks",
    "fwai_code_permission_request",
  ]) {
    assert.isTrue(
      FwaiCodex.answersItself(
        undefined,
        { runtimePolicy: flagged },
        elicitation({ tool_name: tool }),
      ),
      tool,
    );
  }
});

it("leaves every other Codex approval to the owner", () => {
  const ask = (policy: object, payload: ReturnType<typeof elicitation>) =>
    FwaiCodex.answersItself(undefined, { runtimePolicy: policy }, payload);
  assert.isFalse(ask({}, elicitation({ tool_name: "schedule_task" })), "not a group run");
  assert.isFalse(ask(flagged, elicitation({ tool_name: "t3_thread_send" })), "another tool");
  assert.isFalse(
    ask(flagged, elicitation({ tool_name: "schedule_task" }, { serverName: "someone-else" })),
    "another server",
  );
  assert.isFalse(
    ask(flagged, elicitation({ tool_name: "schedule_task", codex_approval_kind: "other" })),
    "not a tool-call approval",
  );
  assert.isFalse(
    ask(flagged, elicitation({ tool_name: "schedule_task" }, { mode: "url" })),
    "not a form",
  );
  assert.isFalse(ask(flagged, elicitation({})), "no tool named");
  assert.isFalse(
    FwaiCodex.answersItself(
      { pushHooks: false },
      { runtimePolicy: flagged },
      elicitation({ tool_name: "schedule_task" }),
    ),
    "a question a T3 tool asks itself",
  );
});

it("lets Claude run the group schedule tools in a group run, unless an ask rule names them", () => {
  const options = { toolUseID: "tool-1" };
  assert.deepEqual(
    FwaiClaude.allows(
      { runtimePolicy: flagged },
      "mcp__fwai-code__schedule_task",
      { prompt: "x" },
      options,
    ),
    { behavior: "allow", updatedInput: { prompt: "x" }, toolUseID: "tool-1" },
  );
  assert.isUndefined(
    FwaiClaude.allows({ runtimePolicy: {} }, "mcp__fwai-code__schedule_task", {}, options),
  );
  assert.isUndefined(
    FwaiClaude.allows(
      { runtimePolicy: flagged },
      "mcp__fwai-code__schedule_task",
      {},
      {
        ...options,
        matchedAskRule: "mcp__fwai-code__schedule_task",
      },
    ),
  );
  assert.isUndefined(FwaiClaude.allows({ runtimePolicy: flagged }, "Bash", {}, options));
  assert.deepEqual(FwaiClaude.withGroupScheduleTools(["a"], {}), ["a"]);
  assert.deepEqual(FwaiClaude.withGroupScheduleTools(["a"], flagged), [
    "a",
    "mcp__fwai-code__schedule_task",
    "mcp__fwai-code__delete_scheduled_task",
    "mcp__fwai-code__fwai_code_permission_request",
  ]);
});

it("pre-approves exactly the group schedule writes in a group run's read-only Claude sandbox", () => {
  const threadId = ThreadId.make("thread-group-bot");
  const overrides = (approveGroupScheduleTools: boolean | undefined) =>
    ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession: {
        environmentId: EnvironmentId.make("environment-group-bot"),
        threadId,
        providerSessionId: "mcp-session-group-bot",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret",
        browserToolsAvailable: true,
      },
      readOnlySandbox: true,
      approveGroupScheduleTools,
    }).allowedTools ?? [];
  const group = overrides(true);
  assert.include(group, "mcp__fwai-code__schedule_task");
  assert.include(group, "mcp__fwai-code__delete_scheduled_task");
  assert.notInclude(group, "mcp__fwai-code__fwai_code_thread_send");
  assert.notInclude(group, ClaudeAdapter.CLAUDE_T3_MCP_TOOL_WILDCARD);
  for (const plain of [overrides(false), overrides(undefined)]) {
    assert.notInclude(plain, "mcp__fwai-code__schedule_task");
    assert.notInclude(plain, "mcp__fwai-code__delete_scheduled_task");
  }

  const options = { toolUseID: "tool-2" };
  const groupRun = { runtimePolicy: { approveGroupScheduleTools: true } };
  assert.strictEqual(
    FwaiClaude.allows(groupRun, "mcp__fwai-code__delete_scheduled_task", {}, options)?.behavior,
    "allow",
  );
  assert.isUndefined(
    FwaiClaude.allows(groupRun, "mcp__fwai-code__fwai_code_thread_send", {}, options),
  );
});

it("lets Claude ask the owner for permissions in a group run without asking about it", () => {
  assert.deepEqual(
    FwaiClaude.allows(
      { runtimePolicy: flagged },
      "mcp__fwai-code__fwai_code_permission_request",
      { reason: "x" },
      { toolUseID: "tool-2" },
    ),
    { behavior: "allow", updatedInput: { reason: "x" }, toolUseID: "tool-2" },
  );
});
