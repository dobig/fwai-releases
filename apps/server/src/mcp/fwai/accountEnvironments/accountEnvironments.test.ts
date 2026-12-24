// fwai: the account environments tool, through the same registration chain and gates as
// production. Every action goes to the client the message came from, which holds the account here
// in memory; the server only marks which environment is its own. Other accounts' and group chat
// runs reach none of it.
import { toolNotFound } from "../../../../testkit/fwai/FwaiBotNever.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  AuthSessionId,
  EnvironmentId,
  type FwaiAccountEnvironment,
  type FwaiClientAction,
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
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as AccountEnvironmentsHandlers from "./handlers.ts";
import { FWAI_ACCOUNT_ENVIRONMENTS_TOOL, FwaiAccountEnvironmentsToolkit } from "./tools.ts";

const TOOL = FWAI_ACCOUNT_ENVIRONMENTS_TOOL;
const web = { sessionId: AuthSessionId.make("session-web") };
const here = EnvironmentId.make("environment-here");
const laptop = EnvironmentId.make("environment-laptop");

const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
    }),
  ),
).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "account-environments" })));

const layerTool = () =>
  McpHttpServer.toolkitRegistration(
    FwaiAccountEnvironmentsToolkit,
    AccountEnvironmentsHandlers.layer,
  ).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(Layer.mergeAll(FwaiClientActions.layer, layerThreads)),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "account-environments-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "account-environments-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const threadId = ThreadId.make("thread-account-environments");
const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId: here,
  requestNamespace: "session-account-environments",
  thread: {
    threadId,
    providerSessionId: "session-account-environments",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const fromWeb = scopeOf({ originClientSessionId: web.sessionId });
const colleague = scopeOf({ actingAccountId: "user-bob" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project-account-environments"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

const call = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: agentMcpToolName(TOOL), arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      );
    return result as McpSchema.CallToolResult;
  });

const text = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

const record = (environmentId: EnvironmentId, name: string): FwaiAccountEnvironment => ({
  environmentId,
  name,
  online: true,
  // The client cannot tell; the server sets it.
  current: false,
  link: "managed_tunnel",
  linkedAt: "2026-12-01T00:00:00.000Z",
});

/**
 * The web client the message came from, holding the account's environments as the relay would:
 * it lists them, links one (a tunnel counts against the cap) and unlinks one.
 */
const serveWeb = (asked: Array<FwaiClientAction>) =>
  Effect.gen(function* () {
    const account = new Map([[laptop, record(laptop, "Laptop")]]);
    const report = () => ({
      environments: [...account.values()],
      currentEnvironmentId: here,
      tunnels: {
        activeTunnels: [...account.values()].filter((env) => env.link === "managed_tunnel").length,
        maxTunnels: 3,
      },
    });
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(web, { surface: "web" });
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        const ask = request.request;
        asked.push(ask);
        if (ask.action !== "account_environments") return;
        let changed: boolean | undefined;
        const target = ask.environmentId ?? here;
        if (ask.operation === "link") {
          const link = ask.mode === "publish_only" ? "publish_only" : "managed_tunnel";
          changed = account.get(target)?.link !== link;
          account.set(target, { ...record(target, "Here"), link });
        } else if (ask.operation === "unlink") {
          changed = account.delete(target);
        }
        yield* actions.respond(web, {
          requestId: request.requestId,
          outcome: {
            type: "ok",
            result: {
              action: "account_environments",
              report: report(),
              ...(changed === undefined ? {} : { changed }),
            },
          },
        });
      }).pipe(Effect.orDie),
    ).pipe(Effect.forkScoped);
  });

it.effect("lists, links and unlinks the account's environments in the client", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    expect(FWAI_MCP_TOOLS.has(TOOL)).toBe(true);
    expect(agentMcpToolName(TOOL)).toBe("fwai_code_account_environments");
    yield* serveWeb(asked);

    const listed = yield* call(fromWeb, { action: "list" });
    expect(listed.isError, text(listed)).toBe(false);
    expect(listed.structuredContent).toEqual({
      environments: [record(laptop, "Laptop")],
      currentEnvironmentId: here,
      tunnels: { activeTunnels: 1, maxTunnels: 3 },
    });

    // Linking this environment: the server marks it as the current one.
    const linked = yield* call(fromWeb, { action: "link" });
    expect(linked.isError, text(linked)).toBe(false);
    expect(linked.structuredContent).toMatchObject({
      changed: true,
      environments: [
        { environmentId: laptop, current: false },
        { environmentId: here, current: true, link: "managed_tunnel" },
      ],
      tunnels: { activeTunnels: 2, maxTunnels: 3 },
    });
    const again = yield* call(fromWeb, { action: "link" });
    expect(again.structuredContent).toMatchObject({ changed: false });

    const activityOnly = yield* call(fromWeb, {
      action: "link",
      environmentId: laptop,
      mode: "publish_only",
    });
    expect(activityOnly.structuredContent).toMatchObject({
      changed: true,
      tunnels: { activeTunnels: 1 },
    });

    const unlinked = yield* call(fromWeb, { action: "unlink", environmentId: laptop });
    expect(unlinked.structuredContent).toMatchObject({
      changed: true,
      environments: [{ environmentId: here, current: true }],
    });
    const gone = yield* call(fromWeb, { action: "unlink" });
    expect(gone.structuredContent).toMatchObject({ changed: true, environments: [] });

    expect(asked).toEqual([
      { action: "account_environments", operation: "list" },
      { action: "account_environments", operation: "link" },
      { action: "account_environments", operation: "link" },
      {
        action: "account_environments",
        operation: "link",
        environmentId: laptop,
        mode: "publish_only",
      },
      { action: "account_environments", operation: "unlink", environmentId: laptop },
      { action: "account_environments", operation: "unlink" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("refuses `mode` outside link without asking the client", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    yield* serveWeb(asked);
    const refused = yield* call(fromWeb, { action: "unlink", mode: "managed" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("`mode` is only for `link`");
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("never reaches the account for a run no client started, a colleague or a group", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    yield* serveWeb(asked);
    const fromSchedule = yield* call(scopeOf(), { action: "list" });
    expect(text(fromSchedule)).toContain("no_origin_client");
    const fromColleague = yield* call(colleague, { action: "list" });
    expect(text(fromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);
    const colleagueUnlink = yield* call(colleague, { action: "unlink" });
    expect(text(colleagueUnlink)).toBe(COLLABORATOR_TOOL_REFUSAL);
    expect(yield* toolNotFound(call(groupRun, { action: "unlink" }))).toBe(true);
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});
