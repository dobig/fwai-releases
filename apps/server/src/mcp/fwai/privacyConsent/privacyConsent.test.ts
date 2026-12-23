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
import { agentMcpToolName, FWAI_MCP_TOOLS } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiClientPreferences from "../../../fwai/clientPreferences/FwaiClientPreferences.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as FwaiMcp from "../toolRegistration.ts";

const TOOL = "fwai_privacy_consent";
const AGENT_TOOL = "fwai_code_privacy_consent";
const environmentId = EnvironmentId.make("environment-privacy");
const threadId = ThreadId.make("thread-privacy");

const layer = FwaiMcp.privacyConsentLayer(McpHttpServer.toolkitRegistration).pipe(
  Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(
    Layer.mergeAll(
      FwaiClientPreferences.layer.pipe(Layer.provideMerge(ServerSettings.layerTest())),
      McpToolAccessTestkit.liveThreadsLayer,
    ),
  ),
  Layer.provideMerge(McpProviderSessionsLive.layer),
  Layer.provideMerge(FwaiClientActions.layer),
  Layer.provideMerge(NodeServices.layer),
);

const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "session-privacy",
  thread: {
    threadId,
    providerSessionId: "session-privacy",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});

const owner = scopeOf();
const fromWeb = scopeOf({ originClientSessionId: "session-web" });
const collaborator = scopeOf({ actingAccountId: "user-mallory" });
const groupChatRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project:mcp-test"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "privacy-consent-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "privacy-consent-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const call = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* (
      server
        // These cases push to every client; a call that names `target` keeps its own, and
        // `target: undefined` sends none, for the tool's default.
        .callTool({
          name: AGENT_TOOL,
          arguments: Object.fromEntries(
            Object.entries({ target: "all", ...args }).filter(([, value]) => value !== undefined),
          ),
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        )
    );
    return result as McpSchema.CallToolResult;
  });

const structured = (result: McpSchema.CallToolResult) => {
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return result.structuredContent as Record<string, unknown>;
};

const ALL_ON = {
  voiceTranscription: { kind: "environment", environmentId: "environment-voice" },
  voiceTranscriptCleanup: true,
  voiceRawAudio: true,
  mobileDictation: true,
  mobileRawAudio: true,
  mobileCrashReports: true,
  mobileConnectionTraces: true,
} as const;

const ALL_OFF = {
  voiceTranscription: "off",
  voiceTranscriptCleanup: false,
  voiceRawAudio: false,
  mobileDictation: false,
  mobileRawAudio: false,
  mobileCrashReports: false,
  mobileConnectionTraces: false,
} as const;

it.layer(layer)("fwai_privacy_consent", (it) => {
  it.effect("by default sets the switches in the client the message came from", () =>
    Effect.gen(function* () {
      const asked: Array<unknown> = [];
      const actions = yield* FwaiClientActions.FwaiClientActions;
      const web = { sessionId: AuthSessionId.make("session-web") };
      const requests = yield* actions.connect(web, { surface: "web" });
      yield* Stream.runForEach(requests, (request) =>
        Effect.gen(function* () {
          if (request.request.action !== "client_preferences") return;
          const { action: _action, ...values } = request.request;
          asked.push(values);
          yield* actions.respond(web, {
            requestId: request.requestId,
            outcome: {
              type: "ok",
              result: {
                action: "client_preferences",
                report: { clientId: "web-1", kind: "web", name: "Chrome" },
                // A web client keeps no mobile switches.
                rejected: Object.keys(values.mobilePreferences ?? {}).map(
                  (key) => `mobilePreferences/${key}`,
                ),
              },
            },
          });
        }).pipe(Effect.orDie),
      ).pipe(Effect.forkScoped);
      const answer = structured(
        yield* call(fromWeb, {
          action: "set",
          target: undefined,
          values: { mobileCrashReports: false },
        }),
      );
      expect(answer).toMatchObject({
        current: { kind: "web", name: "Chrome" },
        rejected: ["mobileCrashReports"],
      });
      const read = structured(yield* call(fromWeb, { action: "read", target: undefined }));
      expect(read).toEqual({ current: { kind: "web", name: "Chrome", values: {} } });
      // A read asks the client for nothing but what it has.
      expect(asked).toEqual([{ mobilePreferences: { crashReportsEnabled: false } }, {}]);
    }).pipe(Effect.scoped),
  );

  it.effect("agents call it by its fwai_code_ name; it is registered as fwai_", () =>
    Effect.gen(function* () {
      expect(FWAI_MCP_TOOLS.has(TOOL)).toBe(true);
      expect(agentMcpToolName(TOOL)).toBe(AGENT_TOOL);
      const server = yield* McpServer.McpServer;
      expect(server.tools.map(({ tool }) => tool.name)).toEqual([AGENT_TOOL]);
    }),
  );

  it.effect("set pushes every switch on and off, the way each client stores it", () =>
    Effect.gen(function* () {
      const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;

      const on = structured(yield* call(owner, { action: "set", values: ALL_ON }));
      expect(on.pushed).toEqual(ALL_ON);
      const pushedOn = yield* preferences.pushed;
      const grant = pushedOn.webPreferences["t3code:voice-audio-grant:v1"]?.value as {
        readonly id: string;
        readonly destination: unknown;
      };
      expect(grant.destination).toEqual(ALL_ON.voiceTranscription);
      expect(grant.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(pushedOn.webPreferences["t3code:voice-cleanup-grant:v1"]?.value).toMatch(
        /^[0-9a-f-]{36}$/,
      );
      expect(pushedOn.webPreferences["t3code:voice-raw-audio:v1"]?.value).toBe(true);
      for (const key of [
        "dictationEnabled",
        "rawAudioEnabled",
        "crashReportsEnabled",
        "connectionTracesEnabled",
      ]) {
        expect(pushedOn.mobilePreferences[key]?.value, key).toBe(true);
      }

      const off = structured(yield* call(owner, { action: "set", values: ALL_OFF }));
      expect(off.pushed).toEqual(ALL_OFF);
      const pushedOff = yield* preferences.pushed;
      expect(pushedOff.webPreferences["t3code:voice-audio-grant:v1"]?.value).toBe("off");
      expect(pushedOff.webPreferences["t3code:voice-cleanup-grant:v1"]?.value).toBeNull();
      expect(pushedOff.mobilePreferences.crashReportsEnabled?.value).toBe(false);

      // Read shows what is pushed now; setting one switch leaves the others as they were.
      yield* call(owner, { action: "set", values: { mobileCrashReports: true } });
      const read = structured(yield* call(owner, { action: "read" }));
      expect(read.pushed).toEqual({ ...ALL_OFF, mobileCrashReports: true });
    }),
  );

  it.effect("read shows what each connected client reports it has in effect", () =>
    Effect.gen(function* () {
      const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;
      const scope = yield* Scope.make();
      const connection = yield* preferences
        .connect({
          principal: { accountId: "user-alice", organization: null },
          sessionId: AuthSessionId.make("session-1"),
        })
        .pipe(Scope.provide(scope));
      yield* connection.report({
        clientId: "phone-1",
        kind: "mobile",
        name: "iPhone",
        mobilePreferences: {
          crashReportsEnabled: false,
          liveActivitiesEnabled: true,
          themeMode: "dark",
        },
      });
      yield* connection.report({
        clientId: "desktop-1",
        kind: "desktop",
        name: "Mac",
        webPreferences: {
          "t3code:voice-audio-grant:v1": { id: "grant-1", destination: { kind: "device" } },
          "t3code:voice-cleanup-grant:v1": null,
        },
      });
      const read = structured(yield* call(owner, { action: "read" }));
      expect(read.clients).toEqual([
        {
          name: "Mac",
          kind: "desktop",
          reportedAt: expect.any(String),
          values: { voiceTranscription: { kind: "device" }, voiceTranscriptCleanup: false },
        },
      ]);
      // A connection reports for one client; the phone reports over its own.
      const phoneScope = yield* Scope.make();
      const phone = yield* preferences
        .connect({
          principal: { accountId: "user-alice", organization: null },
          sessionId: AuthSessionId.make("session-2"),
        })
        .pipe(Scope.provide(phoneScope));
      yield* phone.report({
        clientId: "phone-1",
        kind: "mobile",
        name: "iPhone",
        mobilePreferences: { crashReportsEnabled: false, liveActivitiesEnabled: true },
      });
      // Asked from the phone's session, the phone is marked as the client asking.
      const both = structured(
        yield* call(scopeOf({ originClientSessionId: "session-2" }), { action: "read" }),
      );
      expect(both.clients).toContainEqual({
        name: "iPhone",
        kind: "mobile",
        reportedAt: expect.any(String),
        current: true,
        values: { mobileCrashReports: false, mobileLiveActivities: true },
      });
      expect(both.clients).toContainEqual(
        expect.not.objectContaining({ name: "Mac", current: true }),
      );
    }),
  );

  it.effect("Live Activities are set only on the phone itself, never pushed to all", () =>
    Effect.gen(function* () {
      const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;
      const before = yield* preferences.pushed;
      const all = yield* call(owner, { action: "set", values: { mobileLiveActivities: true } });
      expect(all.isError).toBe(true);
      expect(JSON.stringify(all.content)).toContain("only on the phone itself");
      expect(yield* preferences.pushed).toEqual(before);

      // From a web client: not sent to it, the switch is the phone's.
      const actions = yield* FwaiClientActions.FwaiClientActions;
      const requests = yield* actions.connect(
        { sessionId: AuthSessionId.make("session-web") },
        { surface: "web" },
      );
      const asked: Array<unknown> = [];
      yield* Stream.runForEach(requests, (request) => Effect.sync(() => asked.push(request))).pipe(
        Effect.forkScoped,
      );
      const web = yield* call(fromWeb, {
        action: "set",
        target: "current",
        values: { mobileLiveActivities: true },
      });
      expect(web.isError).toBe(true);
      expect(JSON.stringify(web.content)).toContain("wrong_client");
      expect(asked).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("set without a switch, or with a value no client takes, changes nothing", () =>
    Effect.gen(function* () {
      const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;
      const before = yield* preferences.pushed;
      const empty = yield* call(owner, { action: "set" });
      expect(empty.isError).toBe(true);
      expect(JSON.stringify(empty.content)).toContain("at least one switch");
      // The schema refuses it before the handler runs.
      const wrong = yield* call(owner, {
        action: "set",
        values: { voiceTranscription: { kind: "satellite" } },
      }).pipe(Effect.exit);
      expect(Exit.isFailure(wrong)).toBe(true);
      expect(yield* preferences.pushed).toEqual(before);
    }),
  );

  it.effect("a collaborator's run is refused; a group chat run cannot use it unapproved", () =>
    Effect.gen(function* () {
      const preferences = yield* FwaiClientPreferences.FwaiClientPreferences;
      const before = yield* preferences.pushed;
      for (const action of ["read", "set"] as const) {
        const args = { action, values: { mobileCrashReports: true } };
        const refused = yield* call(collaborator, args);
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain(COLLABORATOR_TOOL_REFUSAL);
        // Off the group list: the bot's owner is asked first, and here no one can answer.
        const group = yield* call(groupChatRun, args);
        expect(group.isError).toBe(true);
        expect(JSON.stringify(group.content)).toContain("needs your owner's approval");
      }
      expect(yield* preferences.pushed).toEqual(before);
    }),
  );
});
