// fwai: `fwai_current_client` (agents: `fwai_code_current_client`) from the tool call to the client
// whose message started the run, through the same registration chain and gates as production. No
// other client is ever asked, and other accounts' and group chat runs reach none.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  AuthSessionId,
  EnvironmentId,
  type FwaiClientActionServeInput,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";
import { FWAI_MCP_TOOLS, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as CurrentClientHandlers from "./handlers.ts";
import { FwaiCurrentClientToolkit } from "./tools.ts";

const phone = { sessionId: AuthSessionId.make("session-phone") };
const laptop = { sessionId: AuthSessionId.make("session-laptop") };

const layerTool = () =>
  McpHttpServer.toolkitRegistration(FwaiCurrentClientToolkit, CurrentClientHandlers.layer).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      Layer.mergeAll(FwaiClientActions.layer, McpToolAccessTestkit.liveThreadsLayer),
    ),
    Layer.provideMerge(NodeServices.layer),
    // The gate reads the bot owner's answers where the provider adapters leave them.
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "current-client-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "current-client-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const threadId = ThreadId.make("thread-current-client");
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
const scheduled = scopeOf();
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

const call = (scope: McpInvocationContext.McpInvocationScope) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "fwai_code_current_client", arguments: {} })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      );
    return result as McpSchema.CallToolResult;
  });

const text = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

/** A client serving in the test's scope; records which client was asked. */
const serveClient = (
  caller: FwaiClientActions.FwaiClientActionCaller,
  input: FwaiClientActionServeInput,
  asked: Array<string>,
) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(caller, input);
    yield* Stream.runForEach(requests, (request) =>
      Effect.sync(() => asked.push(`${input.surface}:${request.threadId}`)).pipe(
        Effect.andThen(
          actions.respond(caller, {
            requestId: request.requestId,
            outcome: { type: "ok", result: { action: "info", client: input } },
          }),
        ),
      ),
    ).pipe(Effect.forkScoped);
  });

it.effect("asks the client the message came from; agents see `fwai_code_current_client`", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    expect(FWAI_MCP_TOOLS.has("fwai_current_client")).toBe(true);
    expect(agentMcpToolName("fwai_current_client")).toBe("fwai_code_current_client");
    const names = (yield* McpServer.McpServer).tools.map(({ tool }) => tool.name);
    expect(names).toContain("fwai_code_current_client");

    const offline = yield* call(fromPhone);
    expect(offline.isError).toBe(true);
    expect(text(offline)).toContain("client_not_connected");

    yield* serveClient(laptop, { surface: "desktop" }, asked);
    yield* serveClient(phone, { surface: "mobile", appVersion: "1.0.28" }, asked);
    const result = yield* call(fromPhone);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      client: { surface: "mobile", appVersion: "1.0.28" },
    });
    expect(asked).toEqual([`mobile:${threadId}`]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("a run no client started, another account's run and a group run reach no client", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    yield* serveClient(phone, { surface: "mobile" }, asked);
    const fromSchedule = yield* call(scheduled);
    expect(fromSchedule.isError).toBe(true);
    expect(text(fromSchedule)).toContain("no_origin_client");

    const fromColleague = yield* call(colleague);
    expect(fromColleague.isError).toBe(true);
    expect(text(fromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);

    // Off the group list: it waits for the bot's owner, and this client cannot ask them.
    const fromGroup = yield* call(groupRun);
    expect(fromGroup.isError).toBe(true);
    expect(text(fromGroup)).toContain("this run cannot ask for it");

    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});
