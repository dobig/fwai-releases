import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt } from "../baseSchemas.ts";
import { FwaiSyncBindingId, type FwaiSyncBindingView, type FwaiSyncEvent } from "./sync.ts";
import { syncFolderName, syncHoldNotificationId } from "./syncHoldNotice.ts";

/**
 * What one notification center item is about (dobig/fwai_code#473). Clients write the copy;
 * new sources (cloud link, keyring, provider updates) add members here.
 */
export const FwaiNotificationSubject = Schema.Union([
  /** Mass-delete protection held a batch; sync waits for the user. */
  Schema.Struct({
    type: Schema.Literal("sync-deletions-held"),
    bindingId: FwaiSyncBindingId,
    folder: Schema.String,
    deletions: NonNegativeInt,
    total: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("sync-error"),
    bindingId: FwaiSyncBindingId,
    folder: Schema.String,
    message: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("sync-conflict-resolved"),
    bindingId: FwaiSyncBindingId,
    folder: Schema.String,
    path: Schema.String,
    savedAs: Schema.NullOr(Schema.String),
    /** Whose version stayed; absent means the cloud's. */
    winner: Schema.optional(Schema.Literals(["local", "cloud"])),
    /** The losing version was kept outside the folder, with a restore in the sync details. */
    kept: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("sync-git-diverged"),
    bindingId: FwaiSyncBindingId,
    folder: Schema.String,
    repo: Schema.String,
    branches: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("sync-deletions-resolved"),
    bindingId: FwaiSyncBindingId,
    folder: Schema.String,
    deletions: NonNegativeInt,
    /** Deleted in the cloud too, or brought back. */
    outcome: Schema.Literals(["confirmed", "discarded"]),
  }),
  /**
   * The cloud environment came up and is reachable through fwai Connect after it started; its own
   * server adds this, under `FWAI_NOTIFICATION_CLOUD_DEVICE_ID`.
   */
  Schema.Struct({ type: Schema.Literal("cloud-environment-ready") }),
]);
export type FwaiNotificationSubject = typeof FwaiNotificationSubject.Type;
export type FwaiNotificationSubjectType = FwaiNotificationSubject["type"];

// A record, so adding a subject without listing it here does not compile.
const SUBJECT_TYPES: Record<FwaiNotificationSubjectType, true> = {
  "sync-deletions-held": true,
  "sync-error": true,
  "sync-conflict-resolved": true,
  "sync-git-diverged": true,
  "sync-deletions-resolved": true,
  "cloud-environment-ready": true,
};

/** Every subject this build reads; clients declare it when they subscribe. */
export const FWAI_NOTIFICATION_SUBJECT_TYPES = Object.keys(
  SUBJECT_TYPES,
) as ReadonlyArray<FwaiNotificationSubjectType>;

/**
 * The subjects of the first release with the notification center (1.0.21-experimental), whose
 * clients fail the whole feed on any other and declare nothing. A cloud environment sends only
 * these to a subscriber that does not list more.
 */
export const FWAI_NOTIFICATION_BASE_SUBJECTS: ReadonlyArray<FwaiNotificationSubjectType> = [
  "sync-deletions-held",
  "sync-error",
  "sync-conflict-resolved",
  "sync-git-diverged",
  "sync-deletions-resolved",
];

/**
 * `action`: stays while the state behind it lasts and leaves when it clears. `info`: read once
 * the list is opened, and the user may clear it.
 */
export const FwaiNotificationKind = Schema.Literals(["action", "info"]);
export type FwaiNotificationKind = typeof FwaiNotificationKind.Type;

export const FwaiNotificationItem = Schema.Struct({
  /** Stable across derivations, so read and cleared marks stick to it. */
  id: Schema.String,
  kind: FwaiNotificationKind,
  at: IsoDateTime,
  subject: FwaiNotificationSubject,
});
export type FwaiNotificationItem = typeof FwaiNotificationItem.Type;

/** One computer's cloud sync: held deletions and errors wait for the user, safety events inform. */
function syncNotificationItems(
  views: ReadonlyArray<FwaiSyncBindingView>,
  events: ReadonlyArray<FwaiSyncEvent>,
): ReadonlyArray<FwaiNotificationItem> {
  const folders = new Map(
    views.map((view) => [view.binding.id, syncFolderName(view.binding.localPath)]),
  );
  const items: FwaiNotificationItem[] = [];
  for (const { binding, status } of views) {
    const folder = syncFolderName(binding.localPath);
    if (status.hold?.reason === "deletions") {
      const { deletions, total, since } = status.hold.pending;
      items.push({
        id: syncHoldNotificationId({ bindingId: binding.id, since }),
        kind: "action",
        at: since,
        subject: { type: "sync-deletions-held", bindingId: binding.id, folder, deletions, total },
      });
    }
    if (status.state === "error") {
      items.push({
        id: `sync-error:${binding.id}`,
        kind: "action",
        at: status.updatedAt,
        subject: { type: "sync-error", bindingId: binding.id, folder, message: status.lastError },
      });
    }
  }
  for (const event of events) {
    // A removed binding's events have nothing left to show.
    const folder = folders.get(event.bindingId);
    if (folder === undefined) continue;
    const base = { id: `sync-event:${event.id}`, kind: "info" as const, at: event.at };
    switch (event.type) {
      case "conflict-resolved":
        items.push({
          ...base,
          subject: {
            type: "sync-conflict-resolved",
            bindingId: event.bindingId,
            folder,
            path: event.path,
            savedAs: event.savedAs,
            ...(event.winner === undefined ? {} : { winner: event.winner }),
            ...(event.copy === undefined ? {} : { kept: true }),
          },
        });
        break;
      case "git-diverged":
        items.push({
          ...base,
          subject: {
            type: "sync-git-diverged",
            bindingId: event.bindingId,
            folder,
            repo: event.repo,
            branches: event.savedBranches.map((saved) => saved.branch),
          },
        });
        break;
      case "deletions-confirmed":
      case "deletions-discarded":
        items.push({
          ...base,
          subject: {
            type: "sync-deletions-resolved",
            bindingId: event.bindingId,
            folder,
            deletions: event.deletions,
            outcome: event.type === "deletions-confirmed" ? "confirmed" : "discarded",
          },
        });
        break;
      // Held batches show as their action item; problems show in the binding's details.
      case "deletions-held":
      case "problem":
        break;
    }
  }
  return items;
}

export interface FwaiNotificationSources {
  readonly sync?: {
    readonly views: ReadonlyArray<FwaiSyncBindingView>;
    readonly events: ReadonlyArray<FwaiSyncEvent>;
  };
}

/**
 * Every item of one computer's notification center. Its local server derives them and reports
 * them to the account's cloud environment, which every client reads.
 */
export function fwaiNotificationItems(
  sources: FwaiNotificationSources,
): ReadonlyArray<FwaiNotificationItem> {
  return sources.sync === undefined
    ? []
    : syncNotificationItems(sources.sync.views, sources.sync.events);
}
