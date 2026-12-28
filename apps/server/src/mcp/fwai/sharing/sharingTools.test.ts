// fwai: `fwai_thread_shares`, `t3_thread_list` with `sharedWithMe` and `fwai_agent_request`'s
// cancel, through the same registration and gates as production over a real orchestrator. Shares,
// guest and invite links change the thread on the server; what the account decides on the relay
// goes to the client the message came from, and never for a colleague's or a group chat's run.
import { NEVER_FOR_BOTS } from "../../../../testkit/fwai/FwaiBotNever.ts";
import { expect, it } from "@effect/vitest";
import {
  type AgentRequest,
  AgentRequestId,
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  type FwaiClientActionRequest,
  type FwaiClientActionResult,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { FWAI_MCP_TOOLS, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as GuestShareService from "../../../guest/GuestShareService.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadWorkspaceService from "../../../project/ThreadWorkspaceService.ts";
import * as PersonalAgentService from "../../../personalAgent/PersonalAgentService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as ThreadShareService from "../../../threadShare/ThreadShareService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PersonalAgentHandlers from "../../toolkits/personalAgent/handlers.ts";
import { PersonalAgentToolkit } from "../../toolkits/personalAgent/tools.ts";
import type { FwaiCallerRun } from "../callerRun.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";

const environmentId = EnvironmentId.make("fwai-sharing-tools-environment");
const instanceId = ProviderInstanceId.make("codex");
const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const phone = { sessionId: AuthSessionId.make("session-sharing-phone") };

const codex: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: "gpt-5", name: "gpt-5", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

/** In-memory services holding only the members these tools call. */
const inMemory = <I, S>(tag: Context.Key<I, S>, members: Partial<S>) =>
  Layer.succeed(tag, members as S);

const guestLinks: Array<string> = [];
const layerGuests = inMemory(GuestShareService.GuestShareService, {
  create: (input) =>
    Effect.sync(() => {
      guestLinks.push(input.threadId);
      return {
        url: "https://tunnel.example/guest/abc",
        share: {
          id: GuestShareId.make("guest-share-1"),
          host: "tunnel.example",
          createdAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2026-01-02T00:00:00.000Z",
          guestName: null,
          messages: [],
        },
      };
    }),
});

const layerAgents = inMemory(PersonalAgentService.PersonalAgentService, {
  currentWindow: Effect.succeed(null),
  isRequestThread: () => false,
  isAgentThread: () => Effect.succeed(false),
});

const layerSupport = Layer.mergeAll(FetchHttpClient.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(DocumentText.layer, ThreadWorkspaceService.layer).pipe(
      Layer.provideMerge(
        McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "fwai-sharing-tools-",
          name: "fwai-sharing-tools",
          providerRegistry: ProviderRegistryMock.layer([codex]),
          environmentDescriptor: {
            environmentId,
            label: "Test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          },
        }),
      ),
    ),
  ),
);

const projectId = McpToolAccessTestkit.liveThreadShell(ThreadId.make("any")).projectId;
const layerProject = Layer.effectDiscard(
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:fwai-sharing-tools"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-01-01T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "acme",
        workspaceRoot: "/home/user/acme",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
  }),
);

const layerServer = Layer.mergeAll(
  McpHttpServer.layerThreadToolkit,
  McpHttpServer.layerOrchestratorToolkit,
  McpHttpServer.toolkitRegistration(PersonalAgentToolkit, PersonalAgentHandlers.layer),
  layerProject,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  // The real share service over the real orchestrator, in place of the harness's stand-in.
  Layer.provideMerge(
    Layer.mergeAll(ThreadShareService.layer, layerGuests, layerAgents, FwaiClientActions.layer),
  ),
  Layer.provideMerge(layerSupport),
);

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "fwai-sharing-tools", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fwai-sharing-tools", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const scopeFor = (
  threadId: ThreadId,
  fwaiRun?: FwaiCallerRun,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `fwai-sharing-tools:${threadId}`,
  thread: { threadId, providerSessionId: `session:${threadId}`, providerInstanceId: instanceId },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});

const call = Effect.fn("test.call")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) {
  const server = yield* McpServer.McpServer;
  return yield* server
    .callTool({ name: agentMcpToolName(name), arguments: args })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
});

const text = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

const ok = Effect.fn("test.ok")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) {
  const result = yield* call(scope, name, args);
  expect(result.isError, text(result)).toBe(false);
  return result.structuredContent as Record<string, any>;
});

const write = Effect.fn("test.write")(function* (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({ events });
});

/** A calling thread whose run is live, as an agent's own thread is while it calls a tool. */
const liveThread = Effect.fn("test.liveThread")(function* (
  name: string,
  runtimeMode: RuntimeMode = "full-access",
) {
  const id = ThreadId.make(`fwai-sharing-tools-${name}`);
  const runId = RunId.make(`run:sharing:${name}`);
  const shell = McpToolAccessTestkit.liveThreadShell(id, { activeRunId: runId, runtimeMode });
  yield* write([
    {
      id: EventId.make(`seed:thread:${name}`),
      type: "thread.created" as const,
      threadId: id,
      occurredAt: shell.createdAt,
      payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
    },
    {
      id: EventId.make(`seed:run:${name}`),
      type: "run.created",
      threadId: id,
      runId,
      occurredAt: EPOCH,
      payload: {
        id: runId,
        threadId: id,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`msg:sharing:${name}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: EPOCH,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
  ]);
  return {
    threadId: id,
    owner: scopeFor(id, { originClientSessionId: phone.sessionId }),
    colleague: scopeFor(id, { actingAccountId: "user-bob" }),
    group: scopeFor(id, {
      originBotDeliveryId: "delivery-1",
      botDeliveryId: "delivery-1",
      groupChat: {
        threadId: id,
        projectId: ProjectId.make(projectId),
        worktreePath: null,
        runtimeMode: "full-access",
      },
    }),
    scheduled: scopeFor(id),
  };
});

const threadOf = Effect.fn("test.threadOf")(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId);
  if (shell === null) return yield* Effect.die(`no shell for ${threadId}`);
  return (yield* threads.getProjectThreadRecords({ projectId: shell.projectId, threadId }, []))
    .thread;
});

const sentRequest: AgentRequest = {
  id: AgentRequestId.make("request-sent"),
  organizationId: "org-1",
  from: {
    accountId: "user-me",
    environmentId,
    threadId: ThreadId.make("thread-asking"),
    threadTitle: "Asking",
  },
  toAccountId: "user-bob",
  body: "Can you check the build?",
  context: null,
  status: "cancelled",
  proposal: null,
  decision: null,
  execution: null,
  reply: null,
  forwardedFrom: null,
  forwardedTo: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-08T00:00:00.000Z",
};

/** The phone serving, answering each relay action as its sharing screens and cards would. */
const servePhone = (asked: Array<FwaiClientActionRequest["request"]>) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(phone, { surface: "mobile" });
    const answer = (request: FwaiClientActionRequest["request"]): FwaiClientActionResult => {
      if (request.action === "relay_personal_agent") {
        return { action: "relay_personal_agent", request: sentRequest };
      }
      if (request.action !== "relay_sharing")
        return { action: "gateway_device_code", approved: false };
      switch (request.operation) {
        case "shared_threads":
          return {
            action: "relay_sharing",
            sharedThreads: [
              {
                environmentId: EnvironmentId.make("environment-bob"),
                threadId: ThreadId.make("thread-bob"),
                title: "Bob's release",
                ownerSub: "user-bob",
                role: "viewer",
                targetKind: "account",
                online: true,
              },
            ],
          };
        case "org_requests":
          return { action: "relay_sharing", orgRequests: [] };
        case "approve_org_request":
        case "reject_org_request":
          return {
            action: "relay_sharing",
            orgDecision: {
              id: request.requestId ?? "",
              status: request.operation === "approve_org_request" ? "active" : "rejected",
            },
          };
        case "preview_invite":
          return { action: "relay_sharing", invite: null };
        case "accept_invite":
          return {
            action: "relay_sharing",
            accepted: {
              environmentId: EnvironmentId.make("environment-bob"),
              threadId: ThreadId.make("thread-bob"),
              role: "collaborator",
              own: false,
            },
          };
      }
    };
    yield* Stream.runForEach(requests, (request) =>
      Effect.sync(() => asked.push(request.request)).pipe(
        Effect.andThen(
          actions.respond(phone, {
            requestId: request.requestId,
            outcome: { type: "ok", result: answer(request.request) },
          }),
        ),
      ),
    ).pipe(Effect.forkScoped);
  });

it.layer(layerServer)("fwai sharing tools", (it) => {
  it.effect("shares at once, revokes, and decides a proposed share on the thread", () =>
    Effect.gen(function* () {
      expect(FWAI_MCP_TOOLS.has("fwai_thread_shares")).toBe(true);
      const { threadId, owner } = yield* liveThread("shares");
      const target = { kind: "account", id: "user-bob", label: "bob" } as const;
      const shared = yield* ok(owner, "fwai_thread_shares", {
        action: "share",
        target,
        role: "viewer",
      });
      expect(shared.shares).toMatchObject([{ target, role: "viewer", status: "active" }]);
      const shareId = shared.shares[0].id;
      expect((yield* threadOf(threadId)).shares).toMatchObject([{ id: shareId, status: "active" }]);
      // Omitting the action lists.
      expect((yield* ok(owner, "fwai_thread_shares", {})).shares).toHaveLength(1);

      yield* ok(owner, "fwai_thread_shares", { action: "revoke", shareId });
      expect((yield* threadOf(threadId)).shares ?? []).toEqual([]);

      // A share an agent proposed before this tool shared directly still waits for a decision.
      const shares = yield* ThreadShareService.ThreadShareService;
      const proposed = yield* shares.grant(
        { threadId, target, role: "collaborator" },
        { proposedByAgent: true },
      );
      const proposedId = proposed.shares[0]!.id;
      const approved = yield* ok(owner, "fwai_thread_shares", {
        action: "approve",
        shareId: proposedId,
      });
      expect(approved.shares).toMatchObject([{ id: proposedId, status: "active" }]);
      const again = yield* call(owner, "fwai_thread_shares", {
        action: "reject",
        shareId: proposedId,
      });
      expect(text(again)).toContain("Only a share an agent proposed");
      const second = yield* shares.grant(
        { threadId, target: { kind: "project", id: "project-web", label: "web" }, role: "viewer" },
        { proposedByAgent: true },
      );
      const secondId = second.shares.find((share) => share.status === "proposed")!.id;
      const rejected = yield* ok(owner, "fwai_thread_shares", {
        action: "reject",
        shareId: secondId,
      });
      expect(rejected.shares.map((share: { id: string }) => share.id)).toEqual([proposedId]);
      expect((yield* threadOf(threadId)).shares).toMatchObject([{ id: proposedId }]);
      const missing = yield* call(owner, "fwai_thread_shares", { action: "share", role: "viewer" });
      expect(text(missing)).toContain("`target`");
    }),
  );

  it.effect("creates an invite link and opens and closes a guest link", () =>
    Effect.gen(function* () {
      guestLinks.length = 0;
      const { threadId, owner } = yield* liveThread("links");
      const created = yield* ok(owner, "fwai_thread_shares", {
        action: "create_invite_link",
        mode: "multi",
        role: "viewer",
        expiresIn: "7d",
      });
      expect(created.inviteLink.url).toMatch(/\/invite\/[A-Za-z0-9_-]{16,}$/);
      expect((yield* threadOf(threadId)).shares).toMatchObject([
        { id: created.inviteLink.shareId, target: { kind: "link" }, link: { mode: "multi" } },
      ]);
      yield* ok(owner, "fwai_thread_shares", {
        action: "revoke",
        shareId: created.inviteLink.shareId,
        removeJoined: true,
      });
      expect((yield* threadOf(threadId)).shares ?? []).toEqual([]);

      const guest = yield* ok(owner, "fwai_thread_shares", { action: "create_guest_link" });
      expect(guest.guestLink.url).toBe("https://tunnel.example/guest/abc");
      expect(guestLinks).toEqual([threadId]);

      // The link as the guest service opens it, then closed by the tool.
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.guest-share.open",
        commandId: CommandId.make("cmd:guest-open"),
        threadId,
        shareId: GuestShareId.make("guest-share-1"),
        host: "tunnel.example",
        expiresAt: "2026-02-01T00:00:00.000Z",
      });
      expect((yield* threadOf(threadId)).guestShare).toMatchObject({ id: "guest-share-1" });
      const listedOpen = yield* ok(owner, "fwai_thread_shares", { action: "list" });
      expect(listedOpen.guestShare).toMatchObject({
        id: "guest-share-1",
        expiresAt: "2026-02-01T00:00:00.000Z",
      });
      expect(JSON.stringify(listedOpen)).not.toContain("/guest/abc");
      const closed = yield* ok(owner, "fwai_thread_shares", { action: "close_guest_link" });
      expect(closed.guestLink).toBeNull();
      expect((yield* threadOf(threadId)).guestShare ?? null).toBeNull();
      const listedClosed = yield* ok(owner, "fwai_thread_shares", { action: "list" });
      expect(listedClosed.guestShare).toBeNull();

      const noLink = yield* call(owner, "fwai_thread_shares", {
        action: "dismiss_guest_message",
        guestMessageId: "guest-message-1",
      });
      expect(text(noLink)).toContain("no guest link");

      // A guest joins a new link and writes; the tool dismisses the message.
      const shareId = GuestShareId.make("guest-share-2");
      yield* orchestrator.dispatch({
        type: "thread.guest-share.open",
        commandId: CommandId.make("cmd:guest-open-2"),
        threadId,
        shareId,
        host: "tunnel.example",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.guest-share.redeem",
        commandId: CommandId.make("cmd:guest-redeem"),
        threadId,
        shareId,
        guestName: "Dana",
      });
      yield* orchestrator.dispatch({
        type: "thread.guest-message.submit",
        commandId: CommandId.make("cmd:guest-submit"),
        threadId,
        shareId,
        guestMessageId: GuestMessageId.make("guest-message-2"),
        text: "Can I see the staging link?",
      });
      expect((yield* ok(owner, "fwai_thread_shares", { action: "list" })).guestShare).toMatchObject(
        { guestName: "Dana", messages: [{ id: "guest-message-2", status: "pending" }] },
      );
      yield* ok(owner, "fwai_thread_shares", {
        action: "dismiss_guest_message",
        guestMessageId: "guest-message-2",
      });
      expect((yield* threadOf(threadId)).guestShare?.messages).toMatchObject([
        { id: "guest-message-2", status: "dismissed" },
      ]);
    }),
  );

  it.effect("decides org requests and invites, and lists shared threads, in the client", () => {
    const asked: Array<FwaiClientActionRequest["request"]> = [];
    return Effect.gen(function* () {
      yield* servePhone(asked);
      const { owner } = yield* liveThread("relay");
      expect(
        (yield* ok(owner, "fwai_thread_shares", { action: "org_requests" })).orgRequests,
      ).toEqual([]);
      const decided = yield* ok(owner, "fwai_thread_shares", {
        action: "reject_org_request",
        orgRequestId: "org-request-1",
      });
      expect(decided.orgDecision).toEqual({ id: "org-request-1", status: "rejected" });
      const approved = yield* ok(owner, "fwai_thread_shares", {
        action: "approve_org_request",
        orgRequestId: "org-request-2",
      });
      expect(approved.orgDecision).toEqual({ id: "org-request-2", status: "active" });
      const token = "abcdefghijklmnopqrstuvwxyz";
      expect(
        (yield* ok(owner, "fwai_thread_shares", { action: "preview_invite", token })).invite,
      ).toBeNull();
      const joined = yield* ok(owner, "fwai_thread_shares", { action: "accept_invite", token });
      expect(joined.accepted).toMatchObject({ threadId: "thread-bob", own: false });

      const listed = yield* ok(owner, "t3_thread_list", { sharedWithMe: true });
      expect(listed).toMatchObject({
        threads: [],
        total: 1,
        sharedThreads: [{ threadId: "thread-bob", ownerSub: "user-bob" }],
      });

      const cancelled = yield* ok(owner, "fwai_agent_request", { cancelRequestId: "request-sent" });
      expect(cancelled).toEqual({ requestId: "request-sent", status: "cancelled" });
      const incomplete = yield* call(owner, "fwai_agent_request", { body: "hi" });
      expect(text(incomplete)).toContain("cancelRequestId");

      expect(asked).toEqual([
        { action: "relay_sharing", operation: "org_requests" },
        { action: "relay_sharing", operation: "reject_org_request", requestId: "org-request-1" },
        { action: "relay_sharing", operation: "approve_org_request", requestId: "org-request-2" },
        { action: "relay_sharing", operation: "preview_invite", token },
        { action: "relay_sharing", operation: "accept_invite", token },
        { action: "relay_sharing", operation: "shared_threads" },
        {
          action: "relay_personal_agent",
          operation: "cancel",
          requestId: AgentRequestId.make("request-sent"),
        },
      ]);
    }).pipe(Effect.scoped);
  });

  it.effect("a thread below full access reads and takes access away, but grants none", () => {
    const asked: Array<FwaiClientActionRequest["request"]> = [];
    return Effect.gen(function* () {
      yield* servePhone(asked);
      const { threadId, owner } = yield* liveThread("cautious", "approval-required");
      const token = "abcdefghijklmnopqrstuvwxyz";
      yield* ok(owner, "fwai_thread_shares", { action: "list" });
      yield* ok(owner, "fwai_thread_shares", { action: "org_requests" });
      yield* ok(owner, "fwai_thread_shares", { action: "preview_invite", token });
      for (const args of [
        {
          action: "share",
          target: { kind: "account", id: "user-eve", label: "eve" },
          role: "viewer",
        },
        { action: "create_invite_link", mode: "single", role: "viewer", expiresIn: "1d" },
        { action: "create_guest_link" },
        { action: "approve_org_request", orgRequestId: "org-request-3" },
        { action: "accept_invite", token },
      ]) {
        const refused = yield* call(owner, "fwai_thread_shares", args);
        expect(refused.isError, args.action).toBe(true);
      }
      yield* ok(owner, "fwai_thread_shares", { action: "close_guest_link" });
      expect((yield* threadOf(threadId)).shares ?? []).toEqual([]);
      expect(asked.map((request) => ("operation" in request ? request.operation : ""))).toEqual([
        "org_requests",
        "preview_invite",
      ]);
    }).pipe(Effect.scoped);
  });

  it.effect("never acts as the account for a scheduled, colleague's or group chat run", () => {
    const asked: Array<FwaiClientActionRequest["request"]> = [];
    return Effect.gen(function* () {
      yield* servePhone(asked);
      const { threadId, colleague, group, scheduled } = yield* liveThread("refusals");
      const fromColleague = yield* call(colleague, "fwai_thread_shares", {
        action: "share",
        target: { kind: "account", id: "user-eve", label: "eve" },
        role: "viewer",
      });
      expect(text(fromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);
      const fromGroup = yield* call(group, "fwai_thread_shares", { action: "org_requests" });
      expect(text(fromGroup)).toContain(NEVER_FOR_BOTS);
      const fromSchedule = yield* call(scheduled, "fwai_thread_shares", { action: "org_requests" });
      expect(text(fromSchedule)).toContain("no_origin_client");
      const listFromSchedule = yield* call(scheduled, "t3_thread_list", { sharedWithMe: true });
      expect(text(listFromSchedule)).toContain("no_origin_client");
      const listFromColleague = yield* call(colleague, "t3_thread_list", { sharedWithMe: true });
      expect(text(listFromColleague)).toBe(COLLABORATOR_TOOL_REFUSAL);
      const cancelFromGroup = yield* call(group, "fwai_agent_request", {
        cancelRequestId: "request-sent",
      });
      expect(cancelFromGroup.isError).toBe(true);
      expect(asked).toEqual([]);
      expect((yield* threadOf(threadId)).shares ?? []).toEqual([]);
    }).pipe(Effect.scoped);
  });
});
