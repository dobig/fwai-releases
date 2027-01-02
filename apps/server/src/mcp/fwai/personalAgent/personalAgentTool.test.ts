// fwai: `fwai_personal_agent` through the same registration chain and gates as production. The
// agent's settings change on the server; requests and blocked people are the account's, read and
// decided in the client the message came from. The agent's own threads cannot widen its grants.
import { NEVER_FOR_BOTS } from "../../../../testkit/fwai/FwaiBotNever.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  type AgentRequest,
  AgentRequestId,
  AuthSessionId,
  EMPTY_PERSONAL_AGENT_PERMISSIONS,
  EnvironmentId,
  type FwaiClientActionRequest,
  type PersonalAgentState,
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

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PersonalAgentService from "../../../personalAgent/PersonalAgentService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../callerRun.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as PersonalAgentHandlers from "./handlers.ts";
import { FwaiPersonalAgentToolkit } from "./tools.ts";

const phone = { sessionId: AuthSessionId.make("session-agent-phone") };
const threadId = ThreadId.make("thread-personal-agent-owner");
const agentThread = ThreadId.make("thread-personal-agent-itself");
const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };

let state: PersonalAgentState = {
  enabled: false,
  relayLinked: true,
  agentEnvironmentId: null,
  threadId: null,
  projectId: null,
  providerInstanceId: null,
  modelSelection: null,
  permissions: EMPTY_PERSONAL_AGENT_PERMISSIONS,
  instructions: "",
};

/** In-memory services holding only the members these tools call. */
const inMemory = <I, S>(tag: Context.Key<I, S>, members: Partial<S>) =>
  Layer.succeed(tag, members as S);

const layerAgent = inMemory(PersonalAgentService.PersonalAgentService, {
  getState: Effect.sync(() => state),
  setEnabled: (input) =>
    Effect.sync(() => {
      state = {
        ...state,
        enabled: input.enabled,
        threadId: input.enabled ? agentThread : null,
        modelSelection: input.modelSelection ?? state.modelSelection,
      };
      return state;
    }),
  configure: (input) =>
    Effect.sync(() => {
      state = {
        ...state,
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      };
      return state;
    }),
  setPermissions: (permissions) =>
    Effect.sync(() => {
      state = { ...state, permissions };
      return state;
    }),
  isRequestThread: () => false,
  isAgentThread: (id) => Effect.succeed(id === agentThread),
});

const cautiousThread = ThreadId.make("thread-personal-agent-cautious");
const delegatedChild = ThreadId.make("thread-personal-agent-child");
const delegatedGrandchild = ThreadId.make("thread-personal-agent-grandchild");
const windowThread = ThreadId.make("personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21");
const windowTask = ThreadId.make("thread-window-task");
/** A task the user deleted, which no shell shows any more, and what was made from it. */
const deletedTask = ThreadId.make("thread-window-task-deleted");
const forkOfDeleted = ThreadId.make("thread-fork-of-deleted");
const underMissing = ThreadId.make("thread-under-missing");
const PARENTS: Readonly<Record<string, ThreadId>> = {
  // A subagent the agent's thread delegated, and that subagent's own child.
  [delegatedChild]: agentThread,
  [delegatedGrandchild]: delegatedChild,
  [windowTask]: windowThread,
  [deletedTask]: windowThread,
  [forkOfDeleted]: deletedTask,
  [underMissing]: ThreadId.make("thread-missing"),
};
const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (id) => {
        const shell = liveThreadShell(
          id,
          id === cautiousThread ? { runtimeMode: "approval-required" } : {},
        );
        const parent = PARENTS[id];
        if (id === deletedTask) return Effect.succeed(null);
        return Effect.succeed(
          parent === undefined
            ? shell
            : {
                ...shell,
                lineage: {
                  rootThreadId: agentThread,
                  parentThreadId: parent,
                  relationshipToParent: "subagent" as const,
                },
              },
        );
      },
      getThreadRecords: ((id: ThreadId) =>
        id === PARENTS[underMissing]
          ? Effect.fail("missing")
          : Effect.succeed({
              thread: { id, lineage: { parentThreadId: PARENTS[id] ?? null } },
            })) as unknown as typeof real.getThreadRecords,
    }),
  ),
).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "personal-agent-tool" })));

const layerTool = () =>
  McpHttpServer.toolkitRegistration(FwaiPersonalAgentToolkit, PersonalAgentHandlers.layer).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(Layer.mergeAll(FwaiClientActions.layer, layerThreads, layerAgent)),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "personal-agent-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "personal-agent-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeOf = (
  fwaiRun?: FwaiCallerRun,
  thread: ThreadId = threadId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-personal-agent"),
  requestNamespace: "session-personal-agent-tool",
  thread: {
    threadId: thread,
    providerSessionId: "session-personal-agent-tool",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const owner = scopeOf({ originClientSessionId: phone.sessionId });
const colleague = scopeOf({ actingAccountId: "user-bob" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project-personal-agent"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

const call = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: agentMcpToolName("fwai_personal_agent"), arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      );
    return result as McpSchema.CallToolResult;
  });

const text = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

const incoming: AgentRequest = {
  id: AgentRequestId.make("request-in"),
  organizationId: "org-1",
  from: {
    accountId: "user-bob",
    environmentId: EnvironmentId.make("environment-bob"),
    threadId: ThreadId.make("thread-bob"),
    threadTitle: "Bob's thread",
  },
  toAccountId: "user-me",
  body: "Where is the release checklist?",
  context: null,
  status: "pending",
  proposal: {
    summary: "Point Bob at the checklist",
    action: { kind: "answer" },
    draft: "It is in docs/release.md.",
    disclosure: ["docs/release.md"],
    suspicious: [],
    proposedAt: "2026-01-01T00:00:00.000Z",
  },
  decision: null,
  execution: null,
  reply: null,
  forwardedFrom: null,
  forwardedTo: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-08T00:00:00.000Z",
};

const answered: AgentRequest = {
  ...incoming,
  id: AgentRequestId.make("request-out"),
  body: "My own question",
  status: "rejected",
  proposal: null,
  decision: {
    by: "user-bob",
    at: "2026-01-02T00:00:00.000Z",
    action: { kind: "decline" },
    text: "COLLEAGUE decision",
    reason: "COLLEAGUE reason",
  },
  execution: {
    state: "done",
    detail: "COLLEAGUE detail",
    result: "COLLEAGUE result",
    updatedAt: "2026-01-02T00:00:00.000Z",
  },
  reply: { text: "COLLEAGUE reply", at: "2026-01-02T00:00:00.000Z" },
};
const forwarded: AgentRequest = {
  ...answered,
  id: AgentRequestId.make("request-forwarded"),
  body: "COLLEAGUE body",
  context: "COLLEAGUE context",
  forwardedFrom: AgentRequestId.make("request-in"),
};

/** The phone serving, holding the account's requests and blocked people as the relay would. */
const servePhone = (asked: Array<FwaiClientActionRequest["request"]>) =>
  Effect.gen(function* () {
    let blocked: ReadonlyArray<string> = [];
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(phone, { surface: "mobile" });
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        const action = request.request;
        asked.push(action);
        if (action.action !== "relay_personal_agent") return;
        if (action.operation === "block") blocked = [...blocked, action.accountId ?? ""];
        if (action.operation === "unblock") {
          blocked = blocked.filter((entry) => entry !== action.accountId);
        }
        const result =
          action.operation === "requests"
            ? { inbox: [incoming], outbox: [answered, forwarded], blocked }
            : action.operation === "decide" || action.operation === "accept"
              ? { request: { ...incoming, status: "replied" as const } }
              : { blocked };
        yield* actions.respond(phone, {
          requestId: request.requestId,
          outcome: { type: "ok", result: { action: "relay_personal_agent", ...result } },
        });
      }),
    ).pipe(Effect.forkScoped);
  });

it.effect("reads and changes the agent on the server; every on has its off", () =>
  Effect.gen(function* () {
    expect(FWAI_MCP_TOOLS.has("fwai_personal_agent")).toBe(true);
    expect(agentMcpToolName("fwai_personal_agent")).toBe("fwai_code_personal_agent");
    const on = yield* call(owner, { action: "set_enabled", enabled: true, modelSelection: model });
    expect(on.isError, text(on)).toBe(false);
    expect(state).toMatchObject({ enabled: true, modelSelection: model });
    yield* call(owner, { action: "configure", instructions: "Answer briefly." });
    expect(state.instructions).toBe("Answer briefly.");
    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5-5",
    };
    yield* call(owner, { action: "configure", modelSelection: claude });
    expect(state).toMatchObject({ modelSelection: claude, instructions: "Answer briefly." });
    yield* call(owner, {
      action: "set_permissions",
      permissions: { allProjects: { readFolder: "auto" }, extraReadPaths: ["/srv/docs"] },
    });
    expect(state.permissions).toEqual({
      ...EMPTY_PERSONAL_AGENT_PERMISSIONS,
      allProjects: { ...EMPTY_PERSONAL_AGENT_PERMISSIONS.allProjects, readFolder: "auto" },
      extraReadPaths: ["/srv/docs"],
    });
    yield* call(owner, {
      action: "set_permissions",
      permissions: { allProjects: { readFolder: "ask" }, extraReadPaths: [] },
    });
    expect(state.permissions).toEqual(EMPTY_PERSONAL_AGENT_PERMISSIONS);
    const read = yield* call(owner, { action: "read" });
    expect(read.structuredContent).toMatchObject({ state: { enabled: true } });
    yield* call(owner, { action: "set_enabled", enabled: false });
    expect(state.enabled).toBe(false);
    expect(text(yield* call(owner, { action: "configure" }))).toContain("instructions");
  }).pipe(Effect.provide(layerTool())),
);

it.effect("reads, decides and blocks requests in the client the message came from", () => {
  const asked: Array<FwaiClientActionRequest["request"]> = [];
  return Effect.gen(function* () {
    yield* servePhone(asked);
    const listed = yield* call(owner, { action: "requests" });
    expect(listed.structuredContent).toMatchObject({ inbox: [{ id: "request-in" }], blocked: [] });
    const accepted = yield* call(owner, {
      action: "decide_request",
      requestId: "request-in",
      decision: "accept",
    });
    expect(accepted.structuredContent).toMatchObject({ request: { status: "replied" } });
    yield* call(owner, {
      action: "decide_request",
      requestId: "request-in",
      decision: "accept",
      text: "See docs/release.md, section 2.",
      proposedAction: { kind: "start_thread", projectId: "project-docs" },
    });
    yield* call(owner, {
      action: "decide_request",
      requestId: "request-in",
      decision: "reject",
      reason: "Not mine to answer.",
    });
    yield* call(owner, {
      action: "decide_request",
      requestId: "request-in",
      decision: "forward",
      accountId: "user-carol",
      text: "Carol owns the release checklist.",
    });
    const tooLong = yield* call(owner, {
      action: "decide_request",
      requestId: "request-in",
      decision: "forward",
      accountId: "user-carol",
      text: "x".repeat(8_001),
    });
    expect(text(tooLong)).toContain("at most 8000 characters");
    const blocked = yield* call(owner, { action: "block", accountId: "user-bob" });
    expect(blocked.structuredContent).toEqual({ blocked: ["user-bob"] });
    const unblocked = yield* call(owner, { action: "unblock", accountId: "user-bob" });
    expect(unblocked.structuredContent).toEqual({ blocked: [] });
    // Accept goes to the client, which sends what the approval card would; edits ride along.
    expect(asked).toEqual([
      { action: "relay_personal_agent", operation: "requests" },
      { action: "relay_personal_agent", operation: "accept", requestId: "request-in" },
      {
        action: "relay_personal_agent",
        operation: "accept",
        requestId: "request-in",
        text: "See docs/release.md, section 2.",
        proposedAction: { kind: "start_thread", projectId: "project-docs" },
      },
      {
        action: "relay_personal_agent",
        operation: "decide",
        requestId: "request-in",
        decision: { decision: "reject", reason: "Not mine to answer." },
      },
      {
        action: "relay_personal_agent",
        operation: "decide",
        requestId: "request-in",
        decision: {
          decision: "forward",
          toAccountId: "user-carol",
          text: "Carol owns the release checklist.",
        },
      },
      { action: "relay_personal_agent", operation: "block", accountId: "user-bob" },
      { action: "relay_personal_agent", operation: "unblock", accountId: "user-bob" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("gives the agent's window and its tasks no words a colleague wrote", () =>
  Effect.gen(function* () {
    yield* servePhone([]);
    for (const thread of [windowThread, windowTask, forkOfDeleted, underMissing]) {
      const listed = yield* call(scopeOf({ originClientSessionId: phone.sessionId }, thread), {
        action: "requests",
      });
      const { inbox, outbox } = listed.structuredContent as Record<string, unknown>;
      expect(inbox, thread).toEqual([
        {
          id: "request-in",
          fromAccountId: "user-bob",
          status: "pending",
          createdAt: incoming.createdAt,
          expiresAt: incoming.expiresAt,
          proposal: {
            summary: "Point Bob at the checklist",
            actionKind: "answer",
            disclosure: ["docs/release.md"],
            suspicious: [],
            proposedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      ]);
      expect(outbox).toMatchObject([
        { id: "request-out", body: "My own question", status: "rejected" },
        { id: "request-forwarded", forwardedFrom: "request-in" },
      ]);
      expect(text(listed) + JSON.stringify(outbox)).not.toContain("COLLEAGUE");
    }
    const elsewhere = yield* call(owner, { action: "requests" });
    expect(JSON.stringify(elsewhere.structuredContent)).toContain("COLLEAGUE reply");
  }).pipe(Effect.scoped, Effect.provide(layerTool())),
);

it.effect("refuses the agent's own thread, a scheduled run, a colleague and a group", () => {
  const asked: Array<FwaiClientActionRequest["request"]> = [];
  return Effect.gen(function* () {
    yield* servePhone(asked);
    const before = state;
    const fromAgent = scopeOf({ originClientSessionId: phone.sessionId }, agentThread);
    const widen = yield* call(fromAgent, {
      action: "set_permissions",
      permissions: { share: "ask" },
    });
    expect(text(widen)).toContain("cannot change its own settings");
    const decide = yield* call(fromAgent, {
      action: "decide_request",
      requestId: "request-in",
      decision: "reject",
    });
    expect(decide.isError).toBe(true);
    // A subagent the agent delegated, at any depth, gets a fresh id but is refused the same.
    for (const thread of [delegatedChild, delegatedGrandchild, forkOfDeleted, underMissing]) {
      const fromChild = scopeOf({ originClientSessionId: phone.sessionId }, thread);
      const childWiden = yield* call(fromChild, {
        action: "set_permissions",
        permissions: { share: "ask" },
      });
      expect(text(childWiden), thread).toContain("cannot change its own settings");
      const childDecide = yield* call(fromChild, {
        action: "decide_request",
        requestId: "request-in",
        decision: "accept",
      });
      expect(text(childDecide), thread).toContain("cannot change its own settings");
    }
    expect(text(yield* call(scopeOf(), { action: "requests" }))).toContain("no_origin_client");
    expect(text(yield* call(colleague, { action: "read" }))).toBe(COLLABORATOR_TOOL_REFUSAL);
    expect(text(yield* call(groupRun, { action: "requests" }))).toContain(NEVER_FOR_BOTS);
    const cautious = scopeOf({ originClientSessionId: phone.sessionId }, cautiousThread);
    expect((yield* call(cautious, { action: "read" })).isError).toBe(false);
    expect((yield* call(cautious, { action: "set_enabled", enabled: true })).isError).toBe(true);
    expect(state).toBe(before);
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});

it.effect("a wake that borrows the owner's client still cannot change the agent or decide", () => {
  const asked: Array<FwaiClientActionRequest["request"]> = [];
  return Effect.gen(function* () {
    yield* servePhone(asked);
    const before = state;
    // The report of a thread the window opened, or a task's approval wake, in the window or a task.
    for (const thread of [agentThread, windowThread, windowTask, delegatedChild]) {
      const woken = scopeOf(
        { originClientSessionId: phone.sessionId, inheritedOriginClient: true },
        thread,
      );
      for (const args of [
        { action: "set_permissions", permissions: { share: "ask" } },
        { action: "set_enabled", enabled: false },
        { action: "decide_request", requestId: "request-in", decision: "reject" },
      ]) {
        expect(text(yield* call(woken, args)), thread).toContain("cannot change its own settings");
      }
    }
    expect(state).toBe(before);
    expect(asked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTool()));
});
