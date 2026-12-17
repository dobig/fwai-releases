import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  type AuthEnvironmentScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { ForwardCompatibleArray, IsoDateTime, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { FwaiLocalDeviceId, FwaiLocalDeviceRef } from "./localExec.ts";
import { FwaiNotificationItem } from "./notifications.ts";
import { FwaiSyncBindingId } from "./sync.ts";

/**
 * The notification center lives in the account's cloud environment (dobig/fwai_code#473): each
 * computer's local server reports its items there over its cloud link, and every client (desktop,
 * web, phone) reads them from there, labelled by computer. Actions go back down the same link.
 */
export const FWAI_NOTIFICATION_WS_METHODS = {
  // A local server's channel on its cloud environment.
  notificationsServe: "fwai.notifications.serve",
  notificationsReport: "fwai.notifications.report",
  notificationsAnswer: "fwai.notifications.answer",
  // The owner's clients.
  notificationsSubscribe: "fwai.notifications.subscribe",
  notificationsMarkRead: "fwai.notifications.markRead",
  notificationsClear: "fwai.notifications.clear",
  notificationsAct: "fwai.notifications.act",
} as const;

const M = FWAI_NOTIFICATION_WS_METHODS;

/** Info items the cloud keeps per environment, newest first; older ones are dropped. */
export const FWAI_NOTIFICATION_INFO_LIMIT = 200;
/** Info items older than this are dropped, and not taken again from a computer's backfill. */
export const FWAI_NOTIFICATION_INFO_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The "computer" of items the cloud environment adds about itself (cloud-environment-ready). No
 * computer reports under it, so clients find no computer for it and show the item unlabelled.
 */
export const FWAI_NOTIFICATION_CLOUD_DEVICE_ID = FwaiLocalDeviceId.make(
  "00000000-0000-0000-0000-000000000000",
);

const Items = (max: number) => Schema.Array(FwaiNotificationItem).check(Schema.isMaxLength(max));

/** What a computer reports: sent whole on (re)connect and whenever it changes. */
export const FwaiNotificationDeviceReport = Schema.Struct({
  /** The name the computer goes by now (its fwai local environment's). */
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  /** The computer syncs at least one folder with this environment. */
  syncing: Schema.Boolean,
  /** Every action item now; replaces what the computer reported before. */
  actions: Items(256),
  /** Info items; added once each by id, so resending (a backfill) changes nothing. */
  info: Items(FWAI_NOTIFICATION_INFO_LIMIT),
});
export type FwaiNotificationDeviceReport = typeof FwaiNotificationDeviceReport.Type;

export const FwaiNotificationServeInput = Schema.Struct({ device: FwaiLocalDeviceRef });
export type FwaiNotificationServeInput = typeof FwaiNotificationServeInput.Type;

/** What an owner may do to an action item; each is the local sync command of the same name. */
export const FwaiNotificationAction = Schema.Literals(["confirmDeletions", "discardDeletions"]);
export type FwaiNotificationAction = typeof FwaiNotificationAction.Type;

/** What the cloud sends down `fwai.notifications.serve`. */
export const FwaiNotificationServerMessage = Schema.Union([
  /** The computer is registered; its reports are taken from now on. */
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({
    type: Schema.Literal("act"),
    requestId: TrimmedNonEmptyString,
    action: FwaiNotificationAction,
    bindingId: FwaiSyncBindingId,
  }),
]);
export type FwaiNotificationServerMessage = typeof FwaiNotificationServerMessage.Type;

export const FwaiNotificationAnswer = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  /** Null when the computer did it. */
  error: Schema.NullOr(Schema.String),
});
export type FwaiNotificationAnswer = typeof FwaiNotificationAnswer.Type;

/** A computer that has reported to this environment. */
export const FwaiNotificationComputer = Schema.Struct({
  ...FwaiLocalDeviceRef.fields,
  online: Schema.Boolean,
  syncing: Schema.Boolean,
  lastSeenAt: IsoDateTime,
});
export type FwaiNotificationComputer = typeof FwaiNotificationComputer.Type;

/** An item as clients read it: whose computer it is, and whether the owner has read it. */
export const FwaiNotificationEntry = Schema.Struct({
  ...FwaiNotificationItem.fields,
  deviceId: FwaiLocalDeviceId,
  /** Action items are never read; they leave when their state clears. */
  read: Schema.Boolean,
});
export type FwaiNotificationEntry = typeof FwaiNotificationEntry.Type;

export const FwaiNotificationCenterSnapshot = Schema.Struct({
  /** This is a cloud environment, which collects its computers' notifications. */
  cloud: Schema.Boolean,
  computers: Schema.Array(FwaiNotificationComputer),
  /** Cleared items are left out. An item this client cannot read (a newer subject) is dropped. */
  items: ForwardCompatibleArray(FwaiNotificationEntry),
});
export type FwaiNotificationCenterSnapshot = typeof FwaiNotificationCenterSnapshot.Type;

export const FwaiNotificationRef = Schema.Struct({
  deviceId: FwaiLocalDeviceId,
  id: Schema.String.check(Schema.isMaxLength(512)),
});
export type FwaiNotificationRef = typeof FwaiNotificationRef.Type;

export const FwaiNotificationRefsInput = Schema.Struct({
  items: Schema.Array(FwaiNotificationRef).check(Schema.isMaxLength(1000)),
});
export type FwaiNotificationRefsInput = typeof FwaiNotificationRefsInput.Type;

export const FwaiNotificationActInput = Schema.Struct({
  ...FwaiNotificationRef.fields,
  action: FwaiNotificationAction,
});
export type FwaiNotificationActInput = typeof FwaiNotificationActInput.Type;

const FwaiNotificationErrorCode = Schema.Literals([
  "not_found",
  "not_owner",
  /** The item's computer is not connected to the cloud environment now. */
  "offline",
  /** The computer did not answer in time. */
  "timeout",
  /** The computer tried and could not; `message` says why. */
  "failed",
  /** This environment is not a cloud environment, or its store failed. */
  "unavailable",
]);

export class FwaiNotificationRpcError extends Schema.TaggedError<FwaiNotificationRpcError>()(
  "FwaiNotificationRpcError",
  { code: FwaiNotificationErrorCode, message: Schema.String },
) {}

const error = Schema.Union([FwaiNotificationRpcError, EnvironmentAuthorizationError]);

/** Registers the caller's computer until the stream ends; carries `ready`, then actions. */
const ServeRpc = Rpc.make(M.notificationsServe, {
  payload: FwaiNotificationServeInput,
  success: FwaiNotificationServerMessage,
  error,
  stream: true,
});
const ReportRpc = Rpc.make(M.notificationsReport, { payload: FwaiNotificationDeviceReport, error });
const AnswerRpc = Rpc.make(M.notificationsAnswer, { payload: FwaiNotificationAnswer, error });
/**
 * What a client reads. Clients of 1.0.21-experimental send `{}`, and the cloud leaves out every
 * subject outside FWAI_NOTIFICATION_BASE_SUBJECTS for them; an older cloud ignores the field.
 */
export const FwaiNotificationSubscribeInput = Schema.Struct({
  /** Subject types this client reads (FWAI_NOTIFICATION_SUBJECT_TYPES of its build). */
  subjects: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(64)),
  ),
});
export type FwaiNotificationSubscribeInput = typeof FwaiNotificationSubscribeInput.Type;

/** The whole center now, then again on every change. */
const SubscribeRpc = Rpc.make(M.notificationsSubscribe, {
  payload: FwaiNotificationSubscribeInput,
  success: FwaiNotificationCenterSnapshot,
  error,
  stream: true,
});
const MarkReadRpc = Rpc.make(M.notificationsMarkRead, {
  payload: FwaiNotificationRefsInput,
  error,
});
const ClearRpc = Rpc.make(M.notificationsClear, { payload: FwaiNotificationRefsInput, error });
const ActRpc = Rpc.make(M.notificationsAct, { payload: FwaiNotificationActInput, error });

/** The channel methods a local server calls on its cloud environment over its link. */
export const FWAI_NOTIFICATION_CHANNEL_RPCS = [ServeRpc, ReportRpc, AnswerRpc] as const;

export const FWAI_NOTIFICATION_RPCS = [
  ...FWAI_NOTIFICATION_CHANNEL_RPCS,
  SubscribeRpc,
  MarkReadRpc,
  ClearRpc,
  ActRpc,
] as const;

/**
 * Owner only: none of these is on `ThreadAccessPolicy`'s collaborator allowlist. Acting confirms
 * or undoes deletions in a synced folder, so it needs what local sync's own command needs.
 */
export const FWAI_NOTIFICATION_RPC_SCOPES = {
  [M.notificationsServe]: AuthFilesystemWriteScope,
  [M.notificationsReport]: AuthFilesystemWriteScope,
  [M.notificationsAnswer]: AuthFilesystemWriteScope,
  [M.notificationsSubscribe]: AuthOrchestrationReadScope,
  [M.notificationsMarkRead]: AuthOrchestrationOperateScope,
  [M.notificationsClear]: AuthOrchestrationOperateScope,
  [M.notificationsAct]: AuthFilesystemWriteScope,
} as const satisfies Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>;
