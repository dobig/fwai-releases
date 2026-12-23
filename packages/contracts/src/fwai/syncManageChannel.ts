import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  type AuthEnvironmentScope,
  AuthFilesystemWriteScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { FwaiLocalDeviceRef } from "./localExec.ts";
import { FwaiLocalSyncCommandResult } from "./localSyncRpc.ts";
import { FwaiSyncRpcError } from "./sync.ts";

/**
 * A computer's local server keeps `fwai.sync.serveManage` open on its cloud environment, so an
 * agent there can drive the computer's sync of folders with that environment: each request is one
 * `fwai.localSync.command`, answered by `fwai.sync.answerManage`. A stream of its own: adding
 * messages to `fwai.sync.serve` or `fwai.notifications.serve` would break older computers' decoding.
 */
export const FWAI_SYNC_MANAGE_WS_METHODS = {
  syncManageServe: "fwai.sync.serveManage",
  syncManageAnswer: "fwai.sync.answerManage",
} as const;

const M = FWAI_SYNC_MANAGE_WS_METHODS;

export const FwaiSyncManageServeInput = Schema.Struct({ device: FwaiLocalDeviceRef });
export type FwaiSyncManageServeInput = typeof FwaiSyncManageServeInput.Type;

/** What the cloud sends down `fwai.sync.serveManage`. */
export const FwaiSyncManageServerMessage = Schema.Union([
  /** The computer is registered; requests follow. */
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({
    type: Schema.Literal("command"),
    requestId: TrimmedNonEmptyString,
    /**
     * An encoded `FwaiLocalSyncCommand`, decoded by the computer: one it does not know yet fails
     * that request alone, not the stream.
     */
    command: Schema.Unknown,
  }),
]);
export type FwaiSyncManageServerMessage = typeof FwaiSyncManageServerMessage.Type;

const requestId = { requestId: TrimmedNonEmptyString };

export const FwaiSyncManageAnswer = Schema.Union([
  Schema.Struct({ ...requestId, result: FwaiLocalSyncCommandResult }),
  /** The computer could not, or would not: the folder is not one it syncs with this environment. */
  Schema.Struct({ ...requestId, error: Schema.String }),
]);
export type FwaiSyncManageAnswer = typeof FwaiSyncManageAnswer.Type;

const error = Schema.Union([FwaiSyncRpcError, EnvironmentAuthorizationError]);

const ServeRpc = Rpc.make(M.syncManageServe, {
  payload: FwaiSyncManageServeInput,
  success: FwaiSyncManageServerMessage,
  error,
  stream: true,
});
const AnswerRpc = Rpc.make(M.syncManageAnswer, { payload: FwaiSyncManageAnswer, error });

/** The methods a local server calls on its cloud environment over its link. */
export const FWAI_SYNC_MANAGE_CHANNEL_RPCS = [ServeRpc, AnswerRpc] as const;

/**
 * A local server's channel, like the notification center's: owner sessions only, and on no
 * collaborator allowlist (`ThreadAccessPolicy`).
 */
export const FWAI_SYNC_MANAGE_RPC_SCOPES = {
  [M.syncManageServe]: AuthFilesystemWriteScope,
  [M.syncManageAnswer]: AuthFilesystemWriteScope,
} as const satisfies Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>;
