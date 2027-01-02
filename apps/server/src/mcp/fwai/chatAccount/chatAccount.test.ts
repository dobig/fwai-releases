// fwai: the owner's chat tools, through the same registration chain and gates as production. Each
// call goes to the client the owner's message came from; other accounts' runs, group chat runs and
// runs no client started reach no client.
import { toolNotFound } from "../../../../testkit/fwai/FwaiBotNever.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  AuthSessionId,
  EnvironmentId,
  type FwaiChatClientRequest,
  type FwaiChatToolResult,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { FWAI_MCP_TOOLS, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import { GROUP_CHAT_TOOLS } from "../groupChatGate.ts";
import * as ChatAccountHandlers from "./handlers.ts";
import { FwaiChatAccountToolkit } from "./tools.ts";

const TOOLS = [
  "fwai_chat_read",
  "fwai_chat_send",
  "fwai_chat_group",
  "fwai_chat_contacts",
  "fwai_chat_preferences",
] as const;

/** One call per tool its action can run as given. */
const VALID_CALLS = [
  ["fwai_chat_read", { action: "contacts" }],
  ["fwai_chat_send", { action: "send", conversationId: "c1", body: "hi" }],
  ["fwai_chat_group", { action: "create", title: "Launch" }],
  ["fwai_chat_contacts", { action: "block_request", requestId: "req-1" }],
  ["fwai_chat_preferences", { action: "update", pushPreview: false }],
] as const;

const phone = { sessionId: AuthSessionId.make("session-phone") };
const cautiousThread = ThreadId.make("thread-chat-account-cautious");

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
).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "chat-account-tools" })));

const layerTool = () =>
  McpHttpServer.toolkitRegistration(FwaiChatAccountToolkit, ChatAccountHandlers.layer).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(Layer.mergeAll(FwaiClientActions.layer, layerThreads)),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "chat-account-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "chat-account-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const threadId = ThreadId.make("thread-chat-account");
const scopeOf = (
  fwaiRun?: FwaiCallerRun,
  thread = threadId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-chat-account"),
  requestNamespace: "session-chat-account-tool",
  thread: {
    threadId: thread,
    providerSessionId: "session-chat-account-tool",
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
    projectId: ProjectId.make("project-chat-account"),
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

/** The phone serving chat calls: records each one and answers as its chat services would. */
const servePhone = (
  asked: Array<FwaiChatClientRequest>,
  answer: (chat: FwaiChatClientRequest) => FwaiChatToolResult | string,
) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(phone, { surface: "mobile" });
    yield* Stream.runForEach(requests, (request) => {
      if (request.request.action !== "chat") return Effect.void;
      const chat = request.request.chat;
      asked.push(chat);
      const result = answer(chat);
      return actions.respond(phone, {
        requestId: request.requestId,
        outcome:
          typeof result === "string"
            ? { type: "error", message: result }
            : { type: "ok", result: { action: "chat", result } },
      });
    }).pipe(Effect.forkScoped);
  });

it("names the five chat tools as agents see them, owner only", () => {
  for (const tool of TOOLS) {
    expect(FWAI_MCP_TOOLS.has(tool)).toBe(true);
    expect(GROUP_CHAT_TOOLS.has(tool)).toBe(false);
    expect(agentMcpToolName(tool)).toBe(tool.replace("fwai_", "fwai_code_"));
  }
});

it.effect("each tool runs in the client the message came from, as the user", () => {
  const asked: Array<FwaiChatClientRequest> = [];
  return Effect.gen(function* () {
    yield* servePhone(asked, (chat) =>
      chat.tool === "preferences"
        ? {
            preferences: {
              enabled: true,
              discoverable: false,
              pushPreview: true,
              localHistory: true,
            },
          }
        : chat.tool === "read"
          ? { conversations: [] }
          : { done: true },
    );
    const calls = [
      ["fwai_chat_read", { action: "conversations" }],
      ["fwai_chat_send", { action: "send", conversationId: "c1", body: "hello" }],
      ["fwai_chat_send", { action: "mute", conversationId: "c1" }],
      ["fwai_chat_send", { action: "unmute", conversationId: "c1" }],
      ["fwai_chat_group", { action: "invite", conversationId: "g1", userIds: ["usr_alice"] }],
      ["fwai_chat_group", { action: "uninvite", conversationId: "g1", invitationId: "inv-1" }],
      ["fwai_chat_contacts", { action: "block", userId: "usr_alice" }],
      ["fwai_chat_contacts", { action: "unblock", userId: "usr_alice" }],
      ["fwai_chat_preferences", { action: "update", discoverable: false }],
    ] as const;
    for (const [tool, args] of calls) {
      const result = yield* call(fromPhone, tool, args);
      expect(result.isError, `${tool} ${args.action}: ${text(result)}`).toBe(false);
    }
    expect(asked).toEqual([
      { tool: "read", input: { action: "conversations" } },
      { tool: "send", input: { action: "send", conversationId: "c1", body: "hello" } },
      { tool: "send", input: { action: "mute", conversationId: "c1" } },
      { tool: "send", input: { action: "unmute", conversationId: "c1" } },
      { tool: "group", input: { action: "invite", conversationId: "g1", userIds: ["usr_alice"] } },
      {
        tool: "group",
        input: { action: "uninvite", conversationId: "g1", invitationId: "inv-1" },
      },
      { tool: "contacts", input: { action: "block", userId: "usr_alice" } },
      { tool: "contacts", input: { action: "unblock", userId: "usr_alice" } },
      { tool: "preferences", input: { action: "update", discoverable: false } },
    ]);
    const read = yield* call(fromPhone, "fwai_chat_preferences", { action: "read" });
    expect(read.structuredContent).toEqual({
      preferences: { enabled: true, discoverable: false, pushPreview: true, localHistory: true },
    });
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("a call missing what its action needs never reaches the client", () => {
  const asked: Array<FwaiChatClientRequest> = [];
  return Effect.gen(function* () {
    yield* servePhone(asked, () => ({ done: true }));
    const noBody = yield* call(fromPhone, "fwai_chat_send", {
      action: "send",
      conversationId: "c1",
    });
    expect(text(noBody)).toContain("`body`");
    const blank = yield* call(fromPhone, "fwai_chat_send", {
      action: "send",
      conversationId: "c1",
      body: "  ",
    });
    expect(text(blank)).toContain("empty");
    const nothing = yield* call(fromPhone, "fwai_chat_preferences", { action: "update" });
    expect(text(nothing)).toContain("`enabled`, `discoverable` or `pushPreview`");
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("tells the agent why the client could not do it", () => {
  const asked: Array<FwaiChatClientRequest> = [];
  return Effect.gen(function* () {
    yield* servePhone(asked, () => "Chat refused: not_contact.");
    const result = yield* call(fromPhone, "fwai_chat_send", { action: "open_dm", userId: "usr_x" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("not_contact");
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("no client is asked for a scheduled run, a colleague's or a group chat's", () => {
  const asked: Array<FwaiChatClientRequest> = [];
  return Effect.gen(function* () {
    yield* servePhone(asked, () => ({ done: true }));
    for (const [tool, args] of VALID_CALLS) {
      const fromColleague = yield* call(colleague, tool, args);
      expect(text(fromColleague), tool).toBe(COLLABORATOR_TOOL_REFUSAL);
      // No bot may act as the account: a group chat run is not offered these tools at all.
      expect(yield* toolNotFound(call(groupRun, tool, args)), tool).toBe(true);
    }
    const fromSchedule = yield* call(scopeOf(), "fwai_chat_read", { action: "contacts" });
    expect(text(fromSchedule)).toContain("no_origin_client");
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("a thread below full access acts as the user too", () => {
  const asked: Array<FwaiChatClientRequest> = [];
  return Effect.gen(function* () {
    yield* servePhone(asked, (chat) =>
      chat.tool === "read" ? { contacts: [], blocks: [] } : { done: true },
    );
    const cautious = scopeOf({ originClientSessionId: phone.sessionId }, cautiousThread);
    const read = yield* call(cautious, "fwai_chat_read", { action: "contacts" });
    expect(read.isError, text(read)).toBe(false);
    const send = yield* call(cautious, "fwai_chat_send", {
      action: "send",
      conversationId: "c1",
      body: "hi",
    });
    expect(send.isError, text(send)).toBe(false);
    for (const [tool, args] of VALID_CALLS.slice(2)) {
      const result = yield* call(cautious, tool, args);
      expect(result.isError, `${tool}: ${text(result)}`).toBe(false);
    }
    expect(asked.map((it) => `${it.tool}:${it.input.action}`)).toEqual([
      "read:contacts",
      "send:send",
      "group:create",
      "contacts:block_request",
      "preferences:update",
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect(
  "with the message's client gone, only send and open_dm go to another client of its account",
  () => {
    const laptop = { sessionId: AuthSessionId.make("session-laptop") };
    const asked: Array<string> = [];
    return Effect.gen(function* () {
      const actions = yield* FwaiClientActions.FwaiClientActions;
      // The phone said it was signed in as usr_me, then closed.
      const gone = yield* Scope.make();
      yield* actions
        .connect(phone, { surface: "mobile", accountId: "usr_me" })
        .pipe(Scope.provide(gone), Effect.asVoid);
      yield* Scope.close(gone, Exit.void);
      const requests = yield* actions.connect(laptop, { surface: "web", accountId: "usr_me" });
      yield* Stream.runForEach(requests, (request) => {
        if (request.request.action === "chat") {
          asked.push(`${request.request.chat.tool}:${request.request.chat.input.action}`);
        }
        return actions.respond(laptop, {
          requestId: request.requestId,
          outcome: { type: "ok", result: { action: "chat", result: { done: true } } },
        });
      }).pipe(Effect.forkScoped);
      const borrowed = scopeOf({ originClientSessionId: phone.sessionId });
      for (const [tool, args] of [
        ["fwai_chat_send", { action: "open_dm", userId: "usr_alice" }],
        ["fwai_chat_send", { action: "send", conversationId: "c1", body: "Review done." }],
      ] as const) {
        const result = yield* call(borrowed, tool, args);
        expect(result.isError, `${args.action}: ${text(result)}`).toBe(false);
      }
      for (const [tool, args] of [
        ["fwai_chat_send", { action: "edit", conversationId: "c1", seq: 1, body: "x" }],
        ["fwai_chat_send", { action: "recall", conversationId: "c1", seq: 1 }],
        ["fwai_chat_read", { action: "messages", conversationId: "c1" }],
        ...VALID_CALLS.slice(2),
      ] as const) {
        const result = yield* call(borrowed, tool, args);
        expect(result.isError, `${tool} ${args.action}`).toBe(true);
        expect(text(result)).toContain("not connected");
      }
      expect(asked).toEqual(["send:open_dm", "send:send"]);
      // A run no client started still has none to use.
      const scheduled = yield* call(scopeOf({}), "fwai_chat_send", {
        action: "send",
        conversationId: "c1",
        body: "hi",
      });
      expect(text(scheduled)).toContain("not started by a message from a client");
    }).pipe(Effect.scoped, Effect.provide(layerTool()));
  },
);
