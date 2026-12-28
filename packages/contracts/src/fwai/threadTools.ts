import * as Schema from "effect/Schema";

import { ThreadToolOverrides } from "../agentTools.ts";
import {
  CheckpointId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { OrchestrationV2LimitRecovery } from "../orchestrationV2.ts";
import { ProviderInteractionMode, ProviderRequestKind, RuntimeMode } from "../providerPolicy.ts";
import { ThreadWorkspaceDestination } from "../rpc.ts";
import { ThreadTag } from "../threadTags.ts";
import { FwaiApproveForUserFields } from "./orchestratorMcp.ts";

/**
 * Actions and fields fwai adds to upstream's thread MCP tools (`t3_thread_organize`,
 * `t3_thread_configure`, `t3_queue`, `t3_pending_request`, `t3_thread_search`), and its own
 * `fwai_thread_rollback`. Each bundle is spread into the upstream tool's parameters.
 */

export const FWAI_THREAD_ORGANIZE_ACTIONS = [
  "status",
  "tag",
  "untag",
  "enable_auto_settle",
  "disable_auto_settle",
  "reorder",
  "mark_read",
  "move_workspace",
  "delete",
  "stop_session",
] as const;
export type FwaiThreadOrganizeAction = (typeof FWAI_THREAD_ORGANIZE_ACTIONS)[number];

export const FwaiThreadOrganizeFields = {
  tag: Schema.optional(ThreadTag),
  placeBeforeThreadId: Schema.optional(ThreadId).annotate({
    description: "reorder: the thread that ends up directly below it in its list.",
  }),
  placeAfterThreadId: Schema.optional(ThreadId).annotate({
    description: "reorder: the thread that ends up directly above it in its list.",
  }),
  workspace: Schema.optional(ThreadWorkspaceDestination).annotate({
    description: "move_workspace: a project, a folder, or scratch. Only while the thread is idle.",
  }),
} as const;

export const FwaiThreadOrganizeStatus = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  worktreePath: Schema.NullOr(Schema.String),
  pinned: Schema.Boolean,
  tags: Schema.Array(Schema.String),
  autoSettle: Schema.Boolean,
  settled: Schema.Boolean,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  archived: Schema.Boolean,
  lastVisitedAt: Schema.NullOr(IsoDateTime),
  /** Provider sessions still attached; `stop_session` ends them. */
  providerSessions: NonNegativeInt,
});
export type FwaiThreadOrganizeStatus = typeof FwaiThreadOrganizeStatus.Type;

export const FwaiThreadWorkspaceMoved = Schema.Struct({
  projectId: ProjectId,
  cwd: TrimmedNonEmptyString,
});

export const FwaiThreadSessionsStopped = Schema.Struct({
  stoppedSessions: NonNegativeInt,
});

/** Spread into `t3_thread_organize`'s success union. */
export const FWAI_THREAD_ORGANIZE_RESULTS = [
  FwaiThreadOrganizeStatus,
  FwaiThreadWorkspaceMoved,
  FwaiThreadSessionsStopped,
] as const;

/** One switch per MCP server or skill name: on, off, or null to follow settings again. */
const ToolSwitches = Schema.Record(TrimmedNonEmptyString, Schema.NullOr(Schema.Boolean));

export const FwaiThreadConfigureFields = {
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  toolSwitches: Schema.optional(
    Schema.Struct({
      mcpServers: Schema.optional(ToolSwitches),
      skills: Schema.optional(ToolSwitches),
    }),
  ),
  ...FwaiApproveForUserFields,
  managed: Schema.optional(Schema.Boolean).annotate({
    description:
      "fwai Bot's window only: whether a top-level thread it opened is yours to look after again.",
  }),
  /** Why the mode is needed, for the person asked to allow it. */
  reason: Schema.optional(Schema.String),
  /** fwai Gateway project whose quota the thread uses; null follows the default. */
  gatewayProjectId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** After a usage limit stopped the thread: resume at the reset and/or snooze until it. null clears. */
  limitRecovery: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        autoResume: Schema.optional(Schema.Boolean),
        snooze: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
} as const;
/** The fields that change the thread: a `reason` alone changes nothing. */
export const FWAI_THREAD_CONFIGURE_FIELD_NAMES = (
  Object.keys(FwaiThreadConfigureFields) as Array<keyof typeof FwaiThreadConfigureFields>
).filter((name) => name !== "reason");

/** Spread into `t3_thread_configure`'s read result. */
export const FwaiThreadConfigurationFields = {
  toolOverrides: Schema.optional(ThreadToolOverrides),
  gatewayProjectId: Schema.optional(Schema.NullOr(Schema.String)),
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecovery)),
  /** For the personal agent's window, of its own task. */
  approveForUser: Schema.optional(Schema.Boolean),
  /** Of a top-level thread its window opened: whether the window still looks after it. */
  managed: Schema.optional(Schema.Boolean),
} as const;

export const FWAI_QUEUE_ACTIONS = ["resume", "start_now", "retry_prepare", "cancel_setup"] as const;
export type FwaiQueueAction = (typeof FWAI_QUEUE_ACTIONS)[number];

/** Spread into `t3_queue`'s read and list entries. */
export const FwaiQueueEntryFields = {
  attachmentNames: Schema.optional(Schema.Array(Schema.String)),
  model: Schema.optional(Schema.String),
} as const;

export const FwaiQueueSetupCancelled = Schema.Struct({ cancelled: Schema.Boolean });

export const FWAI_PENDING_REQUEST_ACTIONS = ["approve", "deny", "dismiss"] as const;
export type FwaiPendingRequestAction = (typeof FWAI_PENDING_REQUEST_ACTIONS)[number];

export const FwaiPendingRequestFields = {
  /** approve: also allow the same kind of request for the rest of the session. */
  forSession: Schema.optional(Schema.Boolean),
  /** deny: tell the agent why. */
  feedback: Schema.optional(Schema.String.check(Schema.isMaxLength(4000))),
} as const;

/** A denial whose feedback could not be delivered. */
export const FwaiPendingRequestDeniedResult = Schema.Struct({
  sequence: NonNegativeInt,
  feedbackNotSent: Schema.String,
});

export const FwaiPendingApproval = Schema.Struct({
  requestId: RuntimeRequestId,
  kind: ProviderRequestKind,
  prompt: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});
export type FwaiPendingApproval = typeof FwaiPendingApproval.Type;

/** Spread into `t3_pending_request`'s list result. */
export const FwaiPendingRequestListFields = {
  approvals: Schema.optional(Schema.Array(FwaiPendingApproval)),
} as const;

/** Spread into `t3_thread_search`'s parameters: search inside one thread. */
export const FwaiThreadSearchFields = {
  threadId: Schema.optional(ThreadId).annotate({
    description: "Search inside this one thread's messages instead; matches come as `inThread`.",
  }),
} as const;

/** Spread into each `t3_thread_search` match. */
export const FwaiThreadSearchMatchFields = {
  /** A task the personal agent's window delegated; only that window's searches find them. */
  ownTask: Schema.optional(Schema.Literal(true)),
} as const;

export const FwaiThreadSearchInThreadResult = Schema.Struct({
  threadId: ThreadId,
  totalMatches: NonNegativeInt,
  /** The first matching entries; read one with `t3_thread_read`. */
  matches: Schema.Array(
    Schema.Struct({
      entryId: Schema.String,
      runId: Schema.NullOr(RunId),
      count: NonNegativeInt,
      snippet: Schema.optional(Schema.String),
    }),
  ),
});
export type FwaiThreadSearchInThreadResult = typeof FwaiThreadSearchInThreadResult.Type;

export const FwaiThreadRollbackInput = Schema.Struct({
  action: Schema.Literals(["list", "rollback"]),
  threadId: Schema.optional(ThreadId),
  /** rollback: the run ordinal to return to, as `list` shows it; later turns are removed. */
  turnCount: Schema.optional(NonNegativeInt),
  /** rollback: also restore files to that turn. Default: whether that turn kept files. */
  restoreFiles: Schema.optional(Schema.Boolean),
});
export type FwaiThreadRollbackInput = typeof FwaiThreadRollbackInput.Type;

export const FwaiThreadCheckpoints = Schema.Struct({
  threadId: ThreadId,
  checkpoints: Schema.Array(
    Schema.Struct({
      turnCount: NonNegativeInt,
      checkpointId: CheckpointId,
      runId: Schema.NullOr(RunId),
      /** Only the conversation can return; its files were not captured. */
      conversationOnly: Schema.Boolean,
      changedFiles: NonNegativeInt,
      capturedAt: IsoDateTime,
    }),
  ),
});
export type FwaiThreadCheckpoints = typeof FwaiThreadCheckpoints.Type;

export const FwaiThreadRolledBack = Schema.Struct({
  sequence: NonNegativeInt,
  turnCount: NonNegativeInt,
  restoredFiles: Schema.Boolean,
});
