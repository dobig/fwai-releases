import {
  isFwaiChatBotDeliveryThreadId,
  type AuthAccountPrincipal,
  CommandId,
  type EnvironmentId,
  LINK_ACTIVITY_SUMMARY_MAX_LENGTH,
  LINK_MAX_HOPS,
  LINK_RATE_LIMIT,
  type LinkChain,
  type LinkChainId,
  type LinkActivityEntry,
  LINK_ACTIVITY_PER_MEMBER,
  type LinkChainTask,
  type LinkCreateInput,
  type LinkCreateResult,
  LinkError,
  type LinkErrorCode,
  type LinkGroup,
  LinkGroupId,
  type LinkGroupInput,
  type LinkGroupsSnapshot,
  type LinkMember,
  type LinkMemberInput,
  type LinkMemberRemovalReason,
  type LinkRemoveMemberInput,
  type LinkSetMemberInput,
  type LinkTaskRecord,
  type LinkTaskSender,
  type LinkTaskStatus,
  type LinkThreadRef,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import {
  RELAY_LINK_PRESENCE_MAX_TARGETS,
  RELAY_LINK_TEXT_MAX_LENGTH,
  type RelayLinkDelivery,
  type RelayLinkEnvelope,
  type RelayLinkEnvelopeBody,
  type RelayLinkMemberInfo,
  type RelayLinkPresenceResponse,
  type RelayLinkReceipt,
  type RelayLinkReceiptCode,
  type RelayLinkSendResponse,
} from "@t3tools/contracts/relay";
import {
  type LinkGroupView,
  type LinkMembershipBody,
  type LinkTaskFields,
  linkTargetKey,
  type RelayUndeliveredBody,
  linkTaskKey,
} from "@t3tools/contracts/fwai/relayApi";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LinkChannelPort from "../fwai/relayMessages/link/LinkChannelPort.ts";
import { ShareAcceptedSignal } from "../fwai/relayMessages/share/ShareAcceptedSignal.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ChatBotStore from "../chatBot/ChatBotStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { narrowerRuntimeMode } from "../orchestration-v2/fwai/fwaiRuntimePolicy.ts";
import { isActiveRun } from "../orchestration-v2/ThreadManagementService.ts";
import { isAgentOwnThreadId } from "../personalAgent/personalAgentPolicy.ts";
import {
  collaboratorRunNeedsApproval,
  threadAccessFor,
} from "../threadShare/ThreadAccessPolicy.ts";
import {
  decideLinkAssignment,
  decideLinkCommand,
  type LinkCommand,
  linkPeerId,
  resolveCallerChain,
} from "./LinkDecider.ts";
import {
  type LinkContextPeer,
  type LinkContextState,
  renderLinkContext,
  renderLinkContextUpdate,
} from "./LinkContext.ts";
import { linkOutgoing, type LinkOutgoingOptions } from "./linkChannelMessages.ts";
import * as LinkRelay from "./LinkRelay.ts";
import {
  adoptOlderLeaves,
  isOwnLeaveIn,
  OUTBOX_MAX_AGE_MS,
  ownLeaveId,
} from "./LinkOlderLeaves.ts";
import * as LinkStore from "./LinkStore.ts";
import * as LinkTurnContext from "./LinkTurnContext.ts";

export interface LinkPeer {
  readonly peerId: string;
  readonly linkName: string;
  readonly title: string;
  readonly purpose: string;
  readonly location: "local" | "remote";
  readonly project: string;
  readonly online: boolean;
  readonly paused: boolean;
  /** Remote peers only: the environment, its owner's name where known, and approval. */
  readonly environment?: string;
  readonly owner?: string | null;
  readonly requiresApproval?: boolean;
}

/** A peer's activity entry as `fwai_link_activity` returns it (#37). */
export interface LinkPeerActivity extends LinkActivityEntry {
  readonly peerId: string;
  readonly peerTitle: string;
  readonly linkName: string;
}

/** What the calling MCP request was held to, which an assignment acts under too. */
export interface LinkAssignCallerRun {
  readonly actingAccountId?: string;
  readonly runtimeModeCeiling?: RuntimeMode;
  readonly originBotDeliveryId?: string;
}

/** What one assignment hands to the environment that owns the assignee. */
export interface LinkAssignEnvelope {
  readonly commandId: CommandId;
  readonly requester: LinkThreadRef;
  readonly requesterRunId: OrchestrationV2Run["id"];
  readonly requesterNodeId: NodeId;
  /** The mode the requester runs in; a remote assignee never runs broader. */
  readonly requesterRuntimeMode: RuntimeMode;
  /** The account the requester's run acts for; a local assignee's run inherits it. */
  readonly requesterActingAccountId?: string;
  /** The requester run's ceiling; a local assignee's run keeps it. */
  readonly requesterRuntimeModeCeiling?: RuntimeMode;
  /** The group chat request the requester's run comes of; a local assignee's run keeps it. */
  readonly requesterOriginBotDeliveryId?: string;
  readonly assignee: LinkThreadRef;
  readonly task: string;
  readonly link: LinkTaskRecord;
  readonly sender: LinkTaskSender;
}

/**
 * Every result and cancel goes through here. Local members are delivered in process; members in
 * other environments get envelopes through the relay (#21 phase 2).
 */
export interface LinkDelivery {
  /** Returns a finished run's result to its requester; local runs also do this as they end. */
  readonly result: (task: LinkStore.LinkTaskIndexRow) => Effect.Effect<void, LinkError>;
  /** Interrupts the assignee's run for the task, or drops it from the queue. */
  readonly cancel: (
    task: LinkStore.LinkTaskIndexRow,
    stoppedBy: string,
  ) => Effect.Effect<void, LinkError>;
}

export class LinkService extends Context.Service<
  LinkService,
  {
    readonly snapshot: Effect.Effect<LinkGroupsSnapshot, LinkError>;
    readonly subscribe: Stream.Stream<LinkGroupsSnapshot, LinkError>;
    readonly create: (input: LinkCreateInput) => Effect.Effect<LinkCreateResult, LinkError>;
    readonly setMember: (input: LinkSetMemberInput) => Effect.Effect<void, LinkError>;
    readonly removeMember: (input: LinkRemoveMemberInput) => Effect.Effect<void, LinkError>;
    readonly pause: (input: LinkGroupInput) => Effect.Effect<void, LinkError>;
    readonly resume: (input: LinkGroupInput) => Effect.Effect<void, LinkError>;
    readonly end: (input: LinkGroupInput) => Effect.Effect<void, LinkError>;
    readonly peers: (callerThreadId: ThreadId) => Effect.Effect<ReadonlyArray<LinkPeer>, LinkError>;
    /** Recent activity of one peer, or of every peer in the caller's groups; newest first. */
    readonly activity: (
      callerThreadId: ThreadId,
      peerId?: string,
    ) => Effect.Effect<ReadonlyArray<LinkPeerActivity>, LinkError>;
    /** Records what a linked thread's finished run did, and tells remote members (#37). */
    readonly recordActivity: (
      threadId: ThreadId,
      runId: OrchestrationV2Run["id"],
    ) => Effect.Effect<void>;
    /** The member a caller's peerId names, for mode checks before assigning. */
    readonly resolvePeer: (
      callerThreadId: ThreadId,
      peerId: string,
    ) => Effect.Effect<LinkThreadRef, LinkError>;
    readonly assign: (input: {
      readonly callerThreadId: ThreadId;
      readonly peerId: string;
      readonly task: string;
      readonly callerRun?: LinkAssignCallerRun;
    }) => Effect.Effect<{ readonly taskId: NodeId; readonly peerId: string }, LinkError>;
    /** Stops the task and every task derived from it, and refuses its chain from now on. */
    readonly stopTask: (input: {
      readonly requesterThreadId: ThreadId;
      readonly taskId: NodeId;
      readonly stoppedBy: string;
    }) => Effect.Effect<void, LinkError>;
    /** `task_cancel` on a link task: the record's status, or null when it is not a link task. */
    readonly stopTaskIfLinked: (input: {
      readonly requesterThreadId: ThreadId;
      readonly taskId: NodeId;
      readonly stoppedBy: string;
    }) => Effect.Effect<OrchestrationV2Subagent["status"] | null, LinkError>;
    readonly getChain: (chainId: LinkChainId) => Effect.Effect<LinkChain, LinkError>;
    /** An envelope the relay forwarded here, already verified; this environment decides. */
    readonly receive: (delivery: RelayLinkDelivery) => Effect.Effect<RelayLinkReceipt>;
    /** Sends a finished run's result back to a requester in another environment. */
    readonly returnRemoteResult: (
      threadId: ThreadId,
      runId: OrchestrationV2Run["id"],
    ) => Effect.Effect<void>;
    /** Sends what waits in the outbox; envelopes the target did not take stay for later. */
    readonly flushOutbox: Effect.Effect<void>;
  }
>()("t3/link/LinkService") {}

/** Errors of this machine's storage or orchestration, not of the request: worth another try. */
const transientFailures = new WeakSet<LinkError>();
const isTransientFailure = (error: LinkError) => transientFailures.has(error);
const transient = (error: LinkError) => {
  transientFailures.add(error);
  return error;
};

const storeFailure = (cause: unknown) =>
  transient(
    new LinkError({
      code: "invalid_request",
      message: `Link storage failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  );

const orchestrationFailure = (cause: unknown) =>
  transient(
    new LinkError({
      code: "invalid_request",
      message: cause instanceof Error ? cause.message : String(cause),
    }),
  );

const notAPeer = (message = "That peer is not in a link group with this thread.") =>
  new LinkError({ code: "not_a_peer", message });

const notAuthorized = (message: string) => new LinkError({ code: "not_authorized", message });

type LinkStatusState = Extract<RelayLinkEnvelopeBody, { readonly kind: "status" }>["state"];

const isOpen = (task: Pick<OrchestrationV2Subagent, "result" | "status">) =>
  task.result === null &&
  task.status !== "completed" &&
  task.status !== "failed" &&
  task.status !== "cancelled" &&
  task.status !== "interrupted";

const isTerminalRun = (run: Pick<OrchestrationV2Run, "status">) =>
  run.status === "completed" ||
  run.status === "failed" ||
  run.status === "interrupted" ||
  run.status === "cancelled" ||
  run.status === "rolled_back";

const sameThread = (left: LinkThreadRef, right: LinkThreadRef) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

/** How long an undelivered envelope keeps trying; a result older than this has no one waiting. */
/** A view without a version predates versioning, so it never outranks or loses to one. */
const isStaleView = (held: number | undefined, incoming: number | undefined) =>
  held !== undefined && incoming !== undefined && incoming < held;

/** A view no newer than the one a thread left the group at. */
const leftSince = (left: number | null, incoming: number | undefined) =>
  left !== null && incoming !== undefined && incoming <= left;

/**
 * Set while a start or reconnect catches up: what it sends on the channel is catch-up, paced so
 * new tasks, answers and stops keep their room at the relay.
 */
const LinkCatchUp = Context.Reference<boolean>("t3/link/LinkService/LinkCatchUp", {
  defaultValue: () => false,
});
/** A tunnel connection this soon after start is the start's own, not a reconnect. */
const FIRST_CONNECT_MS = 2 * 60_000;
const asCatchUp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, LinkCatchUp, true);
/** New work found during a catch-up (a leave, a stop, what a flush concludes) is not catch-up. */
const notCatchUp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, LinkCatchUp, false);
/** Envelopes the relay refused on the old path that go again on a share, binding or reconnect. */
const RESENT_WHEN_REFUSED: ReadonlySet<string> = new Set([
  "member-left",
  "cancel",
  "status",
  "result",
]);
const ACCESS_ENDED_RESULT =
  "That peer's thread is no longer shared both ways with this one, so its result cannot come back.";

/** The chain lists every hop's reply at once; the full text stays in the requester's record. */
export const LINK_CHAIN_RESULT_MAX_LENGTH = 4_000;
const LINK_CHAIN_RESULT_TRUNCATED = "\n\n[Reply truncated. Open the thread for the full text.]";

export function chainTaskResult(result: string | null | undefined): string | null {
  const text = result?.trim();
  if (!text) return null;
  return text.length <= LINK_CHAIN_RESULT_MAX_LENGTH
    ? text
    : `${text.slice(0, LINK_CHAIN_RESULT_MAX_LENGTH).trimEnd()}${LINK_CHAIN_RESULT_TRUNCATED}`;
}

const RECEIPT_CODES: Partial<Record<LinkErrorCode, RelayLinkReceiptCode>> = {
  not_a_peer: "not_a_peer",
  not_found: "not_a_peer",
  hop_limit: "hop_limit",
  cycle: "cycle",
  chain_stopped: "chain_stopped",
  link_paused: "link_paused",
  rate_limited: "rate_limited",
  not_authorized: "not_authorized",
  invalid_request: "invalid",
};

const LINK_ERROR_CODES: Partial<Record<RelayLinkReceiptCode, LinkErrorCode>> = {
  not_a_peer: "not_a_peer",
  hop_limit: "hop_limit",
  cycle: "cycle",
  chain_stopped: "chain_stopped",
  link_paused: "link_paused",
  rate_limited: "rate_limited",
  not_authorized: "not_authorized",
};

const NOT_CONNECTED_MESSAGE =
  "This environment is not linked to fwai Connect, or cannot reach it, so it cannot reach other environments.";
const peerOffline = (
  message = "That peer's environment is offline. Try later, or do the work yourself.",
) => new LinkError({ code: "peer_offline", message });

const notShared = () =>
  notAuthorized(
    "Neither one account nor a share in both directions links these threads. Ask your user to share them.",
  );

/** Who a task is called back as when its requester never heard whether the peer took it. */
const UNCONFIRMED_STOPPER = "the requester, which did not hear back";
const UNRECORDED_STOPPER = "the requester, which could not record it";
/** A requester taking back a task it never held is no person's stop: the chain stays open. */
const CALL_BACK_STOPPERS: ReadonlySet<string> = new Set([UNCONFIRMED_STOPPER, UNRECORDED_STOPPER]);

/** Before a task is sent: what the relay already says it cannot deliver, refused at once. */
function linkAssignPresenceRefusal(
  presence: RelayLinkPresenceResponse | null,
  assignee: LinkThreadRef,
): LinkError | null {
  if (presence === null) return peerOffline(NOT_CONNECTED_MESSAGE);
  const peer = presence.peers.find((candidate) => sameThread(candidate, assignee));
  if (peer?.authorized !== true) {
    return notShared();
  }
  return peer.online ? null : peerOffline();
}

/**
 * What the answer to a sent task means for the requester. A relay timeout (`peer_offline` after
 * forwarding), an `unavailable` receipt or no answer at all may hide a task the peer took.
 */
type LinkAssignOutcome =
  | { readonly kind: "accepted"; readonly requiresApproval?: boolean }
  | { readonly kind: "refused"; readonly error: LinkError }
  | { readonly kind: "unknown"; readonly error: LinkError }
  /** Sent on the message channel and not answered yet: the task waits, under its deadline. */
  | { readonly kind: "queued" };

/** How long an assignment waits for the peer's answer on the message channel. */
const CHANNEL_ANSWER_WAIT = Duration.seconds(15);
/** A task sent on the channel with no answer by then has failed: the channel holds it 10 minutes. */
const LINK_TASK_DEADLINE_MS = 11 * 60 * 1000;
const DEADLINE_RESULT =
  "That peer's environment did not take the task in time. Try later, or do the work yourself.";
/** An assignee's answer for a task it took and no longer has: it fails, and never runs again. */
export const LOST_RESULT =
  "That peer's environment no longer has this task (its data was rolled back, e.g. by a power loss, or its thread was deleted), so it did not finish and will not run again. Assign it again if it is still needed.";
/** How often one task is asked after at most; each ask makes the assignee report it again. */
const ASK_INTERVAL_MS = 60_000;
/** How long a run for another computer waits, after a restart, for its requester to call it back. */
export const START_ASK_WAIT = Duration.seconds(10);

/** What a channel answer means for the requester, as a relay receipt would. */
function linkAnswerOutcome(
  answer: LinkChannelPort.LinkTaskAnswer | { readonly refused: string },
): LinkAssignOutcome {
  if ("refused" in answer) {
    switch (answer.refused) {
      case "not_authorized":
      case "denied":
        return { kind: "refused", error: notShared() };
      case "rate_limited":
        return linkAssignOutcome({ outcome: "rate_limited" });
      default:
        return {
          kind: "refused",
          error: new LinkError({
            code: "invalid_request",
            message: `fwai Connect refused the task (${answer.refused.slice(0, 100)}).`,
          }),
        };
    }
  }
  if (answer.code === "expired") {
    return {
      kind: "refused",
      error: peerOffline("That peer's environment did not start the task in time. Try later."),
    };
  }
  return linkAssignOutcome({
    outcome: "delivered",
    receipt: {
      accepted: answer.accepted,
      ...(answer.code === undefined ? {} : { code: answer.code }),
      ...(answer.message === undefined ? {} : { message: answer.message }),
      ...(answer.requiresApproval === undefined
        ? {}
        : { requiresApproval: answer.requiresApproval }),
    },
  });
}

function linkAssignOutcome(response: RelayLinkSendResponse | null): LinkAssignOutcome {
  if (response === null) return { kind: "unknown", error: peerOffline(NOT_CONNECTED_MESSAGE) };
  switch (response.outcome) {
    case "peer_offline":
      return { kind: "unknown", error: peerOffline() };
    case "not_authorized":
      return { kind: "refused", error: notShared() };
    case "rate_limited":
      return {
        kind: "refused",
        error: new LinkError({
          code: "rate_limited",
          message: "Too many tasks crossed to other environments just now. Wait, or ask your user.",
        }),
      };
    case "delivered":
      break;
  }
  const receipt = response.receipt;
  if (receipt?.accepted === true) {
    return receipt.requiresApproval === undefined
      ? { kind: "accepted" }
      : { kind: "accepted", requiresApproval: receipt.requiresApproval };
  }
  if (receipt?.code === undefined || receipt.code === "unavailable") {
    return { kind: "unknown", error: peerOffline() };
  }
  return {
    kind: "refused",
    error: new LinkError({
      code: LINK_ERROR_CODES[receipt.code] ?? "invalid_request",
      message: receipt.message ?? "The peer's environment refused the task.",
    }),
  };
}

/** The refusal an old-path send of a task got, as the channel's answer would carry it. */
function taskEnvelopeRefusal(
  envelope: RelayLinkEnvelope,
  response: RelayLinkSendResponse,
): LinkChannelPort.LinkTaskAnswer | null {
  if (envelope.body.kind !== "task") return null;
  const receipt = response.receipt;
  if (response.outcome === "delivered" && (receipt === undefined || receipt.accepted)) return null;
  const code =
    response.outcome === "not_authorized"
      ? "not_authorized"
      : response.outcome === "delivered"
        ? receipt?.code
        : undefined;
  return {
    linkId: envelope.linkId,
    sender: envelope.target,
    target: envelope.sender,
    taskId: envelope.body.taskId,
    accepted: false,
    ...(code === undefined ? {} : { code }),
    ...(receipt?.message === undefined ? {} : { message: receipt.message }),
  };
}

function chainTaskStatus(task: OrchestrationV2Subagent | undefined): LinkTaskStatus {
  if (task === undefined) return "failed";
  if (task.link?.stoppedBy !== undefined && !isOpen(task)) return "stopped";
  if (task.link?.remoteState !== undefined && isOpen(task)) return task.link.remoteState;
  switch (task.status) {
    case "idle":
    case "pending":
      return "queued";
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "cancelled":
      return "stopped";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
  }
}

function runTaskStatus(run: OrchestrationV2Run | undefined): LinkTaskStatus {
  switch (run?.status) {
    case undefined:
      return "failed";
    case "preparing":
    case "queued":
      return "queued";
    case "starting":
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "stopped";
    case "interrupted":
      return "interrupted";
  }
}

/** A group as one of this environment's threads sees it: homed here, or in another environment. */
interface GroupView {
  readonly linkId: LinkGroupId;
  readonly name: string;
  readonly status: LinkGroup["status"];
  readonly members: ReadonlyArray<LinkMember>;
  readonly membership?: LinkStore.LinkRemoteMembership;
}

const make = Effect.gen(function* () {
  const store = yield* LinkStore.LinkStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const relay = yield* LinkRelay.LinkRelay;
  const crypto = yield* SecureRandom.SecureRandom;
  const eventSink = yield* EventSink.EventSinkV2;
  const environmentId: EnvironmentId = yield* environment.getEnvironmentId;
  // Absent where group chat bots are not wired; then no thread is a group's AI.
  const chatBots = yield* Effect.serviceOption(ChatBotStore.ChatBotStore);
  /**
   * A thread a group chat's AI runs in never joins a link group, takes or assigns tasks, or
   * reports activity: its history holds group members' words. Nor does the personal agent's window
   * or a colleague request's thread.
   */
  const isGroupBotThread = (threadId: string) =>
    isAgentOwnThreadId(threadId) || isFwaiChatBotDeliveryThreadId(threadId)
      ? Effect.succeed(true)
      : Option.isNone(chatBots)
        ? Effect.succeed(false)
        : chatBots.value.bots.pipe(
            Effect.map((bots) =>
              bots.some((bot) => bot.threadId === threadId && bot.status !== "removed"),
            ),
          );
  const refuseGroupBotThread = Effect.fn("LinkService.refuseGroupBotThread")(function* (
    threadId: string,
  ) {
    if (yield* isGroupBotThread(threadId)) {
      return yield* new LinkError({
        code: "invalid_request",
        message: isAgentOwnThreadId(threadId)
          ? "That thread is fwai Bot's own and cannot be linked."
          : "That thread is a group chat's AI and cannot be linked.",
      });
    }
  });
  const changes = yield* PubSub.unbounded<void>();
  // Membership edits and assignments check state and then write it; one at a time keeps the
  // checks true when the write lands. Both are rare.
  const writes = yield* Semaphore.make(1);
  const outboxLock = yield* Semaphore.make(1);
  // Reporting a run reads what was last reported and then sends; one report at a time.
  const reportLock = yield* Semaphore.make(1);
  // What each remote peer's environment last said about approval, by `<env>:<thread>`.
  const approvals = new Map<string, boolean>();
  // The last state reported for each task run here for a remote requester.
  const reportedStates = new Map<NodeId, string>();
  // Remote tasks between their intent row and the peer's answer, with their text: open work,
  // shown as queued.
  const inFlight = new Map<NodeId, string>();
  const serviceScope = yield* Scope.Scope;
  // The message channel. Closed, links keep their envelopes, outbox and timers.
  const port = yield* LinkChannelPort.LinkChannelPort;
  const inbound = yield* LinkChannelPort.LinkInbound;
  const shareSignals = yield* Effect.serviceOption(ShareAcceptedSignal);
  const endpoints = yield* Effect.serviceOption(CloudManagedEndpointRuntime);
  // Something waits in the outbox: the retry timer runs only then while the channel is open.
  const outboxFilled = yield* Queue.sliding<void>(1);
  // An answer that came while its assignment was still settling, for the settle to take.
  const lateAnswers = new Map<NodeId, LinkChannelPort.LinkTaskAnswer>();
  /** A run's state that came while its assignment settled, before there was a record to show it. */
  const earlyStates = new Map<NodeId, LinkStatusState>();
  // Messages the relay refused for good, by what they are about; sent again on a share or a sync.
  const refused = new Map<string, LinkChannelPort.LinkOutgoing>();
  // Tasks past their deadline whose sync failed: judged again after the next successful sync.
  const awaitingSync = new Set<NodeId>();
  const expiring = new Set<NodeId>();
  const expireAgain = new Set<NodeId>();
  const deadlines = new Set<NodeId>();

  const listGroups = store.listGroups.pipe(Effect.mapError(storeFailure));
  const listMemberships = store.listRemoteMemberships.pipe(Effect.mapError(storeFailure));
  const snapshot = listGroups.pipe(Effect.map((groups) => ({ environmentId, groups })));

  const local = (threadId: ThreadId): LinkThreadRef => ({ environmentId, threadId });
  const isLocal = (ref: Pick<LinkThreadRef, "environmentId">) =>
    ref.environmentId === environmentId;
  const refKey = (ref: LinkThreadRef) => `${ref.environmentId}:${ref.threadId}`;
  const leaveId = (linkId: LinkGroupId, threadId: ThreadId) =>
    ownLeaveId(environmentId, linkId, threadId);
  const isOwnLeave = isOwnLeaveIn(environmentId);

  const threadShell = (threadId: ThreadId) =>
    orchestrator.getThreadShell(threadId).pipe(
      Effect.mapError(orchestrationFailure),
      Effect.map((shell) =>
        shell === null || shell.deletedAt !== null || shell.archivedAt !== null ? null : shell,
      ),
    );

  const newId = (prefix: string) =>
    crypto.uuidV4().pipe(
      Effect.orDie,
      Effect.map((uuid) => `${prefix}:${uuid}`),
    );
  const newCommandId = (operation: string) =>
    newId(`link:${operation}`).pipe(Effect.map(CommandId.make));
  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);

  const flushOutbox: Effect.Effect<void> = outboxLock
    .withPermits(1)(
      Effect.gen(function* () {
        const pending = yield* store.listOutbox.pipe(Effect.orElseSucceed(() => []));
        const now = yield* nowMs;
        for (const { envelope: queued, createdAtMs } of pending) {
          if (now - createdAtMs > OUTBOX_MAX_AGE_MS) {
            yield* store.dequeue(queued.id).pipe(Effect.ignore);
            continue;
          }
          // A thread's own leave never goes once the thread is back in the group, which an older
          // home could not tell from a new leave.
          const envelope = isOwnLeave(queued)
            ? yield* ownLeaveNow(queued).pipe(Effect.orElseSucceed(() => undefined))
            : queued;
          if (envelope === undefined) continue;
          if (envelope === null) {
            yield* store.dequeue(queued.id, queued).pipe(Effect.ignore);
            continue;
          }
          const response = yield* relay.send(envelope);
          // A question goes once, never on this timer: asked again on the next start or reconnect,
          // and not holding up what waits behind it at a relay that cannot read it (an older one).
          if (envelope.body.kind === "member-held") {
            yield* store.dequeue(queued.id, queued).pipe(Effect.ignore);
            continue;
          }
          if (response === null) return;
          const notAuthorized =
            response.outcome === "not_authorized" || response.receipt?.code === "not_authorized";
          // A membership view may be refused until the reverse share reaches the relay.
          const retry =
            response.outcome === "peer_offline" ||
            response.outcome === "rate_limited" ||
            (envelope.body.kind === "member-joined" && notAuthorized);
          if (retry) continue;
          yield* store.dequeue(queued.id, queued).pipe(Effect.ignore);
          // The home took this thread's leave: it goes no more, or it could follow a re-add.
          if (
            envelope.body.kind === "member-left" &&
            response.outcome === "delivered" &&
            response.receipt?.accepted === true
          ) {
            yield* leaveTaken(envelope).pipe(Effect.ignore);
          }
          if (
            envelope.body.kind === "result" &&
            response.outcome === "delivered" &&
            !notAuthorized
          ) {
            yield* store.putResultSent(envelope.body.taskId, now, envelope.id).pipe(Effect.ignore);
          }
          // A leave, cancel or run report refused while a share or binding is revoked goes again
          // on the next share, binding or reconnect, as one the channel refused; never on a timer.
          // Its requester ends the task itself once the relay says it can no longer hear from here.
          // A thread's own leave parked here goes again only as the leave still kept, if any.
          if (notAuthorized && RESENT_WHEN_REFUSED.has(envelope.body.kind)) {
            yield* store.parkRefused(envelope, now).pipe(Effect.ignore);
          }
          // A task the channel moved here after its caller stopped waiting: a refusal ends it.
          if (envelope.body.kind === "task") {
            const refusal = taskEnvelopeRefusal(envelope, response);
            if (refusal !== null) yield* Effect.forkIn(lateAnswer(refusal), serviceScope);
          }
          if (response.receipt?.requiresApproval !== undefined) {
            approvals.set(refKey(envelope.target), response.receipt.requiresApproval);
          }
        }
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to send linked-thread envelopes", { cause }),
      ),
      notCatchUp,
    );

  /** Sends the outbox without holding up the caller: taking an envelope never waits on the network. */
  const flushLater = Effect.forkIn(flushOutbox, serviceScope).pipe(Effect.asVoid);

  /** Sends a message on the open channel; false when it is closed or would not take it. */
  const sendOnChannel = (message: LinkChannelPort.LinkOutgoing) =>
    Effect.all([port.open, LinkCatchUp]).pipe(
      Effect.flatMap(([open, background]) =>
        open
          ? port.send(message, { background }).pipe(
              Effect.as(true),
              Effect.catchTags({
                LinkChannelError: (error) =>
                  Effect.logWarning("The message channel did not take a link message", {
                    type: message.type,
                    reason: error.reason,
                  }).pipe(Effect.as(false)),
              }),
            )
          : Effect.succeed(false),
      ),
    );

  /** The sender's latest activity in the group, newest last, as `link.activity` carries it. */
  const latestActivity = (linkId: LinkGroupId, member: LinkThreadRef) =>
    store.listActivity([linkId]).pipe(
      Effect.map((rows) =>
        rows
          .filter((row) => sameThread(row.member, member))
          .slice(0, LINK_ACTIVITY_PER_MEMBER)
          .map((row) => row.entry)
          .toReversed(),
      ),
      Effect.mapError(storeFailure),
    );

  /** Into the old outbox, for the relay's HTTP path; the retry timer wakes for it. */
  const enqueueLegacy = Effect.fn("LinkService.enqueueLegacy")(function* (
    envelope: RelayLinkEnvelope,
  ) {
    yield* store.enqueue(envelope, yield* nowMs).pipe(Effect.mapError(storeFailure));
    yield* Queue.offer(outboxFilled, undefined);
  });

  /** On the message channel while it is open; otherwise, or where it fails, in the outbox. */
  const enqueue = Effect.fn("LinkService.enqueue")(function* (
    envelope: RelayLinkEnvelope,
    options: { readonly flush?: boolean } & LinkOutgoingOptions = {},
  ) {
    const message =
      envelope.body.kind === "activity" && (yield* port.open)
        ? linkOutgoing(envelope, {
            ...options,
            entries: yield* latestActivity(envelope.linkId, envelope.sender),
          })
        : linkOutgoing(envelope, options);
    if (message !== null && (yield* sendOnChannel(message))) return;
    yield* enqueueLegacy(envelope);
    if (options.flush !== false) yield* flushOutbox;
  });

  const memberInfo = Effect.fn("LinkService.memberInfo")(function* (member: LinkMember) {
    const shell = isLocal(member) ? yield* threadShell(member.threadId) : null;
    return {
      environmentId: member.environmentId,
      threadId: member.threadId,
      purpose: member.purpose,
      title: (shell?.title ?? member.title ?? "").slice(0, 512),
      owner: member.owner ?? null,
    } satisfies RelayLinkMemberInfo;
  });

  /** The group as its home tells members, at `version`. */
  const groupView = Effect.fn("LinkService.groupView")(function* (
    group: Pick<LinkGroup, "name" | "status" | "members">,
    version: number,
  ) {
    return {
      linkName: group.name,
      status: group.status,
      members: yield* Effect.forEach(group.members, memberInfo),
      version,
    } satisfies LinkGroupView;
  });

  /**
   * Home to member: the group now, or `null` once the member is out of it. `legacy` answers a
   * member that asked the old way, the way it can take.
   */
  const sendView = Effect.fn("LinkService.sendView")(function* (
    linkId: LinkGroupId,
    speaker: LinkThreadRef,
    member: LinkThreadRef,
    view: LinkGroupView | null,
    removedAt?: number,
    options: { readonly legacy?: boolean } = {},
  ) {
    const target = { environmentId: member.environmentId, threadId: member.threadId };
    const sender = { environmentId, threadId: speaker.threadId };
    const put = (envelope: RelayLinkEnvelope, outgoing: LinkOutgoingOptions = {}) =>
      options.legacy === true
        ? enqueueLegacy(envelope)
        : enqueue(envelope, { flush: false, ...outgoing });
    if (view === null) {
      yield* store.dequeue(`joined:${linkId}:${refKey(member)}`).pipe(Effect.ignore);
      yield* put(
        {
          id: `left:${linkId}:${refKey(member)}`,
          linkId,
          sender,
          target,
          body: {
            kind: "member-left",
            reason: "user",
            // 0: no events recorded for the group; the member then goes by the view it holds.
            ...(removedAt === undefined || removedAt === 0 ? {} : { version: removedAt }),
          },
        },
        removedAt === undefined ? {} : { version: removedAt },
      );
      return;
    }
    // Back in the group: a leave still waiting to go is out of date.
    yield* store.dequeue(`left:${linkId}:${refKey(member)}`).pipe(Effect.ignore);
    yield* put({
      id: `joined:${linkId}:${refKey(member)}`,
      linkId,
      sender,
      target,
      body: {
        kind: "member-joined",
        linkName: view.linkName,
        status: view.status,
        members: [...view.members],
        version: view.version,
      },
    });
  });

  /** Tells remote members what changed. The first local member speaks for the home. */
  const syncMembers = Effect.fn("LinkService.syncMembers")(function* (
    before: LinkGroup | undefined,
    after: LinkGroup | undefined,
    version: number,
  ) {
    const linkId = (after ?? before)?.linkId;
    if (linkId === undefined) return false;
    const remoteAfter = (after?.members ?? []).filter((member) => !isLocal(member));
    const removed = (before?.members ?? []).filter(
      (member) =>
        !isLocal(member) && !remoteAfter.some((candidate) => sameThread(candidate, member)),
    );
    const speaker = (group: LinkGroup | undefined) =>
      group?.members.find((member) => isLocal(member));
    let queued = false;
    const afterSpeaker = speaker(after);
    if (after !== undefined && afterSpeaker !== undefined && remoteAfter.length > 0) {
      const view = yield* groupView(after, version);
      for (const member of remoteAfter) {
        yield* sendView(linkId, afterSpeaker, member, view);
        queued = true;
      }
    }
    const beforeSpeaker = speaker(before) ?? afterSpeaker;
    if (beforeSpeaker !== undefined) {
      for (const member of removed) {
        yield* sendView(linkId, beforeSpeaker, member, null, version);
        queued = true;
      }
    }
    return queued;
  });

  /** Commits a membership command; true when envelopes wait in the outbox for its caller to send. */
  const runCommand = Effect.fn("LinkService.runCommand")(function* (
    command: LinkCommand,
    groups: ReadonlyArray<LinkGroup>,
  ) {
    const before = groups.find((group) => group.linkId === command.linkId);
    const now = yield* DateTime.now;
    const decided = decideLinkCommand({ command, group: before, now });
    if (Result.isFailure(decided)) return yield* decided.failure;
    if (decided.success.length === 0) return false;
    // The home speaks for its group through a thread of its own: once none is left, it ends.
    const homeless =
      command.type === "link.member.remove" &&
      before !== undefined &&
      !decided.success.some((event) => event.type === "link.ended") &&
      !before.members.some(
        (member) => isLocal(member) && !sameThread(member, local(command.member.threadId)),
      ) &&
      isLocal(command.member);
    // Its own command id, so its event ids differ from the removal's.
    const ending = homeless
      ? decideLinkCommand({
          command: {
            type: "link.end",
            linkId: command.linkId,
            commandId: CommandId.make(`${command.commandId}:end`),
          },
          group: before,
          now,
        })
      : undefined;
    const events =
      ending !== undefined && Result.isSuccess(ending)
        ? [...decided.success, ...ending.success]
        : decided.success;
    // The change and the views it queues commit together, so a stop between them loses neither.
    const queued = yield* store
      .transaction(
        Effect.gen(function* () {
          const committed = yield* store.commit(events).pipe(Effect.mapError(storeFailure));
          const after = (yield* listGroups).find((group) => group.linkId === command.linkId);
          // Event sequences only grow, so the last one versions this view of the group.
          return yield* syncMembers(before, after, committed.at(-1)?.sequence ?? 0);
        }),
      )
      .pipe(Effect.mapError((error) => (error._tag === "LinkError" ? error : storeFailure(error))));
    yield* PubSub.publish(changes, undefined);
    return queued;
  });

  const userCommand = (build: (commandId: CommandId) => LinkCommand) =>
    writes
      .withPermits(1)(
        Effect.gen(function* () {
          const command = build(yield* newCommandId("user"));
          return yield* runCommand(command, yield* listGroups);
        }),
      )
      .pipe(Effect.flatMap((queued) => (queued ? flushOutbox : Effect.void)));

  const linkableThread = Effect.fn("LinkService.linkableThread")(function* (threadId: ThreadId) {
    const shell = yield* threadShell(threadId);
    if (shell === null) {
      return yield* new LinkError({
        code: "invalid_request",
        message: `Thread ${threadId} is archived, deleted or missing.`,
      });
    }
    // Delegated children answer to their parent; linking one would give it a second owner.
    // A side chat lives inside its parent the same way.
    if (shell.lineage.relationshipToParent === "subagent" || shell.lineage.sideChat === true) {
      return yield* new LinkError({
        code: "invalid_request",
        message: "Delegated child threads cannot join a link group.",
      });
    }
    yield* refuseGroupBotThread(threadId);
    return shell;
  });

  /** A member from user input: a thread here, or one in another environment (#21 phase 2). */
  const toMember = Effect.fn("LinkService.toMember")(function* (input: LinkMemberInput) {
    const memberEnvironment = input.environmentId ?? environmentId;
    if (memberEnvironment === environmentId) {
      yield* linkableThread(input.threadId);
      return { ...local(input.threadId), purpose: input.purpose } satisfies LinkMember;
    }
    return {
      environmentId: memberEnvironment,
      threadId: input.threadId,
      purpose: input.purpose,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.owner === undefined ? {} : { owner: input.owner }),
    } satisfies LinkMember;
  });

  const create = Effect.fn("LinkService.create")(function* (input: LinkCreateInput) {
    const members = yield* Effect.forEach(input.members, toMember);
    if (!members.some((member) => isLocal(member))) {
      return yield* new LinkError({
        code: "invalid_request",
        message: "A link group needs a thread in this environment.",
      });
    }
    const linkId = LinkGroupId.make(yield* newId("link"));
    yield* userCommand((commandId) => ({
      type: "link.create",
      commandId,
      linkId,
      name: input.name,
      members,
    }));
    return { linkId };
  });

  const setMember = Effect.fn("LinkService.setMember")(function* (input: LinkSetMemberInput) {
    const member = yield* toMember(input);
    yield* userCommand((commandId) => ({
      type: "link.member.set",
      commandId,
      linkId: input.linkId,
      member,
    }));
  });

  const removeMember = Effect.fn("LinkService.removeMember")(function* (
    input: LinkRemoveMemberInput,
  ) {
    yield* userCommand((commandId) => ({
      type: "link.member.remove",
      commandId,
      linkId: input.linkId,
      member: {
        environmentId: input.environmentId ?? environmentId,
        threadId: input.threadId,
      },
      reason: "user",
    }));
  });

  const groupCommand = (type: "link.pause" | "link.resume" | "link.end") =>
    Effect.fn(`LinkService.${type}`)(function* (input: LinkGroupInput) {
      yield* userCommand((commandId) => ({ type, commandId, linkId: input.linkId }));
    });

  const viewOfMembership = (membership: LinkStore.LinkRemoteMembership): GroupView => ({
    linkId: membership.linkId,
    name: membership.name,
    status: membership.status,
    members: membership.members.map((member) => ({
      environmentId: member.environmentId,
      threadId: member.threadId,
      purpose: member.purpose,
      title: member.title,
      ...(member.owner === null ? {} : { owner: member.owner }),
    })),
    membership,
  });

  /** Groups the thread belongs to, homed here or in another environment. */
  const callerViews = Effect.fn("LinkService.callerViews")(function* (threadId: ThreadId) {
    const me = local(threadId);
    const groups: Array<GroupView> = (yield* listGroups).filter((group) =>
      group.members.some((member) => sameThread(member, me)),
    );
    for (const membership of yield* listMemberships) {
      if (membership.threadId === threadId) groups.push(viewOfMembership(membership));
    }
    return groups;
  });

  /** Peers with what only the link context needs: the group, the ref, and whether it works. */
  const peerRows = Effect.fn("LinkService.peerRows")(function* (
    callerThreadId: ThreadId,
    options: { readonly views?: ReadonlyArray<GroupView>; readonly quick?: boolean } = {},
  ) {
    const me = local(callerThreadId);
    const views = options.views ?? (yield* callerViews(callerThreadId));
    const remote = views.flatMap((view) =>
      view.members.filter((member) => !isLocal(member) && !sameThread(member, me)),
    );
    // A turn does not wait long on fwai Connect; an unknown answer keeps the last status.
    const askPresence = (request: Parameters<typeof relay.presence>[0]) =>
      options.quick === true
        ? relay
            .presence(request)
            .pipe(Effect.timeoutOption("2 seconds"), Effect.map(Option.getOrNull))
        : relay.presence(request);
    const presence =
      remote.length === 0
        ? null
        : yield* askPresence({
            sender: me,
            targets: [
              ...new Map(
                remote.map((member) => [
                  refKey(member),
                  { environmentId: member.environmentId, threadId: member.threadId },
                ]),
              ).values(),
            ].slice(0, RELAY_LINK_PRESENCE_MAX_TARGETS),
          });
    const result: Array<{
      readonly linkId: LinkGroupId;
      readonly ref: LinkThreadRef;
      readonly peer: LinkPeer;
      /** Local peers only: a run is active. */
      readonly working: boolean;
      /** Whether the relay sees the peer; null when it did not answer. */
      readonly reachable: boolean | null;
    }> = [];
    for (const view of views) {
      for (const member of view.members) {
        if (sameThread(member, me)) continue;
        const ref = { environmentId: member.environmentId, threadId: member.threadId };
        const base = {
          peerId: linkPeerId(member.threadId),
          linkName: view.name,
          purpose: member.purpose,
          paused: view.status === "paused",
        };
        if (isLocal(member)) {
          const shell = yield* threadShell(member.threadId);
          if (shell === null) continue;
          const project = yield* projects
            .get(shell.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          result.push({
            linkId: view.linkId,
            ref,
            working: shell.activeRunId !== null,
            reachable: true,
            peer: {
              ...base,
              title: shell.title,
              location: "local",
              project: Option.match(project, { onNone: () => "", onSome: (row) => row.title }),
              online: true,
            },
          });
          continue;
        }
        const seen = presence?.peers.find((peer) => sameThread(peer, member));
        result.push({
          linkId: view.linkId,
          ref,
          working: false,
          reachable: presence === null ? null : seen?.online === true,
          peer: {
            ...base,
            title: member.title ?? "",
            location: "remote",
            project: "",
            online: seen?.online === true,
            environment: member.environmentId,
            owner: member.owner ?? null,
            requiresApproval:
              seen?.relation === "same_account" ? false : (approvals.get(refKey(member)) ?? true),
          },
        });
      }
    }
    return result;
  });

  const peers = Effect.fn("LinkService.peers")(function* (callerThreadId: ThreadId) {
    return (yield* peerRows(callerThreadId)).map((row) => row.peer);
  });

  // A peer in several of the caller's groups has one id; assign through a group that is not paused.
  const findPeer = (views: ReadonlyArray<GroupView>, callerThreadId: ThreadId, peerId: string) => {
    const me = local(callerThreadId);
    const wanted = peerId.trim();
    const matches = views.flatMap((view) =>
      view.members
        .filter((member) => !sameThread(member, me) && linkPeerId(member.threadId) === wanted)
        .map((member) => ({ view, member })),
    );
    return matches.find(({ view }) => view.status !== "paused") ?? matches[0];
  };

  const unknownPeer = (
    views: ReadonlyArray<GroupView>,
    callerThreadId: ThreadId,
    peerId: string,
  ) => {
    const me = local(callerThreadId);
    const peers = [
      ...new Set(
        views.flatMap((view) =>
          view.members
            .filter((member) => !sameThread(member, me))
            .map((member) => linkPeerId(member.threadId)),
        ),
      ),
    ];
    return notAPeer(
      peers.length === 0
        ? "This thread is in no link group."
        : `No peer "${peerId}" here. Use a peerId exactly as listed: ${peers.join(", ")}.`,
    );
  };

  const resolvePeer = Effect.fn("LinkService.resolvePeer")(function* (
    callerThreadId: ThreadId,
    peerId: string,
  ) {
    const views = yield* callerViews(callerThreadId);
    const found = findPeer(views, callerThreadId, peerId);
    if (found === undefined) return yield* unknownPeer(views, callerThreadId, peerId);
    return { environmentId: found.member.environmentId, threadId: found.member.threadId };
  });

  /**
   * The requester's record of a task, or why there is none: "missing" when the thread has no such
   * task (a remote requester's record lives in its own environment), "unreadable" when reading failed.
   */
  const readTaskRecord = (
    row: LinkStore.LinkTaskIndexRow,
  ): Effect.Effect<OrchestrationV2Subagent | "missing" | "unreadable"> =>
    isLocal(row.requester)
      ? orchestrator.getThreadRecords(row.requester.threadId, ["subagents"]).pipe(
          Effect.map(
            ({ subagents }) => subagents.find((task) => task.id === row.taskId) ?? "missing",
          ),
          Effect.orElseSucceed(() => "unreadable" as const),
        )
      : Effect.succeed("missing");

  const taskRecord = (row: LinkStore.LinkTaskIndexRow) =>
    readTaskRecord(row).pipe(Effect.map((task) => (typeof task === "string" ? undefined : task)));

  const assigneeRun = (row: LinkStore.LinkTaskIndexRow) =>
    orchestrator.getThreadRecords(row.assignee.threadId, ["runs"]).pipe(
      Effect.map(({ runs }) => runs.filter((run) => run.linkTask?.taskId === row.taskId)),
      Effect.map((runs) => runs.toSorted((left, right) => right.ordinal - left.ordinal)[0]),
      Effect.mapError(orchestrationFailure),
    );

  /** Tasks sent on the message channel that have no conclusion yet. */
  const pendingTaskIds = port.pending.pipe(
    Effect.map((markers) => new Set<string>(markers.map((marker) => marker.taskId))),
  );

  /**
   * Whether a task is unfinished: by the requester's record, or by the run when that is remote.
   * An intent with no record yet is open while it is being sent or its marker waits for an answer.
   */
  const rowOpen = Effect.fn("LinkService.rowOpen")(function* (
    row: LinkStore.LinkTaskIndexRow,
    pending: ReadonlySet<string>,
  ) {
    if (inFlight.has(row.taskId)) return true;
    if (isLocal(row.requester)) {
      const task = yield* readTaskRecord(row);
      if (task === "missing") return pending.has(row.taskId);
      return task === "unreadable" || isOpen(task);
    }
    const run = yield* assigneeRun(row).pipe(Effect.orElseSucceed(() => undefined));
    return run !== undefined && !isTerminalRun(run);
  });

  /** Threads with unfinished work on the chain: they wait on it, so assigning to one is a cycle. */
  const waitingThreads = Effect.fn("LinkService.waitingThreads")(function* (chainId: LinkChainId) {
    const waiting = new Set<ThreadId>();
    const tasks = yield* store.chainTasks(chainId).pipe(Effect.mapError(storeFailure));
    const pending = yield* pendingTaskIds;
    for (const row of tasks) {
      if (!(yield* rowOpen(row, pending))) continue;
      waiting.add(row.requester.threadId);
      waiting.add(row.assignee.threadId);
    }
    return waiting;
  });

  /** A remote assignment whose intent row is written and whose answer is still to come. */
  interface SentAssignment {
    readonly envelope: LinkAssignEnvelope;
    readonly row: LinkStore.LinkTaskIndexRow;
    /** The group as its home holds it, when the requester's thread is at the home. */
    readonly view?: LinkGroupView;
  }

  /**
   * Under `writes`: the checks, then either the whole local assignment or a remote one's intent
   * row. Nothing here waits on the network.
   */
  const prepareAssignment = Effect.fn("LinkService.prepareAssignment")(function* (input: {
    readonly callerThreadId: ThreadId;
    readonly peerId: string;
    readonly task: string;
    readonly callerRun?: LinkAssignCallerRun;
  }) {
    return yield* writes.withPermits(1)(
      Effect.gen(function* () {
        yield* refuseGroupBotThread(input.callerThreadId);
        const views = yield* callerViews(input.callerThreadId);
        const found = findPeer(views, input.callerThreadId, input.peerId);
        if (found === undefined)
          return yield* unknownPeer(views, input.callerThreadId, input.peerId);
        if (isLocal(found.member) && (yield* threadShell(found.member.threadId)) === null) {
          return yield* notAPeer("That peer's thread is archived or deleted.");
        }
        if (isLocal(found.member)) yield* refuseGroupBotThread(found.member.threadId);
        const caller = yield* orchestrator
          .getThreadRecords(input.callerThreadId, ["runs", "subagents", "messages"], {
            messageRoles: ["user"],
          })
          .pipe(Effect.mapError(orchestrationFailure));
        const run = caller.runs
          .filter(isActiveRun)
          .toSorted((left, right) => right.ordinal - left.ordinal)[0];
        if (run === undefined || run.rootNodeId === null) {
          return yield* new LinkError({
            code: "not_active",
            message: "Assigning work needs an active turn in the calling thread.",
          });
        }
        const chain = resolveCallerChain({
          threadId: input.callerThreadId,
          run,
          runs: caller.runs,
          subagents: caller.subagents,
          messages: caller.messages,
        });
        const actingAccountId = run.actingAccountId ?? input.callerRun?.actingAccountId;
        const runCeilings = [run.runtimeModeCeiling, input.callerRun?.runtimeModeCeiling].filter(
          (mode): mode is RuntimeMode => mode !== undefined,
        );
        const runtimeModeCeiling =
          runCeilings.length === 0
            ? undefined
            : runCeilings.reduce((left, right) => narrowerRuntimeMode(left, right));
        const originBotDeliveryId = run.originBotDeliveryId ?? input.callerRun?.originBotDeliveryId;
        // Another environment cannot hold a group chat request's run to it.
        if (originBotDeliveryId !== undefined && !isLocal(found.member)) {
          return yield* notAuthorized(
            "Work a group chat started cannot assign tasks to a thread in another environment.",
          );
        }
        const createdAtMs = yield* nowMs;
        const decided = decideLinkAssignment({
          group: found.view,
          caller: local(input.callerThreadId),
          target: found.member,
          chain,
          chainStopped: yield* store
            .isChainStopped(chain.chainId)
            .pipe(Effect.mapError(storeFailure)),
          waitingThreads: yield* waitingThreads(chain.chainId),
          recentGroupTasks: (yield* store
            .tasksSince(createdAtMs - LINK_RATE_LIMIT.windowMs, found.view.linkId)
            .pipe(Effect.mapError(storeFailure))).length,
        });
        if (Result.isFailure(decided)) return yield* decided.failure;
        const callerMember = found.view.members.find((member) =>
          sameThread(member, local(input.callerThreadId)),
        );
        const callerProject = yield* projects
          .get(caller.thread.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const assignee = {
          environmentId: found.member.environmentId,
          threadId: found.member.threadId,
        };
        const envelope: LinkAssignEnvelope = {
          commandId: yield* newCommandId("assign"),
          requester: local(input.callerThreadId),
          requesterRunId: run.id,
          requesterNodeId: run.rootNodeId,
          requesterRuntimeMode: narrowerRuntimeMode(caller.thread.runtimeMode, runtimeModeCeiling),
          ...(actingAccountId === undefined ? {} : { requesterActingAccountId: actingAccountId }),
          ...(runtimeModeCeiling === undefined
            ? {}
            : { requesterRuntimeModeCeiling: runtimeModeCeiling }),
          ...(originBotDeliveryId === undefined
            ? {}
            : { requesterOriginBotDeliveryId: originBotDeliveryId }),
          assignee,
          task: input.task,
          link: decided.success,
          sender: {
            threadTitle: caller.thread.title,
            projectTitle: Option.match(callerProject, {
              onNone: () => "unknown",
              onSome: (row) => row.title,
            }),
            purpose: callerMember?.purpose ?? "",
          },
        };
        const row = (taskId: NodeId): LinkStore.LinkTaskIndexRow => ({
          taskId,
          linkId: found.view.linkId,
          chainId: decided.success.chainId,
          parentTaskId: decided.success.parentTaskId,
          hop: decided.success.hop,
          requester: local(input.callerThreadId),
          assignee,
          createdAtMs,
        });
        if (isLocal(assignee)) {
          const taskId = yield* assignLocal(envelope);
          yield* store.recordTask(row(taskId)).pipe(Effect.mapError(storeFailure));
          return { kind: "assigned", taskId } as const;
        }
        // A task from the home carries the group, so a view still on its way cannot refuse it.
        const view =
          found.view.membership === undefined && (yield* port.open)
            ? yield* groupView(
                found.view,
                (yield* store.groupVersions(found.view.linkId).pipe(Effect.mapError(storeFailure)))
                  .version,
              )
            : undefined;
        // The intent lands before anything is sent: a crash before the answer still calls it back.
        const intent = row(NodeId.make(yield* newId("link-task")));
        inFlight.set(intent.taskId, input.task);
        yield* store.recordTask(intent).pipe(
          Effect.mapError(storeFailure),
          Effect.onError(() => Effect.sync(() => inFlight.delete(intent.taskId))),
        );
        return {
          kind: "sent",
          envelope,
          row: intent,
          ...(view === undefined ? {} : { view }),
        } as const;
      }),
    );
  });

  /** Asks the relay, then sends. Holds no lock: the peer may be assigning back meanwhile. */
  const deliverAssignment = Effect.fn("LinkService.deliverAssignment")(function* (
    sent: SentAssignment,
  ) {
    const { envelope, row } = sent;
    const refusal = linkAssignPresenceRefusal(
      yield* relay.presence({ sender: envelope.requester, targets: [envelope.assignee] }),
      envelope.assignee,
    );
    // Not sent, so there is nothing to call back.
    if (refusal !== null) return { kind: "refused", error: refusal } satisfies LinkAssignOutcome;
    const task = {
      taskId: row.taskId,
      chainId: envelope.link.chainId,
      hop: envelope.link.hop,
      parentTaskId: envelope.link.parentTaskId,
      text: envelope.task,
      sender: envelope.sender,
      requesterRuntimeMode: envelope.requesterRuntimeMode,
    };
    if (yield* port.open) {
      const answer = yield* sendTaskOnChannel(sent, task);
      if (answer === null) return { kind: "queued" } satisfies LinkAssignOutcome;
      if (answer !== "unsupported") return linkAnswerOutcome(answer);
      // The peer cannot take the channel: the old way, in this same call, with no deadline.
      yield* port.clearPending(row.taskId);
    }
    // A membership view still waiting to be delivered must land before the task does.
    yield* flushOutbox;
    const response = yield* relay.send({
      id: `task:${row.taskId}`,
      linkId: envelope.link.linkId,
      sender: envelope.requester,
      target: envelope.assignee,
      body: { kind: "task", ...task },
    });
    return linkAssignOutcome(response);
  });

  /**
   * `link.task` with its intent, "no conclusion yet" marker and outbox row in one transaction,
   * then the wait for the answer. "unsupported" where the channel would not take it.
   */
  const sendTaskOnChannel = Effect.fn("LinkService.sendTaskOnChannel")(function* (
    sent: SentAssignment,
    task: LinkTaskFields,
  ) {
    const { envelope, row } = sent;
    const pending = yield* port
      .sendTask({
        task: {
          linkId: envelope.link.linkId,
          sender: envelope.requester,
          target: envelope.assignee,
          task,
        },
        ...(sent.view === undefined ? {} : { view: sent.view }),
        record: store.recordTask(row),
      })
      .pipe(
        Effect.asSome,
        Effect.catchCause((cause) =>
          Effect.logWarning("The message channel did not take a linked task", { cause }).pipe(
            Effect.as(Option.none()),
          ),
        ),
      );
    if (Option.isNone(pending)) return "unsupported" as const;
    yield* scheduleDeadline(row.taskId, yield* nowMs);
    return yield* pending.value.answer(CHANNEL_ANSWER_WAIT);
  });

  const cancelEnvelope = (
    row: LinkStore.LinkTaskIndexRow,
    stoppedBy: string,
  ): RelayLinkEnvelope => ({
    id: `cancel:${row.taskId}`,
    linkId: row.linkId,
    sender: row.requester,
    target: row.assignee,
    body: { kind: "cancel", taskId: row.taskId, stoppedBy },
  });

  /**
   * Under `writes` again: records a task the peer took, or one a silent peer may still take (shown
   * queued until its deadline), or drops the intent and calls it back.
   */
  const settleAssignment = Effect.fn("LinkService.settleAssignment")(function* (
    sent: SentAssignment,
    given: LinkAssignOutcome,
  ) {
    const { envelope, row } = sent;
    let calledBack = false;
    // Queued before the intent goes, so a crash in between still calls the task back.
    const callBack = Effect.fn("LinkService.callBack")(function* (stoppedBy: string) {
      yield* enqueue(cancelEnvelope(row, stoppedBy), { flush: false });
      calledBack = true;
      yield* store.deleteTask(row.taskId).pipe(Effect.mapError(storeFailure));
      yield* port.clearPending(row.taskId);
    });
    return yield* writes
      .withPermits(1)(
        Effect.gen(function* () {
          // An answer that came just after the wait ended decides instead of the silence.
          const late = lateAnswers.get(row.taskId);
          lateAnswers.delete(row.taskId);
          const outcome =
            given.kind === "queued" && late !== undefined ? linkAnswerOutcome(late) : given;
          // Only silence keeps the "no conclusion yet" marker, and with it the deadline.
          if (outcome.kind !== "queued") yield* port.clearPending(row.taskId);
          if (outcome.kind === "refused") {
            yield* store.deleteTask(row.taskId).pipe(Effect.mapError(storeFailure));
            return yield* outcome.error;
          }
          if (outcome.kind === "unknown") {
            yield* callBack(UNCONFIRMED_STOPPER);
            return yield* outcome.error;
          }
          if (outcome.kind === "accepted" && outcome.requiresApproval !== undefined) {
            approvals.set(refKey(envelope.assignee), outcome.requiresApproval);
          }
          // Stopped while the peer was deciding, or before a silent peer answered: the stop
          // skipped it, so it is called back here.
          const stoppedBy = yield* store
            .chainStoppedBy(row.chainId)
            .pipe(Effect.mapError(storeFailure));
          if (stoppedBy !== null) {
            yield* callBack(stoppedBy);
            return yield* new LinkError({
              code: "chain_stopped",
              message:
                "This work was stopped by a person. Do not reassign it; tell your user it was stopped.",
            });
          }
          yield* orchestrator
            .dispatch({
              type: "link_task.assign",
              commandId: envelope.commandId,
              remote: "assignee",
              taskId: row.taskId,
              requester: envelope.requester,
              requesterRunId: envelope.requesterRunId,
              requesterNodeId: envelope.requesterNodeId,
              assignee: envelope.assignee,
              task: envelope.task,
              link: envelope.link,
              sender: envelope.sender,
            })
            .pipe(
              Effect.mapError(orchestrationFailure),
              // The peer already queued it; take it back so nothing runs without a requester.
              Effect.tapError(() => callBack(UNRECORDED_STOPPER).pipe(Effect.ignore)),
            );
          // States that came while it settled, in order; the flight clears in the same step that
          // finds none left, so a later state takes the ordinary path and none falls between.
          while (true) {
            const early = earlyStates.get(row.taskId);
            earlyStates.delete(row.taskId);
            if (early === undefined) {
              inFlight.delete(row.taskId);
              break;
            }
            yield* orchestrator
              .applyRemoteLinkUpdate(row.requester.threadId, row.taskId, {
                type: "state",
                state: early,
              })
              .pipe(Effect.ignore);
          }
          return row.taskId;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlight.delete(row.taskId);
              earlyStates.delete(row.taskId);
            }),
          ),
        ),
      )
      .pipe(Effect.ensuring(Effect.suspend(() => (calledBack ? flushLater : Effect.void))));
  });

  const assign = Effect.fn("LinkService.assign")(function* (input: {
    readonly callerThreadId: ThreadId;
    readonly peerId: string;
    readonly task: string;
    /**
     * What the calling MCP request was held to (`/mcp` auth's caller run): a run on a credential
     * another account's run reached acts for that account, under the stricter ceiling.
     */
    readonly callerRun?: LinkAssignCallerRun;
  }) {
    // Only the wait for the peer can be interrupted; whatever ends it, the intent is settled.
    const taskId = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const prepared = yield* prepareAssignment(input);
        if (prepared.kind === "assigned") return prepared.taskId;
        const outcome = yield* restore(deliverAssignment(prepared)).pipe(
          Effect.onError(() =>
            settleAssignment(prepared, { kind: "unknown", error: peerOffline() }).pipe(
              Effect.ignore,
            ),
          ),
        );
        return yield* settleAssignment(prepared, outcome);
      }),
    );
    return { taskId, peerId: input.peerId };
  });

  const assignLocal = (envelope: LinkAssignEnvelope) =>
    orchestrator
      .dispatch({
        type: "link_task.assign",
        commandId: envelope.commandId,
        requester: envelope.requester,
        requesterRunId: envelope.requesterRunId,
        requesterNodeId: envelope.requesterNodeId,
        assignee: envelope.assignee,
        task: envelope.task,
        link: envelope.link,
        sender: envelope.sender,
        ...(envelope.requesterActingAccountId === undefined
          ? {}
          : { actingAccountId: envelope.requesterActingAccountId }),
        ...(envelope.requesterRuntimeModeCeiling === undefined
          ? {}
          : { runtimeModeCeiling: envelope.requesterRuntimeModeCeiling }),
        ...(envelope.requesterOriginBotDeliveryId === undefined
          ? {}
          : { originBotDeliveryId: envelope.requesterOriginBotDeliveryId }),
      })
      .pipe(
        Effect.mapError(orchestrationFailure),
        Effect.flatMap((result) => {
          const created = result.storedEvents.find(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.threadId === envelope.requester.threadId,
          );
          return created === undefined
            ? Effect.fail(orchestrationFailure("The task was not recorded."))
            : Effect.succeed(created.event.nodeId as NodeId);
        }),
      );

  const cancelLocal = Effect.fn("LinkDelivery.cancelLocal")(
    function* (row: LinkStore.LinkTaskIndexRow) {
      const run = yield* assigneeRun(row);
      if (run === undefined) return;
      const commandId = CommandId.make(`link:cancel:${row.taskId}:${run.id}`);
      if (run.status === "queued") {
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId,
          threadId: row.assignee.threadId,
          runId: run.id,
        });
      } else if (isActiveRun(run)) {
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId,
          threadId: row.assignee.threadId,
          runId: run.id,
          reason: "Linked task stopped",
        });
      }
    },
    (effect) => effect.pipe(Effect.mapError(orchestrationFailure), Effect.asVoid),
  );

  const delivery: LinkDelivery = {
    result: (row) =>
      isLocal(row.requester) && isLocal(row.assignee)
        ? assigneeRun(row).pipe(
            Effect.flatMap((run) =>
              run === undefined
                ? Effect.void
                : orchestrator
                    .finalizeLinkTask(row.requester.threadId, row.assignee.threadId, run.id)
                    .pipe(Effect.mapError(orchestrationFailure)),
            ),
          )
        : !isLocal(row.requester)
          ? assigneeRun(row).pipe(
              Effect.flatMap((run) =>
                run === undefined ? Effect.void : returnRemoteResult(row.assignee.threadId, run.id),
              ),
            )
          : Effect.void,
    cancel: (row, stoppedBy) =>
      isLocal(row.assignee)
        ? cancelLocal(row)
        : Effect.gen(function* () {
            // Sent once the caller lets go of `writes`.
            yield* enqueue(cancelEnvelope(row, stoppedBy), { flush: false });
            if (isLocal(row.requester)) yield* port.clearPending(row.taskId);
            // The requester learns at once; whatever the peer reports later is ignored.
            if (isLocal(row.requester)) {
              yield* orchestrator
                .applyRemoteLinkUpdate(row.requester.threadId, row.taskId, {
                  type: "result",
                  outcome: "stopped",
                  text: "",
                  stoppedBy,
                })
                .pipe(Effect.mapError(orchestrationFailure));
            }
          }),
  };

  /** Stops a task here and every task derived from it, wherever they run. */
  const stopSubtree = Effect.fn("LinkService.stopSubtree")(function* (
    root: LinkStore.LinkTaskIndexRow,
    stoppedBy: string,
    options: { readonly stopChain?: boolean } = {},
  ) {
    if (options.stopChain !== false) {
      yield* store
        .stopChain({
          chainId: root.chainId,
          stoppedBy,
          stoppedAt: DateTime.formatIso(yield* DateTime.now),
        })
        .pipe(Effect.mapError(storeFailure));
    }
    const chain = yield* store.chainTasks(root.chainId).pipe(Effect.mapError(storeFailure));
    // Top-down, so each assignee is interrupted before its own tasks' results could wake it.
    const subtree: Array<LinkStore.LinkTaskIndexRow> = [root];
    for (let index = 0; index < subtree.length; index++) {
      const parent = subtree[index]!;
      subtree.push(...chain.filter((row) => row.parentTaskId === parent.taskId));
    }
    // A task still waiting on its peer's answer has no record yet; settling it calls it back.
    const settled = subtree.filter((row) => !inFlight.has(row.taskId));
    for (const row of settled) {
      if (!isLocal(row.requester)) continue;
      yield* orchestrator
        .dispatch({
          type: "link_task.mark-stopped",
          commandId: CommandId.make(`link:mark-stopped:${row.taskId}`),
          requesterThreadId: row.requester.threadId,
          taskId: row.taskId,
          stoppedBy,
        })
        .pipe(Effect.ignore);
    }
    for (const row of settled) yield* delivery.cancel(row, stoppedBy);
  });

  const stopTask = Effect.fn("LinkService.stopTask")(function* (input: {
    readonly requesterThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly stoppedBy: string;
  }) {
    yield* writes
      .withPermits(1)(
        Effect.gen(function* () {
          const root = yield* store.getTask(input.taskId).pipe(Effect.mapError(storeFailure));
          if (root === null || root.requester.threadId !== input.requesterThreadId) {
            return yield* new LinkError({
              code: "not_found",
              message: `Link task ${input.taskId} does not belong to thread ${input.requesterThreadId}.`,
            });
          }
          yield* stopSubtree(root, input.stoppedBy);
        }),
      )
      .pipe(Effect.ensuring(flushOutbox));
  });

  const stopTaskIfLinked = Effect.fn("LinkService.stopTaskIfLinked")(function* (input: {
    readonly requesterThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly stoppedBy: string;
  }) {
    const row = yield* store.getTask(input.taskId).pipe(Effect.mapError(storeFailure));
    if (row === null || row.requester.threadId !== input.requesterThreadId) return null;
    const before = yield* taskRecord(row);
    yield* stopTask(input);
    return before === undefined || isOpen(before) ? "running" : before.status;
  });

  const getChain = Effect.fn("LinkService.getChain")(function* (chainId: LinkChainId) {
    const rows = yield* store.chainTasks(chainId).pipe(Effect.mapError(storeFailure));
    // Someone looking asks once, in the background: who is away, and where each task taken is.
    yield* Effect.forkIn(checkRemoteTasks(rows, { ask: true }), serviceScope);
    const pending = yield* pendingTaskIds;
    const tasks: Array<LinkChainTask> = [];
    for (const row of rows) {
      const task = yield* taskRecord(row);
      // A task from another environment has no record here; its run tells how it goes.
      const run =
        task === undefined && isLocal(row.assignee)
          ? yield* assigneeRun(row).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      tasks.push({
        taskId: row.taskId,
        linkId: row.linkId,
        hop: row.hop,
        parentTaskId: row.parentTaskId,
        requester: row.requester,
        assignee: row.assignee,
        prompt: task?.prompt ?? inFlight.get(row.taskId) ?? "",
        status:
          inFlight.has(row.taskId) || (task === undefined && pending.has(row.taskId))
            ? "queued"
            : task === undefined && run !== undefined
              ? runTaskStatus(run)
              : chainTaskStatus(task),
        stoppedBy: task?.link?.stoppedBy ?? null,
        result: chainTaskResult(task?.result),
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.createdAtMs)),
      });
    }
    return {
      chainId,
      stopped: yield* store.isChainStopped(chainId).pipe(Effect.mapError(storeFailure)),
      tasks,
    };
  });

  const principalOf = (delivery: RelayLinkDelivery): AuthAccountPrincipal => ({
    accountId: delivery.actingAccountId,
    organization: delivery.actingOrganization,
    shareIds: [],
  });

  /**
   * Across accounts the acting account must reach the thread through this environment's own
   * shares, as a collaborator session would (#20). The broadest matching share decides approval.
   */
  const remoteAccess = Effect.fn("LinkService.remoteAccess")(function* (
    delivery: RelayLinkDelivery,
    threadId: ThreadId,
    need: "collaborator" | "any",
  ) {
    if (delivery.relation === "same_account") return { requiresApproval: false };
    const { thread } = yield* orchestrator
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(orchestrationFailure));
    const principal = principalOf(delivery);
    const access = threadAccessFor(principal, thread);
    if (access === null || (need === "collaborator" && access !== "collaborator")) {
      return yield* notAuthorized("This thread is not shared with that account as a collaborator.");
    }
    return { requiresApproval: collaboratorRunNeedsApproval(principal, thread.shares) };
  });

  /** The group as this environment knows it, if both threads are in it. */
  const viewWith = Effect.fn("LinkService.viewWith")(function* (
    linkId: LinkGroupId,
    target: LinkThreadRef,
    other: LinkThreadRef,
  ) {
    const home = (yield* listGroups).find((group) => group.linkId === linkId);
    const views: Array<GroupView> =
      home === undefined
        ? (yield* listMemberships)
            .filter(
              (membership) =>
                membership.linkId === linkId && membership.threadId === target.threadId,
            )
            .map(viewOfMembership)
        : [home];
    return views.find(
      (view) =>
        view.members.some((member) => sameThread(member, target)) &&
        view.members.some((member) => sameThread(member, other)),
    );
  });

  /**
   * The run this environment already started for a task from that requester. A task delivered
   * again (its first answer lost, or this environment stopped before recording it) finds it here.
   */
  const existingTaskRun = (
    assigneeThreadId: ThreadId,
    taskId: NodeId,
    requester: LinkThreadRef,
  ): Effect.Effect<OrchestrationV2Run | undefined> =>
    orchestrator.getThreadRecords(assigneeThreadId, ["runs"]).pipe(
      Effect.map(({ runs }) =>
        runs
          .filter(
            (run) =>
              run.linkTask?.taskId === taskId && sameThread(run.linkTask.requester, requester),
          )
          .toSorted((left, right) => right.ordinal - left.ordinal)
          .at(0),
      ),
      // Unread, the task goes through the checks; its command id keeps a second run from starting.
      Effect.orElseSucceed(() => undefined),
    );

  const receivedTaskRow = (
    delivery: RelayLinkDelivery,
    body: Extract<RelayLinkEnvelopeBody, { readonly kind: "task" }>,
  ) =>
    nowMs.pipe(
      Effect.map((createdAtMs): LinkStore.LinkTaskIndexRow => ({
        taskId: body.taskId,
        linkId: delivery.linkId,
        chainId: body.chainId,
        parentTaskId: body.parentTaskId,
        hop: body.hop,
        requester: delivery.sender,
        assignee: local(delivery.target.threadId),
        createdAtMs,
      })),
    );

  /** A task this environment already runs: recorded again and answered as before; else null. */
  const takenAgain = Effect.fn("LinkService.takenAgain")(function* (
    delivery: RelayLinkDelivery,
    body: Extract<RelayLinkEnvelopeBody, { readonly kind: "task" }>,
  ) {
    const targetThreadId = delivery.target.threadId;
    if ((yield* existingTaskRun(targetThreadId, body.taskId, delivery.sender)) === undefined) {
      return null;
    }
    yield* store
      .recordTask(yield* receivedTaskRow(delivery, body))
      .pipe(Effect.mapError(storeFailure));
    const access = yield* remoteAccess(delivery, targetThreadId, "collaborator").pipe(
      Effect.orElseSucceed(() => ({ requiresApproval: true })),
    );
    return { accepted: true, requiresApproval: access.requiresApproval } satisfies RelayLinkReceipt;
  });

  const receiveTask = Effect.fn("LinkService.receiveTask")(function* (
    delivery: RelayLinkDelivery,
    body: Extract<RelayLinkEnvelopeBody, { readonly kind: "task" }>,
  ) {
    const targetThreadId = delivery.target.threadId;
    const taskRow = yield* receivedTaskRow(delivery, body);
    // Already taken: the same answer again, before any check could call it a cycle.
    const again = yield* takenAgain(delivery, body);
    if (again !== null) return again;
    const shell = yield* threadShell(targetThreadId);
    if (
      shell === null ||
      shell.lineage.relationshipToParent === "subagent" ||
      (yield* isGroupBotThread(targetThreadId))
    ) {
      return yield* notAPeer("That thread cannot take tasks.");
    }
    const access = yield* remoteAccess(delivery, targetThreadId, "collaborator");
    const view = yield* viewWith(delivery.linkId, local(targetThreadId), delivery.sender);
    if (view === undefined) return yield* notAPeer();
    if (view.status === "paused") {
      return yield* new LinkError({
        code: "link_paused",
        message: `Link group "${view.name}" is paused and accepts no new tasks.`,
      });
    }
    if (body.hop > LINK_MAX_HOPS) {
      return yield* new LinkError({
        code: "hop_limit",
        message: `This chain may cross at most ${LINK_MAX_HOPS} threads.`,
      });
    }
    if (yield* store.isChainStopped(body.chainId).pipe(Effect.mapError(storeFailure))) {
      return yield* new LinkError({
        code: "chain_stopped",
        message: "This work was stopped by a person here. Do not reassign it.",
      });
    }
    if ((yield* waitingThreads(body.chainId)).has(targetThreadId)) {
      return yield* new LinkError({
        code: "cycle",
        message: "That thread is already waiting on this chain of work.",
      });
    }
    const ceiling = access.requiresApproval
      ? narrowerRuntimeMode(body.requesterRuntimeMode, "approval-required")
      : body.requesterRuntimeMode;
    yield* orchestrator
      .dispatch({
        type: "link_task.assign",
        commandId: CommandId.make(`link:remote-task:${body.taskId}`),
        remote: "requester",
        taskId: body.taskId,
        requester: delivery.sender,
        assignee: local(targetThreadId),
        task: body.text,
        link: {
          linkId: delivery.linkId,
          chainId: body.chainId,
          hop: body.hop,
          parentTaskId: body.parentTaskId,
        },
        // Who is asking is the relay's word, never the sender's.
        sender: {
          threadTitle: body.sender.threadTitle,
          projectTitle: body.sender.projectTitle,
          purpose: body.sender.purpose,
          remote: {
            environmentId: delivery.sender.environmentId,
            accountId: delivery.actingAccountId,
            owner:
              view.members.find((member) => sameThread(member, delivery.sender))?.owner ?? null,
          },
        },
        runtimeModeCeiling: ceiling,
        // The same account's other environment is the owner here.
        ...(delivery.relation === "shared" ? { actingAccountId: delivery.actingAccountId } : {}),
      })
      .pipe(Effect.mapError(orchestrationFailure));
    yield* store.recordTask(taskRow).pipe(Effect.mapError(storeFailure));
    return { accepted: true, requiresApproval: access.requiresApproval } satisfies RelayLinkReceipt;
  });

  /** A task this environment's thread assigned, answered by the thread it went to. */
  const requestedTask = Effect.fn("LinkService.requestedTask")(function* (
    delivery: RelayLinkDelivery,
    taskId: NodeId,
  ) {
    const row = yield* store.getTask(taskId).pipe(Effect.mapError(storeFailure));
    if (row === null || !isLocal(row.requester) || !sameThread(row.assignee, delivery.sender)) {
      return yield* notAPeer("No such task went to that thread.");
    }
    return row;
  });

  /**
   * A run still going reports on a task this thread has no record of, e.g. one a power loss rolled
   * back after it went out: the run is called back, so nobody works for a requester that forgot it.
   */
  const disown = Effect.fn("LinkService.disown")(
    function* (delivery: RelayLinkDelivery, taskId: NodeId) {
      if (!isLocal(delivery.target)) return;
      if ((yield* store.getTask(taskId).pipe(Effect.mapError(storeFailure))) !== null) return;
      yield* enqueue(
        {
          id: `cancel:${taskId}`,
          linkId: delivery.linkId,
          sender: delivery.target,
          target: delivery.sender,
          body: { kind: "cancel", taskId, stoppedBy: UNRECORDED_STOPPER },
        },
        { flush: false },
      );
      yield* flushLater;
    },
    (effect, _delivery, _taskId) =>
      effect.pipe(
        Effect.catchCause(logCause("Failed to call back a run this thread has no record of")),
      ),
  );

  /** The task a cancel names: its row, or the run this environment started before recording it. */
  const cancelledTask = Effect.fn("LinkService.cancelledTask")(function* (
    delivery: RelayLinkDelivery,
    taskId: NodeId,
  ) {
    const row = yield* store.getTask(taskId).pipe(Effect.mapError(storeFailure));
    if (row !== null) {
      return isLocal(row.assignee) && sameThread(row.requester, delivery.sender) ? row : null;
    }
    const run = yield* existingTaskRun(delivery.target.threadId, taskId, delivery.sender);
    if (run?.linkTask === undefined) return null;
    return {
      taskId,
      linkId: run.linkTask.linkId,
      chainId: run.linkTask.chainId,
      // Only the tasks derived from this one matter to a stop, and they name it themselves.
      parentTaskId: null,
      hop: run.linkTask.hop,
      requester: run.linkTask.requester,
      assignee: local(delivery.target.threadId),
      createdAtMs: yield* nowMs,
    } satisfies LinkStore.LinkTaskIndexRow;
  });

  /**
   * A requester asks after a task it handed to this thread. The run here reports it again; a task
   * this environment holds no trace of (rolled back by a power loss, its thread deleted) goes back
   * failed and is never started. A read that fails answers nothing: the requester asks again.
   */
  const answerAsk = Effect.fn("LinkService.answerAsk")(function* (
    delivery: RelayLinkDelivery,
    taskId: NodeId,
  ) {
    const threadId = delivery.target.threadId;
    // Under the same hold as taking a task, so one being taken is found.
    const found = yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const row = yield* store.getTask(taskId).pipe(Effect.mapError(storeFailure));
        if (
          row !== null &&
          !(isLocal(row.assignee) && sameThread(row.requester, delivery.sender))
        ) {
          return "foreign" as const;
        }
        const shell = yield* orchestrator
          .getThreadShell(threadId)
          .pipe(Effect.mapError(orchestrationFailure));
        if (shell === null || shell.deletedAt !== null) return "lost" as const;
        const { runs } = yield* orchestrator
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.mapError(orchestrationFailure));
        const run = runs
          .filter(
            (candidate) =>
              candidate.linkTask?.taskId === taskId &&
              sameThread(candidate.linkTask.requester, delivery.sender),
          )
          .toSorted((left, right) => right.ordinal - left.ordinal)[0];
        return run ?? ("lost" as const);
      }),
    );
    if (found === "foreign") return yield* notAPeer("No such task came from that thread.");
    if (found === "lost") {
      yield* enqueue(
        {
          id: `result:${taskId}`,
          linkId: delivery.linkId,
          sender: local(threadId),
          target: delivery.sender,
          body: { kind: "result", taskId, outcome: "failed", text: LOST_RESULT },
        },
        { flush: false },
      );
      yield* flushLater;
    } else {
      yield* reportRun(threadId, found.id, { again: true });
    }
    return { accepted: true } satisfies RelayLinkReceipt;
  });

  const removeFromHome = Effect.fn("LinkService.removeFromHome")(function* (
    group: LinkGroup,
    member: LinkThreadRef,
    reason: LinkMemberRemovalReason,
    leftAt: number | null = null,
  ) {
    const queued = yield* writes.withPermits(1)(
      Effect.gen(function* () {
        // A leave from before the member's latest join is stale, judged under the lock.
        if (leftAt !== null) {
          const { joined } = yield* store
            .groupVersions(group.linkId, member)
            .pipe(Effect.mapError(storeFailure));
          if (joined === null || leftAt < joined) return false;
        }
        return yield* runCommand(
          {
            type: "link.member.remove",
            commandId: yield* newCommandId("member-left"),
            linkId: group.linkId,
            member,
            reason,
          },
          yield* listGroups,
        );
      }),
    );
    if (queued) yield* flushLater;
  });

  /**
   * Home to member on the old path: out of the group as of `version`, the change that removed it.
   * A removal older than the view held is stale. The version left at never goes below it, so a
   * view the relay held back cannot bring the group back. Without one (an older home or relay),
   * the member records the version it held, as before.
   */
  const applyLegacyRemoval = Effect.fn("LinkService.applyLegacyRemoval")(function* (
    delivery: RelayLinkDelivery,
    version: number | undefined,
  ) {
    const { linkId } = delivery;
    const threadId = delivery.target.threadId;
    const held = (yield* listMemberships).find(
      (membership) => membership.linkId === linkId && membership.threadId === threadId,
    );
    yield* leaveHeard(delivery, version);
    if (held === undefined) {
      if (version === undefined) return;
      // Holding nothing, only a sender whose view it would take may set where it left.
      const allowed = yield* remoteAccess(delivery, threadId, "any").pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!allowed) return;
    } else {
      if (held.home.environmentId !== delivery.sender.environmentId) return;
      if (isStaleView(held.version, version)) return;
      yield* store.deleteRemoteMembership({ linkId, threadId }).pipe(Effect.mapError(storeFailure));
    }
    const left = yield* store.leftAt(linkId, threadId).pipe(Effect.mapError(storeFailure));
    yield* store
      .putLeft(linkId, threadId, Math.max(left ?? 0, held?.version ?? 0, version ?? 0))
      .pipe(Effect.mapError(storeFailure));
  });

  const receiveKind = Effect.fn("LinkService.receiveKind")(function* (
    delivery: RelayLinkDelivery,
  ): Effect.fn.Return<RelayLinkReceipt, LinkError> {
    const body = delivery.body;
    switch (body.kind) {
      case "task":
        return yield* writes.withPermits(1)(receiveTask(delivery, body));
      case "status": {
        if (body.ask === true) return yield* answerAsk(delivery, body.taskId);
        const row = yield* requestedTask(delivery, body.taskId).pipe(
          Effect.tapError(() => disown(delivery, body.taskId)),
        );
        // Nothing is recorded to update while the assignment settles, so its deadline stays and
        // the state waits for the record.
        const settling = inFlight.has(row.taskId);
        if (settling) {
          earlyStates.set(row.taskId, body.state);
          return { accepted: true };
        }
        // Running after this side ended it (its cancel lost, e.g. to the peer's power loss): told
        // again to drop it, on either path.
        const task = yield* readTaskRecord(row);
        if (typeof task !== "string" && !isOpen(task)) {
          yield* port.clearPending(row.taskId);
          yield* enqueue(cancelEnvelope(row, UNCONFIRMED_STOPPER), { flush: false });
          yield* flushLater;
          return { accepted: true };
        }
        yield* orchestrator
          .applyRemoteLinkUpdate(row.requester.threadId, row.taskId, {
            type: "state",
            state: body.state,
          })
          .pipe(Effect.mapError(orchestrationFailure));
        // The peer has the task: it may have left the channel before its answer got here.
        yield* port.clearPending(row.taskId);
        return { accepted: true };
      }
      case "result": {
        // A run that ended needs no call-back, even for a task this thread forgot.
        const row = yield* requestedTask(delivery, body.taskId);
        const settling = inFlight.has(row.taskId);
        // Lost there: a copy of the task still on its way (in a channel inbox it may wait behind
        // the ask) is called back; the cancel goes on the task's own key, after it.
        if (body.outcome === "failed" && body.text === LOST_RESULT && !settling) {
          const task = yield* readTaskRecord(row);
          if (typeof task !== "string" && isOpen(task)) {
            yield* enqueue(cancelEnvelope(row, UNCONFIRMED_STOPPER), { flush: false });
            yield* flushLater;
          }
        }
        yield* orchestrator
          .applyRemoteLinkUpdate(row.requester.threadId, row.taskId, {
            type: "result",
            outcome: body.outcome,
            text: body.text,
            stoppedBy:
              body.stoppedBy === undefined ? undefined : `${body.stoppedBy} on the other side`,
          })
          .pipe(Effect.mapError(orchestrationFailure));
        if (!settling) yield* port.clearPending(row.taskId);
        return { accepted: true };
      }
      case "cancel": {
        // Looked up under the same hold as the stop, so a task still being taken is found.
        yield* writes
          .withPermits(1)(
            Effect.gen(function* () {
              const row = yield* cancelledTask(delivery, body.taskId);
              if (row === null) return yield* notAPeer("No such task came from that thread.");
              const callBack = CALL_BACK_STOPPERS.has(body.stoppedBy);
              yield* stopSubtree(
                row,
                callBack ? body.stoppedBy : `${body.stoppedBy} on the other side`,
                { stopChain: !callBack },
              );
            }),
          )
          .pipe(Effect.ensuring(flushLater));
        return { accepted: true };
      }
      case "member-joined": {
        const targetThreadId = delivery.target.threadId;
        const shell = yield* threadShell(targetThreadId);
        if (
          shell === null ||
          shell.lineage.relationshipToParent === "subagent" ||
          (yield* isGroupBotThread(targetThreadId))
        ) {
          return yield* notAPeer("That thread cannot join a link group.");
        }
        if (!body.members.some((member) => sameThread(member, local(targetThreadId)))) {
          return yield* notAPeer("The group does not list this thread.");
        }
        const access = yield* remoteAccess(delivery, targetThreadId, "any");
        const held = (yield* listMemberships).find(
          (membership) =>
            membership.linkId === delivery.linkId && membership.threadId === targetThreadId,
        );
        // A replayed or reordered delivery must not roll the group back, nor bring back a group
        // this thread left since. Unlike on the channel, no answer: an older home's build could not
        // tell a late view from a rollback, and would take a re-added member out again.
        const left = yield* store
          .leftAt(delivery.linkId, targetThreadId)
          .pipe(Effect.mapError(storeFailure));
        if (
          isStaleView(held?.version, body.version) ||
          (held === undefined && leftSince(left, body.version))
        ) {
          return { accepted: true, requiresApproval: access.requiresApproval };
        }
        // Back in the group with its leave gone in one commit: a leave read in between never goes.
        yield* store
          .transaction(
            Effect.andThen(
              store.clearLeft(
                delivery.linkId,
                targetThreadId,
                leaveId(delivery.linkId, targetThreadId),
              ),
              store.putRemoteMembership({
                linkId: delivery.linkId,
                threadId: targetThreadId,
                home: delivery.sender,
                name: body.linkName,
                status: body.status,
                members: body.members,
                homeAccountId: delivery.actingAccountId,
                homeOrganization: delivery.actingOrganization,
                relation: delivery.relation,
                ...(body.version === undefined ? {} : { version: body.version }),
              }),
            ),
          )
          .pipe(Effect.mapError(storeFailure));
        return { accepted: true, requiresApproval: access.requiresApproval };
      }
      case "member-left": {
        const home = (yield* listGroups).find((group) => group.linkId === delivery.linkId);
        if (home !== undefined) {
          if (home.members.some((member) => sameThread(member, delivery.sender))) {
            yield* removeFromHome(
              home,
              delivery.sender,
              body.reason ?? "share-ended",
              body.version ?? null,
            );
          }
          return { accepted: true };
        }
        yield* applyLegacyRemoval(delivery, body.version);
        return { accepted: true };
      }
      case "member-held": {
        // Asked the old way, the member hears back the old way: it may not take the channel.
        yield* memberHolds(
          {
            linkId: delivery.linkId,
            sender: delivery.sender,
            target: delivery.target,
            held: true,
            version: body.version,
          },
          { legacy: true },
        );
        return { accepted: true };
      }
      case "activity": {
        const targetThreadId = delivery.target.threadId;
        if ((yield* threadShell(targetThreadId)) === null) {
          return yield* notAPeer("That thread is archived, deleted or missing.");
        }
        yield* remoteAccess(delivery, targetThreadId, "any");
        const view = yield* viewWith(delivery.linkId, local(targetThreadId), delivery.sender);
        if (view === undefined) return yield* notAPeer();
        yield* store
          .putActivity({ linkId: delivery.linkId, member: delivery.sender, entry: body.entry })
          .pipe(Effect.mapError(storeFailure));
        return { accepted: true };
      }
    }
  });

  const receiptOf = (error: LinkError) =>
    Effect.succeed({
      accepted: false,
      code: RECEIPT_CODES[error.code] ?? "unavailable",
      message: error.message.slice(0, 500),
    } satisfies RelayLinkReceipt);

  const receive = (delivery: RelayLinkDelivery) =>
    receiveKind(delivery).pipe(
      Effect.catch(receiptOf),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to take a linked-thread envelope", { cause }).pipe(
          Effect.as({ accepted: false, code: "unavailable" } satisfies RelayLinkReceipt),
        ),
      ),
      Effect.withSpan("LinkService.receive", {
        attributes: { "link.envelope.kind": delivery.body.kind },
      }),
    );

  /**
   * A run here for a requester elsewhere: report its progress, then return its result. `again`
   * reports a state already reported; `legacy` goes the old way, past a channel that could not
   * deliver; `queued` reports a run not started yet, which is otherwise left unsaid.
   */
  const reportRun = Effect.fn("LinkService.reportRun")(
    function* (
      threadId: ThreadId,
      runId: OrchestrationV2Run["id"],
      options: {
        readonly again?: boolean;
        readonly legacy?: boolean;
        readonly flush?: boolean;
        readonly queued?: boolean;
      } = {},
    ) {
      const send = (envelope: RelayLinkEnvelope) =>
        options.legacy === true
          ? enqueueLegacy(envelope).pipe(
              Effect.andThen(options.flush === false ? Effect.void : flushOutbox),
            )
          : enqueue(envelope);
      const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      const run = runs.find((candidate) => candidate.id === runId);
      const linkTask = run?.linkTask;
      if (run === undefined || linkTask === undefined || linkTask.sender.remote === undefined) {
        return;
      }
      // An ask for a run someone started or stopped meanwhile: the run reports that itself.
      if (options.queued === true && run.status !== "queued") return;
      const envelope = (body: RelayLinkEnvelopeBody, id: string): RelayLinkEnvelope => ({
        id,
        linkId: linkTask.linkId,
        sender: local(threadId),
        target: linkTask.requester,
        body,
      });
      if (!isTerminalRun(run)) {
        const state =
          run.status === "waiting"
            ? "waiting_for_owner_approval"
            : run.status === "running" || run.status === "starting"
              ? "running"
              : run.status === "queued" && options.queued === true
                ? "queued"
                : null;
        if (state === null) return;
        if (options.again !== true && reportedStates.get(linkTask.taskId) === state) return;
        reportedStates.set(linkTask.taskId, state);
        yield* send(
          envelope({ kind: "status", taskId: linkTask.taskId, state }, `status:${linkTask.taskId}`),
        );
        return;
      }
      // A restart continues the task in a new run, which carries the same link task.
      if (yield* orchestrator.restartContinuationPending(run)) return;
      reportedStates.delete(linkTask.taskId);
      const stoppedBy = yield* store.chainStoppedBy(linkTask.chainId);
      const records = yield* orchestrator.getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunId: run.id,
        turnItemTypes: ["assistant_message", "error"],
      });
      yield* store.dequeue(`status:${linkTask.taskId}`).pipe(Effect.ignore);
      yield* send(
        envelope(
          stoppedBy !== null && run.status !== "completed"
            ? { kind: "result", taskId: linkTask.taskId, outcome: "stopped", text: "", stoppedBy }
            : {
                kind: "result",
                taskId: linkTask.taskId,
                outcome:
                  run.status === "completed"
                    ? "completed"
                    : run.status === "failed"
                      ? "failed"
                      : "interrupted",
                text: subagentResultForRun({ ...records, providerTurns: [] }, run).text.slice(
                  0,
                  RELAY_LINK_TEXT_MAX_LENGTH,
                ),
              },
          `result:${linkTask.taskId}`,
        ),
      );
    },
    (effect, threadId, runId, _options) =>
      effect.pipe(
        reportLock.withPermits(1),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to return a linked task's result", { threadId, runId, cause }),
        ),
      ),
  );
  const returnRemoteResult = (threadId: ThreadId, runId: OrchestrationV2Run["id"]) =>
    reportRun(threadId, runId, {});

  const activity = Effect.fn("LinkService.activity")(function* (
    callerThreadId: ThreadId,
    peerId?: string,
  ) {
    const views = yield* callerViews(callerThreadId);
    const only = peerId === undefined ? undefined : findPeer(views, callerThreadId, peerId);
    if (peerId !== undefined && only === undefined) {
      return yield* unknownPeer(views, callerThreadId, peerId);
    }
    const rows = yield* store
      .listActivity(views.map((view) => view.linkId))
      .pipe(Effect.mapError(storeFailure));
    const me = local(callerThreadId);
    const result: Array<LinkPeerActivity> = [];
    for (const row of rows) {
      const view = views.find((candidate) => candidate.linkId === row.linkId);
      // Entries stay inside the group, and only for members it still has.
      const member = view?.members.find((candidate) => sameThread(candidate, row.member));
      if (view === undefined || member === undefined || sameThread(member, me)) continue;
      if (only !== undefined && !sameThread(only.member, member)) {
        continue;
      }
      const title = isLocal(member)
        ? ((yield* threadShell(member.threadId))?.title ?? member.title ?? "")
        : (member.title ?? "");
      result.push({
        ...row.entry,
        peerId: linkPeerId(member.threadId),
        peerTitle: title,
        linkName: view.name,
      });
    }
    return result;
  });

  /** The first sentence of the run's last reply, or the thread title; no model call. */
  const summaryOf = (text: string | undefined, fallback: string) => {
    const firstLine =
      (text ?? "")
        .split("\n")
        .map((line) => line.replace(/^[\s#>*-]+/, "").trim())
        .find((line) => line !== "") ?? "";
    const sentence = /^.*?[.!?](?=\s|$)/.exec(firstLine)?.[0] ?? firstLine;
    const summary = sentence === "" ? fallback : sentence;
    return summary.length <= LINK_ACTIVITY_SUMMARY_MAX_LENGTH
      ? summary
      : `${summary.slice(0, LINK_ACTIVITY_SUMMARY_MAX_LENGTH - 1).trimEnd()}…`;
  };

  const recordActivity = Effect.fn("LinkService.recordActivity")(
    function* (threadId: ThreadId, runId: OrchestrationV2Run["id"]) {
      // A group AI's replies hold group members' words; they stay in the group.
      if (yield* isGroupBotThread(threadId)) return;
      const views = yield* callerViews(threadId);
      if (views.length === 0) return;
      const records = yield* orchestrator.getThreadRecords(threadId, ["runs", "messages"], {
        messageRoles: ["assistant"],
        messageRunIds: [runId],
      });
      const run = records.runs.find((candidate) => candidate.id === runId);
      if (run === undefined || !isTerminalRun(run) || run.status === "rolled_back") return;
      if (yield* orchestrator.restartContinuationPending(run)) return;
      const reply = records.messages
        .filter((message) => message.role === "assistant" && message.text.trim() !== "")
        .at(-1);
      const entry: LinkActivityEntry = {
        id: `run:${run.id}`,
        askedBy:
          run.linkTask === undefined
            ? "the user"
            : `peer "${run.linkTask.sender.threadTitle}"`.slice(0, 200),
        summary: summaryOf(reply?.text, records.thread.title),
        outcome:
          run.status === "completed" ? "completed" : run.status === "failed" ? "failed" : "stopped",
        at: DateTime.formatIso(run.completedAt ?? (yield* DateTime.now)),
      };
      const me = local(threadId);
      let queued = false;
      for (const view of views) {
        const added = yield* store
          .putActivity({ linkId: view.linkId, member: me, entry })
          .pipe(Effect.mapError(storeFailure));
        if (!added) continue;
        for (const member of view.members) {
          if (isLocal(member)) continue;
          yield* enqueue(
            {
              id: `activity:${view.linkId}:${entry.id}:${refKey(member)}`,
              linkId: view.linkId,
              sender: me,
              target: { environmentId: member.environmentId, threadId: member.threadId },
              body: { kind: "activity", entry },
            },
            { flush: false },
          );
          queued = true;
        }
      }
      if (queued) yield* flushOutbox;
    },
    (effect, threadId, runId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to record a linked thread's activity", {
            threadId,
            runId,
            cause,
          }),
        ),
      ),
  );

  // What each thread's provider last received, so a turn sends only what changed. Held in memory:
  // after a restart a thread gets the whole block once more.
  const sentContext = new Map<
    ThreadId,
    { readonly state: LinkContextState; readonly compactions: number }
  >();

  const contextState = Effect.fn("LinkService.contextState")(function* (
    threadId: ThreadId,
    views: ReadonlyArray<GroupView>,
    previous: LinkContextState | undefined,
  ) {
    const rows = yield* peerRows(threadId, { views, quick: true });
    const activities = yield* store
      .listActivity(views.map((view) => view.linkId))
      .pipe(Effect.mapError(storeFailure));
    const previousStatus = (linkId: LinkGroupId, peerId: string) =>
      previous?.groups
        .find((group) => group.linkId === linkId)
        ?.peers.find((peer) => peer.peerId === peerId)?.status;
    return {
      groups: views.map((view) => ({
        linkId: view.linkId,
        name: view.name,
        paused: view.status === "paused",
        peers: rows
          .filter((row) => row.linkId === view.linkId)
          .map((row): LinkContextPeer => {
            const { peer } = row;
            const where =
              peer.location === "local"
                ? `local${peer.project === "" ? "" : `, project ${peer.project}`}`
                : `remote${peer.owner == null ? "" : `, owner ${peer.owner}`}`;
            const status =
              peer.location === "local"
                ? row.working
                  ? "working"
                  : "idle"
                : row.reachable === null
                  ? (previousStatus(view.linkId, peer.peerId) ?? "offline")
                  : row.reachable
                    ? "online"
                    : "offline";
            return {
              peerId: peer.peerId,
              name: peer.title === "" ? "untitled thread" : peer.title,
              purpose: peer.purpose,
              where,
              status,
              activities: activities
                .filter(
                  (entry) => entry.linkId === view.linkId && sameThread(entry.member, row.ref),
                )
                .map((entry) => entry.entry),
            };
          }),
      })),
    } satisfies LinkContextState;
  });

  const contextForTurn = Effect.fn("LinkService.contextForTurn")(
    function* (input: { readonly threadId: ThreadId; readonly fresh: boolean }) {
      const { threadId } = input;
      if (isAgentOwnThreadId(threadId)) return null;
      const views = yield* callerViews(threadId);
      const held = sentContext.get(threadId);
      if (views.length === 0 && held === undefined) return null;
      const { turnItems } = yield* orchestrator.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["compaction"],
      });
      const compactions = turnItems.length;
      const state = yield* contextState(threadId, views, held?.state);
      const whole = input.fresh || held === undefined || held.compactions !== compactions;
      if (whole && state.groups.length === 0) {
        sentContext.delete(threadId);
        return null;
      }
      const text = whole ? renderLinkContext(state) : renderLinkContextUpdate(held.state, state);
      if (text === null) return null;
      return {
        text,
        commit: Effect.sync(() => {
          if (state.groups.length === 0) sentContext.delete(threadId);
          else sentContext.set(threadId, { state, compactions });
        }),
      } satisfies LinkTurnContext.LinkTurnContextBlock;
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to build the link context for a turn", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(null)),
        ),
      ),
  );
  yield* (yield* LinkTurnContext.LinkTurnContext).bind({ forTurn: contextForTurn });

  const leaveRemoteGroups = Effect.fn("LinkService.leaveRemoteGroups")(function* (
    threadId: ThreadId,
    reason: LinkMemberRemovalReason,
    stillShared: (membership: LinkStore.LinkRemoteMembership) => Effect.Effect<boolean>,
  ) {
    for (const membership of yield* listMemberships) {
      if (membership.threadId !== threadId || (yield* stillShared(membership))) continue;
      yield* leaveGroup(membership, reason, {
        drop: store.deleteRemoteMembership({ linkId: membership.linkId, threadId }),
      });
    }
  });

  /** A member's leave to its home, on the channel or the old way. */
  const sendLeave = (envelope: RelayLinkEnvelope, options: { readonly flush?: boolean } = {}) =>
    enqueue(envelope, {
      toHome: true,
      version: envelope.body.kind === "member-left" ? (envelope.body.version ?? 0) : 0,
      ...options,
    });

  /**
   * Member to home: this thread no longer holds its place, as of the last view it saw. Kept until
   * the home's removal comes back: a refusal or answer lost on the way says nothing. Kept in the
   * same commit as `drop` gives up the place, so a start or reconnect in between never finds a kept
   * leave for a place still held, nor the place gone and no leave kept.
   */
  const leaveGroup = Effect.fn("LinkService.leaveGroup")(function* (
    membership: Pick<LinkStore.LinkRemoteMembership, "linkId" | "threadId" | "home" | "version">,
    reason: LinkMemberRemovalReason,
    options: {
      readonly flush?: boolean;
      readonly drop?: Effect.Effect<void, LinkStore.LinkStoreError>;
    } = {},
  ) {
    const { drop, ...sendOptions } = options;
    const envelope: RelayLinkEnvelope = {
      id: leaveId(membership.linkId, membership.threadId),
      linkId: membership.linkId,
      sender: local(membership.threadId),
      target: membership.home,
      body: {
        kind: "member-left",
        reason,
        ...(membership.version === undefined ? {} : { version: membership.version }),
      },
    };
    const atMs = yield* nowMs;
    yield* store
      .transaction(Effect.andThen(store.putLeaving(envelope, atMs), drop ?? Effect.void))
      .pipe(Effect.mapError(storeFailure));
    yield* sendLeave(envelope, sendOptions);
  });

  /**
   * The home took this thread out of the group: its leave, if one is kept, was heard. A removal
   * from before the view it left at (one held back on the way) is not the answer to it.
   */
  const leaveHeard = Effect.fn("LinkService.leaveHeard")(function* (
    delivery: RelayLinkDelivery,
    version: number | undefined,
  ) {
    const { linkId } = delivery;
    const threadId = delivery.target.threadId;
    const kept = yield* store.leaving(linkId, threadId);
    if (kept === null || kept.target.environmentId !== delivery.sender.environmentId) return;
    const leftAtVersion = kept.body.kind === "member-left" ? (kept.body.version ?? 0) : 0;
    if (version !== undefined && version <= leftAtVersion) return;
    yield* store.clearLeaving(linkId, threadId);
  }, Effect.mapError(storeFailure));

  /** The home took a leave on the old path: kept no more, unless a newer one was kept since. */
  const leaveTaken = Effect.fn("LinkService.leaveTaken")(function* (envelope: RelayLinkEnvelope) {
    const threadId = envelope.sender.threadId;
    const kept = yield* store.leaving(envelope.linkId, threadId);
    if (kept === null || !sameThread(kept.target, envelope.target)) return;
    // 0 and none are the same leave: the old path leaves a 0 out.
    const version = (body: RelayLinkEnvelope["body"]) =>
      body.kind === "member-left" ? (body.version ?? 0) : undefined;
    if (version(kept.body) !== version(envelope.body)) return;
    yield* store.clearLeaving(envelope.linkId, threadId);
  }, Effect.mapError(storeFailure));

  /** Member to home: this thread still holds its place, at the last view it got. */
  const heldEnvelope = (
    membership: Pick<LinkStore.LinkRemoteMembership, "linkId" | "threadId" | "home" | "version">,
  ): RelayLinkEnvelope => ({
    id: `held:${membership.linkId}:${refKey(local(membership.threadId))}`,
    linkId: membership.linkId,
    sender: local(membership.threadId),
    target: membership.home,
    body: { kind: "member-held", version: membership.version ?? 0 },
  });

  /** This thread's leave still kept for the group, as it went; null once answered or too old. */
  const keptLeave = (linkId: LinkGroupId, threadId: ThreadId) =>
    nowMs.pipe(
      Effect.flatMap((now) => store.leaving(linkId, threadId, now - OUTBOX_MAX_AGE_MS)),
      Effect.mapError(storeFailure),
    );

  // Usually done already, as the link channel registered (before its first sync). Until it has
  // succeeded, no own leave is sent or dropped: an older build's may not be kept yet.
  let olderLeavesAdopted = false;
  const adoptOlder = Effect.suspend(() =>
    olderLeavesAdopted
      ? Effect.void
      : adoptOlderLeaves({ store, environmentId }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              olderLeavesAdopted = true;
            }),
          ),
          Effect.mapError(storeFailure),
        ),
  );

  /**
   * This thread's own leave as it goes now: only the one kept, whatever copy waited. None once the
   * home has it, it is too old, or the thread is back in the group (`clearLeft`). Fails while an
   * older build's leaves may not be kept yet; each caller then keeps its copy for the next try.
   */
  const ownLeave = (linkId: LinkGroupId, threadId: ThreadId) =>
    adoptOlder.pipe(Effect.andThen(keptLeave(linkId, threadId)));
  const ownLeaveNow = (envelope: RelayLinkEnvelope) =>
    ownLeave(envelope.linkId, envelope.sender.threadId);

  /**
   * Each leave its home has not answered yet, once more, with the version it left at: a home that
   * added the thread back since ignores it. A thread back in its group holds no leave
   * (`clearLeft`), so an older home, which cannot tell a late leave, never gets one.
   */
  const leavesAgain = Effect.gen(function* () {
    yield* adoptOlder;
    // The leaves before the places: a rejoin clears its leave as it holds the place again.
    const kept = yield* store
      .listLeaving((yield* nowMs) - OUTBOX_MAX_AGE_MS)
      .pipe(Effect.mapError(storeFailure));
    if (kept.length === 0) return;
    const memberships = yield* listMemberships;
    for (const envelope of kept) {
      const held = memberships.some(
        (membership) =>
          membership.linkId === envelope.linkId && membership.threadId === envelope.sender.threadId,
      );
      if (!held) yield* sendLeave(envelope, { flush: false });
    }
  });

  /**
   * On the channel, the home lists this thread at or below the version it left the group at:
   * rolled back past that change (a power loss), or a view held back on the way. It hears again
   * that it left, with that version, so a home that added it back since ignores the leave.
   */
  const leftAgain = (delivery: RelayLinkDelivery, left: number | null) =>
    leaveGroup(
      {
        linkId: delivery.linkId,
        threadId: delivery.target.threadId,
        home: delivery.sender,
        version: left ?? 0,
      },
      "user",
      { flush: false },
    ).pipe(Effect.andThen(flushLater));

  /** Whether the home's owner still reaches this thread through a share here (#20). */
  const homeStillShared =
    (threadId: ThreadId, whenUnreadable = false) =>
    (membership: LinkStore.LinkRemoteMembership) =>
      membership.relation === "same_account"
        ? Effect.succeed(true)
        : orchestrator.getThreadRecords(threadId, []).pipe(
            Effect.map(
              ({ thread }) =>
                threadAccessFor(
                  {
                    accountId: membership.homeAccountId,
                    organization: membership.homeOrganization,
                    shareIds: [],
                  },
                  thread,
                ) !== null,
            ),
            Effect.orElseSucceed(() => whenUnreadable),
          );

  /** Archiving or deleting a thread takes it out of its groups; settling does not. */
  const removeThread = Effect.fn("LinkService.removeThread")(function* (
    threadId: ThreadId,
    reason: "thread-archived" | "thread-deleted",
  ) {
    const queued = yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const groups = yield* listGroups;
        let queued = false;
        for (const group of groups.filter((candidate) =>
          candidate.members.some((member) => sameThread(member, local(threadId))),
        )) {
          const sent = yield* runCommand(
            {
              type: "link.member.remove",
              commandId: yield* newCommandId("thread-removed"),
              linkId: group.linkId,
              member: local(threadId),
              reason,
            },
            yield* listGroups,
          );
          queued ||= sent;
        }
        return queued;
      }),
    );
    if (queued) yield* flushOutbox;
    yield* leaveRemoteGroups(threadId, reason, () => Effect.succeed(false));
  });

  const logged =
    (message: string, threadId: ThreadId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => Effect.logWarning(message, { threadId, cause })),
      );

  // Before anything can flush the outbox; tried again before each own leave while it fails.
  yield* adoptOlder.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to keep the leaves an older build queued", { cause }),
    ),
  );

  const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
  yield* Stream.merge(
    eventSink.stream({ afterSequence, eventType: "thread.archived" }),
    eventSink.stream({ afterSequence, eventType: "thread.deleted" }),
  ).pipe(
    Stream.runForEach((stored) =>
      removeThread(
        stored.event.threadId,
        stored.event.type === "thread.deleted" ? "thread-deleted" : "thread-archived",
      ).pipe(logged("Failed to remove a thread from its link groups", stored.event.threadId)),
    ),
    Effect.forkScoped,
  );
  // Settling ends every share, so a colleague's group loses this thread (#20, #21).
  yield* Stream.merge(
    eventSink.stream({ afterSequence, eventType: "thread.settled" }),
    eventSink.stream({ afterSequence, eventType: "thread.shares-updated" }),
  ).pipe(
    Stream.runForEach((stored) =>
      leaveRemoteGroups(
        stored.event.threadId,
        "share-ended",
        homeStillShared(stored.event.threadId),
      ).pipe(logged("Failed to leave a link group whose share ended", stored.event.threadId)),
    ),
    Effect.forkScoped,
  );
  yield* eventSink.stream({ afterSequence, eventType: "run.updated" }).pipe(
    Stream.runForEach((stored) =>
      stored.event.type !== "run.updated"
        ? Effect.void
        : Effect.andThen(
            stored.event.payload.linkTask?.sender.remote !== undefined
              ? returnRemoteResult(stored.event.threadId, stored.event.payload.id)
              : Effect.void,
            isTerminalRun(stored.event.payload)
              ? recordActivity(stored.event.threadId, stored.event.payload.id)
              : Effect.void,
          ),
    ),
    Effect.forkScoped,
  );

  /**
   * Asks the assignee where a task it took is: on the channel (the old way for a peer that cannot
   * take it), or once over the relay. Its answer comes back as a status or a result.
   */
  const asked = new Map<NodeId, number>();
  const askAssignee = (row: LinkStore.LinkTaskIndexRow) => {
    const envelope: RelayLinkEnvelope = {
      id: `ask:${row.taskId}`,
      linkId: row.linkId,
      sender: row.requester,
      target: row.assignee,
      body: { kind: "status", taskId: row.taskId, state: "running", ask: true },
    };
    const message = linkOutgoing(envelope);
    return (message === null ? Effect.succeed(false) : sendOnChannel(message)).pipe(
      Effect.flatMap((sent) => (sent ? Effect.void : relay.send(envelope).pipe(Effect.asVoid))),
    );
  };

  /**
   * Marks remote tasks whose environment went away, and clears the mark when it is back. With
   * `ask`, an online assignee is asked after each task it took, so one it lost comes back failed.
   */
  const checkRemoteTasks = Effect.fn("LinkService.checkRemoteTasks")(
    /** The chain's rows, or null for every recent task. */
    function* (
      rows: ReadonlyArray<LinkStore.LinkTaskIndexRow> | null,
      options: { readonly ask?: boolean } = {},
    ) {
      const recent =
        rows ??
        (yield* store
          .tasksSince((yield* nowMs) - OUTBOX_MAX_AGE_MS)
          .pipe(Effect.mapError(storeFailure)));
      // A task still waiting for its answer, or still queued the old way, was not taken yet.
      const notTaken = new Set<string>();
      if (options.ask === true) {
        for (const taskId of yield* pendingTaskIds) notTaken.add(taskId);
        for (const { envelope } of yield* store.listOutbox.pipe(Effect.mapError(storeFailure))) {
          if (envelope.body.kind === "task") notTaken.add(envelope.body.taskId);
        }
      }
      const now = yield* nowMs;
      // Past the interval an entry says nothing; it goes, so the map holds a minute's asks.
      for (const [taskId, at] of asked) if (now - at >= ASK_INTERVAL_MS) asked.delete(taskId);
      for (const row of recent) {
        if (!isLocal(row.requester) || isLocal(row.assignee)) continue;
        const task = yield* taskRecord(row);
        if (task === undefined || !isOpen(task)) continue;
        // This thread too: a refusal of both is this side's own binding, which ends nothing.
        const presence = yield* relay.presence({
          sender: row.requester,
          targets: [row.assignee, row.requester],
        });
        if (presence === null) continue;
        const peer = presence.peers.find((candidate) => sameThread(candidate, row.assignee));
        const self = presence.peers.find((candidate) => sameThread(candidate, row.requester));
        // The peer can no longer send this thread anything: the task ends here, and is called back.
        if (peer?.authorized === false && self?.authorized === true) {
          yield* writes.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* taskRecord(row);
              if (current === undefined || !isOpen(current)) return;
              // The cancel first: a stop between the two still calls the run back.
              yield* enqueue(cancelEnvelope(row, UNCONFIRMED_STOPPER), { flush: false });
              yield* orchestrator
                .applyRemoteLinkUpdate(row.requester.threadId, row.taskId, {
                  type: "result",
                  outcome: "failed",
                  text: ACCESS_ENDED_RESULT,
                })
                .pipe(Effect.mapError(orchestrationFailure));
              yield* port.clearPending(row.taskId);
            }),
          );
          yield* flushLater;
          continue;
        }
        const online = peer?.online === true;
        // Only a peer that answers is asked: an offline or sleeping one never counts as lost.
        if (
          options.ask === true &&
          online &&
          !notTaken.has(row.taskId) &&
          !inFlight.has(row.taskId) &&
          now - (asked.get(row.taskId) ?? -Infinity) >= ASK_INTERVAL_MS
        ) {
          asked.set(row.taskId, now);
          yield* askAssignee(row);
        }
        if (online && task.link?.remoteState !== "peer_offline") continue;
        if (!online && task.link?.remoteState === "peer_offline") continue;
        yield* orchestrator
          .applyRemoteLinkUpdate(row.requester.threadId, row.taskId, {
            type: "state",
            state: online ? "running" : "peer_offline",
          })
          .pipe(Effect.ignore);
      }
    },
    (effect, _rows, _options) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to check remote link tasks", { cause }),
        ),
      ),
  );

  /**
   * An intent row a stopped server left: sent here to another environment, never recorded and not
   * being sent now. The peer may have taken it, so it is called back. A record that cannot be read
   * leaves the row alone.
   */
  const reclaimIntent = (row: LinkStore.LinkTaskIndexRow) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        if (!isLocal(row.requester) || isLocal(row.assignee) || inFlight.has(row.taskId)) return;
        if ((yield* readTaskRecord(row)) !== "missing") return;
        yield* enqueue(cancelEnvelope(row, UNCONFIRMED_STOPPER), { flush: false });
        yield* store.deleteTask(row.taskId).pipe(Effect.mapError(storeFailure));
        yield* port.clearPending(row.taskId);
      }),
    );

  const logCause = (message: string) => (cause: Cause.Cause<unknown>) =>
    Effect.logWarning(message, { cause });

  /**
   * A task sent on the channel whose deadline passed with no conclusion: its requester learns it
   * failed and wakes, and the peer is told to drop it. "retry" while its record cannot be read.
   */
  const concludeExpired = (taskId: NodeId) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const markers = yield* port.pending;
        if (!markers.some((marker) => marker.taskId === taskId) || inFlight.has(taskId)) {
          return false;
        }
        const row = yield* store.getTask(taskId).pipe(Effect.mapError(storeFailure));
        if (row === null || !isLocal(row.requester)) {
          yield* port.clearPending(taskId);
          return false;
        }
        const task = yield* readTaskRecord(row);
        if (task === "unreadable") return "retry" as const;
        if (task === "missing") {
          yield* enqueue(cancelEnvelope(row, UNCONFIRMED_STOPPER), { flush: false });
          yield* store.deleteTask(taskId).pipe(Effect.mapError(storeFailure));
        } else if (isOpen(task)) {
          // The cancel first: a stop between the two still calls the run back.
          yield* enqueue(cancelEnvelope(row, UNCONFIRMED_STOPPER), { flush: false });
          yield* orchestrator
            .applyRemoteLinkUpdate(row.requester.threadId, taskId, {
              type: "result",
              outcome: "failed",
              text: DEADLINE_RESULT,
            })
            .pipe(Effect.mapError(orchestrationFailure));
        }
        yield* port.clearPending(taskId);
        return true;
      }),
    );

  /**
   * The deadline (N3): sync first, and fail the task only when the sync went through and still
   * brought no conclusion. A failed sync waits for the next successful one. A marker of an earlier
   * binding can never conclude, nor can any once the channel is closed.
   */
  const expire = (taskId: NodeId): Effect.Effect<void> =>
    Effect.suspend(() => {
      // A sync that came while this task was being judged: judged once more right after.
      if (expiring.has(taskId)) {
        expireAgain.add(taskId);
        return Effect.void;
      }
      expiring.add(taskId);
      return Effect.gen(function* () {
        const marker = (yield* port.pending).find((candidate) => candidate.taskId === taskId);
        if (marker === undefined) {
          awaitingSync.delete(taskId);
          return;
        }
        awaitingSync.add(taskId);
        if (marker.current && (yield* port.open) && !(yield* port.settle(taskId))) return;
        const concluded = yield* concludeExpired(taskId);
        if (concluded === "retry") return;
        awaitingSync.delete(taskId);
        if (concluded) yield* flushLater;
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            expiring.delete(taskId);
            return expireAgain.delete(taskId) ? expire(taskId) : Effect.void;
          }),
        ),
      );
    }).pipe(Effect.catchCause(logCause("Failed to conclude a linked task past its deadline")));

  /** One timer per task the channel holds with no conclusion (N1); none for the old path. */
  const scheduleDeadline = Effect.fn("LinkService.scheduleDeadline")(function* (
    taskId: NodeId,
    createdAtMs: number,
  ) {
    if (deadlines.has(taskId)) return;
    deadlines.add(taskId);
    const wait = createdAtMs + LINK_TASK_DEADLINE_MS - (yield* nowMs);
    yield* (wait > 0 ? Effect.sleep(Duration.millis(wait)) : Effect.void).pipe(
      Effect.andThen(expire(taskId)),
      Effect.ensuring(Effect.sync(() => deadlines.delete(taskId))),
      Effect.forkIn(serviceScope, { startImmediately: true }),
    );
  });

  /** An answer that came after its assignment stopped waiting. */
  const lateAnswer = (answer: LinkChannelPort.LinkTaskAnswer) =>
    writes
      .withPermits(1)(
        Effect.gen(function* () {
          const taskId = answer.taskId;
          if (inFlight.has(taskId)) {
            lateAnswers.set(taskId, answer);
            return false;
          }
          const row = yield* store.getTask(taskId).pipe(Effect.mapError(storeFailure));
          if (row === null || !isLocal(row.requester) || !sameThread(row.assignee, answer.sender)) {
            return false;
          }
          const task = yield* readTaskRecord(row);
          // Unreadable or gone: the marker stays for the deadline to conclude.
          if (typeof task === "string") return false;
          yield* port.clearPending(taskId);
          // Taken after this side gave up on it: told again to drop it. One its peer completed
          // was never given up.
          if (!isOpen(task)) {
            if (!answer.accepted || task.status === "completed") return false;
            yield* enqueue(cancelEnvelope(row, UNCONFIRMED_STOPPER), { flush: false });
            return true;
          }
          if (answer.accepted) {
            if (answer.requiresApproval !== undefined) {
              approvals.set(refKey(row.assignee), answer.requiresApproval);
            }
            return false;
          }
          const outcome = linkAnswerOutcome(answer);
          if (outcome.kind !== "refused" && outcome.kind !== "unknown") return false;
          // The cancel first: a stop between the two still calls the run back.
          if (outcome.kind === "unknown") {
            yield* enqueue(cancelEnvelope(row, UNCONFIRMED_STOPPER), { flush: false });
          }
          yield* orchestrator
            .applyRemoteLinkUpdate(row.requester.threadId, taskId, {
              type: "result",
              outcome: "failed",
              text: outcome.error.message,
            })
            .pipe(Effect.mapError(orchestrationFailure));
          return outcome.kind === "unknown";
        }),
      )
      .pipe(Effect.flatMap((queued) => (queued ? flushLater : Effect.void)));

  /** Home to member, again: the group as it is now, or `null` when the member is out of it. */
  const resendView = Effect.fn("LinkService.resendView")(function* (
    linkId: LinkGroupId,
    speaker: LinkThreadRef,
    member: LinkThreadRef,
  ) {
    const group = (yield* listGroups).find((candidate) => candidate.linkId === linkId);
    const { version } = yield* store.groupVersions(linkId).pipe(Effect.mapError(storeFailure));
    const groupSpeaker = group?.members.find((candidate) => isLocal(candidate));
    if (group !== undefined && groupSpeaker !== undefined) {
      if (group.members.some((candidate) => sameThread(candidate, member))) {
        yield* sendView(linkId, groupSpeaker, member, yield* groupView(group, version));
        return;
      }
    }
    if (isLocal(speaker)) yield* sendView(linkId, speaker, member, null, version);
  });

  /** A remote requester's task run here: its state or result, worked out again from the run. */
  const reportTaskAgain = Effect.fn("LinkService.reportTaskAgain")(function* (
    row: LinkStore.LinkTaskIndexRow,
    options: { readonly legacy?: boolean; readonly flush?: boolean } = {},
  ) {
    if (!isLocal(row.assignee) || isLocal(row.requester)) return;
    const run = yield* assigneeRun(row).pipe(Effect.orElseSucceed(() => undefined));
    if (run !== undefined)
      yield* reportRun(row.assignee.threadId, run.id, { again: true, ...options });
  });

  /** A cancel worked out again: only for a task stopped, called back or given up here. */
  const cancelAgain = Effect.fn("LinkService.cancelAgain")(function* (
    row: LinkStore.LinkTaskIndexRow,
    options: { readonly legacy?: boolean } = {},
  ) {
    if (!isLocal(row.requester) || isLocal(row.assignee) || inFlight.has(row.taskId)) return;
    const stoppedBy = yield* store.chainStoppedBy(row.chainId).pipe(Effect.mapError(storeFailure));
    const task = yield* readTaskRecord(row);
    // A task its peer completed was never cancelled; one given up here was.
    const stopper =
      stoppedBy ??
      (task === "missing" ||
      (typeof task !== "string" && !isOpen(task) && task.status !== "completed")
        ? UNCONFIRMED_STOPPER
        : null);
    if (stopper === null) return;
    if (options.legacy === true) yield* enqueueLegacy(cancelEnvelope(row, stopper));
    else yield* enqueue(cancelEnvelope(row, stopper), { flush: false });
  });

  const refusedKey = (message: LinkChannelPort.LinkOutgoing) =>
    [
      message.type,
      message.body.linkId,
      message.body.sender.threadId,
      message.body.target.environmentId,
      message.body.target.threadId,
      "taskId" in message.body ? message.body.taskId : "",
    ].join("\u0000");

  /** A message the relay refused, worked out again now that a share or a sync may let it pass. */
  const resendRefused = Effect.fn("LinkService.resendRefused")(
    function* (message: LinkChannelPort.LinkOutgoing) {
      switch (message.type) {
        case "link.view":
          return yield* resendView(message.body.linkId, message.body.sender, message.body.target);
        case "link.membership": {
          // Worked out from now, never the copy refused: a newer one may have gone on its key since.
          const { linkId, sender } = message.body;
          const membership = (yield* listMemberships).find(
            (candidate) => candidate.linkId === linkId && candidate.threadId === sender.threadId,
          );
          if (membership === undefined) {
            // Only a leave still kept: one whose thread is back in the group never goes again.
            const kept = yield* ownLeave(linkId, sender.threadId).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  refused.set(refusedKey(message), message);
                }),
              ),
            );
            if (kept === null) return;
            return yield* sendLeave(kept, { flush: false });
          }
          const held = linkOutgoing(heldEnvelope(membership));
          if (held !== null && !(yield* sendOnChannel(held))) refused.set(refusedKey(held), held);
          return;
        }
        case "link.status":
        case "link.result":
        case "link.cancel": {
          const row = yield* store.getTask(message.body.taskId).pipe(Effect.mapError(storeFailure));
          if (row === null) return;
          if (message.type === "link.cancel") return yield* cancelAgain(row);
          return yield* reportTaskAgain(row);
        }
        case "link.answer":
        case "link.activity":
          return;
      }
    },
    (effect, _message) =>
      effect.pipe(Effect.catchCause(logCause("Failed to resend a refused link message"))),
  );

  /**
   * The home's share of a thread that speaks for groups reached the relay: their members get the
   * group again, whether or not the refusal of the last view has been heard yet.
   */
  const speakerViewsAgain = Effect.fn("LinkService.speakerViewsAgain")(
    function* (threadId: ThreadId) {
      if (!(yield* port.open)) return;
      for (const group of yield* listGroups) {
        const speaker = group.members.find((member) => isLocal(member));
        if (speaker?.threadId !== threadId) continue;
        for (const member of group.members) {
          if (!isLocal(member)) yield* resendView(group.linkId, speaker, member);
        }
      }
    },
    (effect, _threadId) =>
      effect.pipe(Effect.catchCause(logCause("Failed to resend link views after a share"))),
  );

  /** An envelope the old path's relay refused, worked out again into the old outbox. */
  const resendRefusedLegacy = Effect.fn("LinkService.resendRefusedLegacy")(function* (
    envelope: RelayLinkEnvelope,
  ) {
    const body = envelope.body;
    switch (body.kind) {
      case "cancel":
      case "status":
      case "result": {
        const row = yield* store.getTask(body.taskId).pipe(Effect.mapError(storeFailure));
        if (row === null) return;
        if (body.kind === "cancel") return yield* cancelAgain(row, { legacy: true });
        return yield* reportTaskAgain(row, { legacy: true, flush: false });
      }
      case "member-left": {
        if (isOwnLeave(envelope)) {
          const leave = yield* ownLeaveNow(envelope);
          if (leave !== null) yield* enqueueLegacy(leave);
          return;
        }
        // A removal from here, the home; an ended group is no longer listed and goes as it was.
        const homed = (yield* listGroups).some((group) => group.linkId === envelope.linkId);
        if (homed) return yield* resendView(envelope.linkId, envelope.sender, envelope.target);
        return yield* enqueueLegacy(envelope);
      }
      default:
        return;
    }
  });

  /** Every refused message, or only those a thread sent, once more. */
  const retryRefused = Effect.fn("LinkService.retryRefused")(function* (senderThreadId?: ThreadId) {
    // A snapshot: a message refused again goes back in, for the next retry.
    for (const [key, message] of Array.from(refused)) {
      if (senderThreadId !== undefined && message.body.sender.threadId !== senderThreadId) {
        continue;
      }
      refused.delete(key);
      yield* resendRefused(message);
    }
    // Each unparked only once its resend is queued, so a stop in between loses none; the flush
    // after them parks again whatever is refused again.
    const parked = yield* store
      .listRefused((yield* nowMs) - OUTBOX_MAX_AGE_MS)
      .pipe(Effect.orElseSucceed(() => []));
    for (const { envelope, parked: value } of parked) {
      if (senderThreadId !== undefined && envelope.sender.threadId !== senderThreadId) continue;
      yield* resendRefusedLegacy(envelope).pipe(
        Effect.andThen(store.unparkRefused(envelope.id, value)),
        Effect.catchCause(logCause("Failed to resend a refused link envelope")),
      );
    }
    yield* flushLater;
  });

  /** An event the relay took and could not deliver: what still has to go, the old way. */
  const undelivered = Effect.fn("LinkService.undelivered")(function* (
    notice: RelayUndeliveredBody,
  ) {
    if (notice.type !== "link.cancel" && notice.type !== "link.result") return;
    const recent = yield* store
      .tasksSince((yield* nowMs) - OUTBOX_MAX_AGE_MS)
      .pipe(Effect.mapError(storeFailure));
    for (const row of recent) {
      if (notice.type === "link.cancel") {
        if (linkTargetKey({ linkId: row.linkId, target: row.assignee }) !== notice.key) continue;
        yield* cancelAgain(row, { legacy: true });
      } else if (linkTaskKey(row.taskId) === notice.key) {
        yield* reportTaskAgain(row, { legacy: true });
      }
    }
    yield* flushLater;
  });

  const channelEvent = (event: LinkChannelPort.LinkChannelEvent) => {
    switch (event._tag) {
      case "LateAnswer":
        return lateAnswer(event.answer);
      case "Refused":
        return Effect.sync(() => {
          refused.set(refusedKey(event.message), event.message);
        });
      case "Undelivered":
        return undelivered(event.notice);
    }
  };

  /** Why a thread here can no longer hold a place in a group homed elsewhere; null when it can. */
  const cannotHold = Effect.fn("LinkService.cannotHold")(function* (
    delivery: RelayLinkDelivery | null,
    membership: Pick<LinkStore.LinkRemoteMembership, "threadId">,
    stillShared: Effect.Effect<boolean>,
  ) {
    // A read that fails says nothing: the place is kept until a read says otherwise.
    const read = yield* orchestrator.getThreadShell(membership.threadId).pipe(Effect.option);
    if (Option.isNone(read)) return null;
    const shell = read.value;
    if (shell === null || shell.deletedAt !== null) return "thread-deleted" as const;
    if (shell.archivedAt !== null) return "thread-archived" as const;
    if (
      shell.lineage.relationshipToParent === "subagent" ||
      (yield* isGroupBotThread(membership.threadId))
    ) {
      return "user" as const;
    }
    if (delivery !== null) {
      const access = yield* remoteAccess(delivery, membership.threadId, "any").pipe(
        Effect.match({
          onFailure: (error) => (isTransientFailure(error) ? "unknown" : "ended"),
          onSuccess: () => "granted",
        }),
      );
      if (access === "unknown") return null;
      if (access === "ended") return "share-ended" as const;
    }
    return (yield* stillShared) ? null : ("share-ended" as const);
  });

  /**
   * Home to member on the channel. A view older than the one held is ignored, also a removal; a
   * thread that cannot hold its place tells the home it left.
   */
  const applyChannelView = Effect.fn("LinkService.applyChannelView")(function* (
    delivery: RelayLinkDelivery,
    version: number | undefined,
  ) {
    const body = delivery.body;
    if (body.kind !== "member-joined" && body.kind !== "member-left") return;
    const threadId = delivery.target.threadId;
    const held = (yield* listMemberships).find(
      (membership) => membership.linkId === delivery.linkId && membership.threadId === threadId,
    );
    const incoming = version ?? (body.kind === "member-joined" ? body.version : undefined);
    if (isStaleView(held?.version, incoming)) return;
    const left = yield* store.leftAt(delivery.linkId, threadId).pipe(Effect.mapError(storeFailure));
    if (held === undefined && body.kind === "member-joined" && leftSince(left, incoming)) {
      yield* leftAgain(delivery, left);
      return;
    }
    const giveUp =
      held === undefined
        ? Effect.void
        : store
            .deleteRemoteMembership({ linkId: delivery.linkId, threadId })
            .pipe(
              Effect.andThen(
                store.putLeft(
                  delivery.linkId,
                  threadId,
                  Math.max(held.version ?? 0, incoming ?? 0),
                ),
              ),
            );
    const drop = giveUp.pipe(Effect.mapError(storeFailure));
    if (body.kind === "member-left") {
      if (held?.home.environmentId === delivery.sender.environmentId) yield* drop;
      yield* leaveHeard(delivery, incoming);
      return;
    }
    if (!body.members.some((member) => sameThread(member, local(threadId)))) {
      yield* drop;
      yield* leaveHeard(delivery, incoming);
      return;
    }
    const reason = yield* cannotHold(delivery, { threadId }, Effect.succeed(true));
    if (reason !== null) {
      yield* leaveGroup(
        {
          linkId: delivery.linkId,
          threadId,
          home: delivery.sender,
          ...(incoming === undefined ? {} : { version: incoming }),
        },
        reason,
        { drop: giveUp },
      );
      yield* flushLater;
      return;
    }
    yield* store
      .transaction(
        Effect.andThen(
          store.clearLeft(delivery.linkId, threadId, leaveId(delivery.linkId, threadId)),
          store.putRemoteMembership({
            linkId: delivery.linkId,
            threadId,
            home: delivery.sender,
            name: body.linkName,
            status: body.status,
            members: body.members,
            homeAccountId: delivery.actingAccountId,
            homeOrganization: delivery.actingOrganization,
            relation: delivery.relation,
            ...(incoming === undefined ? {} : { version: incoming }),
          }),
        ),
      )
      .pipe(Effect.mapError(storeFailure));
  });

  /**
   * At the home: a member says whether its thread still holds its place. A leave from before the
   * member's latest join is stale; an outdated member gets the group now, a stranger `null`.
   */
  const memberHolds = Effect.fn("LinkService.memberHolds")(function* (
    body: LinkMembershipBody,
    options: { readonly legacy?: boolean } = {},
  ) {
    const group = (yield* listGroups).find((candidate) => candidate.linkId === body.linkId);
    const member = { environmentId: body.sender.environmentId, threadId: body.sender.threadId };
    const listed = group?.members.some((candidate) => sameThread(candidate, member)) === true;
    const versions = yield* store
      .groupVersions(body.linkId, member)
      .pipe(Effect.mapError(storeFailure));
    if (!body.held) {
      if (group !== undefined && listed) {
        yield* removeFromHome(group, member, body.reason ?? "share-ended", body.version);
      }
      return;
    }
    const speaker = group?.members.find((candidate) => isLocal(candidate));
    if (group !== undefined && listed && speaker !== undefined) {
      // A home restored from an older database answers with the member's version, or the member
      // would keep ignoring it as stale.
      if (body.version !== versions.version) {
        const version = Math.max(versions.version, body.version);
        yield* sendView(
          body.linkId,
          speaker,
          member,
          yield* groupView(group, version),
          undefined,
          options,
        );
      }
    } else if (isLocal(body.target)) {
      // Never older than what the member holds, or it would keep a group the home does not know.
      yield* sendView(
        body.linkId,
        body.target,
        member,
        null,
        Math.max(versions.version, body.version),
        options,
      );
    }
    yield* flushLater;
  });

  /** Status and results from the channel; one for a task still settling is delivered again. */
  const receiveFromChannel = Effect.fn("LinkService.receiveFromChannel")(function* (
    delivery: RelayLinkDelivery,
  ) {
    const body = delivery.body;
    if (body.kind === "status" || body.kind === "result") {
      const row = yield* store.getTask(body.taskId).pipe(Effect.mapError(storeFailure));
      if (row !== null && isLocal(row.requester) && sameThread(row.assignee, delivery.sender)) {
        if (inFlight.has(row.taskId)) {
          return yield* new LinkChannelPort.LinkInboundRetry({ cause: "still settling" });
        }
        yield* port.clearPending(row.taskId);
      }
    }
    // This machine's own failure: delivered again, since the marker that would end the task is gone.
    return yield* receiveKind(delivery).pipe(
      Effect.catch((error) =>
        isTransientFailure(error)
          ? Effect.fail(new LinkChannelPort.LinkInboundRetry({ cause: error }))
          : receiptOf(error),
      ),
    );
  });

  const isInboundRetry = Schema.is(LinkChannelPort.LinkInboundRetry);
  /** Whatever goes wrong taking a channel delivery makes the channel deliver it again. */
  const retryLater = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, LinkChannelPort.LinkInboundRetry, R> =>
    effect.pipe(
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        return Effect.fail(
          isInboundRetry(error) ? error : new LinkChannelPort.LinkInboundRetry({ cause: error }),
        );
      }),
    );

  yield* inbound.bind({
    existing: (delivery) =>
      delivery.body.kind === "task"
        ? retryLater(writes.withPermits(1)(takenAgain(delivery, delivery.body)))
        : Effect.succeed(null),
    applyView: (delivery, info) => retryLater(applyChannelView(delivery, info.version)),
    membership: (body) => retryLater(memberHolds(body)),
    receive: (delivery) => retryLater(receiveFromChannel(delivery)),
    sendLegacy: Effect.fn("LinkService.sendLegacy")(
      function* (envelope: RelayLinkEnvelope) {
        // A leave the channel could not take: one refused after the thread is back in the group
        // never goes. While that is unsure, the copy waits in the old outbox, which sends only a
        // kept leave.
        const sending = isOwnLeave(envelope)
          ? yield* ownLeaveNow(envelope).pipe(Effect.orElseSucceed(() => envelope))
          : envelope;
        if (sending === null) return;
        yield* enqueueLegacy(sending);
        yield* flushLater;
      },
      (effect) =>
        effect.pipe(
          Effect.catchCause(logCause("Failed to queue a link envelope for the old path")),
        ),
    ),
    home: (linkId, threadId) =>
      retryLater(
        listMemberships.pipe(
          Effect.map(
            (memberships) =>
              memberships.find(
                (membership) => membership.linkId === linkId && membership.threadId === threadId,
              )?.home.environmentId ?? null,
          ),
        ),
      ),
  });

  /** The home tells every remote member the group as it is now. */
  const homeViewsAgain = Effect.gen(function* () {
    for (const group of yield* listGroups) {
      const speaker = group.members.find((member) => isLocal(member));
      const remote = group.members.filter((member) => !isLocal(member));
      if (speaker === undefined || remote.length === 0) continue;
      const { version } = yield* store
        .groupVersions(group.linkId)
        .pipe(Effect.mapError(storeFailure));
      const view = yield* groupView(group, version);
      for (const member of remote) yield* sendView(group.linkId, speaker, member, view);
    }
  });

  /**
   * Start and each new binding: the home tells every remote member the group, and each member
   * tells each home whether it still holds its place.
   */
  // A new binding also brings again what a task run here reported under the earlier one, which
  // the relay may have dropped with it.
  const reconcile = Effect.suspend(() => reconnected).pipe(
    Effect.catchCause(logCause("Failed to reconcile link groups over the message channel")),
  );

  /**
   * Member to each home: whether this thread still holds its place, at the last view it got, so a
   * view or removal that never reached it is answered anew. On the channel where the home takes
   * it, otherwise the old way, and the home answers on the same path.
   */
  const askHomes = Effect.gen(function* () {
    // First: a leave the loop below finds is sent as it is found, so it must not go twice.
    yield* leavesAgain.pipe(
      Effect.catchCause(logCause("Failed to tell the homes of linked groups a leave again")),
    );
    for (const membership of yield* listMemberships) {
      const reason = yield* cannotHold(
        null,
        membership,
        homeStillShared(membership.threadId, true)(membership),
      );
      if (reason !== null) {
        yield* notCatchUp(
          leaveGroup(membership, reason, {
            drop: store.deleteRemoteMembership({
              linkId: membership.linkId,
              threadId: membership.threadId,
            }),
          }),
        );
        continue;
      }
      yield* enqueue(heldEnvelope(membership), { flush: false });
    }
  }).pipe(Effect.catchCause(logCause("Failed to ask the homes of linked groups again")));

  /** What a reconnect sends again, as catch-up: paced behind new messages. */
  const sendAgain = Effect.gen(function* () {
    // A view the relay took but a member's older build dropped comes again now; each member asks
    // again after the groups it holds, so a removal the relay dropped on the way is answered anew.
    yield* homeViewsAgain;
    yield* askHomes;

    const recent = yield* store
      .tasksSince((yield* nowMs) - OUTBOX_MAX_AGE_MS)
      .pipe(Effect.mapError(storeFailure));
    // Each task still running here for another environment says how it goes; one that ended is
    // reported again when its requester asks. Each task stopped or given up here calls its run
    // back again: a cancel the relay refused is kept only until a restart.
    for (const row of recent) {
      if (isLocal(row.assignee) && !isLocal(row.requester)) {
        const run = yield* assigneeRun(row).pipe(Effect.orElseSucceed(() => undefined));
        if (run !== undefined && !isTerminalRun(run)) {
          yield* reportRun(row.assignee.threadId, run.id, { again: true });
        }
      }
      yield* cancelAgain(row);
    }
    yield* retryRefused();
  });

  /**
   * After a reconnect: tasks run here say how they go, refused messages go again, and remote tasks
   * are checked once for an environment that went away.
   */
  const reconnected = Effect.gen(function* () {
    yield* asCatchUp(sendAgain);
    yield* checkRemoteTasks(null, { ask: true });
  }).pipe(Effect.catchCause(logCause("Failed to catch up linked threads after a reconnect")));

  /**
   * A queued run for another computer's task, at start: a power loss may have rolled back its
   * cancel or result, which cannot be told here. It reports itself queued, so a requester that
   * ended the task calls it back; its start waits for that up to `START_ASK_WAIT`, if reachable.
   */
  const askBeforeStart = Effect.fn("LinkService.askBeforeStart")(function* (
    row: LinkStore.LinkTaskIndexRow,
    run: OrchestrationV2Run,
  ) {
    // Held before it asks. Unreachable ends the wait at once; otherwise it lasts the limit from
    // now, however slow the relay is to answer or to take the report.
    const unreachable = yield* Deferred.make<void>();
    yield* orchestrator
      .holdLinkRunStart(
        row.assignee.threadId,
        run.id,
        Deferred.await(unreachable).pipe(Effect.timeoutOption(START_ASK_WAIT), Effect.asVoid),
      )
      .pipe(Effect.forkIn(serviceScope, { startImmediately: true }));
    yield* Effect.gen(function* () {
      const presence = yield* relay.presence({ sender: row.assignee, targets: [row.requester] });
      const requester = presence?.peers.find((peer) => sameThread(peer, row.requester));
      if (requester?.authorized !== true || !requester.online) {
        return yield* Deferred.succeed(unreachable, undefined);
      }
      yield* reportRun(row.assignee.threadId, run.id, { again: true, queued: true });
    }).pipe(
      Effect.catchCause(logCause("Failed to ask a requester before its task starts")),
      Effect.forkIn(serviceScope, { startImmediately: true }),
    );
  });

  /**
   * A task's result at start, as `delivery.result` returns it; on the channel a run still going
   * reports its state in the reconcile instead, once.
   */
  const resultAtStart = Effect.fn("LinkService.resultAtStart")(function* (
    row: LinkStore.LinkTaskIndexRow,
    onChannel: boolean,
  ) {
    if (onChannel && isLocal(row.assignee) && !isLocal(row.requester)) {
      const run = yield* assigneeRun(row).pipe(Effect.orElseSucceed(() => undefined));
      if (run === undefined || !isTerminalRun(run)) return;
    }
    yield* delivery.result(row);
  });

  // A run asking its requester holds its start before the catch-up below is forked, so the
  // startup recovery's queue starts come after it. Each thread's runs are read once.
  const recentAtStart = yield* store
    .tasksSince((yield* nowMs) - OUTBOX_MAX_AGE_MS)
    .pipe(Effect.mapError(storeFailure), Effect.exit);
  yield* Effect.gen(function* () {
    if (Exit.isFailure(recentAtStart)) return;
    const taken = recentAtStart.value.filter(
      (row) => isLocal(row.assignee) && !isLocal(row.requester),
    );
    for (const threadId of new Set(taken.map((row) => row.assignee.threadId))) {
      const { runs } = yield* orchestrator
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
      for (const row of taken) {
        if (row.assignee.threadId !== threadId) continue;
        const run = runs
          .filter((candidate) => candidate.linkTask?.taskId === row.taskId)
          .toSorted((left, right) => right.ordinal - left.ordinal)[0];
        if (run?.status === "queued") yield* askBeforeStart(row, run).pipe(Effect.ignore);
      }
    }
  }).pipe(Effect.catchCause(logCause("Failed to hold link runs that ask first at start")));

  // Catch up on threads archived or deleted while the server was down, on remote tasks it stopped
  // before their answer, and on link tasks whose run ended before its result was returned.
  yield* Effect.gen(function* () {
    for (const group of yield* listGroups) {
      for (const member of group.members) {
        if (!isLocal(member)) continue;
        const shell = yield* orchestrator
          .getThreadShell(member.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
          yield* removeThread(
            member.threadId,
            shell?.archivedAt != null ? "thread-archived" : "thread-deleted",
          );
        }
      }
    }
    // On the old path the home tells every remote member the group again: a change committed
    // just before a stop may never have queued its view. Each member asks after the groups it
    // holds, which a home that removed it answers. The channel's reconcile does both there.
    if (!(yield* port.open)) {
      yield* homeViewsAgain;
      yield* askHomes;
    }
    const recent = yield* recentAtStart;
    // Only results never handed over go again: a run that ended just before the stop, or one the
    // relay could not deliver. A requester that lost one asks after it.
    const handedOver = yield* store
      .resultsSent((yield* nowMs) - OUTBOX_MAX_AGE_MS)
      .pipe(Effect.orElseSucceed((): ReadonlySet<string> => new Set()));
    const onChannel = yield* port.open;
    for (const row of recent) yield* reclaimIntent(row).pipe(Effect.ignore);
    yield* asCatchUp(
      Effect.gen(function* () {
        // Newest first: the result really missing (a run that ended just before the stop) goes
        // before a day of others on the first start without marks.
        for (const row of recent.toReversed()) {
          if (handedOver.has(row.taskId)) continue;
          yield* resultAtStart(row, onChannel).pipe(Effect.ignore);
        }
      }),
    );
    // Deadlines of tasks the channel holds; also once it is closed, until none is left.
    for (const marker of yield* port.pending) {
      const taskId = NodeId.make(marker.taskId);
      if (marker.current) yield* scheduleDeadline(taskId, marker.createdAtMs);
      else yield* expire(taskId);
    }
    // Off the channel, start does what its reconnect would: a cancel the channel refused before
    // was kept only in memory, and what the old path's relay refused goes again.
    if (!(yield* port.open)) {
      for (const row of recent) yield* cancelAgain(row, { legacy: true }).pipe(Effect.ignore);
      yield* retryRefused();
    }
    yield* flushOutbox;
    // The channel's reconcile asks after remote tasks; on the old path, start does, once a task
    // still queued here has gone first.
    if (!(yield* port.open)) yield* checkRemoteTasks(recent, { ask: true });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Failed to reconcile link groups", { cause })),
    Effect.forkScoped,
  );

  yield* port.events.pipe(
    Stream.runForEach((event) =>
      channelEvent(event).pipe(
        Effect.catchCause(logCause("Failed to handle a link channel event")),
      ),
    ),
    Effect.forkScoped,
  );
  // Timers do not run while the machine sleeps: the first sync after waking also judges every
  // task the wall clock says is past its deadline.
  const judgeAfterSync = Effect.gen(function* () {
    const now = yield* nowMs;
    const due = new Set(awaitingSync);
    for (const marker of yield* port.pending) {
      if (marker.createdAtMs + LINK_TASK_DEADLINE_MS <= now) due.add(NodeId.make(marker.taskId));
    }
    yield* Effect.forEach(due, expire, { discard: true });
  });
  yield* port.synced.pipe(
    Stream.runForEach(() => judgeAfterSync),
    Effect.forkScoped,
  );
  yield* port.reconcile.pipe(
    Stream.runForEach(() => reconcile),
    Effect.forkScoped,
  );
  if (Option.isSome(shareSignals)) {
    yield* (yield* shareSignals.value.subscribe).pipe(
      Stream.runForEach((threadId) =>
        port.open.pipe(
          Effect.flatMap((open) =>
            open
              ? Effect.andThen(speakerViewsAgain(threadId), retryRefused(threadId))
              : retryRefused(threadId),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }
  if (Option.isSome(endpoints)) {
    // The process's first connection, soon after it starts, is part of its start, whose reconcile
    // already sent everything again: it only asks after remote tasks, which needs the relay.
    let connectedBefore = false;
    const startedAt = yield* nowMs;
    yield* (endpoints.value.tunnelConnectedBroadcast ?? Stream.empty).pipe(
      // cloudflared opens several connections per reconnect; one catch-up covers them. Off the
      // channel, members ask their homes again and what the old path's relay refused goes again.
      Stream.debounce("3 seconds"),
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const first = !connectedBefore && (yield* nowMs) - startedAt < FIRST_CONNECT_MS;
          connectedBefore = true;
          if (!(yield* port.open)) return yield* Effect.andThen(askHomes, retryRefused());
          if (first) return yield* checkRemoteTasks(null, { ask: true });
          yield* reconnected;
        }),
      ),
      Effect.forkScoped,
    );
  }

  // With the channel closed, as before: the outbox every minute and remote tasks every 3 minutes.
  // With it open, nothing on a timer: the outbox only while something waits in it.
  yield* Effect.gen(function* () {
    if (yield* port.open) {
      const waiting = yield* store.listOutbox.pipe(Effect.orElseSucceed(() => []));
      if (waiting.length === 0) return yield* Queue.take(outboxFilled);
    }
    yield* flushOutbox;
  }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.delay("1 minute"), Effect.forkScoped);
  yield* port.open.pipe(
    Effect.flatMap((open) => (open ? Effect.void : checkRemoteTasks(null, {}))),
    Effect.repeat(Schedule.spaced("3 minutes")),
    Effect.delay("3 minutes"),
    Effect.forkScoped,
  );

  return LinkService.of({
    snapshot,
    subscribe: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(snapshot),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => snapshot)),
        );
      }),
    ),
    create,
    setMember,
    removeMember,
    pause: groupCommand("link.pause"),
    resume: groupCommand("link.resume"),
    end: groupCommand("link.end"),
    peers,
    activity,
    recordActivity,
    resolvePeer,
    assign,
    stopTask,
    stopTaskIfLinked,
    getChain,
    receive,
    returnRemoteResult,
    flushOutbox,
  });
});

export const layer = Layer.effect(LinkService, make);

export const userStopper = "the user";
export const agentStopper = (threadTitle: string) => `the agent in "${threadTitle}"`;
