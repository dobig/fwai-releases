import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { FWAI_GATEWAY_ROUTE_ENV } from "../../../fwaiGateway/routeEnv.ts";
import * as CodexManagedTokenBroker from "../../../provider/CodexManagedTokenBroker.ts";
import { jobsGoLive } from "../../../personalAgent/jobs/jobsLive.ts";
import { jobThreadsAre, turnOver, wroteOn } from "../../../personalAgent/jobs/jobWordsSent.ts";
import { personalAgentRuntimePolicy } from "../../../personalAgent/personalAgentPolicy.ts";
import { makeClaudeQueryOptions } from "../ClaudeAdapter.ts";
import * as FwaiClaude from "./claudeAdapter.ts";

const hostServices = ServerConfig.layerTest(process.cwd(), { prefix: "fwai-claude-adapter-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const routeServices = Layer.mergeAll(
  Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
    endpoint: Effect.succeed("/tmp/t3-token-test/s"),
  }),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-claude-gateway")),
  }),
  Layer.succeed(HostProcess.Platform, "darwin"),
  hostServices,
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({ T3CODE_FWAI_GATEWAY_URL: "https://api-staging.fwaii.com" }),
  ),
);

it.effect("gives a routed Claude instance the gateway's endpoint and key helper", () =>
  Effect.gen(function* () {
    const options = yield* FwaiClaude.gatewayOptions({ [FWAI_GATEWAY_ROUTE_ENV]: "1" });
    assert.equal(options.sdkSettings?.env.ANTHROPIC_BASE_URL, "https://api-staging.fwaii.com");
    assert.include(options.sdkSettings?.apiKeyHelper, "__fwai-gateway-token");
    assert.deepEqual(yield* FwaiClaude.gatewayOptions({}), {});
  }).pipe(Effect.provide(routeServices)),
);

it.effect("leaves a routed instance unrouted when the token listener is unavailable", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* FwaiClaude.gatewayOptions({ [FWAI_GATEWAY_ROUTE_ENV]: "1" }), {});
  }).pipe(Effect.provide(hostServices)),
);

it.effect("restarts a live query after an API 400 unless it runs background work", () =>
  Effect.gen(function* () {
    const liveQuery = {};
    FwaiClaude.noteTurnResult(liveQuery, { subtype: "success", api_error_status: 429 });
    assert.isFalse(FwaiClaude.replacePending(liveQuery));
    FwaiClaude.noteTurnResult(liveQuery, { subtype: "success", api_error_status: 400 });
    assert.isTrue(FwaiClaude.replacePending(liveQuery));
    yield* FwaiClaude.keepIfBackgroundWork(liveQuery, () => Effect.succeed(false));
    assert.isTrue(FwaiClaude.replacePending(liveQuery));
    yield* FwaiClaude.keepIfBackgroundWork(liveQuery, () => Effect.succeed(true));
    assert.isFalse(FwaiClaude.replacePending(liveQuery));
    assert.isFalse(FwaiClaude.replacePending(null));
  }),
);

// LocalExecService asks for each run_on_local command, so Claude does not ask first.
const runOnLocalOptions = { toolUseID: "tool-1" };
const allowed = {
  behavior: "allow",
  updatedInput: { command: "ls" },
  toolUseID: "tool-1",
} as const;
const runOnLocal = "mcp__fwai-code__run_on_local";

it("lets Claude call run_on_local without its own prompt where fwai's gate asks", () => {
  for (const runtimePolicy of [
    { runtimeMode: "approval-required" },
    { runtimeMode: "auto-accept-edits" },
    { runtimeMode: "approval-required", approvalPolicy: "on-request" },
  ]) {
    assert.deepEqual(
      FwaiClaude.allows({ runtimePolicy }, runOnLocal, { command: "ls" }, runOnLocalOptions),
      allowed,
      JSON.stringify(runtimePolicy),
    );
  }
});

it("leaves run_on_local to Claude in full access, with approvals off, and under an ask rule", () => {
  const ask = (runtimePolicy: object, extra: object = {}) =>
    FwaiClaude.allows(
      { runtimePolicy },
      runOnLocal,
      { command: "ls" },
      { ...runOnLocalOptions, ...extra },
    );
  // fwai's gate does not ask in full access, so Claude's own handling is the only one left.
  assert.isUndefined(ask({ runtimeMode: "full-access" }), "full access");
  assert.isUndefined(
    ask({ runtimeMode: "approval-required", approvalPolicy: "never" }),
    "approvals off",
  );
  assert.isUndefined(
    ask({ runtimeMode: "approval-required" }, { matchedAskRule: { toolName: runOnLocal } }),
    "the user's ask rule",
  );
});

it("does not let Claude skip its prompt for any other fwai tool", () => {
  for (const tool of [
    "mcp__fwai-code__fwai_code_thread_send",
    "mcp__fwai-code__schedule_task",
    "mcp__someone-else__run_on_local",
    "Bash",
  ]) {
    assert.isUndefined(
      FwaiClaude.allows(
        { runtimePolicy: { runtimeMode: "approval-required" } },
        tool,
        {},
        runOnLocalOptions,
      ),
      tool,
    );
  }
});

it("pre-approves the personal agent's read-only tools under the names Claude calls them", () => {
  assert.deepEqual(FwaiClaude.withReadOnlyMcpTools(["Read"]), [
    "Read",
    "mcp__fwai-code__fwai_code_agent_colleagues",
    "mcp__fwai-code__fwai_code_agent_inbox",
    "mcp__fwai-code__fwai_code_agent_propose",
    "mcp__fwai-code__fwai_code_agent_thread_list",
    "mcp__fwai-code__fwai_code_agent_thread_read",
    "mcp__fwai-code__fwai_code_agent_prior_request_read",
    "mcp__fwai-code__fwai_code_agent_work_start",
    "mcp__fwai-code__secret_list",
    "mcp__fwai-code__fwai_code_tool_permissions",
    "mcp__fwai-code__fwai_code_plugin_query",
  ]);
});

it.effect("turns Claude's auto memory off for a colleague's request, and only there", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { attest } = yield* FwaiClaude.attestation(
      { fileSystem, environment: {}, sdkSettings: undefined },
      () => Effect.succeed([]),
    );
    const request = personalAgentRuntimePolicy({
      driver: "claudeAgent",
      agentDirectory: "/home/user/agent",
      requestDirectory: "/home/user/.fwai/userdata/personal-agent/requests",
      readableRoots: ["/home/user/app"],
      homeDirectory: "/home/user",
    })!;
    const turn = (runtimePolicy: {
      readonly cwd: string | null;
      readonly sandboxPolicy?: unknown;
    }) =>
      attest({ showThinkingSummaries: true }, { threadId: "t", runtimePolicy, appThread: {} }, "s");
    const requestSettings = (yield* turn(request)).sdkSettings;
    assert.equal(requestSettings?.autoMemoryEnabled, false);
    assert.equal(requestSettings?.showThinkingSummaries, true);
    const window = (yield* turn({ cwd: "/home/user/agent" })).sdkSettings;
    assert.isUndefined(window?.autoMemoryEnabled);
  }).pipe(Effect.provide(hostServices)),
);

const claudeHooks = (threadId: string, stop = true) =>
  makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-4-5",
    },
    nativeThreadId: "native",
    fwaiThreadId: threadId,
    resume: false,
    cwd: "/work/bot",
    ...(stop ? { onStop: () => Promise.resolve({}) } : {}),
  }).hooks ?? {};

it.effect("holds the action of a job's agent until it knows what its user wrote", () =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(jobsGoLive), (off) => Effect.sync(off));
    jobThreadsAre((threadId) => threadId === "owner");
    assert.notProperty(claudeHooks("thread-1"), "PreToolUse");
    const ask = claudeHooks("owner").PreToolUse![0]!.hooks[0]!;
    const call = (tool: string) =>
      Effect.promise(() =>
        ask({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: {} } as never, "call", {
          signal: new AbortController().signal,
        }),
      );
    assert.deepEqual(yield* call("Bash"), {});
    wroteOn("owner", "message", "等等，先别合");
    assert.deepEqual(yield* call("Read"), {});
    const held = yield* call("Bash");
    assert.include(JSON.stringify(held), '"permissionDecision":"deny"');
    assert.include(JSON.stringify(held), "等等，先别合");
    turnOver("owner");
    assert.deepEqual(yield* call("Bash"), {});
    // With no sign that it was read, it is not held for good.
    wroteOn("owner", "message", "谢谢");
    for (let index = 0; index < 5; index++) assert.notDeepEqual(yield* call("Bash"), {});
    assert.deepEqual(yield* call("Bash"), {});
  }).pipe(Effect.scoped),
);

it.effect("gives fwai Bot's window no hook, so none of its lookups is stopped", () =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(jobsGoLive), (off) => Effect.sync(off));
    const window = "personal-agent-00000000-0000-4000-8000-000000001085";
    assert.sameMembers(Object.keys(claudeHooks(window)), ["Stop"]);
    assert.notProperty(claudeHooks(window, false), "PreToolUse");
  }).pipe(Effect.scoped),
);
