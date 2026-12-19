import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  type AuthEnvironmentScope,
  AuthFilesystemWriteScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { EnvironmentId, NonNegativeInt } from "../baseSchemas.ts";
import {
  FwaiSyncBindingCreateInput,
  FwaiSyncBindingId,
  FwaiSyncBindingStatus,
  FwaiSyncBindingView,
  FwaiSyncDeletionGuard,
  FwaiSyncEvent,
  FwaiSyncFlushResult,
  FwaiSyncRpcError,
} from "./sync.ts";

/**
 * Cloud sync run by the desktop's local fwai server, for its own UI; it fails until the desktop
 * turns sync on there (`T3CODE_FWAI_SYNC_IN_SERVER`). A stream and one command, not a method per
 * operation, keep the RPC group within what the type checker can instantiate.
 */
export const FWAI_LOCAL_SYNC_WS_METHODS = {
  localSyncSubscribe: "fwai.localSync.subscribe",
  localSyncCommand: "fwai.localSync.command",
} as const;

/** Whether this server syncs, and why not when it does not. */
export const FwaiLocalSyncAvailability = Schema.Union([
  Schema.Struct({ available: Schema.Literal(true) }),
  Schema.Struct({ available: Schema.Literal(false), reason: Schema.String }),
]);
export type FwaiLocalSyncAvailability = typeof FwaiLocalSyncAvailability.Type;

export const FwaiLocalSyncSnapshot = Schema.Struct({
  availability: FwaiLocalSyncAvailability,
  bindings: Schema.Array(FwaiSyncBindingView),
  /**
   * The signed-in account's cloud environment. Bindings for any other environment (an account
   * used before) are kept but held paused; null while it is not known yet.
   */
  accountEnvironmentId: Schema.NullOr(EnvironmentId),
});
export type FwaiLocalSyncSnapshot = typeof FwaiLocalSyncSnapshot.Type;

/** A whole snapshot first and after each binding change; statuses and events in between. */
export const FwaiLocalSyncUpdate = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), snapshot: FwaiLocalSyncSnapshot }),
  Schema.Struct({ type: Schema.Literal("status"), status: FwaiSyncBindingStatus }),
  Schema.Struct({ type: Schema.Literal("event"), event: FwaiSyncEvent }),
]);
export type FwaiLocalSyncUpdate = typeof FwaiLocalSyncUpdate.Type;

const binding = { bindingId: FwaiSyncBindingId };

/** One operation on this computer's sync. */
export const FwaiLocalSyncCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("list") }),
  Schema.Struct({ type: Schema.Literal("create"), input: FwaiSyncBindingCreateInput }),
  /** Stops syncing and forgets the binding; neither folder is touched. */
  Schema.Struct({ type: Schema.Literal("remove"), ...binding }),
  Schema.Struct({ type: Schema.Literal("pause"), ...binding }),
  Schema.Struct({ type: Schema.Literal("resume"), ...binding }),
  Schema.Struct({ type: Schema.Literal("flush"), ...binding }),
  Schema.Struct({
    type: Schema.Literal("setUploadLimit"),
    ...binding,
    bytesPerSecond: Schema.NullOr(NonNegativeInt),
  }),
  /** Mass-delete protection: let a held batch through, or bring it back from the cloud. */
  Schema.Struct({ type: Schema.Literal("confirmDeletions"), ...binding }),
  Schema.Struct({ type: Schema.Literal("discardDeletions"), ...binding }),
  Schema.Struct({
    type: Schema.Literal("setDeletionGuard"),
    ...binding,
    /** null goes back to the defaults. */
    guard: Schema.NullOr(FwaiSyncDeletionGuard),
  }),
  /** Puts the losing version a settled conflict kept back in place (`conflict-resolved` with a copy). */
  Schema.Struct({
    type: Schema.Literal("restoreConflictCopy"),
    ...binding,
    eventId: Schema.String.check(Schema.isMaxLength(128)),
  }),
  /** Conflicts settled, deletions held, problems: newest last; all bindings without an id. */
  Schema.Struct({
    type: Schema.Literal("listEvents"),
    bindingId: Schema.optional(FwaiSyncBindingId),
  }),
]);
export type FwaiLocalSyncCommand = typeof FwaiLocalSyncCommand.Type;

export const FwaiLocalSyncCommandResult = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), snapshot: FwaiLocalSyncSnapshot }),
  Schema.Struct({ type: Schema.Literal("binding"), view: FwaiSyncBindingView }),
  Schema.Struct({ type: Schema.Literal("flush"), result: FwaiSyncFlushResult }),
  Schema.Struct({ type: Schema.Literal("events"), events: Schema.Array(FwaiSyncEvent) }),
  Schema.Struct({ type: Schema.Literal("done") }),
]);
export type FwaiLocalSyncCommandResult = typeof FwaiLocalSyncCommandResult.Type;

const M = FWAI_LOCAL_SYNC_WS_METHODS;
const error = Schema.Union([FwaiSyncRpcError, EnvironmentAuthorizationError]);

export const FWAI_LOCAL_SYNC_RPCS = [
  Rpc.make(M.localSyncSubscribe, {
    payload: Schema.Struct({}),
    success: FwaiLocalSyncUpdate,
    error,
    stream: true,
  }),
  Rpc.make(M.localSyncCommand, {
    payload: FwaiLocalSyncCommand,
    success: FwaiLocalSyncCommandResult,
    error,
  }),
] as const;

/**
 * Both read and write this computer's folders, so they need `filesystem:write` and are not on
 * `ThreadAccessPolicy`'s collaborator allowlist.
 */
export const FWAI_LOCAL_SYNC_RPC_SCOPES = {
  [M.localSyncSubscribe]: AuthFilesystemWriteScope,
  [M.localSyncCommand]: AuthFilesystemWriteScope,
} as const satisfies Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>;
