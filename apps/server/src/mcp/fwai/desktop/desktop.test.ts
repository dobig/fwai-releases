// fwai: `fwai_desktop` (agents: `fwai_code_desktop`) from the tool call to the desktop app serving this server, through the
// same registration chain and gates as production. Other accounts' runs and group chat runs never
// reach the desktop.
import { NEVER_FOR_BOTS } from "../../../../testkit/fwai/FwaiBotNever.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  AuthSessionId,
  EnvironmentId,
  type FwaiDesktopCall,
  type FwaiDesktopCallResult,
  type FwaiDesktopInfo,
  type FwaiDesktopNetworkState,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";
import { FWAI_MCP_TOOLS, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";

import * as FwaiDesktopCalls from "../../../fwai/desktop/FwaiDesktopCalls.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as FwaiDesktopHandlers from "./handlers.ts";
import { FwaiDesktopToolkit } from "./tools.ts";
import { ModeGateWithoutCardsForTests } from "../modeGate.ts";

const info: FwaiDesktopInfo = { appVersion: "1.0.21", platform: "darwin", arch: "arm64" };
const desktop = {
  sessionId: AuthSessionId.make("session-desktop"),
  subject: FwaiDesktopCalls.DESKTOP_BOOTSTRAP_SUBJECT,
};

const layerDesktopTool = () =>
  McpHttpServer.toolkitRegistration(FwaiDesktopToolkit, FwaiDesktopHandlers.layer).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      Layer.mergeAll(FwaiDesktopCalls.layer, McpToolAccessTestkit.liveThreadsLayer),
    ),
    Layer.provideMerge(NodeServices.layer),
    // The gate reads the bot owner's answers where the provider adapters leave them.
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "desktop-tool-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "desktop-tool-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const threadId = ThreadId.make("thread-desktop");
const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-desktop"),
  requestNamespace: "session-desktop-tool",
  thread: {
    threadId,
    providerSessionId: "session-desktop-tool",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  // As `/mcp` auth reads it: a full-access thread.
  fwaiRun: { modes: { runtimeMode: "full-access", interactionMode: "default" }, ...fwaiRun },
});
const owner = scopeOf();
const colleague = scopeOf({ actingAccountId: "user-bob" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project-desktop"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

const call = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "fwai_code_desktop", arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(ModeGateWithoutCardsForTests, true),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      );
    return result as McpSchema.CallToolResult;
  });

const text = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

const offNetwork: FwaiDesktopNetworkState = {
  exposure: {
    mode: "local-only",
    endpointUrl: null,
    advertisedHost: null,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  endpoints: [],
  localEnvironmentEnabled: true,
  wsl: {
    enabled: false,
    distro: null,
    available: false,
    wslOnly: false,
    distros: [],
    preflightError: null,
  },
};

/** What a desktop app answers: its info, or its network state after applying the call. */
const answerOf = (call: FwaiDesktopCall, network: { current: FwaiDesktopNetworkState }) => {
  if (call.action === "read") return { action: "read", desktop: info } as FwaiDesktopCallResult;
  const before = network.current;
  const next: FwaiDesktopNetworkState =
    call.action === "set_exposure"
      ? { ...before, exposure: { ...before.exposure, mode: call.mode } }
      : call.action === "set_tailscale_serve"
        ? {
            ...before,
            exposure: {
              ...before.exposure,
              tailscaleServeEnabled: call.enabled,
              tailscaleServePort: call.port ?? before.exposure.tailscaleServePort,
            },
          }
        : call.action === "set_local_environment"
          ? { ...before, localEnvironmentEnabled: call.enabled }
          : call.action === "set_wsl_backend"
            ? { ...before, wsl: { ...before.wsl, enabled: call.enabled } }
            : call.action === "set_wsl_only"
              ? { ...before, wsl: { ...before.wsl, wslOnly: call.enabled } }
              : call.action === "set_wsl_distro"
                ? { ...before, wsl: { ...before.wsl, distro: call.distro } }
                : before;
  network.current = next;
  return {
    action: "network",
    network: next,
    relaunching: call.action !== "network" && next !== before,
  } as FwaiDesktopCallResult;
};

/** A desktop app serving the server in the test's scope; records what it was asked, and by whom. */
const serveDesktop = (
  asked: Array<string>,
  origins: Array<unknown> = [],
  calls: Array<FwaiDesktopCall> = [],
) =>
  Effect.gen(function* () {
    const desktopCalls = yield* FwaiDesktopCalls.FwaiDesktopCalls;
    const requests = yield* desktopCalls.connect(desktop);
    const network = { current: offNetwork };
    yield* Stream.runForEach(requests, (request) =>
      Effect.sync(() => {
        asked.push(request.call.action);
        calls.push(request.call);
        origins.push(request.origin);
      }).pipe(
        Effect.andThen(
          desktopCalls.respond(desktop, {
            requestId: request.requestId,
            outcome: { type: "ok", result: answerOf(request.call, network) },
          }),
        ),
      ),
    ).pipe(Effect.forkScoped);
  });

it.effect(
  "the owner's run reads the desktop app through the channel; agents see `fwai_code_desktop`",
  () => {
    const asked: Array<string> = [];
    return Effect.gen(function* () {
      expect(Object.keys(FwaiDesktopToolkit.tools)).toEqual(["fwai_desktop"]);
      expect(FWAI_MCP_TOOLS.has("fwai_desktop")).toBe(true);
      expect(agentMcpToolName("fwai_desktop")).toBe("fwai_code_desktop");
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name);
      expect(names).toContain("fwai_code_desktop");
      expect(names).not.toContain("fwai_desktop");

      const offline = yield* call(owner, { action: "read" });
      expect(offline.isError).toBe(true);
      expect(text(offline)).toContain("desktop_not_connected");

      const origins: Array<unknown> = [];
      yield* serveDesktop(asked, origins);
      const result = yield* call(owner, { action: "read" });
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({ desktop: info });
      expect(asked).toEqual(["read"]);
      // Each request names the thread and what started its run, for the desktop to show and log.
      yield* call(scopeOf({ originClientSessionId: "session-web" }), { action: "read" });
      // An MCP client outside a thread is named by its label.
      yield* call(
        {
          ...scopeOf(),
          thread: undefined,
          client: { sessionId: "s", label: "fwai CLI", access: "full-access" },
        } as never,
        { action: "read" },
      );
      expect(origins).toEqual([
        { caller: "thread", threadId, startedBy: "automation" },
        { caller: "thread", threadId, startedBy: "message" },
        { caller: "client", clientLabel: "fwai CLI" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerDesktopTool()));
  },
);

it.effect("another account's run and a group chat run never reach the desktop app", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    yield* serveDesktop(asked);
    const fromColleague = yield* call(colleague, { action: "read" });
    expect(fromColleague.isError).toBe(true);
    expect(text(fromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);

    // Off the group list: it waits for the bot's owner, and this client cannot ask them.
    const fromGroup = yield* call(groupRun, { action: "read" });
    expect(fromGroup.isError).toBe(true);
    expect(text(fromGroup)).toMatch(
      /this run cannot ask for it|may not do that here|permission_denied/u,
    );

    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerDesktopTool()));
});

it.effect(
  "changes the server computer's network switches through the desktop, each on and off",
  () => {
    const asked: Array<string> = [];
    const calls: Array<FwaiDesktopCall> = [];
    return Effect.gen(function* () {
      yield* serveDesktop(asked, [], calls);
      const read = yield* call(owner, { action: "network" });
      expect(read.structuredContent).toEqual({ network: offNetwork, relaunching: false });

      const lan = yield* call(owner, { action: "set_exposure", mode: "network-accessible" });
      expect(lan.isError, text(lan)).toBe(false);
      expect(lan.structuredContent).toMatchObject({
        network: { exposure: { mode: "network-accessible" } },
        relaunching: true,
      });
      const local = yield* call(owner, { action: "set_exposure", mode: "local-only" });
      expect(local.structuredContent).toMatchObject({
        network: { exposure: { mode: "local-only" } },
      });

      const serve = yield* call(owner, {
        action: "set_tailscale_serve",
        enabled: true,
        port: 8443,
      });
      expect(serve.structuredContent).toMatchObject({
        network: { exposure: { tailscaleServeEnabled: true, tailscaleServePort: 8443 } },
      });
      yield* call(owner, { action: "set_tailscale_serve", enabled: false });
      yield* call(owner, { action: "set_local_environment", enabled: false });
      yield* call(owner, { action: "set_local_environment", enabled: true });
      yield* call(owner, { action: "set_wsl_backend", enabled: true });
      yield* call(owner, { action: "set_wsl_distro", distro: "Debian" });
      yield* call(owner, { action: "set_wsl_distro", distro: null });
      yield* call(owner, { action: "set_wsl_only", enabled: true });
      yield* call(owner, { action: "set_wsl_only", enabled: false });
      const off = yield* call(owner, { action: "set_wsl_backend", enabled: false });
      // Every switch is back off; Tailscale Serve keeps the port it was given.
      expect(off.structuredContent).toMatchObject({
        network: {
          ...offNetwork,
          exposure: { ...offNetwork.exposure, tailscaleServePort: 8443 },
        },
      });
      expect(calls.slice(-9)).toEqual([
        { action: "set_tailscale_serve", enabled: false },
        { action: "set_local_environment", enabled: false },
        { action: "set_local_environment", enabled: true },
        { action: "set_wsl_backend", enabled: true },
        { action: "set_wsl_distro", distro: "Debian" },
        { action: "set_wsl_distro", distro: null },
        { action: "set_wsl_only", enabled: true },
        { action: "set_wsl_only", enabled: false },
        { action: "set_wsl_backend", enabled: false },
      ]);

      // A switch without its value never reaches the desktop.
      const before = asked.length;
      const missing = yield* call(owner, { action: "set_wsl_only" });
      expect(text(missing)).toContain("needs `enabled`");
      expect(asked.length).toBe(before);
    }).pipe(Effect.scoped, Effect.provide(layerDesktopTool()));
  },
);

it.effect("another account's run and a group chat run change no network switch", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    yield* serveDesktop(asked);
    const fromColleague = yield* call(colleague, { action: "set_exposure", mode: "local-only" });
    expect(text(fromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);
    const fromGroup = yield* call(groupRun, { action: "set_local_environment", enabled: false });
    expect(text(fromGroup)).toContain(NEVER_FOR_BOTS);
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerDesktopTool()));
});
