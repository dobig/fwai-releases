import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, ThreadId } from "../baseSchemas.ts";
import { FwaiClientCloudEnvironmentState } from "./clientActions.ts";
import {
  FwaiLocalDevicesSnapshot,
  FwaiLocalDeviceState,
  FwaiLocalExecAuditListResult,
  FwaiLocalExecCard,
  FwaiLocalExecLogChunk,
  FwaiLocalExecutionId,
} from "./localExec.ts";

// The `fwai_cloud_environment`, `fwai_local_device` and `fwai_local_device_settings` MCP tools.

export const FwaiCloudEnvironmentToolInput = Schema.Struct({
  action: Schema.Literals(["status", "turn_on", "turn_off", "retry"]).annotate({
    description:
      "`status`: read the cloud environment again in the client the user sent this message from, as its Settings does. `turn_on` / `turn_off` / `retry`: flip the switch there, as Settings does.",
  }),
});
export type FwaiCloudEnvironmentToolInput = typeof FwaiCloudEnvironmentToolInput.Type;

export const FwaiCloudEnvironmentToolResult = Schema.Struct({
  action: Schema.Literals(["status", "turn_on", "turn_off", "retry"]),
  state: FwaiClientCloudEnvironmentState,
  /** False while a start or stop is still on its way; read `status` again later. */
  settled: Schema.Boolean,
});
export type FwaiCloudEnvironmentToolResult = typeof FwaiCloudEnvironmentToolResult.Type;

export const FwaiEnvironmentToolErrorCode = Schema.Literals(["unavailable", "invalid_request"]);
export class FwaiEnvironmentToolError extends Schema.TaggedError<FwaiEnvironmentToolError>()(
  "FwaiEnvironmentToolError",
  { code: FwaiEnvironmentToolErrorCode, message: Schema.String },
) {}

export const FwaiLocalDeviceToolInput = Schema.Struct({
  action: Schema.Literals([
    "computers",
    "cards",
    "pending",
    "read_log",
    "approve",
    "deny",
    "abort",
  ]),
  threadId: Schema.optional(ThreadId).annotate({
    description: "`cards`: the thread whose local commands to list; this thread when absent.",
  }),
  executionId: Schema.optional(FwaiLocalExecutionId),
  offset: Schema.optional(NonNegativeInt),
  limitBytes: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(1024 * 1024))),
});
export type FwaiLocalDeviceToolInput = typeof FwaiLocalDeviceToolInput.Type;

export const FwaiLocalDeviceToolResult = Schema.Union([
  Schema.Struct({ computers: FwaiLocalDevicesSnapshot }),
  Schema.Struct({ cards: Schema.Array(FwaiLocalExecCard) }),
  Schema.Struct({ log: FwaiLocalExecLogChunk }),
  Schema.Struct({ card: FwaiLocalExecCard }),
]);
export type FwaiLocalDeviceToolResult = typeof FwaiLocalDeviceToolResult.Type;

export const FwaiLocalDeviceSettingsToolInput = Schema.Struct({
  action: Schema.Literals(["status", "audit", "set_enabled"]),
  enabled: Schema.optional(Schema.Boolean).annotate({
    description: "`set_enabled`: let cloud environments run commands on this computer, or not.",
  }),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(1000))),
  before: Schema.optional(IsoDateTime),
});
export type FwaiLocalDeviceSettingsToolInput = typeof FwaiLocalDeviceSettingsToolInput.Type;

export const FwaiLocalDeviceSettingsToolResult = Schema.Union([
  Schema.Struct({ device: FwaiLocalDeviceState }),
  Schema.Struct({ audit: FwaiLocalExecAuditListResult }),
]);
export type FwaiLocalDeviceSettingsToolResult = typeof FwaiLocalDeviceSettingsToolResult.Type;
