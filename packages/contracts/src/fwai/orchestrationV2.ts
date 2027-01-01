import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  NodeId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  ThreadShareId,
  TrimmedNonEmptyString,
  MessageId,
} from "../baseSchemas.ts";
import { RuntimeMode } from "../providerPolicy.ts";
import { LinkTaskRecord, LinkTaskRun, LinkTaskSender, LinkThreadRef } from "./linkGroups.ts";
import {
  FwaiLocalExecAppThreadFields,
  FwaiLocalExecMessageDispatchFields,
  FwaiLocalExecRunFields,
  FwaiLocalExecThreadMetadataUpdateFields,
} from "./localExec.ts";
import { ThreadShare, ThreadShareRevokedLink, ThreadShareStatus } from "./threadShare.ts";
import { VaultDomain, VaultEntryId, VaultEntryName } from "./vault.ts";

/** Field packs and union members fwai adds to upstream's orchestration V2 schemas. */

/**
 * A run a group chat started. Set by the server only. `originBotDeliveryId` is the
 * delivery's id on every run that comes of it: the thread's continuations, delegated children and
 * their own runs; such runs get only the group tool allowlist. `botDeliveryId` stays on the bound
 * thread's own runs (the delivery and its continuations), whose final answer goes back to the group.
 */
const FwaiChatBotRunFields = {
  originBotDeliveryId: Schema.optional(TrimmedNonEmptyString),
  botDeliveryId: Schema.optional(TrimmedNonEmptyString),
} as const;

/**
 * Set by the server only: the run's `originClientSessionId` is not its own message's but one it
 * borrows, as a delegated task or a wake-up after the turn does. Its account and client calls
 * then always ask the owner.
 */
const FwaiInheritedOriginClientFields = {
  inheritedOriginClient: Schema.optional(Schema.Boolean),
} as const;

/**
 * Set by the server only: a scheduled task or webhook started the run, or the run comes of one
 * (its continuations, delegated tasks, threads it launched). Nobody is there to answer a card.
 * `false`: it started so, and its owner joined it since, in the personal agent's window.
 */
const FwaiUnattendedRunFields = {
  unattended: Schema.optional(Schema.Boolean),
} as const;

/**
 * Set by the server only: a group AI's thread. `live` while a bot that is not removed or invalid
 * is bound to it, `retired` once none is; absent for any other thread. Lists file it by this alone.
 */
export const FwaiGroupBotBinding = Schema.Literals(["live", "retired"]);
export type FwaiGroupBotBinding = typeof FwaiGroupBotBinding.Type;

/**
 * Set by the server only: the colleague's request this thread works for, by its work key. The
 * thread and every thread it starts have no vault access and write only to threads of the same
 * request; it stays for the thread's life.
 */
const FwaiAgentWorkThreadFields = {
  originAgentRequestId: Schema.optional(TrimmedNonEmptyString),
} as const;

export const FwaiAppThreadFields = {
  ...FwaiAgentWorkThreadFields,
  /** Organization project whose quota this thread's fwai Gateway requests use; null follows the default. */
  fwaiGatewayProjectId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** People in the owner's organization this thread is shared with (#20). */
  shares: Schema.optional(Schema.Array(ThreadShare)),
  /** Set by the server only: single links revoked here that have not expired. */
  revokedLinks: Schema.optional(Schema.Array(ThreadShareRevokedLink)),
  /** Set by the server only: the scheduled task whose run opened this thread. */
  fwaiScheduledTaskId: Schema.optional(ScheduledTaskId),
  fwaiGroupBot: Schema.optional(FwaiGroupBotBinding),
  /**
   * Set by the server only: the group chat request whose work created or forked this thread. What
   * the request may clean up, stop or merge into is decided by this, not by who ran there.
   */
  originBotDeliveryId: Schema.optional(TrimmedNonEmptyString),
  ...FwaiLocalExecAppThreadFields,
} as const;

export const FWAI_APP_THREAD_EVENT_TYPES = ["thread.shares-updated"] as const;

export const FwaiRunFields = {
  /** The run handles a task assigned by a linked thread; its end returns the result there. */
  linkTask: Schema.optional(LinkTaskRun),
  /** No broader than this, whatever the thread's mode: a collaborator's run on a shared thread. */
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  /** The account the run acts for; absent for the environment owner. Set by the server only. */
  actingAccountId: Schema.optional(TrimmedNonEmptyString),
  /** Set by the server only: the owner session whose message started the run, for client actions. */
  originClientSessionId: Schema.optional(TrimmedNonEmptyString),
  ...FwaiInheritedOriginClientFields,
  /**
   * Set by the server only: how many times the owner's steer gave the run the client it wrote
   * from. A write from an older snapshot of the run (its end is one) keeps the newer client.
   */
  originClientSteerCount: Schema.optional(NonNegativeInt),
  ...FwaiChatBotRunFields,
  ...FwaiUnattendedRunFields,
  ...FwaiLocalExecRunFields,
} as const;

export const FwaiSubagentFields = {
  /** An existing thread that took the task, instead of a new child. */
  assignee: Schema.optional(LinkThreadRef),
  link: Schema.optional(LinkTaskRecord),
} as const;

export const FwaiProviderThreadNativeMetadataFields = {
  /** Codex's `model_provider` at thread start; a thread keeps it for life (fwai Gateway routing). */
  modelProviderId: Schema.optional(TrimmedNonEmptyString),
} as const;

export const FwaiRuntimeRequestFields = {
  /** The collaborator whose message started the run that asks, so the owner sees who. */
  requestedByAccountId: Schema.optional(TrimmedNonEmptyString),
  /** The collaborator who answered it; absent when the owner or an agent did. */
  answeredByAccountId: Schema.optional(TrimmedNonEmptyString),
} as const;

export const FwaiPendingRuntimeRequestSummaryFields = {
  ...FwaiRuntimeRequestFields,
  /** Its thread works for a colleague's request: only the owner answers, also in the agent's window. */
  agentWorkRequest: Schema.optional(Schema.Boolean),
} as const;

export const FwaiMessageFields = {
  authorAccountId: Schema.optional(TrimmedNonEmptyString),
} as const;

export const FwaiMessageDispatchCommandFields = {
  ...FwaiMessageFields,
  /** Set by the server for a collaborator who must not run commands unasked (#20). */
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  /** Set by the server only: the account the new run acts for; absent for the owner. */
  actingAccountId: Schema.optional(TrimmedNonEmptyString),
  /** Set by the server only: the owner session that sent the message, for client actions. */
  originClientSessionId: Schema.optional(TrimmedNonEmptyString),
  ...FwaiInheritedOriginClientFields,
  /** Set by the server only. */
  ...FwaiChatBotRunFields,
  ...FwaiUnattendedRunFields,
  ...FwaiLocalExecMessageDispatchFields,
} as const;

/**
 * Set by the server only: what the calling MCP request was held to when it delegated, so a child
 * started from a run that a group chat or another account reached stays under the same limits.
 * Never `botDeliveryId`: a child does not answer the group.
 */
export const FwaiDelegatedTaskRequestFields = {
  actingAccountId: Schema.optional(TrimmedNonEmptyString),
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  originBotDeliveryId: Schema.optional(TrimmedNonEmptyString),
  /**
   * The local project the child runs in, at its root or in a new worktree there, when it is not
   * the parent's. Only the personal agent's window may name one; absent: the parent's.
   */
  targetProjectId: Schema.optional(ProjectId),
  ...FwaiUnattendedRunFields,
} as const;

export const FwaiThreadShellFields = {
  /** Shares of any status (#20), so lists can show shared threads without their details. */
  shareCount: Schema.optional(NonNegativeInt),
  /** Shares an agent proposed that wait for the owner's approval. */
  proposedShareCount: Schema.optional(NonNegativeInt),
  /** The scheduled task whose run opened this thread; lists keep it in Automations. */
  fwaiScheduledTaskId: Schema.optional(ScheduledTaskId),
  /** A group AI's thread: lists keep a live one in the "Group bot" folder, a retired one settled. */
  fwaiGroupBot: Schema.optional(FwaiGroupBotBinding),
  /**
   * When the personal agent's window last replied, whatever run came after; null before its first.
   * Only on that window, and absent from older servers.
   */
  fwaiAgentReplyAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
} as const;

/**
 * A row's lane: a thread a scheduled task's run opened is never an older settled thread. Its own
 * lane keeps the newest settled ones in snapshots and pages the rest (`fwaiAutomations`).
 */
export type FwaiAutomationLaneRow = {
  readonly fwaiScheduledTaskId?: ScheduledTaskId | undefined;
};

/** `orchestration.getOlderSettledThreads` reads the Automations lane instead of Settled's. */
export const FwaiOlderSettledThreadsInputFields = {
  fwaiAutomations: Schema.optionalKey(Schema.Boolean),
} as const;

/**
 * The Automations lane's cut in a snapshot that omits older settled threads, as `olderSettled` is
 * Settled's: the lane keeps its threads settled at or after `before` and counts, per project, the
 * ones `isOlderSettledAutomationShell` matches, sent or not.
 */
export const FwaiOlderSettledAutomations = Schema.Struct({
  before: IsoDateTime,
  asOfSequence: NonNegativeInt,
  counts: Schema.Array(Schema.Struct({ projectId: ProjectId, count: NonNegativeInt })),
});
export type FwaiOlderSettledAutomations = typeof FwaiOlderSettledAutomations.Type;

export const FwaiShellSnapshotFields = {
  fwaiOlderSettledAutomations: Schema.optionalKey(FwaiOlderSettledAutomations),
} as const;

export const FwaiSearchThreadsInputFields = {
  /** The lane's `before`: with `olderSettledBefore`, its threads match against this cut instead. */
  fwaiOlderAutomationsBefore: Schema.optionalKey(IsoDateTime),
} as const;

/** Compact shell wire (`compactShell=1`): share counts always travel as they are. */
export const FWAI_THREAD_SHELL_WIRE_POLICY = {
  shareCount: "keep",
  proposedShareCount: "keep",
  fwaiScheduledTaskId: "keep",
  fwaiGroupBot: "keep",
  fwaiAgentReplyAt: "keep",
} as const;

/** What `thread.create` itself carries, with or without a first message. */
export const FwaiThreadCreateFields = FwaiAgentWorkThreadFields;

export const FwaiThreadCreateInitialMessageFields = {
  /** Set by the server only: the account the thread's first run acts for. */
  actingAccountId: Schema.optional(TrimmedNonEmptyString),
  /** Set by the server only: the runtime mode that run may not exceed. */
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  /** Set by the server only: the group chat request that run comes of. */
  originBotDeliveryId: Schema.optional(TrimmedNonEmptyString),
  /** Set by the server only: the owner session that sent it, for client actions. */
  originClientSessionId: Schema.optional(TrimmedNonEmptyString),
  ...FwaiUnattendedRunFields,
  /** Set by the server only: the first run's computer, which the new thread remembers. */
  ...FwaiLocalExecMessageDispatchFields,
} as const;

/**
 * What a client's `orchestration.launchThread` may add to the first message: the computer its turn
 * runs commands on. The new thread remembers it, as it would a later message's pick.
 */
export const FwaiThreadLaunchInitialMessageFields = {
  ...FwaiLocalExecMessageDispatchFields,
} as const;

export const FwaiThreadMetadataUpdateCommandFields = {
  /** Set (id) or clear (null, follow the default) the fwai Gateway quota project. */
  fwaiGatewayProjectId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Set by the server only: the account the `continuation` message's run acts for. */
  continuationActingAccountId: Schema.optional(TrimmedNonEmptyString),
  /** Set by the server only: a group chat run's handoff continues as that delivery. */
  continuationOriginBotDeliveryId: Schema.optional(TrimmedNonEmptyString),
  continuationBotDeliveryId: Schema.optional(TrimmedNonEmptyString),
  /** Set by the server only: the ceiling the `continuation` message's run keeps. */
  continuationRuntimeModeCeiling: Schema.optional(RuntimeMode),
  /** Set by the server only: the owner session the continuation's run answers, for client actions. */
  continuationOriginClientSessionId: Schema.optional(TrimmedNonEmptyString),
  /** Set by the server only: that client is one the asking run borrowed. */
  continuationInheritedOriginClient: Schema.optional(Schema.Boolean),
  /** Set by the server only: the continuation's run comes of a scheduled task or webhook. */
  continuationUnattended: Schema.optional(Schema.Boolean),
  /** Set by the server only, from the bound group AIs. */
  fwaiGroupBot: Schema.optional(FwaiGroupBotBinding),
  ...FwaiLocalExecThreadMetadataUpdateFields,
} as const;

/**
 * The agent asked for a vault entry by name. Without `requestedByAccountId` the
 * owner's run used it at once ("Used <name>"). With it, a run acting for that account asks the
 * owner to allow this one use: `pending` waits, `saved` is allowed, `declined` denied. Cards the
 * user answers never carry this.
 */
export const OrchestrationV2SecretRequestVault = Schema.Struct({
  entryId: VaultEntryId,
  entryName: VaultEntryName,
  requestedByAccountId: Schema.optional(TrimmedNonEmptyString),
  /**
   * The entry has no domains and the agent will type it into a page: the owner confirms the site
   * (the card's `site`, which they may change) before it is used, and it is written back to the
   * entry. Without `requestedByAccountId` it is the owner's own run asking.
   */
  confirmSite: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2SecretRequestVault = typeof OrchestrationV2SecretRequestVault.Type;

export const FwaiSecretRequestFields = {
  vault: Schema.optional(OrchestrationV2SecretRequestVault),
  /**
   * The host of the thread's page when the agent asked, read by the server. The value is bound to
   * it for typing into pages unless the user changes it on the card.
   */
  site: Schema.optional(VaultDomain),
  /** Beside `cancelled`: nobody answered in the time the agent gave. */
  expired: Schema.optional(Schema.Literal(true)),
} as const;

/** Server-only commands; spread into upstream's `OrchestrationV2InternalCommand`. */
export const FwaiOrchestrationV2InternalCommands = [
  // Thread share commands ThreadShareService issues for the owner, and from relay decisions.
  Schema.Struct({
    type: Schema.Literal("thread.share.grant"),
    commandId: CommandId,
    threadId: ThreadId,
    share: ThreadShare,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.share.revoke"),
    commandId: CommandId,
    threadId: ThreadId,
    shareId: ThreadShareId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.share.status.set"),
    commandId: CommandId,
    threadId: ThreadId,
    shareId: ThreadShareId,
    status: ThreadShareStatus,
  }),
  /** LinkService checks membership, hops, cycles and limits before it sends this. */
  Schema.Struct({
    type: Schema.Literal("link_task.assign"),
    commandId: CommandId,
    requester: LinkThreadRef,
    /** Absent only for a remote requester, whose run lives in its own environment. */
    requesterRunId: Schema.optional(RunId),
    requesterNodeId: Schema.optional(NodeId),
    assignee: LinkThreadRef,
    task: TrimmedNonEmptyString,
    link: LinkTaskRecord,
    sender: LinkTaskSender,
    /**
     * fwai (#21 phase 2): the side in another environment. Only this environment's half is
     * written: the queued run for a remote requester, the task record for a remote assignee.
     */
    remote: Schema.optional(Schema.Literals(["requester", "assignee"])),
    /** The requester's task id, which both environments share. Required with `remote`. */
    taskId: Schema.optional(NodeId),
    runtimeModeCeiling: Schema.optional(RuntimeMode),
    /** The account the assignee's run acts for; absent for the owner. */
    actingAccountId: Schema.optional(TrimmedNonEmptyString),
    /** The group chat request the requester's run comes of; the assignee's run keeps it. */
    originBotDeliveryId: Schema.optional(TrimmedNonEmptyString),
  }),
  /** Records who stopped a link task, before its run is interrupted, so the requester sees it. */
  Schema.Struct({
    type: Schema.Literal("link_task.mark-stopped"),
    commandId: CommandId,
    requesterThreadId: ThreadId,
    taskId: NodeId,
    stoppedBy: TrimmedNonEmptyString,
  }),
  /** A finished delegated task's own worktree was kept; the reason is added to the task. */
  Schema.Struct({
    type: Schema.Literal("delegated_task.worktree-kept"),
    commandId: CommandId,
    /** The parent thread that owns the task. */
    threadId: ThreadId,
    taskId: NodeId,
    reason: TrimmedNonEmptyString,
  }),
  /**
   * A webhook run that completed without doing anything: `retrying` adds a notice to the
   * run once its prompt has been sent again; `failed` adds the reason as an error and fails the run.
   */
  Schema.Struct({
    type: Schema.Literal("scheduled_task.empty-run"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    outcome: Schema.Literals(["retrying", "failed"]),
    message: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
  }),
  /**
   * What fwai Bot asked in a turn that is over, and its words left out: `text` is the reply
   * `messageId` with it, or a reply of its own when that turn has no such message.
   */
  Schema.Struct({
    type: Schema.Literal("agent_window.reply-completed"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    messageId: MessageId,
    text: TrimmedNonEmptyString,
  }),
] as const;
