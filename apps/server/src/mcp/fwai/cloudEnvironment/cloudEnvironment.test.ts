// fwai: the cloud environment and local device tools, through the same registration chain and
// gates as production. The switch and its status go to the client the message came from; local
// device reads stay on the server. Other accounts' and group chat runs reach none of them.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";
import { FWAI_MCP_TOOLS, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as FwaiLocalDevice from "../../../fwai/localDevice/FwaiLocalDevice.ts";
import * as LocalExecHub from "../../../fwai/localExec/LocalExecHub.ts";
import * as LocalExecService from "../../../fwai/localExec/LocalExecService.ts";
import * as CloudEnvironmentHandlers from "./handlers.ts";
import { FwaiCloudEnvironmentToolkit } from "./tools.ts";

const phone = { sessionId: AuthSessionId.make("session-phone") };
const decided: Array<string> = [];
const enabled: Array<boolean> = [];

/**
 * In-memory services holding only the members these tools call; the tools never reach the rest.
 */
const inMemory = <I, S>(tag: Context.Key<I, S>, members: Partial<S>) =>
  Layer.succeed(tag, members as S);

const layerServices = Layer.mergeAll(
  inMemory(LocalExecHub.LocalExecHub, {
    devices: Effect.succeed({ devices: [], cloud: true }),
  }),
  inMemory(LocalExecService.LocalExecService, {
    pendingApprovals: Effect.succeed([]),
    listCards: () => Effect.succeed([]),
    decide: (input) =>
      Effect.sync(() => decided.push(`${input.decision}:${input.executionId}`)).pipe(
        Effect.as({ executionId: input.executionId } as never),
      ),
    abort: (input) =>
      Effect.sync(() => decided.push(`abort:${input.executionId}`)).pipe(
        Effect.as({ executionId: input.executionId } as never),
      ),
  }),
  inMemory(FwaiLocalDevice.FwaiLocalDevice, {
    deviceId: null,
    state: Effect.succeed({ status: { enabled: true } } as never),
    setEnabled: (value) =>
      Effect.sync(() => enabled.push(value)).pipe(
        Effect.as({ status: { enabled: value } } as never),
      ),
    auditList: () => Effect.succeed({ entries: [], path: "/tmp/audit.log" }),
  }),
);

/** A thread that runs below full access: it may read, not change, what these tools reach. */
const cautiousThread = ThreadId.make("thread-cloud-environment-cautious");

const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (id) =>
        Effect.succeed(
          liveThreadShell(id, id === cautiousThread ? { runtimeMode: "approval-required" } : {}),
        ),
    }),
  ),
).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "cloud-environment-tools" })));

const layerTool = () =>
  McpHttpServer.toolkitRegistration(
    FwaiCloudEnvironmentToolkit,
    CloudEnvironmentHandlers.layer,
  ).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(Layer.mergeAll(FwaiClientActions.layer, layerThreads, layerServices)),
    Layer.provideMerge(NodeServices.layer),
    // The gate reads the bot owner's answers where the provider adapters leave them.
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "cloud-environment-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "cloud-environment-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const threadId = ThreadId.make("thread-cloud-environment");
const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-current-client"),
  requestNamespace: "session-current-client-tool",
  thread: {
    threadId,
    providerSessionId: "session-current-client-tool",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const fromPhone = scopeOf({ originClientSessionId: phone.sessionId });
const colleague = scopeOf({ actingAccountId: "user-bob" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project-current-client"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: agentMcpToolName(name), arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      );
    return result as McpSchema.CallToolResult;
  });

const text = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

const starting = {
  phase: "initializing",
  desired: true,
  entitled: true,
  environmentId: null,
  displayName: null,
  stage: "starting-container",
  error: null,
} as const;
const running = {
  phase: "connected",
  desired: true,
  entitled: true,
  environmentId: "environment-cloud",
  displayName: "Cloud",
  stage: null,
  error: null,
} as const;

/** The phone serving in the test's scope, answering as its cloud environment controller would. */
const servePhone = (asked: Array<string>) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(phone, { surface: "mobile" });
    yield* Stream.runForEach(requests, (request) => {
      const operation =
        request.request.action === "cloud_environment" ? request.request.operation : "?";
      asked.push(operation);
      const read = operation === "status";
      return actions.respond(phone, {
        requestId: request.requestId,
        outcome: {
          type: "ok",
          result: {
            action: "cloud_environment",
            state: read ? running : starting,
            settled: read,
          },
        },
      });
    }).pipe(Effect.forkScoped);
  });

it.effect("turns the cloud environment on in the client the message came from", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    for (const tool of [
      "fwai_cloud_environment",
      "fwai_local_device",
      "fwai_local_device_settings",
    ]) {
      expect(FWAI_MCP_TOOLS.has(tool)).toBe(true);
    }
    yield* servePhone(asked);
    const on = yield* call(fromPhone, "fwai_cloud_environment", { action: "turn_on" });
    expect(on.isError, text(on)).toBe(false);
    expect(on.structuredContent).toMatchObject({
      action: "turn_on",
      settled: false,
      state: { phase: "initializing", stage: "starting-container" },
    });
    expect(asked).toEqual(["turn_on"]);
    // Status is read by the same client with its own account, as its Settings reads it.
    const status = yield* call(fromPhone, "fwai_cloud_environment", { action: "status" });
    expect(status.structuredContent).toEqual({ action: "status", state: running, settled: true });
    expect(asked).toEqual(["turn_on", "status"]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("never reads or flips for a run no client started, a colleague or a group", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    yield* servePhone(asked);
    const fromSchedule = yield* call(scopeOf(), "fwai_cloud_environment", { action: "turn_off" });
    expect(text(fromSchedule)).toContain("no_origin_client");
    // Without a client there is nothing to read with: the server never reads as the owner.
    const statusFromSchedule = yield* call(scopeOf(), "fwai_cloud_environment", {
      action: "status",
    });
    expect(statusFromSchedule.isError).toBe(true);
    expect(text(statusFromSchedule)).toContain("no_origin_client");
    const statusFromColleague = yield* call(colleague, "fwai_cloud_environment", {
      action: "status",
    });
    expect(text(statusFromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);
    const fromColleague = yield* call(colleague, "fwai_cloud_environment", { action: "turn_off" });
    expect(text(fromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);
    const fromGroup = yield* call(groupRun, "fwai_cloud_environment", { action: "turn_off" });
    expect(text(fromGroup)).toContain("this run cannot ask for it");
    const statusFromGroup = yield* call(groupRun, "fwai_cloud_environment", { action: "status" });
    expect(statusFromGroup.isError).toBe(true);
    expect(text(statusFromGroup)).toContain("this run cannot ask for it");
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("answers local commands and the computer's switch on the server", () =>
  Effect.gen(function* () {
    decided.length = 0;
    enabled.length = 0;
    const computers = yield* call(fromPhone, "fwai_local_device", { action: "computers" });
    // Not a cloud environment here, and the answer says so as clients read it.
    expect(computers.structuredContent).toEqual({ computers: { devices: [], cloud: false } });
    yield* call(fromPhone, "fwai_local_device", { action: "approve", executionId: "exec-1" });
    yield* call(fromPhone, "fwai_local_device", { action: "deny", executionId: "exec-3" });
    yield* call(fromPhone, "fwai_local_device", { action: "abort", executionId: "exec-2" });
    expect(decided).toEqual(["approve:exec-1", "deny:exec-3", "abort:exec-2"]);
    const noId = yield* call(fromPhone, "fwai_local_device", { action: "deny" });
    expect(text(noId)).toContain("executionId");

    yield* call(fromPhone, "fwai_local_device_settings", { action: "set_enabled", enabled: false });
    expect(enabled).toEqual([false]);
    const audit = yield* call(fromPhone, "fwai_local_device_settings", { action: "audit" });
    expect(audit.structuredContent).toEqual({ audit: { entries: [], path: "/tmp/audit.log" } });
    const fromColleague = yield* call(colleague, "fwai_local_device_settings", {
      action: "status",
    });
    expect(text(fromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);
  }).pipe(Effect.scoped, Effect.provide(layerTool())),
);

it.effect("a thread below full access reads but changes nothing", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    decided.length = 0;
    enabled.length = 0;
    yield* servePhone(asked);
    const cautious = {
      ...scopeOf({ originClientSessionId: phone.sessionId }),
      thread: { ...fromPhone.thread!, threadId: cautiousThread },
    };
    const status = yield* call(cautious, "fwai_cloud_environment", { action: "status" });
    expect(status.isError, text(status)).toBe(false);
    expect(asked).toEqual(["status"]);
    const pending = yield* call(cautious, "fwai_local_device", { action: "pending" });
    expect(pending.isError, text(pending)).toBe(false);
    for (const [tool, args] of [
      ["fwai_cloud_environment", { action: "turn_on" }],
      ["fwai_local_device", { action: "approve", executionId: "exec-1" }],
      ["fwai_local_device_settings", { action: "set_enabled", enabled: true }],
    ] as const) {
      const refused = yield* call(cautious, tool, args);
      expect(refused.isError, `${tool} ${args.action}`).toBe(true);
    }
    expect(asked).toEqual(["status"]);
    expect(decided).toEqual([]);
    expect(enabled).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});
