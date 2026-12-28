// fwai: reads what an AI's approval for someone else (🔑, the permissions design §7b) would answer:
// the card's text from the pending item itself, and the `t3_pending_request` narrow exception.
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ChatBotService from "../../chatBot/ChatBotService.ts";
import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as LocalExecService from "../../fwai/localExec/LocalExecService.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { windowVerdict } from "../../personalAgent/agentWindowTask.ts";
import type * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import {
  type ApprovalSubject,
  PLAIN_REQUEST_KINDS,
  approvalQuestion,
  pendingApprovalRunsDirectly,
} from "./permissions/approveForOthers.ts";
import type { CallerModes } from "./permissions/modeDecision.ts";

/** Names the personal agent's window while the agent is on; absent where it does not run. */
export type AgentWindow = Option.Option<
  Pick<
    PersonalAgentService.PersonalAgentService["Service"],
    "currentWindow" | "isAgentThread" | "mayApproveTask" | "openedThread"
  >
>;

type Projections = Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;

const MAX_DEPTH = 32;

const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const threadOf = (args: Readonly<Record<string, unknown>>) => text(args.threadId);

/** A thread's pending runtime request, the approval item its provider recorded and its run. */
const pendingRequestRecord = Effect.fn("fwai.approveForOthers.pendingRecord")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: string,
  requestId: string,
) {
  const records = yield* projections.getThreadRecords(
    ThreadId.make(threadId),
    ["runtimeRequests", "turnItems"],
    { turnItemTypes: ["approval_request"] },
  );
  const request = records.runtimeRequests.find((entry) => entry.id === requestId);
  if (request === undefined || request.status !== "pending") return undefined;
  const item = records.turnItems.find(
    (entry) => entry.type === "approval_request" && entry.requestId === requestId,
  );
  return {
    title: records.thread.title,
    request,
    approval: item?.type === "approval_request" ? item : undefined,
  };
});

/** What the card shows of a pending runtime request. */
const pendingRequestSubject = Effect.fn("fwai.approveForOthers.pendingRequest")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: string,
  requestId: string,
) {
  const record = yield* pendingRequestRecord(projections, threadId, requestId);
  if (record === undefined) return { missing: true } satisfies ApprovalSubject;
  const { approval } = record;
  return {
    threadId,
    threadTitle: record.title,
    kind: record.request.kind,
    prompt: approval?.prompt,
    reason: approval?.reason,
    fullAccessOverride: approval?.fullAccessOverride !== undefined,
    pushHooks: approval?.pushHooks !== undefined,
  } satisfies ApprovalSubject;
});

/**
 * Whether the request is a plain one the owner's own run in `threadId` made: its approval item is
 * there, no other account asked it, and its run is no collaborator's or group chat's.
 */
const ownerPlainRequest = Effect.fn("fwai.approveForOthers.ownerPlainRequest")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: string,
  requestId: string,
) {
  const record = yield* pendingRequestRecord(projections, threadId, requestId);
  const approval = record?.approval;
  if (
    record === undefined ||
    approval === undefined ||
    approval.runId === null ||
    record.request.requestedByAccountId !== undefined ||
    !PLAIN_REQUEST_KINDS.has(record.request.kind) ||
    approval.fullAccessOverride !== undefined ||
    approval.pushHooks !== undefined
  ) {
    return false;
  }
  const { runs } = yield* projections.getThreadRecords(ThreadId.make(threadId), ["runs"], {
    runIds: [approval.runId],
  });
  const run = runs.find((entry) => entry.id === approval.runId);
  return (
    run !== undefined && run.actingAccountId === undefined && run.originBotDeliveryId === undefined
  );
});

/** A vault approval waiting in a thread: which entry, for which account. */
const vaultSubject = Effect.fn("fwai.approveForOthers.vault")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: string,
  requestId: string,
) {
  const records = yield* projections.getThreadRecords(ThreadId.make(threadId), ["turnItems"], {
    turnItemTypes: ["secret_request"],
  });
  const item = records.turnItems.find((entry) => entry.id === requestId);
  if (item?.type !== "secret_request" || item.secretStatus !== "pending" || !item.vault) {
    return { missing: true } satisfies ApprovalSubject;
  }
  return {
    threadId,
    threadTitle: records.thread.title,
    vaultEntry: item.vault.entryName,
    requestedBy: item.vault.requestedByAccountId,
  } satisfies ApprovalSubject;
});

/** The services an approval's item is read from; each may be absent where it does not run. */
export interface ApprovalSubjectServices {
  readonly localExec: Option.Option<LocalExecService.LocalExecService["Service"]>;
  readonly chatBots: Option.Option<ChatBotService.ChatBotService["Service"]>;
  readonly deliveries: Option.Option<ChatBotStore.ChatBotStore["Service"]>;
  readonly auth: Option.Option<EnvironmentAuth.EnvironmentAuth["Service"]>;
}

export const approvalSubjectServices = Effect.gen(function* () {
  return {
    localExec: yield* Effect.serviceOption(LocalExecService.LocalExecService),
    chatBots: yield* Effect.serviceOption(ChatBotService.ChatBotService),
    deliveries: yield* Effect.serviceOption(ChatBotStore.ChatBotStore),
    auth: yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth),
  } satisfies ApprovalSubjectServices;
});

const NO_SUBJECT_SERVICES: ApprovalSubjectServices = {
  localExec: Option.none(),
  chatBots: Option.none(),
  deliveries: Option.none(),
  auth: Option.none(),
};

const MISSING: ApprovalSubject = { missing: true };

/** A command waiting to run on the owner's computer. */
const localCommandSubject = Effect.fn("fwai.approveForOthers.localCommand")(function* (
  localExec: LocalExecService.LocalExecService["Service"],
  executionId: string,
) {
  const card = (yield* localExec.pendingApprovals).find(
    (entry) => entry.executionId === executionId,
  );
  if (card === undefined) return MISSING;
  return {
    details: [
      ["Computer", card.device.name],
      ["Command", card.command],
      ["Folder", card.resolvedCwd ?? card.cwd ?? "the thread's folder"],
      ...(card.unsynced
        ? [["Note", "That computer does not sync this thread's folder."] as const]
        : []),
    ],
  } satisfies ApprovalSubject;
});

/** What a group chat request waits on: the group, who asked, and the request itself. */
const groupRequestSubject = Effect.fn("fwai.approveForOthers.groupRequest")(function* (
  services: ApprovalSubjectServices,
  projections: Projections,
  deliveryId: string,
  requestId: string | undefined,
) {
  if (Option.isNone(services.deliveries)) return undefined;
  const delivery = yield* services.deliveries.value.get(deliveryId);
  if (delivery === undefined || delivery.state !== "waiting") return MISSING;
  const { envelope } = delivery;
  const requester = envelope.rootUser.username ?? envelope.rootUser.userId;
  const details: Array<readonly [string, string]> = [
    ["Group", envelope.conversation.title ?? envelope.conversation.id],
    ["Group AI", envelope.bot.name],
    ["Asked by", `${requester}${envelope.rootUser.external ? " (outside your organization)" : ""}`],
  ];
  const waiting = Option.isNone(services.chatBots)
    ? []
    : yield* services.chatBots.value.waitingRequests(deliveryId);
  const chosen =
    requestId === undefined
      ? waiting.length === 1
        ? waiting[0]
        : undefined
      : waiting.find((entry) => entry.requestId === requestId);
  if (chosen !== undefined && Option.isSome(projections)) {
    const record = yield* pendingRequestRecord(
      projections.value,
      chosen.threadId,
      chosen.requestId,
    ).pipe(Effect.orElseSucceed(() => undefined));
    if (record !== undefined) {
      details.push(["Request", record.request.kind]);
      if (record.approval?.prompt !== undefined) details.push(["It shows", record.approval.prompt]);
    }
  }
  return { details } satisfies ApprovalSubject;
});

/** A share an agent proposed, as the thread records it. */
const proposedShareSubject = Effect.fn("fwai.approveForOthers.proposedShare")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: string,
  shareId: string,
) {
  const { thread } = yield* projections.getThreadRecords(ThreadId.make(threadId), []);
  const share = thread.shares?.find((entry) => entry.id === shareId);
  if (share === undefined || share.status !== "proposed") return MISSING;
  return {
    threadId,
    threadTitle: thread.title,
    details: [
      ["Shares with", `${share.target.label} (${share.target.kind})`],
      ["Role", share.role],
      ...(share.requireApproval
        ? [["Note", "Their commands and file changes still wait for you."] as const]
        : []),
    ],
  } satisfies ApprovalSubject;
});

/** A device waiting to connect through Connect, as it described itself. */
const connectDeviceSubject = Effect.fn("fwai.approveForOthers.connectDevice")(function* (
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  pairingLinkId: string,
) {
  const link = (yield* auth.listPairingLinks()).find((entry) => entry.id === pairingLinkId);
  const request = link?.connectDeviceRequest;
  if (request === undefined) return MISSING;
  const client = request.client;
  const device = [client?.label, client?.os, client?.browser, client?.deviceType]
    .filter((part): part is string => part !== undefined && part !== "unknown")
    .join(", ");
  return {
    details: [
      ["Device", device === "" ? "it has not described itself" : device],
      ["Code it shows", request.verificationCode],
      ...(client?.ipAddress === undefined ? [] : [["Address", client.ipAddress] as const]),
    ],
  } satisfies ApprovalSubject;
});

/** Approvals of items only a client or the relay holds: the server cannot show them. */
const CLIENT_HELD: Readonly<Record<string, ReadonlySet<string>>> = {
  fwai_personal_agent: new Set(["decide_request"]),
  fwai_group_schedules: new Set(["confirm"]),
  fwai_thread_shares: new Set(["approve_org_request", "accept_invite"]),
};

/** What the server reads of the item the call approves; none for a tool it has no reader for. */
const subjectOf = Effect.fn("fwai.approveForOthers.subject")(function* (
  name: string,
  args: Readonly<Record<string, unknown>>,
  scope: McpInvocationContext.McpInvocationScope,
  projections: Projections,
  services: ApprovalSubjectServices,
) {
  const action = text(args.action);
  if (action !== undefined && CLIENT_HELD[name]?.has(action) === true) {
    return { clientHeld: true } satisfies ApprovalSubject;
  }
  const threadId = threadOf(args) ?? scope.thread?.threadId;
  if (name === "fwai_local_device" && action === "approve") {
    const executionId = text(args.executionId);
    if (Option.isNone(services.localExec) || executionId === undefined) return undefined;
    return yield* localCommandSubject(services.localExec.value, executionId);
  }
  if (name === "fwai_group_ai" && (action === "approve" || action === "approve_for_run")) {
    const deliveryId = text(args.deliveryId);
    if (deliveryId === undefined) return undefined;
    return yield* groupRequestSubject(services, projections, deliveryId, text(args.requestId));
  }
  if (name === "fwai_thread_shares" && action === "approve") {
    const shareId = text(args.shareId);
    if (Option.isNone(projections) || shareId === undefined || threadId === undefined) {
      return undefined;
    }
    return yield* proposedShareSubject(projections.value, threadId, shareId);
  }
  if (name === "fwai_connect" && action === "approve_device") {
    const pairingLinkId = text(args.pairingLinkId);
    if (Option.isNone(services.auth) || pairingLinkId === undefined) return undefined;
    return yield* connectDeviceSubject(services.auth.value, pairingLinkId);
  }
  const requestId = text(args.requestId);
  if (Option.isNone(projections) || requestId === undefined || threadId === undefined) {
    return undefined;
  }
  if (name === "t3_pending_request") {
    return yield* pendingRequestSubject(projections.value, threadId, requestId);
  }
  if (name === "fwai_vault") {
    return yield* vaultSubject(projections.value, threadId, requestId);
  }
  return undefined;
});

/** The approval card's question, written by the server from the item it read. */
export const approvalCardQuestion = Effect.fn("fwai.approveForOthers.question")(function* (
  name: string,
  args: Readonly<Record<string, unknown>>,
  scope: McpInvocationContext.McpInvocationScope,
  projections: Projections,
  services: ApprovalSubjectServices = NO_SUBJECT_SERVICES,
) {
  const action = typeof args.action === "string" ? args.action : undefined;
  const subject = yield* subjectOf(name, args, scope, projections, services).pipe(
    // An item the server could not read is not shown as gone: it says so.
    Effect.orElseSucceed((): ApprovalSubject => ({ unreadable: true })),
    Effect.catchDefect(() => Effect.succeed<ApprovalSubject>({ unreadable: true })),
  );
  return approvalQuestion(name, action, subject);
});

/**
 * Whether `target` descends from `caller` through delegated tasks only, is neither the caller nor
 * any group AI's or group chat's thread on the way, and its top task was delegated by the caller's
 * current run (not an earlier run's, which a completion wake-up continues).
 */
const strictDescendant = Effect.fn("fwai.approveForOthers.descendant")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  target: string,
  caller: string,
  callerRunId: string,
) {
  if (target === caller) return false;
  let id = target;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const { thread } = yield* projections.getThreadRecords(ThreadId.make(id), []);
    if (
      thread.deletedAt !== null ||
      thread.fwaiGroupBot !== undefined ||
      thread.originBotDeliveryId !== undefined
    ) {
      return false;
    }
    const parent = text(thread.lineage.parentThreadId);
    if (thread.lineage.relationshipToParent !== "subagent" || parent === undefined) return false;
    if (parent === caller) {
      const { subagents } = yield* projections.getThreadRecords(
        ThreadId.make(caller),
        ["subagents"],
        { subagentChildThreadIds: [ThreadId.make(id)] },
      );
      const task = subagents.find((entry) => entry.childThreadId === id);
      return task !== undefined && task.runId === callerRunId;
    }
    id = parent;
  }
  return false;
});

/**
 * The `t3_pending_request` narrow exception (§7b): approves unasked only when the owner's own
 * full-access run approves, once, a plain request of a thread it delegated. Anything unreadable
 * fails the exception, so the call takes its card.
 */
export const pendingApprovalExempt = Effect.fn("fwai.approveForOthers.exempt")(function* (
  args: Readonly<Record<string, unknown>>,
  scope: McpInvocationContext.McpInvocationScope,
  modes: CallerModes,
  projections: Projections,
  agentWindow: AgentWindow = Option.none(),
) {
  const caller = scope.thread?.threadId;
  const target = threadOf(args);
  const requestId = text(args.requestId);
  if (
    Option.isNone(projections) ||
    caller === undefined ||
    target === undefined ||
    requestId === undefined
  ) {
    return false;
  }
  const run = scope.fwaiRun;
  const ownerFullAccess =
    run?.actingAccountId === undefined &&
    run?.originBotDeliveryId === undefined &&
    run?.unattended !== true &&
    modes.runtimeMode === "full-access" &&
    modes.interactionMode === "default";
  const once = args.forSession !== true;
  const callerRunId = run?.runId;
  if (!ownerFullAccess || !once || callerRunId === undefined) return false;
  // The agent's window is woken for a task long after the run that delegated it ended, so there
  // the task's own record says who started it, and nobody else may be on the way.
  const window = Option.isNone(agentWindow) ? null : yield* agentWindow.value.currentWindow;
  // Turned off, it is no ordinary thread either.
  if (
    window !== caller &&
    Option.isSome(agentWindow) &&
    (yield* agentWindow.value.isAgentThread(caller))
  ) {
    return false;
  }
  const descends = yield* (
    Option.isSome(agentWindow) && window === caller
      ? windowVerdict(projections.value, target, caller, requestId, agentWindow.value).pipe(
          Effect.map((verdict) => verdict?.kind === "decide"),
        )
      : strictDescendant(projections.value, target, caller, callerRunId)
  ).pipe(Effect.orElseSucceed(() => false));
  if (!descends) return false;
  const plainRequest = yield* ownerPlainRequest(projections.value, target, requestId).pipe(
    Effect.orElseSucceed(() => false),
  );
  return pendingApprovalRunsDirectly({
    ownerFullAccess,
    strictDescendant: descends,
    plainRequest,
    once,
  });
});

const SUPERVISED_TASK_REFUSAL =
  "This task is supervised and your user did not leave its requests to you, so only they approve it, on its card. Do not try again. If they tell you to approve this task's requests for them, set `approveForUser` on its thread with t3_thread_configure in that reply.";

const LEAVE_IT = "Do not try again: your user answers it on its own card.";

export const AGENT_OFF_REFUSAL =
  "Your user turned fwai Bot off, so this window approves nothing now. Do not try again: they answer the request on that thread's own card.";

/**
 * Why the agent's window may not answer this request itself; undefined for any other caller. The
 * request has its card already, so a second one here would only hold the window's turn.
 */
export const windowRequestRefusal = Effect.fn("fwai.approveForOthers.windowRefusal")(function* (
  args: Readonly<Record<string, unknown>>,
  scope: McpInvocationContext.McpInvocationScope,
  projections: Projections,
  agentWindow: AgentWindow = Option.none(),
) {
  const caller = scope.thread?.threadId;
  if (Option.isNone(agentWindow) || caller === undefined) return undefined;
  if (!(yield* agentWindow.value.isAgentThread(caller))) return undefined;
  if ((yield* agentWindow.value.currentWindow) !== caller) return AGENT_OFF_REFUSAL;
  const target = threadOf(args);
  const requestId = text(args.requestId);
  if (Option.isNone(projections) || target === undefined || requestId === undefined) {
    return `Name the request with threadId and requestId, from action list. ${LEAVE_IT}`;
  }
  const record = yield* pendingRequestRecord(projections.value, target, requestId).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (record === undefined) {
    return "That request is no longer pending: your user or someone else answered it, or its turn ended. Do not try again.";
  }
  const verdict = yield* windowVerdict(
    projections.value,
    target,
    caller,
    requestId,
    agentWindow.value,
  ).pipe(Effect.orElseSucceed(() => null));
  if (verdict === null) {
    return (yield* agentWindow.value.openedThread(target)) === undefined
      ? `That thread is not a task of this window, nor one it opened, so its requests are not yours to answer. ${LEAVE_IT}`
      : `That thread is your user's now: they wrote in it, others can reach it, or they told you to leave it. ${LEAVE_IT}`;
  }
  if (verdict.supervised) return SUPERVISED_TASK_REFUSAL;
  if (verdict.kind !== "decide") {
    return `That request did not come from your user's own turns alone, so it is not yours to answer. ${LEAVE_IT}`;
  }
  if (args.forSession === true) {
    return "This window approves one request at a time. Leave `forSession` out.";
  }
  return `Only your user may approve this kind of request, or this window's mode leaves it to them. ${LEAVE_IT}`;
});
