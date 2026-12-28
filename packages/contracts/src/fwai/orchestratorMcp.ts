import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ThreadTurnRepositoryDiff } from "../checkpointDiff.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { RuntimeMode } from "../providerPolicy.ts";
import {
  ScheduledTaskWebhookDelivery,
  ScheduledTaskWebhookDeliveryId,
  ScheduledTaskWebhookDeliverySummary,
} from "../scheduledTask.ts";
import { RelaySharedThread } from "./relayShares.ts";
import { VaultDomains, VaultEntryKind, VaultEntryName } from "./vault.ts";

/** Spread into upstream's `OrchestratorMcpDelegatedTaskStatus`. */
export const FWAI_ORCHESTRATOR_MCP_DELEGATED_TASK_STATUSES = [
  /** A linked thread in another environment (#21): its owner must approve its commands. */
  "waiting_for_owner_approval",
  /** A linked thread in another environment cannot be reached right now. */
  "peer_offline",
] as const;

/** Spread into upstream's `OrchestratorMcpDelegateTaskResult`. */
export const FwaiDelegateTaskResultFields = {
  /** The mode a task of the personal agent's window started in. */
  runtimeMode: Schema.optional(RuntimeMode),
} as const;

/**
 * Spread into `delegate_task`'s and `t3_thread_configure`'s input: whether the personal agent's
 * window may answer this one task's permission requests although the task is supervised.
 */
export const FwaiApproveForUserFields = {
  approveForUser: Schema.optional(Schema.Boolean).annotate({
    description:
      "fwai Bot's window, supervised mode only: true when your user said to approve this task's requests for them. Pass it in the call that starts the task; without it only they answer.",
  }),
} as const;

/** Spread into upstream's `OrchestratorMcpRequestSecretInput`. */
export const FwaiOrchestratorMcpRequestSecretFields = {
  name: Schema.optional(VaultEntryName).annotate({
    description: "An entry from secret_list; others' runs need the owner's OK.",
  }),
  forPage: Schema.optional(Schema.Boolean).annotate({
    description: "With `name`, to fill the open page.",
  }),
} as const;

/** `secret_list`'s input. */
export const OrchestratorMcpSecretListInput = Schema.Struct({
  projectId: Schema.optional(ProjectId).annotate({
    description:
      "fwai Bot's window only: list what this other project may use, before handing work to it.",
  }),
});
export type OrchestratorMcpSecretListInput = typeof OrchestratorMcpSecretListInput.Type;

/** Vault entries the caller's project may use. Never values. */
export const OrchestratorMcpSecretListResult = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      name: VaultEntryName,
      kind: VaultEntryKind,
      username: Schema.optional(TrimmedNonEmptyString),
      domains: VaultDomains,
    }),
  ),
});
export type OrchestratorMcpSecretListResult = typeof OrchestratorMcpSecretListResult.Type;

/** Spread into `OrchestratorMcpFailure` codes: vault tool failures, messages from VAULT_TOOL_FAILURE_MESSAGES. */
export const FWAI_ORCHESTRATOR_MCP_FAILURE_CODES = [
  "not_allowed",
  "out_of_scope",
  "ambiguous_name",
  "approval_denied",
] as const;

/** Views fwai adds to `t3_thread_read`'s `view`. */
export const FWAI_THREAD_READ_VIEWS = ["diff"] as const;

/** Spread into upstream's `OrchestratorMcpThreadReadInput`. */
export const FwaiThreadReadInputFields = {
  runId: Schema.optional(RunId).annotate({
    description: "With view `diff`: only this run's file changes. Omit for the whole thread's.",
  }),
} as const;

/** Spread into upstream's `OrchestratorMcpThreadListInput`: threads others shared with the user. */
export const FwaiThreadListInputFields = {
  sharedWithMe: Schema.optional(Schema.Boolean).annotate({
    description:
      "List the threads other people shared with the user instead, through the client the user sent this message from. Read one with `t3_thread_read` and its `environmentId`.",
  }),
} as const;

/** Spread into upstream's `OrchestratorMcpThreadListResult`; set only with `sharedWithMe`. */
export const FwaiThreadListResultFields = {
  sharedThreads: Schema.optional(Schema.Array(RelaySharedThread)),
} as const;

/** `t3_thread_read` with view `diff`: file changes from the thread's checkpoints. */
export const FwaiThreadDiffResult = Schema.Struct({
  threadId: ThreadId,
  view: Schema.Literal("diff"),
  runId: Schema.NullOr(RunId),
  /** Checkpoint turns the diff spans; a run's turn is its ordinal. */
  fromTurnCount: NonNegativeInt,
  toTurnCount: NonNegativeInt,
  /** A unified diff of the thread's folder; ends in `[truncated]` when cut. */
  diff: Schema.String,
  repositories: Schema.optional(Schema.Array(ThreadTurnRepositoryDiff)),
});
export type FwaiThreadDiffResult = typeof FwaiThreadDiffResult.Type;

/** `schedule_task` actions fwai adds; `save` is upstream's create or update. */
const FWAI_SCHEDULE_TASK_ACTIONS = ["save", "webhook_deliveries", "rotate_webhook_token"] as const;

/** Where a scheduled task's runs work: a new worktree per run, or the project root. */
export const FwaiScheduledTaskWorkspace = Schema.Literals(["worktree", "project_root"]);
export type FwaiScheduledTaskWorkspace = typeof FwaiScheduledTaskWorkspace.Type;

/**
 * Spread into upstream's `OrchestratorMcpSaveScheduledTaskInput`. `modelSelection` is the agent
 * input schema upstream defines next to it, passed in to keep the contracts acyclic.
 */
export const fwaiScheduleTaskInputFields = <M extends Schema.Top>(modelSelection: M) =>
  ({
    action: Schema.optional(Schema.Literals(FWAI_SCHEDULE_TASK_ACTIONS)).annotate({
      description:
        "Default save. webhook_deliveries: the task's recent webhook deliveries, or one in full with `deliveryId`. rotate_webhook_token: a new webhook URL; the old one stops working.",
    }),
    modelSelection: Schema.optional(modelSelection).annotate({
      description:
        "Provider and model its runs use, from `orchestrator_capabilities`. Default: this thread's.",
    }),
    workspace: Schema.optional(FwaiScheduledTaskWorkspace).annotate({
      description:
        "worktree: each run in a new worktree from the default branch. project_root: in the project folder.",
    }),
    deliveryId: Schema.optional(ScheduledTaskWebhookDeliveryId),
  }) as const;

/** Spread into upstream's `OrchestratorMcpScheduledTask`: what its runs use. */
export const FwaiOrchestratorMcpScheduledTaskFields = {
  providerInstanceId: Schema.optional(ProviderInstanceId),
  model: Schema.optional(Schema.String),
  workspace: Schema.optional(FwaiScheduledTaskWorkspace),
} as const;

export const FwaiScheduledTaskWebhookDeliveriesResult = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  deliveries: Schema.Array(ScheduledTaskWebhookDeliverySummary),
});

export const FwaiScheduledTaskWebhookDeliveryResult = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  delivery: ScheduledTaskWebhookDelivery,
});

export const FwaiScheduledTaskWebhookRotatedResult = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  /** Absent without T3 Connect remote access; the user copies it from Settings. */
  webhookUrl: Schema.optional(Schema.String),
});

/** Spread into `schedule_task`'s success union. */
export const FWAI_SCHEDULE_TASK_RESULTS = [
  FwaiScheduledTaskWebhookDeliveriesResult,
  FwaiScheduledTaskWebhookDeliveryResult,
  FwaiScheduledTaskWebhookRotatedResult,
] as const;
