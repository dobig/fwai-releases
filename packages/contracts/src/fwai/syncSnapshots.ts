import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

/**
 * Cloud history: a hosted environment keeps hard-linked snapshots of each
 * synced workspace folder in its data directory, so files can be brought back by file or by time
 * even when nothing was committed. Only the owner reads or restores them.
 */

/** `<root key>.<UTC stamp>`; the key names the folder, the stamp orders the snapshots. */
export const FwaiSyncSnapshotId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-f0-9]{12}\.\d{8}T\d{9}Z(?:-\d+)?$/),
);
export type FwaiSyncSnapshotId = typeof FwaiSyncSnapshotId.Type;

export const FwaiSyncSnapshotReason = Schema.Literals([
  /** Taken before an agent turn starts. */
  "turn",
  "scheduled",
  "manual",
  /** Taken just before a restore, so the restore can be undone. */
  "before-restore",
]);
export type FwaiSyncSnapshotReason = typeof FwaiSyncSnapshotReason.Type;

export const FwaiSyncSnapshot = Schema.Struct({
  id: FwaiSyncSnapshotId,
  /** The workspace folder, e.g. `/workspace/my-app`. */
  root: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  reason: FwaiSyncSnapshotReason,
  files: NonNegativeInt,
  /** Size of the files it holds; most are shared with the snapshot before it. */
  bytes: NonNegativeInt,
  /** Bytes this snapshot added to the store (files changed since the previous one). */
  addedBytes: NonNegativeInt,
});
export type FwaiSyncSnapshot = typeof FwaiSyncSnapshot.Type;

/** A distinct version of one file across snapshots, newest first. */
export const FwaiSyncSnapshotFileVersion = Schema.Struct({
  snapshotId: FwaiSyncSnapshotId,
  createdAt: IsoDateTime,
  size: NonNegativeInt,
  modifiedAt: IsoDateTime,
});
export type FwaiSyncSnapshotFileVersion = typeof FwaiSyncSnapshotFileVersion.Type;

const RelativePath = Schema.String.check(Schema.isMaxLength(4096));

export const FwaiSyncSnapshotListInput = Schema.Struct({
  /** Only this workspace folder's snapshots; all of them when omitted. */
  root: Schema.optional(TrimmedNonEmptyString),
});

export const FwaiSyncSnapshotCreateInput = Schema.Struct({
  root: TrimmedNonEmptyString,
});

export const FwaiSyncSnapshotFileVersionsInput = Schema.Struct({
  root: TrimmedNonEmptyString,
  /** Relative to `root`. */
  path: RelativePath,
});

export const FwaiSyncSnapshotRestoreInput = Schema.Struct({
  snapshotId: FwaiSyncSnapshotId,
  /**
   * Relative paths (files or folders) to bring back; the whole folder when omitted, which also
   * removes files the snapshot did not have.
   */
  paths: Schema.optional(Schema.Array(RelativePath)),
});

export const FwaiSyncSnapshotRestoreResult = Schema.Struct({
  restoredFiles: NonNegativeInt,
  removedFiles: NonNegativeInt,
  /** Taken first, so the restore itself can be undone; null when nothing had changed. */
  undoSnapshotId: Schema.NullOr(FwaiSyncSnapshotId),
});
export type FwaiSyncSnapshotRestoreResult = typeof FwaiSyncSnapshotRestoreResult.Type;

export class FwaiSyncSnapshotError extends Schema.TaggedError<FwaiSyncSnapshotError>()(
  "FwaiSyncSnapshotError",
  {
    code: Schema.Literals(["unavailable", "invalid_path", "not_found", "failed"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
