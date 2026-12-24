// fwai: `fwai_connect` through the same registration chain and gates as production. The link and
// who may connect stay on the server; linking itself goes to the web or desktop client the
// message came from. Other accounts' and group chat runs reach none of it.
import { NEVER_FOR_BOTS } from "../../../../testkit/fwai/FwaiBotNever.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  AuthSessionId,
  type EnvironmentCloudLinkStateResult,
  EnvironmentId,
  type FwaiClientConnectLinkOperation,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";
import { FWAI_MCP_TOOLS, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../../auth/SessionStore.ts";
import * as CloudLink from "../../../cloud/CloudLink.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../callerRun.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as ConnectHandlers from "./handlers.ts";
import { FwaiConnectToolkit } from "./tools.ts";

const desktop = { sessionId: AuthSessionId.make("session-desktop") };
const phone = { sessionId: AuthSessionId.make("session-phone") };
const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

let link: EnvironmentCloudLinkStateResult = {
  linked: false,
  cloudUserId: null,
  relayUrl: null,
  relayIssuer: null,
  publishAgentActivity: false,
  holdWebhooksWhileOffline: false,
};
const revoked: Array<string> = [];
const preferenceCalls: Array<Record<string, unknown>> = [];
let pairingLinks = ["pairing-1", "device-waiting"];

/** In-memory services holding only the members these tools call. */
const inMemory = <I, S>(tag: Context.Key<I, S>, members: Partial<S>) =>
  Layer.succeed(tag, members as S);

const layerServices = Layer.mergeAll(
  inMemory(CloudLink.CloudLink, {
    linkState: () => Effect.sync(() => link),
    updatePreferences: (input) =>
      Effect.sync(() => {
        preferenceCalls.push({ ...input });
        link = { ...link, ...input };
        return link;
      }),
  }),
  // The desktop's session is bound to its Connect device key.
  inMemory(SessionStore.SessionStore, {
    proofKeyThumbprintOf: (sessionId) =>
      Effect.succeed(
        sessionId === desktop.sessionId ? Option.some("thumb-desktop") : Option.none(),
      ),
  }),
  inMemory(EnvironmentAuth.EnvironmentAuth, {
    listPairingLinks: () =>
      Effect.sync(() =>
        pairingLinks.map((id) => ({
          id,
          scopes: [],
          permissions: [],
          subject: "one-time-token",
          createdAt: at,
          expiresAt: at,
        })),
      ),
    listClientSessions: (current) =>
      Effect.succeed(
        [desktop.sessionId, AuthSessionId.make("session-old-laptop")].map((sessionId) => ({
          sessionId,
          subject: "owner",
          scopes: [],
          permissions: [],
          method: "browser-session-cookie",
          client: { deviceType: "desktop" },
          issuedAt: at,
          expiresAt: at,
          lastConnectedAt: null,
          connected: true,
          current: sessionId === current,
        })),
      ),
    listConnectDevices: () => Effect.succeed([]),
    issuePairingCredential: (input) =>
      Effect.sync(() => {
        pairingLinks = [...pairingLinks, "pairing-new"];
        return {
          id: "pairing-new",
          credential: "ABCD-EFGH",
          ...(input?.label === undefined ? {} : { label: input.label }),
          expiresAt: at,
        };
      }),
    revokePairingLink: (id) =>
      Effect.sync(() => {
        revoked.push(`pairing:${id}`);
        const had = pairingLinks.includes(id);
        pairingLinks = pairingLinks.filter((entry) => entry !== id);
        return had;
      }),
    revokeClientSession: (current, target) =>
      current === target
        ? Effect.fail(new EnvironmentAuth.ServerAuthForbiddenOperationError({}))
        : Effect.sync(() => revoked.push(`session:${target}`)).pipe(Effect.as(true)),
    approveConnectDevice: (id) =>
      Effect.sync(() => revoked.push(`approve:${id}`)).pipe(Effect.as(true)),
    revokeConnectDevice: (thumbprint) =>
      Effect.sync(() => revoked.push(`device:${thumbprint}`)).pipe(Effect.as(true)),
  }),
);

const threadId = ThreadId.make("thread-connect");
const cautiousThread = ThreadId.make("thread-connect-cautious");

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
).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "connect-tool" })));

const layerTool = () =>
  McpHttpServer.toolkitRegistration(FwaiConnectToolkit, ConnectHandlers.layer).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(Layer.mergeAll(FwaiClientActions.layer, layerThreads, layerServices)),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "connect-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "connect-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeOf = (
  fwaiRun?: FwaiCallerRun,
  thread: ThreadId = threadId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-connect"),
  requestNamespace: "session-connect-tool",
  thread: {
    threadId: thread,
    providerSessionId: "session-connect-tool",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const fromDesktop = scopeOf({ originClientSessionId: desktop.sessionId });
const fromPhone = scopeOf({ originClientSessionId: phone.sessionId });
const colleague = scopeOf({ actingAccountId: "user-bob" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project-connect"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

const call = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: agentMcpToolName("fwai_connect"), arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      );
    return result as McpSchema.CallToolResult;
  });

const text = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

/**
 * A client serving, linking as its Settings would: the server's link state follows. `disconnect`
 * says how an unlink ends: answered, `lost` with the tunnel it ran over (the client goes away
 * without answering), or `failed` after the local unlink, as when the relay never confirmed it.
 */
const serve = (
  caller: { readonly sessionId: AuthSessionId },
  surface: "desktop" | "mobile",
  asked: Array<FwaiClientConnectLinkOperation>,
  disconnect: "answered" | "lost" | "failed" = "answered",
) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    // Its own scope, so the client can go away (its connection closed) in the middle of a call.
    const connection = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(connection, Exit.void));
    const requests = yield* actions
      .connect(caller, { surface })
      .pipe(Effect.provideService(Scope.Scope, connection));
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        if (request.request.action !== "connect_link") return;
        const operation = request.request.operation;
        asked.push(operation);
        link = { ...link, linked: operation === "enable" };
        if (operation === "disconnect" && disconnect === "lost") {
          return yield* Scope.close(connection, Exit.void);
        }
        yield* actions.respond(caller, {
          requestId: request.requestId,
          outcome:
            operation === "disconnect" && disconnect === "failed"
              ? {
                  type: "error",
                  message: "fwai Connect did not confirm it removed this environment",
                }
              : { type: "ok", result: { action: "connect_link", linked: link.linked } },
        });
      }),
    ).pipe(Effect.forkScoped);
  });

it.effect("links and unlinks fwai Connect in the desktop the message came from", () => {
  const asked: Array<FwaiClientConnectLinkOperation> = [];
  return Effect.gen(function* () {
    expect(FWAI_MCP_TOOLS.has("fwai_connect")).toBe(true);
    expect(agentMcpToolName("fwai_connect")).toBe("fwai_code_connect");
    yield* serve(desktop, "desktop", asked);
    const on = yield* call(fromDesktop, { action: "enable" });
    expect(on.isError, text(on)).toBe(false);
    expect(on.structuredContent).toMatchObject({ link: { linked: true } });
    const off = yield* call(fromDesktop, { action: "disconnect" });
    expect(off.structuredContent).toMatchObject({ link: { linked: false } });
    expect(asked).toEqual(["enable", "disconnect"]);
    const status = yield* call(fromDesktop, { action: "status" });
    expect(status.structuredContent).toMatchObject({ link: { linked: false } });
    expect(asked).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect(
  "a disconnect whose answer is lost with the tunnel succeeds once the link is gone",
  () => {
    const asked: Array<FwaiClientConnectLinkOperation> = [];
    return Effect.gen(function* () {
      link = { ...link, linked: true };
      yield* serve(desktop, "desktop", asked, "lost");
      const off = yield* call(fromDesktop, { action: "disconnect" });
      expect(off.isError, text(off)).toBe(false);
      expect(off.structuredContent).toMatchObject({ link: { linked: false } });
      expect(asked).toEqual(["disconnect"]);
    }).pipe(Effect.scoped, Effect.provide(layerTool()));
  },
);

it.effect("a disconnect the client answered as failed is reported, even once unlinked", () => {
  const asked: Array<FwaiClientConnectLinkOperation> = [];
  return Effect.gen(function* () {
    // Unlinked here, but the relay never confirmed: the user must hear it.
    link = { ...link, linked: true };
    yield* serve(desktop, "desktop", asked, "failed");
    const partial = yield* call(fromDesktop, { action: "disconnect" });
    expect(text(partial)).toContain("did not confirm");
    expect(link.linked).toBe(false);
    // Already unlinked before the call: a failure (such as a missing permission) still counts.
    const again = yield* call(fromDesktop, { action: "disconnect" });
    expect(again.isError).toBe(true);
    expect(asked).toEqual(["disconnect", "disconnect"]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("a lost answer on an environment that was not linked is not a disconnect", () => {
  const asked: Array<FwaiClientConnectLinkOperation> = [];
  return Effect.gen(function* () {
    link = { ...link, linked: false };
    yield* serve(desktop, "desktop", asked, "lost");
    const off = yield* call(fromDesktop, { action: "disconnect" });
    expect(text(off)).toContain("no_answer");
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("never links from a phone, a scheduled run, a colleague or a group", () => {
  const asked: Array<FwaiClientConnectLinkOperation> = [];
  return Effect.gen(function* () {
    yield* serve(phone, "mobile", asked);
    expect(text(yield* call(fromPhone, { action: "enable" }))).toContain("wrong_client");
    expect(text(yield* call(scopeOf(), { action: "enable" }))).toContain("no_origin_client");
    expect(text(yield* call(colleague, { action: "status" }))).toBe(COLLABORATOR_TOOL_REFUSAL);
    expect(text(yield* call(groupRun, { action: "enable" }))).toContain(NEVER_FOR_BOTS);
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("turns push preferences on and off, sending the hold only when given", () =>
  Effect.gen(function* () {
    preferenceCalls.length = 0;
    yield* call(fromDesktop, { action: "set_preferences", publishAgentActivity: true });
    expect(link).toMatchObject({ publishAgentActivity: true, holdWebhooksWhileOffline: false });
    yield* call(fromDesktop, { action: "set_preferences", holdWebhooksWhileOffline: true });
    expect(link).toMatchObject({ publishAgentActivity: true, holdWebhooksWhileOffline: true });
    const off = yield* call(fromDesktop, {
      action: "set_preferences",
      publishAgentActivity: false,
      holdWebhooksWhileOffline: false,
    });
    expect(off.structuredContent).toMatchObject({
      link: { publishAgentActivity: false, holdWebhooksWhileOffline: false },
    });
    const none = yield* call(fromDesktop, { action: "set_preferences" });
    expect(text(none)).toContain("publishAgentActivity");
    // As Settings: the hold reaches the relay only when the call changes it.
    expect(preferenceCalls).toEqual([
      { publishAgentActivity: true },
      { publishAgentActivity: true, holdWebhooksWhileOffline: true },
      { publishAgentActivity: false, holdWebhooksWhileOffline: false },
    ]);
  }).pipe(Effect.provide(layerTool())),
);

it.effect("lists, pairs and revokes clients and devices; never the client the user is on", () =>
  Effect.gen(function* () {
    revoked.length = 0;
    const listed = yield* call(fromDesktop, { action: "clients" });
    expect(listed.structuredContent).toMatchObject({
      access: {
        pairingLinks: [{ id: "pairing-1" }, { id: "device-waiting" }],
        clientSessions: [
          { sessionId: "session-desktop", current: true },
          { sessionId: "session-old-laptop", current: false },
        ],
        connectDevices: [],
      },
    });
    const paired = yield* call(fromDesktop, { action: "create_pairing_link", label: "iPad" });
    expect(paired.structuredContent).toMatchObject({
      pairing: { id: "pairing-new", credential: "ABCD-EFGH", label: "iPad" },
    });
    expect(
      (yield* call(fromDesktop, { action: "revoke_pairing_link", pairingLinkId: "pairing-new" }))
        .structuredContent,
    ).toEqual({ changed: true });
    yield* call(fromDesktop, { action: "approve_device", pairingLinkId: "device-waiting" });
    yield* call(fromDesktop, { action: "revoke_device", proofKeyThumbprint: "thumb-1" });
    yield* call(fromDesktop, { action: "revoke_client", sessionId: "session-old-laptop" });
    const self = yield* call(fromDesktop, {
      action: "revoke_client",
      sessionId: "session-desktop",
    });
    expect(text(self)).toContain("client the user is on");
    const ownDevice = yield* call(fromDesktop, {
      action: "revoke_device",
      proofKeyThumbprint: "thumb-desktop",
    });
    expect(text(ownDevice)).toContain("device the user is on");
    expect(revoked).toEqual([
      "pairing:pairing-new",
      "approve:device-waiting",
      "device:thumb-1",
      "session:session-old-laptop",
    ]);
  }).pipe(Effect.provide(layerTool())),
);

it.effect("a thread below full access reads but changes nothing", () =>
  Effect.gen(function* () {
    revoked.length = 0;
    const cautious = scopeOf({ originClientSessionId: desktop.sessionId }, cautiousThread);
    expect((yield* call(cautious, { action: "clients" })).isError).toBe(false);
    for (const args of [
      { action: "create_pairing_link" },
      { action: "revoke_client", sessionId: "session-old-laptop" },
      { action: "set_preferences", publishAgentActivity: true },
    ]) {
      expect((yield* call(cautious, args)).isError, args.action).toBe(true);
    }
    expect(revoked).toEqual([]);
  }).pipe(Effect.provide(layerTool())),
);
