import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { FWAI_MCP_TOOLS, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import { McpSchema, McpServer } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiClientPreferences from "../../../fwai/clientPreferences/FwaiClientPreferences.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpInvocationContextLive from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import { GROUP_CHAT_TOOLS, asksOwner } from "../groupChatGate.ts";
import * as ClientPreferencesHandlers from "./handlers.ts";
import {
  ClientPreferencesToolkit,
  FWAI_CLIENT_PREFERENCES_READ_TOOL,
  FWAI_CLIENT_PREFERENCES_UPDATE_TOOL,
} from "./tools.ts";

// The client preference tools through the real registration chain (agent-facing names, collaborator
// and group chat gates, caller access) down to FwaiClientPreferences over test server settings.

const READ = "fwai_code_client_preferences_read";
const UPDATE = "fwai_code_client_preferences_update";
const threadId = ThreadId.make("thread-own");

const layer = McpHttpServer.toolkitRegistration(
  ClientPreferencesToolkit,
  ClientPreferencesHandlers.layer,
).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
  Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(
    FwaiClientPreferences.layer.pipe(Layer.provideMerge(ServerSettings.layerTest())),
  ),
  Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(FwaiClientActions.layer),
  Layer.provideMerge(NodeServices.layer),
);

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "client-preferences-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "client-preferences-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-client-preferences"),
  requestNamespace: "session-client-preferences",
  thread: {
    threadId,
    providerSessionId: "session-client-preferences",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const owner = scopeOf();
const fromPhone = scopeOf({ originClientSessionId: "session-phone" });
const collaborator = scopeOf({ actingAccountId: "user-mallory" });
const groupChat = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project:mcp-test"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

interface Answer {
  readonly isError: boolean;
  readonly text: string;
  readonly structured: Record<string, unknown>;
}

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* (
      server
        // These cases push to every client; a call that names `target` keeps its own, and
        // `target: undefined` sends none, for the tool's default.
        .callTool({
          name,
          arguments: Object.fromEntries(
            Object.entries({ target: "all", ...args }).filter(([, value]) => value !== undefined),
          ),
        })
        .pipe(
          Effect.provideService(McpInvocationContextLive.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        )
    );
    const tool = result as McpSchema.CallToolResult;
    return {
      isError: tool.isError === true,
      text: tool.content.map((part) => ("text" in part ? part.text : "")).join(""),
      structured: (tool.structuredContent ?? {}) as Record<string, unknown>,
    } satisfies Answer;
  });

const pushedValue = (block: string, key: string) =>
  Effect.gen(function* () {
    const service = yield* FwaiClientPreferences.FwaiClientPreferences;
    const pushed = yield* service.pushed;
    return pushed[block as "clientSettings"][key]?.value;
  });

/** The phone serving client actions in the test's scope; it takes mobile values and refuses others. */
const servePhone = (applied: Array<unknown>) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const phone = { sessionId: AuthSessionId.make("session-phone") };
    const requests = yield* actions.connect(phone, { surface: "mobile" });
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        if (request.request.action !== "client_preferences") return;
        const { action: _action, ...values } = request.request;
        applied.push(values);
        yield* actions.respond(phone, {
          requestId: request.requestId,
          outcome: {
            type: "ok",
            result: {
              action: "client_preferences",
              report: {
                clientId: "phone-1",
                kind: "mobile",
                name: "Pixel",
                mobilePreferences: {
                  threadSwipes: false,
                  baseFontSize: 17,
                  ...values.mobilePreferences,
                },
              },
              rejected: Object.keys(values.clientSettings ?? {}).map(
                (key) => `clientSettings/${key}`,
              ),
            },
          },
        });
      }).pipe(Effect.orDie),
    ).pipe(Effect.forkScoped);
  });

it.layer(layer)("client preference tools", (it) => {
  it.effect("by default changes and reads only the client the message came from", () =>
    Effect.gen(function* () {
      const applied: Array<unknown> = [];
      yield* servePhone(applied);
      const changed = yield* call(fromPhone, UPDATE, {
        target: undefined,
        mobilePreferences: { threadSwipes: true },
        clientSettings: { wordWrap: true },
      });
      expect(changed.isError, changed.text).toBe(false);
      expect(changed.structured).toMatchObject({
        current: { kind: "mobile", mobilePreferences: { threadSwipes: true } },
        rejected: ["clientSettings/wordWrap"],
      });
      // Nothing was pushed to the other clients.
      expect(yield* pushedValue("mobilePreferences", "threadSwipes")).toBeUndefined();
      const read = yield* call(fromPhone, READ, { target: undefined, keys: ["threadSwipes"] });
      // Cut to the keys asked, as a read of all clients is.
      expect(read.structured).toEqual({
        current: {
          clientId: "phone-1",
          kind: "mobile",
          name: "Pixel",
          mobilePreferences: { threadSwipes: false },
        },
      });
      // A key no client takes is refused before any client is asked.
      const invalid = yield* call(fromPhone, UPDATE, {
        target: "current",
        mobilePreferences: { notAPreference: true },
      });
      expect(invalid.isError).toBe(true);
      expect(applied).toEqual([
        { mobilePreferences: { threadSwipes: true }, clientSettings: { wordWrap: true } },
        {},
      ]);
      // Live Activities are the phone's own switch: never pushed to every client.
      const live = yield* call(owner, UPDATE, {
        mobilePreferences: { liveActivitiesEnabled: true },
      });
      expect(live.text).toContain("only on the phone itself");
      expect(yield* pushedValue("mobilePreferences", "liveActivitiesEnabled")).toBeUndefined();
      // A run no client started has no current client.
      const scheduled = yield* call(owner, UPDATE, {
        target: "current",
        mobilePreferences: { threadSwipes: true },
      });
      expect(scheduled.text).toContain("no_origin_client");
    }).pipe(Effect.scoped),
  );

  it.effect("are fwai_ in source and fwai_code_ to agents", () =>
    Effect.gen(function* () {
      expect(Object.keys(ClientPreferencesToolkit.tools)).toEqual([
        "fwai_client_preferences_read",
        "fwai_client_preferences_update",
      ]);
      for (const tool of [FWAI_CLIENT_PREFERENCES_READ_TOOL, FWAI_CLIENT_PREFERENCES_UPDATE_TOOL]) {
        expect(FWAI_MCP_TOOLS.has(tool)).toBe(true);
      }
      expect(agentMcpToolName(FWAI_CLIENT_PREFERENCES_READ_TOOL)).toBe(READ);
      expect(agentMcpToolName(FWAI_CLIENT_PREFERENCES_UPDATE_TOOL)).toBe(UPDATE);
      const server = yield* McpServer.McpServer;
      const listed = server.tools.map(({ tool }) => tool);
      expect(listed.map((tool) => tool.name)).toEqual([READ, UPDATE]);
      // Descriptions name the other tools as agents call them.
      expect(listed[1]?.description).toContain("fwai_code_client_preferences_read");
      expect(listed[1]?.description).toContain("fwai_code_theme_set");
      expect(listed[1]?.description).not.toMatch(/\b(t3|fwai)_(client|theme)/);
    }),
  );

  it.effect("update pushes a setting on and off, in every block, and read shows it", () =>
    Effect.gen(function* () {
      const on = yield* call(owner, UPDATE, {
        clientSettings: { wordWrap: true, confirmThreadDelete: false },
        webPreferences: { "t3code:typography-advanced": true },
        mobilePreferences: { streamingHapticsEnabled: false, threadSwipes: true },
      });
      expect(on.isError, on.text).toBe(false);
      expect(on.structured).toMatchObject({
        pushed: {
          clientSettings: { wordWrap: { value: true }, confirmThreadDelete: { value: false } },
          webPreferences: { "t3code:typography-advanced": { value: true } },
          mobilePreferences: {
            streamingHapticsEnabled: { value: false },
            threadSwipes: { value: true },
          },
        },
        connectedClients: 0,
      });
      expect(yield* pushedValue("clientSettings", "wordWrap")).toBe(true);
      expect(yield* pushedValue("mobilePreferences", "streamingHapticsEnabled")).toBe(false);

      const off = yield* call(owner, UPDATE, {
        clientSettings: { wordWrap: false, confirmThreadDelete: true },
        mobilePreferences: { streamingHapticsEnabled: true },
      });
      expect(off.isError, off.text).toBe(false);
      // Only what this call pushed comes back.
      expect(Object.keys(off.structured.pushed as object)).toEqual([
        "clientSettings",
        "mobilePreferences",
      ]);
      expect(yield* pushedValue("clientSettings", "wordWrap")).toBe(false);
      expect(yield* pushedValue("clientSettings", "confirmThreadDelete")).toBe(true);
      expect(yield* pushedValue("mobilePreferences", "streamingHapticsEnabled")).toBe(true);
      // Untouched keys keep their earlier push.
      expect(yield* pushedValue("webPreferences", "t3code:typography-advanced")).toBe(true);

      const read = yield* call(owner, READ, { keys: ["wordWrap", "threadSwipes"] });
      expect(read.isError, read.text).toBe(false);
      expect(read.structured.fields).toBeUndefined();
      expect(read.structured.pushed).toMatchObject({
        clientSettings: { wordWrap: { value: false } },
        webPreferences: {},
        mobilePreferences: { threadSwipes: { value: true } },
      });
      const pushedSettings = (read.structured.pushed as { clientSettings: object }).clientSettings;
      expect(Object.keys(pushedSettings)).toEqual(["wordWrap"]);
    }),
  );

  it.effect("read lists the keys a push can set, and what connected clients have in effect", () =>
    Effect.gen(function* () {
      const all = yield* call(owner, READ, {});
      const fields = all.structured.fields as Record<string, ReadonlyArray<string>>;
      expect(fields.clientSettings).toContain("wordWrap");
      expect(fields.clientSettings).not.toContain("sidebarRowLayout");
      expect(fields.webPreferences).toContain("t3code:usage-page-preferences:v1");
      expect(fields.mobilePreferences).toContain("useLastProjectForNewThreads");
      expect(all.structured.clients).toEqual([]);

      const service = yield* FwaiClientPreferences.FwaiClientPreferences;
      const connection = yield* Scope.make();
      const phone = yield* service
        .connect({ principal: undefined, sessionId: AuthSessionId.make("session-phone") })
        .pipe(Scope.provide(connection));
      yield* phone.report({
        clientId: "phone-1",
        kind: "mobile",
        name: "iPhone",
        mobilePreferences: { threadSwipes: true, baseFontSize: 17 },
      });

      // Asked from the phone, it is marked as the client asking.
      const connected = yield* call(fromPhone, READ, {
        blocks: ["mobilePreferences"],
        keys: ["threadSwipes"],
      });
      expect(connected.structured.pushed).toEqual({
        mobilePreferences: expect.objectContaining({}),
      });
      expect(connected.structured.clients).toEqual([
        {
          clientId: "phone-1",
          kind: "mobile",
          name: "iPhone",
          reportedAt: expect.any(String),
          current: true,
          mobilePreferences: { threadSwipes: true },
        },
      ]);
      const pushed = yield* call(owner, UPDATE, { mobilePreferences: { threadSwipes: false } });
      expect(pushed.structured.connectedClients).toBe(1);

      // A client that disconnects is no longer read.
      yield* Scope.close(connection, Exit.void);
      expect((yield* call(owner, READ, {})).structured.clients).toEqual([]);
    }),
  );

  it.effect("update refuses unknown keys, values a setting does not take, and nothing at all", () =>
    Effect.gen(function* () {
      const before = yield* pushedValue("clientSettings", "chatWidth");
      const refused = [
        { clientSettings: { notASetting: true } },
        { clientSettings: { chatWidth: "huge" } },
        { clientSettings: { sidebarRowLayout: {} } },
        { webPreferences: { "t3code:unknown": 1 } },
        { mobilePreferences: { secretWorkingState: 1 } },
        {},
        { clientSettings: {} },
      ];
      for (const args of refused) {
        const answer = yield* call(owner, UPDATE, args);
        expect(answer.isError, JSON.stringify(args)).toBe(true);
      }
      const huge = yield* call(owner, UPDATE, { clientSettings: { chatWidth: "huge" } });
      expect(huge.text).toContain('Expected \\"comfortable\\" | \\"wide\\"');
      expect(yield* pushedValue("clientSettings", "chatWidth")).toBe(before);
    }),
  );

  it.effect("update refuses a push that would make every settings payload too large", () =>
    Effect.gen(function* () {
      const huge = { views: "x".repeat(300 * 1024) };
      const answer = yield* call(owner, UPDATE, {
        webPreferences: { "t3.issues.savedViews": huge },
      });
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain("the limit is 262144");
      expect(yield* pushedValue("webPreferences", "t3.issues.savedViews")).toBeUndefined();
      // A value under the limit pushes.
      const small = yield* call(owner, UPDATE, { webPreferences: { "t3.issues.savedViews": [] } });
      expect(small.isError, small.text).toBe(false);
      expect(yield* pushedValue("webPreferences", "t3.issues.savedViews")).toEqual([]);
    }),
  );

  it.effect("are refused to a collaborator's run", () =>
    Effect.gen(function* () {
      const before = yield* pushedValue("clientSettings", "wordWrap");
      for (const [name, args] of [
        [UPDATE, { clientSettings: { wordWrap: !before } }],
        [READ, {}],
      ] as const) {
        const answer = yield* call(collaborator, name, args);
        expect(answer.isError, name).toBe(true);
        expect(answer.text).toBe(COLLABORATOR_TOOL_REFUSAL);
      }
      expect(yield* pushedValue("clientSettings", "wordWrap")).toBe(before);
    }),
  );

  it.effect("are never a group chat run's to call unasked, even with full access", () =>
    Effect.gen(function* () {
      for (const name of [FWAI_CLIENT_PREFERENCES_READ_TOOL, FWAI_CLIENT_PREFERENCES_UPDATE_TOOL]) {
        expect(GROUP_CHAT_TOOLS.has(name)).toBe(false);
        expect(asksOwner(name, {}, groupChat)).toBe(true);
      }
      // No owner to ask here, so the call is refused and nothing changes.
      const before = yield* pushedValue("clientSettings", "wordWrap");
      for (const [name, args] of [
        [UPDATE, { clientSettings: { wordWrap: !before } }],
        [READ, {}],
      ] as const) {
        const answer = yield* call(groupChat, name, args);
        expect(answer.isError, name).toBe(true);
        // A 普通 bot holds neither; under 开发 its owner would be asked, and cannot be here.
        expect(answer.text, name).toMatch(
          /This needs your owner's approval, and this run cannot ask for it|may not do that here|permission_denied/u,
        );
        expect(answer.structured.clients).toBeUndefined();
      }
      expect(yield* pushedValue("clientSettings", "wordWrap")).toBe(before);
    }),
  );
});
