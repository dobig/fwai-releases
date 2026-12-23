// fwai: cloud sync for agents (dobig/fwai_code#641). Every tool acts for the environment's owner on
// the whole environment, never on one thread: collaborators' and group chats' runs are kept out.
import {
  FwaiNotificationRpcError,
  FwaiSyncManageToolInput,
  FwaiSyncManageToolResult,
  FwaiSyncRpcError,
  FwaiSyncSnapshotError,
  FwaiSyncSnapshotsToolInput,
  FwaiSyncSnapshotsToolResult,
  FwaiSyncStatusToolInput,
  FwaiSyncStatusToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiLocalSync from "../../../fwai/localSync/FwaiLocalSync.ts";
import * as FwaiNotificationCenter from "../../../fwai/notifications/FwaiNotificationCenter.ts";
import * as FwaiSyncBarrier from "../../../fwai/sync/FwaiSyncBarrier.ts";
import * as FwaiSyncManageHub from "../../../fwai/sync/FwaiSyncManageHub.ts";
import * as FwaiSyncSnapshots from "../../../fwai/sync/FwaiSyncSnapshots.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: Schema.Union([
    OrchestratorMcpFailure,
    FwaiSyncRpcError,
    FwaiNotificationRpcError,
    FwaiSyncSnapshotError,
  ]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FwaiLocalSync.FwaiLocalSync,
    FwaiSyncBarrier.FwaiSyncBarrier,
    FwaiNotificationCenter.FwaiNotificationCenter,
    FwaiSyncManageHub.FwaiSyncManageHub,
  ],
};

const SyncStatusTool = Tool.make("fwai_sync_status", {
  ...shared,
  description:
    "Cloud sync of the user's folders, for this whole environment. On the user's computer: each synced folder, its state (synced, paused, held by deletion protection, error), conflicts and recent events. In a cloud environment: the user's computers, each connected one's folders synced here with their state and recent events, and for a computer on an older fwai its registered folders, held deletions, errors and settled conflicts.",
  parameters: FwaiSyncStatusToolInput,
  success: FwaiSyncStatusToolResult,
})
  .annotate(Tool.Title, "Sync status")
  .annotate(Tool.Readonly, true);

const { bytesPerSecond, guard } = FwaiSyncManageToolInput.fields;

const SyncManageTool = Tool.make("fwai_sync_manage", {
  ...shared,
  description:
    "Change the user's folder sync for this whole environment, as the user can in sync settings. create (localPath, remotePath), remove (stops syncing; no files touched), pause, resume, flush (sync now), set_upload_limit, restore_conflict_copy (put a settled conflict's kept losing version back), confirm_deletions (let a held mass deletion reach the cloud), discard_deletions (bring the held files back from the cloud), set_deletion_guard. In a cloud environment each action is carried out on the user's computer holding the folder, which must be online; create adds a folder synced with this environment on the computer named by deviceId, needed when several are connected.",
  parameters: Schema.Struct({
    ...FwaiSyncManageToolInput.fields,
    bytesPerSecond: bytesPerSecond.annotateKey({ advertiseNull: true }),
    guard: guard.annotateKey({ advertiseNull: true }),
  }),
  success: FwaiSyncManageToolResult,
})
  .annotate(Tool.Title, "Manage sync")
  .annotate(Tool.Destructive, true);

const SyncSnapshotsTool = Tool.make("fwai_sync_snapshots", {
  ...shared,
  description:
    "History of synced workspace folders in a cloud environment, kept before agent turns, on a schedule and on request, even for uncommitted files. list snapshots, file_versions of one file, create one now, or restore a snapshot (named paths or the whole folder; it snapshots first, so a restore can be undone).",
  parameters: FwaiSyncSnapshotsToolInput,
  success: FwaiSyncSnapshotsToolResult,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FwaiSyncSnapshots.FwaiSyncSnapshots,
  ],
})
  .annotate(Tool.Title, "Sync history")
  .annotate(Tool.Destructive, true);

export const FwaiSyncToolkit = Toolkit.make(SyncStatusTool, SyncManageTool, SyncSnapshotsTool);
