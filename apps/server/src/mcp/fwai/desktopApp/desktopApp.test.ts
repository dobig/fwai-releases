// fwai: the desktop app, in-app browser and saved connections tools, through the same registration
// chain and gates as production, to the client the message came from. Secrets reach that client
// only from `request_secret` refs; other accounts' and group chat runs reach nothing.
import { toolNotFound } from "../../../../testkit/fwai/FwaiBotNever.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  AuthSessionId,
  EnvironmentId,
  type FwaiClientAction,
  type FwaiClientActionResult,
  type FwaiClientActionSurface,
  type FwaiClientConnection,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts";
import { FWAI_MCP_TOOLS, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as DesktopAppHandlers from "./handlers.ts";
import { FwaiDesktopAppToolkit } from "./tools.ts";

const laptop = { sessionId: AuthSessionId.make("session-laptop") };
const phone = { sessionId: AuthSessionId.make("session-phone") };
const project = ProjectId.make("project:mcp-test");
const pairingRef = SecretRef.make("secret-ref-pairing");
const passwordRef = SecretRef.make("secret-ref-password");
const spent: Array<string> = [];

const layerSecrets = Layer.succeed(SecretRequests.SecretRequests, {
  consume: ({ ref, projectId }) =>
    Effect.sync(() => {
      spent.push(`${ref}@${projectId}`);
      return ref === pairingRef ? "pairing-code-123456" : "hunter2";
    }),
} as Partial<SecretRequests.SecretRequests["Service"]> as SecretRequests.SecretRequests["Service"]);

const cautiousThread = ThreadId.make("thread-desktop-app-cautious");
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
).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "desktop-app-tools" })));

const layerTool = () =>
  McpHttpServer.toolkitRegistration(FwaiDesktopAppToolkit, DesktopAppHandlers.layer).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(Layer.mergeAll(FwaiClientActions.layer, layerThreads, layerSecrets)),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "desktop-app-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "desktop-app-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const threadId = ThreadId.make("thread-desktop-app");
const scopeOf = (
  fwaiRun?: FwaiCallerRun,
  thread = threadId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-desktop-app"),
  requestNamespace: "session-desktop-app-tool",
  thread: {
    threadId: thread,
    providerSessionId: "session-desktop-app-tool",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const fromLaptop = scopeOf({ originClientSessionId: laptop.sessionId });
const fromPhone = scopeOf({ originClientSessionId: phone.sessionId });
const colleague = scopeOf({ actingAccountId: "user-bob" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: { threadId, projectId: project, worktreePath: null, runtimeMode: "full-access" },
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

/** Arguments the tool's schema refuses never reach a handler. */
const rejects = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const exit = yield* server
      .callTool({ name: agentMcpToolName(name), arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.exit,
      );
    return exit._tag === "Failure" || (exit.value as McpSchema.CallToolResult).isError === true;
  });

const updates = (channel: "latest" | "nightly") => ({
  enabled: true,
  status: "idle" as const,
  channel,
  currentVersion: "1.0.28",
  hostArch: "arm64" as const,
  appArch: "arm64" as const,
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
});

const text = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

const saved = (environmentId: string, label: string): FwaiClientConnection => ({
  environmentId: EnvironmentId.make(environmentId),
  label,
  kind: "address",
  address: `https://${environmentId}.example`,
  enabled: true,
  shared: false,
});

/**
 * A client serving in the test's scope that keeps a little state the way the app would: update
 * channel, `t3` on PATH, the tray switch, port forwards and its saved connections.
 */
const serveClient = (
  session: { readonly sessionId: AuthSessionId },
  surface: FwaiClientActionSurface,
  asked: Array<FwaiClientAction>,
) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(session, { surface });
    let channel: "latest" | "nightly" = "latest";
    let cliOnPath = false;
    let quitOnWindowClose = false;
    let forwards: Array<{ environmentId: EnvironmentId; remotePort: number; localPort: number }> =
      [];
    let connections: Array<FwaiClientConnection> = [saved("env-office", "Office")];
    const answer = (request: FwaiClientAction): FwaiClientActionResult => {
      switch (request.action) {
        case "desktop_app": {
          if (request.operation === "set_update_channel") channel = request.channel ?? channel;
          if (request.operation === "cli_install") cliOnPath = true;
          if (request.operation === "cli_uninstall") cliOnPath = false;
          if (request.operation === "set_quit_on_window_close") {
            quitOnWindowClose = request.quitOnWindowClose ?? quitOnWindowClose;
          }
          return {
            action: "desktop_app",
            updates: updates(channel),
            cli: {
              supported: true,
              installedPath: cliOnPath ? "/usr/local/bin/t3" : null,
              onPath: cliOnPath,
              launcherPath: null,
            },
            tray: { supported: true, quitOnWindowClose },
            ...(request.operation === "update_install" ? { installing: true } : {}),
          };
        }
        case "desktop_browser": {
          const environmentId = request.environmentId ?? EnvironmentId.make("asking");
          if (request.operation === "forward_port" && request.remotePort !== undefined) {
            forwards.push({ environmentId, remotePort: request.remotePort, localPort: 5173 });
          }
          if (request.operation === "stop_port_forward") {
            forwards = forwards.filter((forward) => forward.remotePort !== request.remotePort);
          }
          return {
            action: "desktop_browser",
            forwards,
            ...(request.operation === "clear_cookies" ? { cleared: true } : {}),
          };
        }
        case "client_connections": {
          if (request.operation === "add") {
            connections = [...connections, saved("env-new", request.host ?? "new")];
          }
          if (request.operation === "remove") {
            connections = connections.filter((c) => c.environmentId !== request.environmentId);
          }
          if (request.operation === "rename") {
            connections = connections.map((c) =>
              c.environmentId === request.environmentId ? { ...c, label: request.name ?? "" } : c,
            );
          }
          return { action: "client_connections", connections };
        }
        default:
          return { action: "info", client: { surface } };
      }
    };
    yield* Stream.runForEach(requests, (request) =>
      Effect.sync(() => asked.push(request.request)).pipe(
        Effect.andThen(
          actions.respond(session, {
            requestId: request.requestId,
            outcome: { type: "ok", result: answer(request.request) },
          }),
        ),
      ),
    ).pipe(Effect.forkScoped);
  });

it.effect("the desktop app tool reaches only the desktop the message came from", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    for (const tool of ["fwai_desktop_app", "fwai_desktop_browser", "fwai_client_connections"]) {
      expect(FWAI_MCP_TOOLS.has(tool)).toBe(true);
      expect(agentMcpToolName(tool)).toBe(tool.replace(/^fwai_/, "fwai_code_"));
    }
    yield* serveClient(laptop, "desktop", asked);
    const nightly = yield* call(fromLaptop, "fwai_desktop_app", {
      action: "set_update_channel",
      channel: "nightly",
    });
    expect(nightly.isError, text(nightly)).toBe(false);
    expect(nightly.structuredContent).toMatchObject({ updates: { channel: "nightly" } });
    const stable = yield* call(fromLaptop, "fwai_desktop_app", {
      action: "set_update_channel",
      channel: "latest",
    });
    expect(stable.structuredContent).toMatchObject({ updates: { channel: "latest" } });

    const installed = yield* call(fromLaptop, "fwai_desktop_app", { action: "cli_install" });
    expect(installed.structuredContent).toMatchObject({ cli: { onPath: true } });
    const removed = yield* call(fromLaptop, "fwai_desktop_app", { action: "cli_uninstall" });
    expect(removed.structuredContent).toMatchObject({ cli: { onPath: false } });

    const quits = yield* call(fromLaptop, "fwai_desktop_app", {
      action: "set_quit_on_window_close",
      quitOnWindowClose: true,
    });
    expect(quits.structuredContent).toMatchObject({ tray: { quitOnWindowClose: true } });
    const stays = yield* call(fromLaptop, "fwai_desktop_app", {
      action: "set_quit_on_window_close",
      quitOnWindowClose: false,
    });
    expect(stays.structuredContent).toMatchObject({ tray: { quitOnWindowClose: false } });

    const install = yield* call(fromLaptop, "fwai_desktop_app", { action: "update_install" });
    expect(install.structuredContent).toMatchObject({ installing: true });
    expect(asked.map((request) => request.action === "desktop_app" && request.operation)).toEqual([
      "set_update_channel",
      "set_update_channel",
      "cli_install",
      "cli_uninstall",
      "set_quit_on_window_close",
      "set_quit_on_window_close",
      "update_install",
    ]);

    // A switch without its value never reaches the client.
    const missing = yield* call(fromLaptop, "fwai_desktop_app", { action: "set_update_channel" });
    expect(text(missing)).toContain("needs `channel`");
    expect(asked).toHaveLength(7);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("port forwards start and stop, and cookies clear, in the desktop's browser", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    yield* serveClient(laptop, "desktop", asked);
    const started = yield* call(fromLaptop, "fwai_desktop_browser", {
      action: "forward_port",
      remotePort: 5173,
    });
    expect(started.structuredContent).toMatchObject({ forwards: [{ remotePort: 5173 }] });
    const stopped = yield* call(fromLaptop, "fwai_desktop_browser", {
      action: "stop_port_forward",
      remotePort: 5173,
    });
    expect(stopped.structuredContent).toEqual({ forwards: [] });
    const cleared = yield* call(fromLaptop, "fwai_desktop_browser", { action: "clear_cookies" });
    expect(cleared.structuredContent).toMatchObject({ cleared: true });
    const noSource = yield* call(fromLaptop, "fwai_desktop_browser", {
      action: "import_cookies",
    });
    expect(text(noSource)).toContain("needs `sourceId`");
    expect(asked).toHaveLength(3);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("a phone keeps its own connections; the pairing code reaches it only by ref", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    spent.length = 0;
    yield* serveClient(phone, "mobile", asked);
    const added = yield* call(fromPhone, "fwai_client_connections", {
      action: "add",
      host: "studio.local",
      pairing: { secretRef: pairingRef },
    });
    expect(added.isError, text(added)).toBe(false);
    expect(added.structuredContent).toMatchObject({
      connections: [{ label: "Office" }, { label: "studio.local" }],
    });
    expect(spent).toEqual([`${pairingRef}@${project}`]);
    // The client is asked who it is before the ref is spent.
    expect(asked[0]).toEqual({ action: "info" });
    expect(asked[1]).toMatchObject({ operation: "add", pairing: "pairing-code-123456" });
    // The pairing code never comes back to the agent.
    expect(text(added)).not.toContain("pairing-code-123456");

    const renamed = yield* call(fromPhone, "fwai_client_connections", {
      action: "rename",
      environmentId: "env-new",
      name: "Studio",
    });
    expect(renamed.structuredContent).toMatchObject({
      connections: [{ label: "Office" }, { label: "Studio" }],
    });
    const removed = yield* call(fromPhone, "fwai_client_connections", {
      action: "remove",
      environmentId: "env-new",
    });
    expect(removed.structuredContent).toEqual({ connections: [saved("env-office", "Office")] });

    // A plain value is not a secret ref; SSH is the desktop's.
    expect(
      yield* rejects(fromPhone, "fwai_client_connections", {
        action: "add",
        pairing: { value: "pairing-code-123456" },
      }),
    ).toBe(true);
    const ssh = yield* call(fromPhone, "fwai_client_connections", { action: "ssh_hosts" });
    expect(text(ssh)).toContain("wrong_client");
    expect(asked).toHaveLength(4);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("a plain browser keeps its own list too", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    yield* serveClient(laptop, "web", asked);
    const listed = yield* call(fromLaptop, "fwai_client_connections", { action: "list" });
    expect(listed.isError, text(listed)).toBe(false);
    expect(listed.structuredContent).toEqual({ connections: [saved("env-office", "Office")] });
    const ssh = yield* call(fromLaptop, "fwai_client_connections", { action: "ssh_hosts" });
    expect(text(ssh)).toContain("wrong_client");
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("a secret ref stays unspent when the client cannot take the call", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    spent.length = 0;
    const noClient = yield* call(fromLaptop, "fwai_client_connections", {
      action: "add",
      pairing: { secretRef: pairingRef },
    });
    expect(text(noClient)).toContain("client_not_connected");
    yield* serveClient(phone, "mobile", asked);
    const wrongClient = yield* call(fromPhone, "fwai_client_connections", {
      action: "ssh_connect",
      alias: "devbox",
      password: { secretRef: passwordRef },
    });
    expect(text(wrongClient)).toContain("wrong_client");
    expect(spent).toEqual([]);
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("an SSH connect takes its password by ref, on the desktop only", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    spent.length = 0;
    yield* serveClient(laptop, "desktop", asked);
    const connected = yield* call(fromLaptop, "fwai_client_connections", {
      action: "ssh_connect",
      alias: "devbox",
      password: { secretRef: passwordRef },
    });
    expect(connected.isError, text(connected)).toBe(false);
    expect(asked[0]).toEqual({ action: "info" });
    expect(asked[1]).toMatchObject({
      operation: "ssh_connect",
      alias: "devbox",
      password: "hunter2",
    });
    expect(spent).toEqual([`${passwordRef}@${project}`]);
    yield* call(fromLaptop, "fwai_client_connections", {
      action: "ssh_disconnect",
      environmentId: "env-office",
    });
    expect(asked[2]).toMatchObject({ operation: "ssh_disconnect", environmentId: "env-office" });
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("no client, a colleague, a group or a cautious thread changes nothing", () => {
  const asked: Array<FwaiClientAction> = [];
  return Effect.gen(function* () {
    yield* serveClient(laptop, "desktop", asked);
    const fromSchedule = yield* call(scopeOf(), "fwai_desktop_app", { action: "cli_install" });
    expect(text(fromSchedule)).toContain("no_origin_client");
    for (const tool of ["fwai_desktop_app", "fwai_desktop_browser", "fwai_client_connections"]) {
      const fromColleague = yield* call(colleague, tool, { action: "list" });
      expect(text(fromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);
      // No bot may reach the client: a group chat run is not offered these tools.
      expect(yield* toolNotFound(call(groupRun, tool, { action: "status" })), tool).toBe(true);
    }
    const cautious = scopeOf({ originClientSessionId: laptop.sessionId }, cautiousThread);
    const status = yield* call(cautious, "fwai_desktop_app", { action: "status" });
    expect(status.isError, text(status)).toBe(false);
    const refused = yield* call(cautious, "fwai_desktop_app", { action: "cli_install" });
    expect(refused.isError).toBe(true);
    expect(asked.map((request) => request.action)).toEqual(["desktop_app"]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});
