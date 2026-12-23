import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { clampedPositiveInt } from "../orchestratorMcp.ts";
import { FwaiLocalDeviceId, FwaiLocalDeviceRef } from "./localExec.ts";
import { FwaiLocalSyncAvailability } from "./localSyncRpc.ts";
import { FwaiNotificationComputer, FwaiNotificationEntry } from "./notificationCenter.ts";
import {
  FwaiSyncBarrierBinding,
  FwaiSyncBindingId,
  FwaiSyncBindingSummary,
  FwaiSyncBindingView,
  FwaiSyncDeletionGuard,
  FwaiSyncEvent,
  FwaiSyncFlushResult,
} from "./sync.ts";
import {
  FwaiSyncSnapshot,
  FwaiSyncSnapshotFileVersion,
  FwaiSyncSnapshotId,
  FwaiSyncSnapshotRestoreResult,
} from "./syncSnapshots.ts";

/**
 * The agent tools for cloud sync (dobig/fwai_code#641): what syncs and how it is doing, the
 * user's own sync operations, and the cloud environment's workspace history.
 */

const AbsolutePath = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));
/** Relative to a synced folder; `""` and `"."` are refused after normalising (FwaiSyncControl). */
const RelativePath = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));
/** `FwaiSyncDeletionGuard` with a finite ratio, so its JSON schema is a plain number. */
const DeletionGuard = Schema.Struct({
  ...FwaiSyncDeletionGuard.fields,
  maxFraction: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});

export const FwaiSyncStatusToolInput = Schema.Struct({
  bindingId: Schema.optional(FwaiSyncBindingId),
});
export type FwaiSyncStatusToolInput = typeof FwaiSyncStatusToolInput.Type;

export const FwaiSyncStatusToolResult = Schema.Union([
  /** A computer's local environment, which runs sync for its folders. */
  Schema.Struct({
    here: Schema.Literal("computer"),
    availability: FwaiLocalSyncAvailability,
    accountEnvironmentId: Schema.NullOr(EnvironmentId),
    folders: Schema.Array(FwaiSyncBindingView),
    /** Conflicts settled, deletions held or let through, problems; newest last. */
    events: Schema.Array(FwaiSyncEvent),
  }),
  /** A cloud environment: the folders the user's computers sync with it. */
  Schema.Struct({
    here: Schema.Literal("cloud"),
    computers: Schema.Array(FwaiNotificationComputer),
    /** Each connected computer's folders and their latest events, as they are on it now. */
    live: Schema.Array(
      Schema.Struct({
        ...FwaiLocalDeviceRef.fields,
        folders: Schema.Array(FwaiSyncBindingView),
        /** Newest last. */
        events: Schema.Array(FwaiSyncEvent),
      }),
    ),
    /** Folders of computers that did not answer (offline, or an older fwai), as registered here. */
    folders: Schema.Array(FwaiSyncBindingSummary),
    /** Those computers' sync notices: held deletions and errors to act on, settled conflicts. */
    notices: Schema.Array(FwaiNotificationEntry),
  }),
]);
export type FwaiSyncStatusToolResult = typeof FwaiSyncStatusToolResult.Type;

const SYNC_MANAGE_ACTIONS = [
  "create",
  "remove",
  "pause",
  "resume",
  "flush",
  "set_upload_limit",
  "restore_conflict_copy",
  "confirm_deletions",
  "discard_deletions",
  "set_deletion_guard",
] as const;

export const FwaiSyncManageToolInput = Schema.Struct({
  action: Schema.Literals(SYNC_MANAGE_ACTIONS),
  bindingId: Schema.optional(FwaiSyncBindingId),
  localPath: Schema.optional(AbsolutePath).annotate({
    description: "create: the folder on this computer.",
  }),
  remotePath: Schema.optional(AbsolutePath).annotate({
    description: "create: the folder in the cloud environment (a cloud project's folder).",
  }),
  environmentId: Schema.optional(EnvironmentId).annotate({
    description: "create on a computer: the cloud environment; default the account's.",
  }),
  deviceId: Schema.optional(FwaiLocalDeviceId).annotate({
    description:
      "create in a cloud environment: the computer (sync_status computers); needed when several are connected.",
  }),
  remoteProjectId: Schema.optional(TrimmedNonEmptyString),
  ignores: Schema.optional(Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(512)))),
  bytesPerSecond: Schema.optional(Schema.NullOr(NonNegativeInt)).annotate({
    description: "create, set_upload_limit: upload ceiling; null for none.",
  }),
  eventId: Schema.optional(Schema.String.check(Schema.isMaxLength(128))).annotate({
    description: "restore_conflict_copy: a conflict-resolved event's id.",
  }),
  guard: Schema.optional(Schema.NullOr(DeletionGuard)).annotate({
    description: "set_deletion_guard: null restores the defaults.",
  }),
});
export type FwaiSyncManageToolInput = typeof FwaiSyncManageToolInput.Type;

export const FwaiSyncManageToolResult = Schema.Union([
  Schema.Struct({ folder: FwaiSyncBindingView }),
  Schema.Struct({ removed: FwaiSyncBindingId }),
  Schema.Struct({ flush: FwaiSyncFlushResult }),
  /** A flush the cloud environment asked of the computers holding the folder. */
  Schema.Struct({ flushed: Schema.Array(FwaiSyncBarrierBinding) }),
  /** The computer the cloud environment forwarded the action to, which carried it out. */
  Schema.Struct({ doneOn: Schema.String }),
]);
export type FwaiSyncManageToolResult = typeof FwaiSyncManageToolResult.Type;

export const FwaiSyncSnapshotsToolInput = Schema.Struct({
  action: Schema.Literals(["list", "file_versions", "create", "restore"]),
  root: Schema.optional(AbsolutePath).annotate({
    description: "A synced workspace folder (remotePath). list: all folders when omitted.",
  }),
  path: Schema.optional(RelativePath).annotate({
    description: "file_versions: the file, relative to root.",
  }),
  snapshotId: Schema.optional(FwaiSyncSnapshotId),
  paths: Schema.optional(Schema.Array(RelativePath)).annotate({
    description: "restore: files or folders relative to root; the whole folder when omitted.",
  }),
  limit: Schema.optional(clampedPositiveInt(200)).annotate({
    description: "list, file_versions: newest first, default 20.",
  }),
});
export type FwaiSyncSnapshotsToolInput = typeof FwaiSyncSnapshotsToolInput.Type;

export const FwaiSyncSnapshotsToolResult = Schema.Union([
  Schema.Struct({ snapshots: Schema.Array(FwaiSyncSnapshot), more: Schema.Boolean }),
  Schema.Struct({ versions: Schema.Array(FwaiSyncSnapshotFileVersion), more: Schema.Boolean }),
  Schema.Struct({ snapshot: FwaiSyncSnapshot }),
  Schema.Struct({ restored: FwaiSyncSnapshotRestoreResult }),
]);
export type FwaiSyncSnapshotsToolResult = typeof FwaiSyncSnapshotsToolResult.Type;
