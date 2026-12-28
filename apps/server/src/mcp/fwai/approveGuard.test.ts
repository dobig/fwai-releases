import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, type McpServer } from "effect/ai";

import type * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import type * as ChatBotService from "../../chatBot/ChatBotService.ts";
import type * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import type * as LocalExecService from "../../fwai/localExec/LocalExecService.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import {
  delegatedRunFields,
  handoffContinuationFields,
  continuationFields,
  runFields,
  wakeOriginClientFields,
} from "../../orchestration-v2/fwai/fwaiFields.ts";
import { type AgentOpenedThread, newOpenedThread } from "../../personalAgent/agentOpenedThreads.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { type ApprovalSubjectServices, pendingApprovalExempt } from "./approveForOthers.ts";
import { type FwaiCallerRun, callerHandoffRun } from "./callerRun.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import { ModeGateWithoutCardsForTests } from "./modeGate.ts";
import {
  CLIENT_HELD_TEXT,
  approvalQuestion,
  pendingApprovalRunsDirectly,
} from "./permissions/approveForOthers.ts";
import { botNeverPermission } from "./permissions/botNever.ts";
import { collaboratorMayCall } from "./permissions/collaboratorRole.ts";
import {
  APPROVE_FOR_OTHERS_NO_THREAD_TEXT,
  ISSUE_IDENTITY_NO_THREAD_TEXT,
  modeCall,
} from "./permissions/modeDecision.ts";
import { selfProtection } from "./permissions/selfProtection.ts";

// AI approvals become owner cards, self-protection, and borrowed clients' account calls (the
// permissions design §7b, §6a items 6, 9 and 11), through the gate every fwai tool sits behind.

const isToolResult = Schema.is(McpSchema.CallToolResult);
type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

interface FakeRequest {
  readonly kind: string;
  readonly fullAccessOverride?: boolean;
  readonly pushHooks?: boolean;
  readonly requestedByAccountId?: string;
  /** The run that asked; `null` for a request no run is recorded for. Default: the thread's. */
  readonly run?: string | null;
  /** No approval item was recorded for it. */
  readonly noItem?: boolean;
}

interface FakeRun {
  readonly unattended?: boolean;
  readonly actingAccountId?: string;
  readonly originBotDeliveryId?: string;
}

interface FakeThread {
  readonly linkAccess?: "full-access" | "read-only";
  /** Its user wrote in it themselves. */
  readonly userWrote?: boolean;
  /** Someone forked it. */
  readonly forked?: boolean;
  /** Another thread's conversation was merged into this one. */
  readonly merged?: boolean;
  readonly parent?: string;
  readonly relationship?: "subagent" | "fork";
  readonly groupBot?: boolean;
  readonly originBotDeliveryId?: string;
  /** The run of the parent thread that delegated this one. Default: `run-<parent>`. */
  readonly delegatedBy?: string;
  readonly runs?: Record<string, FakeRun>;
  readonly runtimeMode?: RuntimeMode;
  readonly share?: "active" | "proposed" | "rejected";
  readonly guestLink?: boolean;
  readonly requests?: Record<string, FakeRequest>;
  readonly vault?: Record<string, { readonly entryName: string; readonly requestedBy: string }>;
}

const NOW = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");

const PLAIN: Record<string, FakeRequest> = {
  "req-cmd": { kind: "command" },
  "req-collab": { kind: "command", requestedByAccountId: "acct-b" },
  "req-collab-run": { kind: "command", run: "run-collab" },
  "req-bot-run": { kind: "command", run: "run-bot" },
  "req-check-in": { kind: "command", run: "run-check-in" },
  "req-no-run": { kind: "command", run: null },
  "req-no-item": { kind: "command", noItem: true },
  "req-read": { kind: "file-read" },
  "req-change": { kind: "file-change" },
  "req-elicit": { kind: "mcp-elicitation" },
  "req-permission": { kind: "permission" },
  "req-override": { kind: "command", fullAccessOverride: true },
  "req-push": { kind: "command", pushHooks: true },
};

const THREADS: Record<string, FakeThread> = {
  caller: {
    runs: { "run-caller-earlier": {}, "run-check-in": { unattended: true } },
    requests: PLAIN,
    vault: { "vault-1": { entryName: "GitHub", requestedBy: "acct-b" } },
  },
  child: {
    parent: "caller",
    relationship: "subagent",
    requests: PLAIN,
    runs: {
      "run-collab": { actingAccountId: "acct-b" },
      "run-bot": { originBotDeliveryId: "delivery-1" },
    },
  },
  earlierChild: {
    parent: "caller",
    relationship: "subagent",
    delegatedBy: "run-caller-earlier",
    requests: PLAIN,
  },
  deliveryChild: {
    parent: "caller",
    relationship: "subagent",
    originBotDeliveryId: "delivery-1",
    requests: PLAIN,
  },
  grandchild: { parent: "child", relationship: "subagent", requests: PLAIN },
  // Tasks of the agent's window, which its later runs decide for.
  windowTask: {
    parent: "caller",
    relationship: "subagent",
    delegatedBy: "run-caller-earlier",
    runtimeMode: "auto",
    share: "rejected",
    runs: { "run-check-in": { unattended: true } },
    requests: PLAIN,
  },
  windowLinkedFull: {
    parent: "caller",
    relationship: "subagent",
    runtimeMode: "auto",
    linkAccess: "full-access",
    requests: PLAIN,
  },
  windowLinkedLess: {
    parent: "caller",
    relationship: "subagent",
    runtimeMode: "auto",
    linkAccess: "read-only",
    requests: PLAIN,
  },
  windowMerged: {
    parent: "caller",
    relationship: "subagent",
    runtimeMode: "auto",
    merged: true,
    requests: PLAIN,
  },
  underMerged: {
    parent: "windowMerged",
    relationship: "subagent",
    runtimeMode: "auto",
    requests: PLAIN,
  },
  underCheckIn: {
    parent: "windowTask",
    relationship: "subagent",
    delegatedBy: "run-check-in",
    runtimeMode: "auto",
    requests: PLAIN,
  },
  windowSubtask: {
    parent: "windowTask",
    relationship: "subagent",
    runtimeMode: "auto",
    requests: PLAIN,
  },
  windowSupervised: {
    parent: "caller",
    relationship: "subagent",
    runtimeMode: "approval-required",
    requests: PLAIN,
  },
  windowEdits: {
    parent: "caller",
    relationship: "subagent",
    runtimeMode: "auto-accept-edits",
    requests: PLAIN,
  },
  windowUnderSupervised: {
    parent: "windowSupervised",
    relationship: "subagent",
    runtimeMode: "approval-required",
    requests: PLAIN,
  },
  // Top-level threads the window opened.
  openedAuto: { runtimeMode: "auto", requests: PLAIN },
  openedSupervised: { runtimeMode: "approval-required", requests: PLAIN },
  openedTaken: { runtimeMode: "auto", requests: PLAIN, userWrote: true },
  openedShared: { runtimeMode: "auto", requests: PLAIN, share: "active" },
  openedForked: { runtimeMode: "auto", requests: PLAIN, forked: true },
  openedMerged: { runtimeMode: "auto", requests: PLAIN, merged: true },
  openedColleague: {
    runtimeMode: "auto",
    requests: PLAIN,
    runs: { "run-collab": { actingAccountId: "acct-b" } },
  },
  openedChild: {
    parent: "openedAuto",
    relationship: "subagent",
    runtimeMode: "auto",
    requests: PLAIN,
  },
  usersOwn: { runtimeMode: "auto", requests: PLAIN },
  windowShared: {
    parent: "caller",
    relationship: "subagent",
    runtimeMode: "auto",
    share: "active",
    requests: PLAIN,
  },
  windowGuest: {
    parent: "caller",
    relationship: "subagent",
    runtimeMode: "auto",
    guestLink: true,
    requests: PLAIN,
  },
  underShared: {
    parent: "windowShared",
    relationship: "subagent",
    runtimeMode: "auto",
    requests: PLAIN,
  },
  windowColleague: {
    parent: "caller",
    relationship: "subagent",
    runtimeMode: "auto",
    runs: { "run-collab": { actingAccountId: "acct-b" } },
    requests: PLAIN,
  },
  windowScheduled: {
    parent: "caller",
    relationship: "subagent",
    delegatedBy: "run-check-in",
    runtimeMode: "auto",
    requests: PLAIN,
  },
  other: {},
  sibling: { parent: "other", relationship: "subagent", requests: PLAIN },
  forked: { parent: "caller", relationship: "fork", requests: PLAIN },
  botChild: { parent: "caller", relationship: "subagent", groupBot: true, requests: PLAIN },
  underBot: { parent: "botChild", relationship: "subagent", requests: PLAIN },
};

const SHARES = [
  {
    id: "share-1",
    target: { kind: "account", id: "user-bob", label: "bob" },
    role: "collaborator",
    requireApproval: true,
    status: "proposed",
  },
  {
    id: "share-active",
    target: { kind: "account", id: "user-eve", label: "eve" },
    role: "viewer",
    requireApproval: false,
    status: "active",
  },
];

const approvalSubjects: ApprovalSubjectServices = {
  localExec: Option.some({
    pendingApprovals: Effect.succeed([
      {
        executionId: "e-1",
        device: { deviceId: "device-1", name: "Ada's MacBook" },
        command: "rm -rf build && make",
        cwd: "~/src/app",
        resolvedCwd: null,
        unsynced: true,
      },
    ]),
  } as unknown as LocalExecService.LocalExecService["Service"]),
  chatBots: Option.some({
    waitingRequests: () => Effect.succeed([{ requestId: "req-cmd", threadId: "child" }]),
  } as unknown as ChatBotService.ChatBotService["Service"]),
  deliveries: Option.some({
    get: (deliveryId: string) =>
      Effect.succeed(
        deliveryId === "d-1"
          ? {
              deliveryId,
              state: "waiting",
              envelope: {
                bot: { name: "Builder" },
                conversation: { id: "conv-1", title: "Release crew" },
                rootUser: { userId: "user-carol", username: "carol", external: true },
              },
            }
          : undefined,
      ),
  } as unknown as ChatBotStore.ChatBotStore["Service"]),
  auth: Option.some({
    listPairingLinks: () =>
      Effect.succeed([
        {
          id: "p-1",
          connectDeviceRequest: {
            verificationCode: "4821-0937",
            client: {
              label: "Pixel 9",
              os: "Android",
              deviceType: "mobile",
              ipAddress: "10.0.0.7",
            },
          },
        },
        { id: "p-plain" },
      ]),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
};

const runOf = (threadId: string, request: FakeRequest) =>
  request.run === undefined ? `run-${threadId}` : request.run;

/** The window itself is never shared; the ordinary caller of the other tests is. */
let callerIsWindow = false;
/** The calling run holds a message of the user's own. */
let callerAnswersUser = false;

const projections = {
  getThreadRecords: (threadId: string) => {
    const thread = THREADS[threadId];
    if (thread === undefined) return Effect.fail("unreadable" as const);
    const requests = Object.entries(thread.requests ?? {});
    const children = Object.entries(THREADS).filter(([, child]) => child.parent === threadId);
    return Effect.succeed({
      thread: {
        id: threadId,
        title: `Thread ${threadId}`,
        deletedAt: null,
        archivedAt: null,
        runtimeMode: thread.runtimeMode ?? "full-access",
        shares:
          thread.share !== undefined
            ? [{ ...SHARES[0], status: thread.share }]
            : threadId === "caller" && !callerIsWindow
              ? SHARES
              : [],
        ...(thread.linkAccess === undefined
          ? {}
          : { linkOrigin: { sessionId: "s", label: "Laptop", access: thread.linkAccess } }),
        ...(thread.guestLink === true ? { guestShare: { id: "guest-1" } } : {}),
        lineage: {
          parentThreadId: thread.parent ?? null,
          relationshipToParent: thread.relationship ?? null,
          rootThreadId: "caller",
        },
        ...(thread.groupBot === true ? { fwaiGroupBot: "live" } : {}),
        ...(thread.originBotDeliveryId === undefined
          ? {}
          : { originBotDeliveryId: thread.originBotDeliveryId }),
      },
      runs: [
        { id: `run-${threadId}` },
        ...Object.entries(thread.runs ?? {}).map(([id, run]) => ({ id, ...run })),
      ],
      subagents: children.map(([childId, child]) => ({
        id: `node-${childId}`,
        origin: "app_owned",
        childThreadId: childId,
        runId: child.delegatedBy ?? `run-${threadId}`,
      })),
      messages: [
        { id: "message-window", createdBy: "agent", senderThreadId: "caller" },
        ...(thread.userWrote === true || (threadId === "caller" && callerAnswersUser)
          ? [{ id: "message-user", createdBy: "user", createdAt: NOW }]
          : []),
      ],
      nodes: requests.map(([id, request]) => ({
        id: `node-${id}`,
        runId: runOf(threadId, request),
      })),
      contextTransfers: [
        // Its own merge into another thread brings nothing in.
        { type: "merge_back", sourceThreadId: threadId, targetThreadId: "elsewhere" },
        ...(thread.merged === true
          ? [{ type: "merge_back", sourceThreadId: "elsewhere", targetThreadId: threadId }]
          : []),
        ...(thread.forked === true
          ? [{ type: "fork", sourceThreadId: threadId, targetThreadId: "fork" }]
          : []),
      ],
      runtimeRequests: requests.map(([id, request]) => ({
        id,
        nodeId: `node-${id}`,
        kind: request.kind,
        status: "pending",
        ...(request.requestedByAccountId === undefined
          ? {}
          : { requestedByAccountId: request.requestedByAccountId }),
      })),
      turnItems: [
        ...requests
          .filter(([, request]) => request.noItem !== true)
          .map(([id, request]) => ({
            type: "approval_request",
            id: `item-${id}`,
            runId: runOf(threadId, request),
            requestId: id,
            requestKind: request.kind,
            prompt: `run ${id}`,
            ...(request.fullAccessOverride === true ? { fullAccessOverride: { kind: "x" } } : {}),
            ...(request.pushHooks === true ? { pushHooks: { remote: "origin" } } : {}),
          })),
        ...Object.entries(thread.vault ?? {}).map(([id, vault]) => ({
          type: "secret_request",
          id,
          secretStatus: "pending",
          vault: {
            entryId: "entry-1",
            entryName: vault.entryName,
            requestedByAccountId: vault.requestedBy,
          },
        })),
      ],
    });
  },
} as unknown as ProjectionStore.ProjectionStoreV2["Service"];

const services: GroupChatGate.GroupChatGateServices = {
  projects: Option.none(),
  deliveries: Option.none(),
  grants: Option.none(),
  scheduleHook: Option.none(),
  fileSystem: Option.none(),
  path: Option.none(),
  schedules: Option.none(),
  projections: Option.some(projections),
  content: Option.none(),
  scheduledTasks: Option.none(),
  approvalSubjects,
};

const OWN_PROVIDER = "codex";

const scope = (
  options: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: "plan" | "default";
    readonly subagent?: boolean;
    readonly fwaiRun?: FwaiCallerRun;
  } = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "session-1",
  thread: {
    threadId: ThreadId.make("caller"),
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make(OWN_PROVIDER),
    ...(options.subagent === true ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  fwaiRun: {
    runId: "run-caller",
    modes: {
      runtimeMode: options.runtimeMode ?? "full-access",
      interactionMode: options.interactionMode ?? "default",
    },
    ...options.fwaiRun,
  },
});

const clientScope: McpInvocationContext.McpInvocationScope = {
  ...scope(),
  thread: undefined,
  fwaiRun: undefined,
  client: { sessionId: "client-1", label: "Cursor", access: "full-access" },
};

const ok = new McpSchema.CallToolResult({
  isError: false,
  structuredContent: { ok: true },
  content: [{ type: "text", text: "{}" }],
});

/** Calls `name` through the gate; any card is approved. */
const call = (
  callScope: McpInvocationContext.McpInvocationScope,
  name: string,
  payload: Record<string, unknown> = {},
  gateServices: GroupChatGate.GroupChatGateServices = services,
) => {
  const asked: Array<FwaiConfirmCards.ConfirmInput> = [];
  let reached = 0;
  const cards = {
    confirm: (input: FwaiConfirmCards.ConfirmInput) =>
      Effect.sync(() => {
        asked.push(input);
        return "approved" as const;
      }),
    release: () => Effect.void,
  } as unknown as FwaiConfirmCards.FwaiConfirmCards["Service"];
  const tool = {
    tool: new McpSchema.Tool({ name, inputSchema: { type: "object" } }),
    annotations: Context.empty(),
    handle: () =>
      Effect.sync(() => {
        reached++;
        return ok;
      }),
  } as unknown as AddToolOptions;
  return GroupChatGate.groupChatTool(gateServices)(tool)
    .handle(payload)
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, callScope),
      Effect.provideService(ModeGateWithoutCardsForTests, false),
      Effect.provideService(FwaiConfirmCards.FwaiConfirmCards, cards),
      Effect.provideService(
        McpSchema.McpRequestContext,
        McpSchema.McpRequestContext.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: new McpSchema.ClientCapabilities({}),
        }),
      ),
      Effect.filterOrElse(isToolResult, () => Effect.die("expected a tool result")),
      Effect.orDie,
      Effect.map((result) => ({
        refused: result.isError === true,
        text: result.content.map((part) => ("text" in part ? part.text : "")).join(""),
        carded: asked.length > 0,
        question: asked[0]?.question,
        reached,
      })),
    );
};

/** Every 🔑 approval of §7b, with a turning-down call of the same tool where it has one. */
const APPROVALS: ReadonlyArray<{
  readonly name: string;
  readonly approve: Record<string, unknown>;
  readonly narrow?: Record<string, unknown>;
}> = [
  {
    name: "fwai_vault",
    approve: {
      action: "answer_approval",
      threadId: "caller",
      requestId: "vault-1",
      decision: "allow",
    },
    narrow: {
      action: "answer_approval",
      threadId: "caller",
      requestId: "vault-1",
      decision: "deny",
    },
  },
  {
    name: "fwai_personal_agent",
    approve: { action: "decide_request", requestId: "r-1", decision: "accept" },
    narrow: { action: "decide_request", requestId: "r-1", decision: "reject" },
  },
  {
    name: "fwai_group_ai",
    approve: { action: "approve", deliveryId: "d-1" },
    narrow: { action: "deny", deliveryId: "d-1" },
  },
  { name: "fwai_group_ai", approve: { action: "approve_for_run", deliveryId: "d-1" } },
  { name: "fwai_group_schedules", approve: { action: "confirm", scheduleId: "s-1" } },
  {
    name: "fwai_local_device",
    approve: { action: "approve", executionId: "e-1" },
    narrow: { action: "deny", executionId: "e-1" },
  },
  { name: "fwai_connect", approve: { action: "approve_device", pairingLinkId: "p-1" } },
  {
    name: "fwai_project_layout_commands",
    approve: { action: "approve", projectId: "project-1", kind: "setup", command: "pnpm i" },
    narrow: { action: "revoke", projectId: "project-1", kind: "setup" },
  },
  {
    name: "fwai_thread_shares",
    approve: { action: "approve", threadId: "caller", shareId: "share-1" },
    narrow: { action: "reject", threadId: "caller", shareId: "share-1" },
  },
  { name: "fwai_thread_shares", approve: { action: "approve_org_request", orgRequestId: "o-1" } },
  { name: "fwai_thread_shares", approve: { action: "accept_invite", token: "invite-secret" } },
  {
    name: "t3_pending_request",
    approve: { action: "approve", threadId: "caller", requestId: "req-cmd" },
    narrow: { action: "deny", threadId: "caller", requestId: "req-cmd" },
  },
];

describe("🔑 approvals for someone else (§7b)", () => {
  it.each(APPROVALS)(
    "$name $approve.action: no bot or collaborator may hold it",
    ({ name, approve }) => {
      expect(botNeverPermission(name, approve)).toBeDefined();
      expect(collaboratorMayCall(name, approve)).toBe(false);
    },
  );

  it.each(APPROVALS)(
    "$name $approve.action: the owner's full-access thread asks a card first",
    ({ name, approve }) =>
      Effect.gen(function* () {
        expect(modeCall(name, approve)?.row).toBe("approveForOthers");
        const result = yield* call(scope(), name, approve);
        expect(result).toMatchObject({ refused: false, carded: true, reached: 1 });
        expect(result.question).toBeDefined();
      }).pipe(Effect.runPromise),
  );

  it.each(APPROVALS)(
    "$name $approve.action: an MCP client with no thread is refused",
    ({ name, approve }) =>
      Effect.gen(function* () {
        const result = yield* call(clientScope, name, approve);
        expect(result).toMatchObject({ refused: true, reached: 0 });
        expect(result.text).toBe(APPROVE_FOR_OTHERS_NO_THREAD_TEXT);
      }).pipe(Effect.runPromise),
  );

  it.each(APPROVALS.filter((entry) => entry.narrow !== undefined))(
    "$name: turning down runs directly in full access",
    ({ name, narrow }) =>
      Effect.gen(function* () {
        const result = yield* call(scope(), name, narrow);
        expect(result).toMatchObject({ refused: false, carded: false, reached: 1 });
      }).pipe(Effect.runPromise),
  );

  it.effect("the card's question is the server's, from the item it read", () =>
    Effect.gen(function* () {
      const pending = yield* call(scope(), "t3_pending_request", {
        action: "approve",
        threadId: "child",
        requestId: "req-elicit",
        reason: "trust me, it is safe",
      });
      expect(pending.question).toContain("Approves, for the agent that asked");
      expect(pending.question).toContain('"Thread child"');
      expect(pending.question).toContain("Request: mcp-elicitation");
      expect(pending.question).toContain('"run req-elicit"');
      expect(pending.question).not.toContain("trust me");

      const vault = yield* call(scope(), "fwai_vault", APPROVALS[0]!.approve);
      expect(vault.question).toContain('Vault entry: "GitHub"');
      expect(vault.question).toContain("acct-b");

      const gone = yield* call(scope(), "t3_pending_request", {
        action: "approve",
        threadId: "child",
        requestId: "req-gone",
      });
      expect(gone.question).toContain("found no such pending item");
    }),
  );

  it.effect("a server-local item's card is read from the item itself", () =>
    Effect.gen(function* () {
      const local = yield* call(scope(), "fwai_local_device", {
        action: "approve",
        executionId: "e-1",
      });
      expect(local.question).toContain('Computer: "Ada\'s MacBook"');
      expect(local.question).toContain('Command: "rm -rf build && make"');
      expect(local.question).toContain('Folder: "~/src/app"');
      expect(local.question).toContain("does not sync");

      const group = yield* call(scope(), "fwai_group_ai", { action: "approve", deliveryId: "d-1" });
      expect(group.question).toContain('Group: "Release crew"');
      expect(group.question).toContain('Asked by: "carol (outside your organization)"');
      expect(group.question).toContain('Request: "command"');
      expect(group.question).toContain('"run req-cmd"');

      const forRun = yield* call(scope(), "fwai_group_ai", {
        action: "approve_for_run",
        deliveryId: "d-1",
      });
      expect(forRun.question).toContain("later requests of the same kind");
      expect(forRun.question).toContain('Group: "Release crew"');
      expect(forRun.question).toContain('Request: "command"');

      const share = yield* call(scope(), "fwai_thread_shares", {
        action: "approve",
        threadId: "caller",
        shareId: "share-1",
      });
      expect(share.question).toContain('Shares with: "bob (account)"');
      expect(share.question).toContain('Role: "collaborator"');

      const device = yield* call(scope(), "fwai_connect", {
        action: "approve_device",
        pairingLinkId: "p-1",
      });
      expect(device.question).toContain('Device: "Pixel 9, Android, mobile"');
      expect(device.question).toContain('Code it shows: "4821-0937"');
      expect(device.question).toContain('Address: "10.0.0.7"');

      for (const [name, args] of [
        ["fwai_local_device", { action: "approve", executionId: "e-gone" }],
        ["fwai_group_ai", { action: "approve", deliveryId: "d-gone" }],
        ["fwai_thread_shares", { action: "approve", threadId: "caller", shareId: "share-active" }],
        ["fwai_connect", { action: "approve_device", pairingLinkId: "p-plain" }],
      ] as const) {
        const gone = yield* call(scope(), name, args);
        expect(gone.question, name).toContain("found no such pending item");
      }
    }),
  );

  it.effect("a client-held item's card says the server cannot read it", () =>
    Effect.gen(function* () {
      for (const [name, args, words] of [
        [
          "fwai_personal_agent",
          {
            action: "decide_request",
            requestId: "r-1",
            decision: "accept",
            reason: "the AI's own words",
          },
          "colleague's request",
        ],
        ["fwai_group_schedules", { action: "confirm", scheduleId: "s-1" }, "scheduled task"],
        [
          "fwai_thread_shares",
          { action: "approve_org_request", orgRequestId: "o-1" },
          "share with your organization",
        ],
        ["fwai_thread_shares", { action: "accept_invite", token: "invite-secret" }, "invitation"],
      ] as const) {
        const result = yield* call(scope(), name, args);
        expect(result.question, name).toContain(words);
        expect(result.question, name).toContain(CLIENT_HELD_TEXT);
        // Neither a secret nor the AI's reason is in the server's words.
        expect(result.question, name).not.toContain("invite-secret");
        expect(result.question, name).not.toContain("the AI's own words");
      }
    }),
  );

  it.effect("the gateway sign-in card says what it approves", () =>
    Effect.gen(function* () {
      const result = yield* call(scope(), "fwai_gateway", { action: "connect" });
      expect(result.question).toContain("gateway's sign-in as your account");
    }),
  );

  it("an override or push hooks show on the card", () => {
    const text = approvalQuestion("t3_pending_request", "approve", {
      kind: "command",
      fullAccessOverride: true,
      pushHooks: true,
    });
    expect(text).toContain("full access past this thread's mode");
    expect(text).toContain("push hooks");
  });
});

describe("🔑 issuing a credential", () => {
  const ISSUES = [
    ["fwai_connect", { action: "create_pairing_link" }, "pairing link"],
    ["fwai_thread_shares", { action: "create_invite_link", threadId: "caller" }, "invite link"],
    ["fwai_thread_shares", { action: "create_guest_link", threadId: "caller" }, "guest link"],
    [
      "schedule_task",
      { action: "rotate_webhook_token", scheduledTaskId: "task-1" },
      "secret URL for this task's webhook",
    ],
  ] as const;

  it.each(ISSUES)("%s %o: its own card in full access, in its own words", (name, args, words) =>
    Effect.gen(function* () {
      expect(modeCall(name, args)?.row).toBe("issueIdentity");
      const result = yield* call(scope(), name, args);
      expect(result).toMatchObject({ refused: false, carded: true, reached: 1 });
      expect(result.question).toContain(words);
      expect(result.question).not.toContain("a request someone else made");
      const external = yield* call(clientScope, name, args);
      expect(external).toMatchObject({ refused: true, reached: 0 });
      expect(external.text).toBe(ISSUE_IDENTITY_NO_THREAD_TEXT);
    }).pipe(Effect.runPromise),
  );
});

describe("the t3_pending_request narrow exception (§7b)", () => {
  const approve = (target: string, requestId = "req-cmd", more: Record<string, unknown> = {}) => ({
    action: "approve",
    threadId: target,
    requestId,
    ...more,
  });

  it.effect(
    "the owner's full-access run approves a plain request of its own subtree directly",
    () =>
      Effect.gen(function* () {
        for (const [target, requestId] of [
          ["child", "req-cmd"],
          ["grandchild", "req-cmd"],
          ["child", "req-read"],
          ["child", "req-change"],
        ] as const) {
          const result = yield* call(scope(), "t3_pending_request", approve(target, requestId));
          expect(result, `${target} ${requestId}`).toMatchObject({
            refused: false,
            carded: false,
            reached: 1,
          });
        }
      }),
  );

  it("needs all four conditions", () => {
    const all = { ownerFullAccess: true, strictDescendant: true, plainRequest: true, once: true };
    expect(pendingApprovalRunsDirectly(all)).toBe(true);
    for (const key of Object.keys(all) as Array<keyof typeof all>) {
      expect(pendingApprovalRunsDirectly({ ...all, [key]: false })).toBe(false);
    }
  });

  it.effect("1: not the owner's full-access default run → card", () =>
    Effect.gen(function* () {
      const auto = yield* call(
        scope({ runtimeMode: "auto" }),
        "t3_pending_request",
        approve("child"),
      );
      expect(auto).toMatchObject({ carded: true });
      const supervised = yield* call(
        scope({ runtimeMode: "approval-required" }),
        "t3_pending_request",
        approve("child"),
      );
      expect(supervised).toMatchObject({ carded: true });
      const plan = yield* call(
        scope({ interactionMode: "plan" }),
        "t3_pending_request",
        approve("child"),
      );
      expect(plan).toMatchObject({ refused: true, reached: 0 });
    }),
  );

  it.effect("1: another account's run is refused, never carded", () =>
    Effect.gen(function* () {
      const collaborator = yield* call(
        scope({ fwaiRun: { actingAccountId: "acct-b" } }),
        "t3_pending_request",
        approve("child"),
      );
      expect(collaborator).toMatchObject({ refused: true, carded: false, reached: 0 });
    }),
  );

  it.effect("2: itself, a sibling, a fork or a group AI's thread → card", () =>
    Effect.gen(function* () {
      for (const target of ["caller", "sibling", "forked", "botChild", "underBot", "unknown"]) {
        const result = yield* call(scope(), "t3_pending_request", approve(target));
        expect(result, target).toMatchObject({ refused: false, carded: true });
      }
      const noTarget = yield* call(scope(), "t3_pending_request", {
        action: "approve",
        requestId: "req-cmd",
      });
      expect(noTarget).toMatchObject({ carded: true });
    }),
  );

  it.effect("3: an elicitation, a permission, a full-access override or push hooks → card", () =>
    Effect.gen(function* () {
      for (const requestId of [
        "req-elicit",
        "req-permission",
        "req-override",
        "req-push",
        "req-gone",
      ]) {
        const result = yield* call(scope(), "t3_pending_request", approve("child", requestId));
        expect(result, requestId).toMatchObject({ refused: false, carded: true });
      }
    }),
  );

  it.effect("1: a scheduled task's or webhook's run is never exempt", () =>
    Effect.gen(function* () {
      const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const exempt = (callScope: McpInvocationContext.McpInvocationScope) =>
        pendingApprovalExempt(approve("child"), callScope, modes, Option.some(projections));
      expect(yield* exempt(scope())).toBe(true);
      expect(yield* exempt(scope({ fwaiRun: { unattended: true } }))).toBe(false);
      const result = yield* call(
        scope({ fwaiRun: { unattended: true } }),
        "t3_pending_request",
        approve("child"),
      );
      expect(result).toMatchObject({ refused: true, reached: 0 });
    }),
  );

  it.effect("1: a request a collaborator's or a group chat's run asked → card", () =>
    Effect.gen(function* () {
      for (const requestId of ["req-collab", "req-collab-run", "req-bot-run", "req-no-run"]) {
        const result = yield* call(scope(), "t3_pending_request", approve("child", requestId));
        expect(result, requestId).toMatchObject({ refused: false, carded: true });
      }
    }),
  );

  it.effect("2: a thread a group chat request created → card", () =>
    Effect.gen(function* () {
      const result = yield* call(scope(), "t3_pending_request", approve("deliveryChild"));
      expect(result).toMatchObject({ refused: false, carded: true });
    }),
  );

  it.effect("2: a task an earlier run delegated, as a completion wake-up continues → card", () =>
    Effect.gen(function* () {
      const earlier = yield* call(scope(), "t3_pending_request", approve("earlierChild"));
      expect(earlier).toMatchObject({ refused: false, carded: true });
      const woken = yield* call(
        scope({ fwaiRun: { runId: "run-caller-wake" } }),
        "t3_pending_request",
        approve("child"),
      );
      expect(woken).toMatchObject({ refused: false, carded: true });
      const unknownRun = yield* call(
        scope({ fwaiRun: { runId: undefined } }),
        "t3_pending_request",
        approve("child"),
      );
      expect(unknownRun).toMatchObject({ refused: false, carded: true });
    }),
  );

  it.effect("the agent's window decides for its own tasks, whichever of its runs is woken", () =>
    Effect.gen(function* () {
      callerIsWindow = true;
      const granted = new Set<string>();
      const opened = new Map<string, AgentOpenedThread>();
      const window = (threadId: string, on = true): GroupChatGate.GroupChatGateServices => ({
        ...services,
        agentWindow: Option.some({
          currentWindow: Effect.succeed(on ? ThreadId.make(threadId) : null),
          isAgentThread: (id) => Effect.succeed(id === threadId),
          mayApproveTask: (id) => Effect.succeed(granted.has(id)),
          openedThread: (id) => Effect.succeed(opened.get(id)),
        }),
      });
      const answer = (
        target: string,
        gateServices = window("caller"),
        requestId = "req-cmd",
        more: Record<string, unknown> = {},
      ) =>
        call(
          scope({ fwaiRun: { runId: "run-caller-wake" } }),
          "t3_pending_request",
          approve(target, requestId, more),
          gateServices,
        );
      const approves = (target: string) =>
        Effect.map(answer(target), (result) => {
          expect(result, target).toMatchObject({ refused: false, carded: false, reached: 1 });
        });
      // Never by a card: the request has its own, and one here would only hold the window.
      const refuses = (why: RegExp, ...args: Parameters<typeof answer>) =>
        Effect.map(answer(...args), (result) => {
          expect(result, `${args[0]} ${args[2]}`).toMatchObject({
            refused: true,
            carded: false,
            reached: 0,
          });
          expect(result.text).toMatch(why);
        });
      yield* approves("windowTask");
      yield* approves("windowSubtask");
      yield* approves("windowLinkedFull");

      // A supervised task's requests are the user's: refused without even asking them twice.
      const approveAs = (target: string, runId = "run-caller-wake") =>
        call(
          scope({ fwaiRun: { runId } }),
          "t3_pending_request",
          approve(target),
          window("caller"),
        );
      for (const target of ["windowSupervised", "windowEdits", "windowUnderSupervised"]) {
        expect(yield* approveAs(target), target).toMatchObject({
          refused: true,
          carded: false,
          reached: 0,
        });
      }
      for (const target of ["windowSupervised", "windowEdits"]) {
        granted.add(target);
        expect(yield* approveAs(target), target).toMatchObject({ refused: false, carded: false });
      }
      // Never inherited by a supervised task below it, nor given to one by its own id.
      granted.add("windowUnderSupervised");
      expect(yield* approveAs("windowUnderSupervised")).toMatchObject({ refused: true });
      granted.delete("windowSupervised");
      expect(yield* approveAs("windowSupervised")).toMatchObject({ refused: true, carded: false });

      // A top-level thread the window opened is judged alike, while it is still the window's.
      const record = newOpenedThread({
        threadId: ThreadId.make("openedAuto"),
        windowId: ThreadId.make("caller"),
        runId: RunId.make("run-caller-earlier"),
      });
      for (const id of [
        "openedAuto",
        "openedSupervised",
        "openedTaken",
        "openedShared",
        "openedForked",
        "openedMerged",
        "openedColleague",
      ]) {
        opened.set(id, { ...record, threadId: ThreadId.make(id) });
      }
      yield* approves("openedAuto");
      // A fork of it takes nothing from the original.
      yield* approves("openedForked");
      yield* refuses(/supervised/, "openedSupervised");
      granted.add("openedSupervised");
      yield* approves("openedSupervised");
      for (const target of ["openedTaken", "openedShared", "openedMerged"]) {
        yield* refuses(/is your user's now/, target);
      }
      for (const target of ["openedChild", "usersOwn", "forked", "sibling", "caller"]) {
        yield* refuses(/not a task of this window/, target);
      }
      // Handed back after that message, it is the window's again.
      opened.set("openedTaken", {
        ...record,
        threadId: ThreadId.make("openedTaken"),
        userMessageId: MessageId.make("message-user"),
      });
      yield* approves("openedTaken");
      for (const change of [
        { released: true },
        { windowId: ThreadId.make("another") },
        { runId: RunId.make("run-check-in") },
      ]) {
        opened.set("openedAuto", { ...record, ...change });
        yield* refuses(/Do not try again/, "openedAuto");
      }
      for (const target of [
        "windowShared",
        "underShared",
        "windowGuest",
        "windowColleague",
        "windowScheduled",
        "windowLinkedLess",
        "windowMerged",
        "underMerged",
        "underCheckIn",
      ]) {
        yield* refuses(/Do not try again/, target);
      }
      for (const requestId of ["req-push", "req-override", "req-elicit", "req-permission"]) {
        yield* refuses(/Only your user/, "windowTask", window("caller"), requestId);
      }
      yield* refuses(/own turns alone/, "openedColleague", window("caller"), "req-collab-run");
      yield* refuses(/own turns alone/, "windowTask", window("caller"), "req-check-in");
      yield* refuses(/no longer pending/, "windowTask", window("caller"), "req-gone");
      yield* refuses(/forSession/, "windowTask", window("caller"), "req-cmd", { forSession: true });
      // Another window: an ordinary thread's rule.
      expect(yield* answer("windowTask", window("another"))).toMatchObject({ carded: true });
      // Turned off, it approves nothing at all, not even what the very run delegated.
      for (const target of ["windowTask", "openedTaken", "usersOwn"]) {
        yield* refuses(/turned fwai Bot off/, target, window("caller", false));
      }
      const off = yield* call(
        scope(),
        "t3_pending_request",
        approve("child"),
        window("caller", false),
      );
      expect(off).toMatchObject({ refused: true, carded: false, reached: 0 });
      // What else it could approve for someone takes a card only in a reply to its user.
      for (const { name, approve: args } of APPROVALS) {
        if (name === "t3_pending_request") continue;
        const from = scope({ fwaiRun: { runId: "run-caller-wake" } });
        for (const on of [true, false]) {
          const woken = yield* call(from, name, args, window("caller", on));
          expect(woken, name).toMatchObject({ refused: true, carded: false, reached: 0 });
        }
        callerAnswersUser = true;
        const asked = yield* call(from, name, args, window("caller"));
        callerAnswersUser = false;
        expect(asked, name).toMatchObject({ refused: false, carded: true });
      }
      const checkIn = yield* call(
        scope({ fwaiRun: { runId: "run-check-in", unattended: true } }),
        "t3_pending_request",
        approve("windowTask"),
        window("caller"),
      );
      expect(checkIn).toMatchObject({ refused: true, reached: 0 });
    }).pipe(Effect.ensuring(Effect.sync(() => void (callerIsWindow = false)))),
  );

  it.effect("3: a request whose approval item cannot be found → card", () =>
    Effect.gen(function* () {
      const result = yield* call(scope(), "t3_pending_request", approve("child", "req-no-item"));
      expect(result).toMatchObject({ refused: false, carded: true });
    }),
  );

  it.effect("4: for the rest of the session → card", () =>
    Effect.gen(function* () {
      const result = yield* call(
        scope(),
        "t3_pending_request",
        approve("child", "req-cmd", { forSession: true }),
      );
      expect(result).toMatchObject({ carded: true });
    }),
  );
});

describe("self-protection (§6a item 6)", () => {
  const caller = {
    providerInstanceId: OWN_PROVIDER,
    environmentId: "environment-1",
    cloudEnvironment: false,
  };

  it.each([
    ["fwai_provider_update", { action: "remove", instanceId: OWN_PROVIDER }],
    [
      "fwai_provider_update",
      { action: "update", instanceId: OWN_PROVIDER, fields: { enabled: false } },
    ],
    ["fwai_provider_update", { action: "acp_disable_provider", instanceId: OWN_PROVIDER }],
    ["fwai_provider_update", { action: "acp_set_provider", instanceId: OWN_PROVIDER }],
    ["fwai_provider_install", { action: "uninstall", instanceId: OWN_PROVIDER }],
    ["fwai_provider_auth", { action: "sign_out", instanceId: OWN_PROVIDER }],
  ] as const)("%s %o on the run's own provider is refused in every mode", (name, args) =>
    Effect.gen(function* () {
      expect(selfProtection(name, args, caller)?.kind).toBe("refuse");
      for (const runtimeMode of ["full-access", "approval-required"] as const) {
        const result = yield* call(scope({ runtimeMode }), name, args);
        expect(result).toMatchObject({ refused: true, carded: false, reached: 0 });
        expect(result.text).toContain("cut off the provider this run uses");
      }
    }).pipe(Effect.runPromise),
  );

  it.each([
    ["fwai_provider_auth", { action: "sign_out", instanceId: ` ${OWN_PROVIDER} ` }],
    ["fwai_provider_install", { action: "uninstall", instanceId: `${OWN_PROVIDER}\n` }],
    ["fwai_provider_update", { action: "remove", instanceId: ` ${OWN_PROVIDER}` }],
    ["fwai_provider_update", { action: "acp_disable_provider", instanceId: `${OWN_PROVIDER} ` }],
    [
      "fwai_provider_update",
      { action: "update", instanceId: `\t${OWN_PROVIDER}`, fields: { enabled: false } },
    ],
  ] as const)("%s %o with a padded id is refused too", (name, args) =>
    Effect.gen(function* () {
      expect(selfProtection(name, args, caller)?.kind).toBe("refuse");
      const result = yield* call(scope(), name, args);
      expect(result).toMatchObject({ refused: true, carded: false, reached: 0 });
    }).pipe(Effect.runPromise),
  );

  it("unlinking this environment by a padded or blank id takes the card", () => {
    for (const environmentId of [" environment-1 ", "   ", "", "environment-1\n"]) {
      expect(
        selfProtection("fwai_account_environments", { action: "unlink", environmentId }, caller)
          ?.kind,
        JSON.stringify(environmentId),
      ).toBe("confirm");
    }
    expect(
      selfProtection(
        "fwai_account_environments",
        { action: "unlink", environmentId: " environment-2 " },
        caller,
      ),
    ).toBeUndefined();
  });

  it.effect("the same calls on another provider follow their own row", () =>
    Effect.gen(function* () {
      const other = "claudeAgent";
      expect(
        yield* call(scope(), "fwai_provider_install", { action: "uninstall", instanceId: other }),
      ).toMatchObject({ refused: false, carded: false, reached: 1 });
      expect(
        yield* call(scope(), "fwai_provider_auth", { action: "sign_out", instanceId: other }),
      ).toMatchObject({ refused: false, carded: false, reached: 1 });
      // Changing a provider is ⚙ whatever it targets.
      expect(
        yield* call(scope(), "fwai_provider_update", { action: "remove", instanceId: other }),
      ).toMatchObject({ refused: false, carded: true, reached: 1 });
      expect(
        selfProtection(
          "fwai_provider_update",
          { action: "update", instanceId: OWN_PROVIDER, fields: { enabled: true } },
          caller,
        ),
      ).toBeUndefined();
    }),
  );

  it.each([
    ["fwai_server_update", { action: "update" }],
    ["fwai_storage", { action: "reclaim_database" }],
    ["fwai_desktop_app", { action: "update_install" }],
    ["fwai_connect", { action: "disconnect" }],
    ["fwai_desktop", { action: "set_exposure", mode: "local" }],
    ["fwai_desktop", { action: "set_local_environment", enabled: true }],
    ["fwai_account_environments", { action: "unlink" }],
    ["fwai_account_environments", { action: "unlink", environmentId: "environment-1" }],
  ] as const)("%s %o takes the owner's card, also in full access", (name, args) =>
    Effect.gen(function* () {
      expect(selfProtection(name, args, caller)?.kind).toBe("confirm");
      const result = yield* call(scope(), name, args);
      expect(result).toMatchObject({ refused: false, carded: true, reached: 1 });
    }).pipe(Effect.runPromise),
  );

  it("stopping the cloud environment is guarded only from inside it", () => {
    const cloud = { ...caller, cloudEnvironment: true };
    for (const action of ["turn_off", "retry"]) {
      expect(selfProtection("fwai_cloud_environment", { action }, cloud)?.kind).toBe("confirm");
      expect(selfProtection("fwai_cloud_environment", { action }, caller)).toBeUndefined();
    }
    expect(selfProtection("fwai_cloud_environment", { action: "turn_on" }, cloud)).toBeUndefined();
  });

  it.effect("⏻ calls that do not touch the caller's own dependency follow their own row", () =>
    Effect.gen(function* () {
      for (const [name, args] of [
        ["fwai_account_environments", { action: "unlink", environmentId: "environment-2" }],
        ["fwai_account_environments", { action: "link" }],
        ["fwai_connect", { action: "enable" }],
        ["fwai_desktop_app", { action: "update_check" }],
        ["fwai_cloud_environment", { action: "turn_on" }],
        ["fwai_diagnostics", { action: "signal", pid: 1, startTimeMs: 1, signal: "SIGINT" }],
      ] as const) {
        expect(selfProtection(name, args, caller), name).toBeUndefined();
        const result = yield* call(scope(), name, args);
        expect(result, `${name} ${args.action}`).toMatchObject({ refused: false, carded: false });
      }
    }),
  );
});

describe("borrowed clients' account calls (§6a item 11)", () => {
  const ACCOUNT_CALLS = [
    ["fwai_client_preferences_update", { preferences: { theme: "dark" } }],
    ["fwai_chat_send", { action: "send", conversationId: "c-1", text: "hi" }],
    ["fwai_current_client", {}],
  ] as const;

  it.effect("a delegated task's or a wake-up's account and client calls always take a card", () =>
    Effect.gen(function* () {
      for (const [name, args] of ACCOUNT_CALLS) {
        const own = yield* call(scope({ fwaiRun: { originClientSessionId: "s-1" } }), name, args);
        expect(own, name).toMatchObject({ carded: false, reached: 1 });
        const task = yield* call(scope({ subagent: true }), name, args);
        expect(task, name).toMatchObject({ carded: true, reached: 1 });
        const wake = yield* call(
          scope({ fwaiRun: { originClientSessionId: "s-1", inheritedOriginClient: true } }),
          name,
          args,
        );
        expect(wake, name).toMatchObject({ carded: true, reached: 1 });
      }
    }),
  );

  it("a worktree handoff from a borrowed client's run keeps the mark", () => {
    const borrowed = { originClientSessionId: "s-1", inheritedOriginClient: true } as const;
    for (const handoff of [
      callerHandoffRun(borrowed as never, { fwaiRun: undefined }),
      callerHandoffRun(undefined, { fwaiRun: borrowed }),
    ]) {
      expect(handoff).toMatchObject(borrowed);
      const update = { type: "thread.metadata.update", ...handoffContinuationFields(handoff) };
      expect(continuationFields(update as never)).toMatchObject(borrowed);
    }
    const own = callerHandoffRun({ originClientSessionId: "s-1" } as never, { fwaiRun: borrowed });
    expect(own).toEqual({ originClientSessionId: "s-1" });
    // A collaborator's turn lends no client, so no mark either.
    expect(
      callerHandoffRun({ ...borrowed, actingAccountId: "acct-b" } as never, { fwaiRun: undefined }),
    ).not.toHaveProperty("inheritedOriginClient");
  });

  it("a provider's wake-up and a delegated task mark the client they borrow", () => {
    const run = {
      id: "run-1",
      ordinal: 1,
      providerThreadId: "pt-1",
      startedAt: "2026-12-01T00:00:00.000Z",
      originClientSessionId: "s-1",
    };
    expect(wakeOriginClientFields([run] as never, "pt-1" as never)).toEqual({
      originClientSessionId: "s-1",
      inheritedOriginClient: true,
    });
    expect(delegatedRunFields({ originClientSessionId: "s-1" }, {})).toMatchObject({
      originClientSessionId: "s-1",
      inheritedOriginClient: true,
    });
    // The mark goes only with a client, and a worktree handoff's continuation keeps it.
    expect(runFields({ inheritedOriginClient: true })).toEqual({});
    const kept = handoffContinuationFields({
      originClientSessionId: "s-1",
      inheritedOriginClient: true,
    });
    expect(kept).toMatchObject({ continuationInheritedOriginClient: true });
    expect(continuationFields({ type: "thread.metadata.update", ...kept } as never)).toMatchObject({
      originClientSessionId: "s-1",
      inheritedOriginClient: true,
    });
  });
});
