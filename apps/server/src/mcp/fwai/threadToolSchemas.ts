// fwai: what fwai adds to upstream's thread tool schemas (toolkits/thread/tools.ts), in one place
// so each upstream tool takes it with a marked spread.
import {
  FWAI_PENDING_REQUEST_ACTIONS,
  FWAI_QUEUE_ACTIONS,
  FWAI_THREAD_ORGANIZE_ACTIONS,
  FWAI_THREAD_ORGANIZE_RESULTS,
  FwaiPendingRequestDeniedResult,
  FwaiPendingRequestFields,
  FwaiPendingRequestListFields,
  FwaiQueueEntryFields,
  FwaiQueueSetupCancelled,
  FwaiThreadConfigurationFields,
  FwaiThreadConfigureFields,
  FwaiThreadOrganizeFields,
  FwaiThreadSearchFields,
  FwaiThreadSearchInThreadResult,
  FwaiThreadSearchMatchFields,
  OrchestratorMcpModelSelection,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as DocumentText from "../../provider/DocumentText.ts";

import { McpAttachmentInput } from "../toolkits/attachment/input.ts";

export const organizeActions = FWAI_THREAD_ORGANIZE_ACTIONS;
export const organizeFields = FwaiThreadOrganizeFields;
export const organizeResults = FWAI_THREAD_ORGANIZE_RESULTS;

export const configureFields = FwaiThreadConfigureFields;
export const configurationFields = FwaiThreadConfigurationFields;

export const queueActions = FWAI_QUEUE_ACTIONS;
export const queueFields = {
  /** edit: replaces its attachments; pending uploads or ones already in the thread. */
  attachments: Schema.optional(
    Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8)),
  ).annotate({
    description:
      "edit: replaces its attachments (pending uploads or ones already in the thread); [] removes all.",
  }),
  modelSelection: Schema.optional(OrchestratorMcpModelSelection).annotate({
    description: "edit: the provider and model it runs with.",
  }),
};
export const queueEntryFields = FwaiQueueEntryFields;
/** An edit that replaces attachments claims pending uploads, as a send does. */
export const queueDependencies = [
  ServerConfig.ServerConfig,
  FileSystem.FileSystem,
  DocumentText.DocumentText,
] as const;
export const queueResults = [FwaiQueueSetupCancelled] as const;

export const pendingRequestActions = FWAI_PENDING_REQUEST_ACTIONS;
export const pendingRequestFields = FwaiPendingRequestFields;
export const pendingRequestDeniedResult = FwaiPendingRequestDeniedResult;
export { questionNumberFields } from "./jobs/questionNumbers.ts";
export const pendingRequestListResult = Schema.Struct({
  requestIds: Schema.Array(RuntimeRequestId),
  ...FwaiPendingRequestListFields,
});

export const searchFields = FwaiThreadSearchFields;
export const searchMatchFields = FwaiThreadSearchMatchFields;
/** With `threadId`, `matches` stays empty and the thread's own matches come here. */
export const searchResultFields = {
  inThread: Schema.optional(FwaiThreadSearchInThreadResult),
};

/** Agent-facing descriptions of the extended upstream tools. */
export const organizeDescription =
  "Organize a thread; changes only that thread. Omit `threadId` for this thread. status: its pin, tags, auto-settle, settle, snooze, archive, workspace and sessions. pin/unpin; reorder in its list with `placeBeforeThreadId` or `placeAfterThreadId`; tag/untag with `tag`; enable_auto_settle/disable_auto_settle; snooze (omit `snoozedUntil` to never wake)/unsnooze; settle/unsettle; archive/unarchive; mark_read/mark_unread; move_workspace to `workspace`; delete, for good; stop_session ends its provider process (interrupt only stops a turn). Settling this thread applies at turn end. A failed turn or queued message leaves it active.";
export const queueDescription =
  "Manage a thread's queued messages. Omit `threadId` for this thread. list: send order, paged by `cursor` and `limit`. read: up to 16,000 chars of one. edit: replace its `text`, and its `attachments` or `modelSelection` when given. cancel. reorder: before `beforeRunId` (null: end). promote_to_steer: steer active `targetRunId` with it now. start_now: run it now. resume: restart a paused queue. retry_prepare: retry `queuedRunId` after its workspace failed to prepare. cancel_setup: stop the thread's running worktree setup. Writes fail after it leaves the queue.";
export const pendingRequestDescription =
  "Pending questions and approvals in a thread. Omit `threadId` for this thread. list: question ids and `approvals`. read: one question by `requestId`. respond: answer a question with `answers`. dismiss: close a question unanswered. approve: allow an approval by `requestId` (`forSession`: same kind for the rest of the session). deny: refuse it, `feedback` says why.";
export const configureDescription =
  "Read or change a thread's settings; changes only that thread. Omit `threadId` for this thread; with no change it reads provider, model, modes, tool overrides, Gateway project and usage-limit recovery. `modelSelection`: provider, model and options from `orchestrator_capabilities`. `runtimeMode`, `interactionMode`: not above yours. `toolSwitches`: MCP servers or skills by name, true/false, null to follow settings; from its next turn. `gatewayProjectId`: fwai Gateway quota project, null for the default. `limitRecovery` after a usage limit stopped it: `autoResume` resumes at the reset, `snooze` hides it until then; null clears.";
