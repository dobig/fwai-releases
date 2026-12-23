import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { DeviceHostId, DeviceHostStatuses, DeviceHostSummary } from "../device.ts";
import { ServerSelfUpdateCapability } from "../environment.ts";
import { ResourceTelemetryHistory, ResourceTelemetryRetryResult } from "../resourceTelemetry.ts";
import {
  ServerProcessDiagnosticsEntry,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryResult,
  ServerProcessSignal,
  ServerSignalProcessResult,
  ServerTraceDiagnosticsResult,
} from "../server.ts";
import { DatabaseStorageStatus, StorageCleanupReport } from "../settings.ts";
import { SpeechSynthesisCatalog } from "../readAloud.ts";
import { EnvironmentSpeechModels, EnvironmentSpeechStatus } from "../speech.ts";
import {
  FwaiNotificationAction,
  FwaiNotificationCenterSnapshot,
  FwaiNotificationRef,
} from "./notificationCenter.ts";

/**
 * MCP tools an agent in the owner's own thread uses on the environment it runs in: the
 * notification center, storage, device hosts, the server's own update, diagnostics and local
 * speech models. Each takes an `action`; reads return what the other actions take.
 */

// Notifications

export const FwaiNotificationsToolInput = Schema.Struct({
  action: Schema.Literals(["list", "mark_read", "clear", "act"]),
  items: Schema.optional(
    Schema.Array(FwaiNotificationRef)
      .check(Schema.isMinLength(1), Schema.isMaxLength(1000))
      .annotate({ description: "mark_read, clear: `{deviceId, id}` of each item, from list." }),
  ),
  item: Schema.optional(
    FwaiNotificationRef.annotate({ description: "act: the action item, from list." }),
  ),
  act: Schema.optional(FwaiNotificationAction),
});
export type FwaiNotificationsToolInput = typeof FwaiNotificationsToolInput.Type;

export const FwaiNotificationsToolResult = Schema.Struct({
  center: FwaiNotificationCenterSnapshot,
});
export type FwaiNotificationsToolResult = typeof FwaiNotificationsToolResult.Type;

// Storage

export const FwaiStorageToolInput = Schema.Struct({
  action: Schema.Literals(["status", "cleanup", "reclaim_database"]),
});
export type FwaiStorageToolInput = typeof FwaiStorageToolInput.Type;

export const FwaiStorageToolResult = Schema.Struct({
  /** The last storage cleanup; null before the first. */
  cleanup: Schema.NullOr(StorageCleanupReport),
  /** Null until the server has measured its database. */
  database: Schema.NullOr(DatabaseStorageStatus),
  /** reclaim_database: the server is restarting to compact its database. */
  restarting: Schema.optional(Schema.Boolean),
});
export type FwaiStorageToolResult = typeof FwaiStorageToolResult.Type;

// Device hosts

export const FwaiDeviceHostKind = Schema.Literals(["ssh", "eas", "simlock"]);
export type FwaiDeviceHostKind = typeof FwaiDeviceHostKind.Type;

export const FwaiDeviceHostsToolInput = Schema.Struct({
  action: Schema.Literals(["list", "save", "remove", "test", "configure"]),
  kind: Schema.optional(FwaiDeviceHostKind),
  hostId: Schema.optional(DeviceHostId),
  host: Schema.optional(
    Schema.Record(Schema.String, Schema.Unknown).annotate({
      description:
        "save, test: the host's fields. ssh: id, label, target (user@host), port, identityFile. eas: id, label, appId, accessToken, maxSessionMinutes, idleMinutes, maxConcurrentSessions. simlock: id, label, gatewayUrl, agentToken, maxLeases, maxLeaseMinutes. Saving a host id that exists keeps the fields you omit, its token included.",
    }),
  ),
  enabled: Schema.optional(
    Schema.Boolean.annotate({ description: "configure: the Device hub on or off." }),
  ),
  agentAccess: Schema.optional(
    Schema.Boolean.annotate({ description: "configure: agents' device access on or off." }),
  ),
  simlock: Schema.optional(
    Schema.Boolean.annotate({ description: "configure: Simlock hosts (alpha) on or off." }),
  ),
});
export type FwaiDeviceHostsToolInput = typeof FwaiDeviceHostsToolInput.Type;

/** A configured host as agents read it: its fields, and whether a token is saved instead of it. */
export const FwaiDeviceHostEntry = Schema.Struct({
  kind: FwaiDeviceHostKind,
  id: DeviceHostId,
  label: Schema.String,
  fields: Schema.Record(Schema.String, Schema.Unknown),
  tokenSaved: Schema.optional(Schema.Boolean),
});
export type FwaiDeviceHostEntry = typeof FwaiDeviceHostEntry.Type;

export const FwaiDeviceHostsToolResult = Schema.Struct({
  enabled: Schema.Boolean,
  agentAccess: Schema.Boolean,
  simlock: Schema.Boolean,
  hosts: Schema.Array(FwaiDeviceHostEntry),
  /** How each host is doing now, the built-in one included. */
  status: Schema.optional(
    Schema.Struct({
      hosts: Schema.Array(DeviceHostSummary),
      hostStatuses: DeviceHostStatuses,
    }),
  ),
  /** test: what the check found. */
  test: Schema.optional(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("ssh"), host: DeviceHostSummary }),
      Schema.Struct({
        kind: Schema.Literal("eas"),
        signedInAs: Schema.String,
        credentialSource: Schema.String,
        apps: Schema.Array(Schema.String),
      }),
      Schema.Struct({
        kind: Schema.Literal("simlock"),
        gatewayUrl: Schema.String,
        signedInAs: Schema.String,
        tokenSource: Schema.String,
      }),
    ]),
  ),
});
export type FwaiDeviceHostsToolResult = typeof FwaiDeviceHostsToolResult.Type;

// Server update

export const FwaiServerUpdateToolInput = Schema.Struct({
  action: Schema.Literals(["check", "update"]),
  targetVersion: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "update: the exact version. Defaults to the newest that check finds.",
    }),
  ),
});
export type FwaiServerUpdateToolInput = typeof FwaiServerUpdateToolInput.Type;

export const FwaiServerUpdateToolResult = Schema.Struct({
  currentVersion: Schema.String,
  /** How this server updates itself; null when it cannot. */
  method: Schema.NullOr(ServerSelfUpdateCapability),
  newest: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ version: Schema.String, databaseMigration: Schema.optional(Schema.Int) }),
    ),
  ),
  updateAvailable: Schema.optional(Schema.Boolean),
  /** update: the version the server is restarting into. */
  updatingTo: Schema.optional(Schema.String),
});
export type FwaiServerUpdateToolResult = typeof FwaiServerUpdateToolResult.Type;

// Diagnostics

export const FwaiDiagnosticsToolInput = Schema.Struct({
  action: Schema.Literals(["processes", "resources", "traces", "retry_telemetry", "signal"]),
  windowMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 })).annotate({
      description: "resources: how far back, 30 by default.",
    }),
  ),
  pid: Schema.optional(PositiveInt),
  startTimeMs: Schema.optional(
    NonNegativeInt.annotate({ description: "signal: the process's startTimeMs, from processes." }),
  ),
  signal: Schema.optional(ServerProcessSignal),
});
export type FwaiDiagnosticsToolInput = typeof FwaiDiagnosticsToolInput.Type;

/** A server process, with the thread whose agent started it when one did. */
export const FwaiDiagnosticsProcess = Schema.Struct({
  ...ServerProcessDiagnosticsEntry.fields,
  threadId: Schema.optional(ThreadId),
  agent: Schema.optional(Schema.String),
});
export type FwaiDiagnosticsProcess = typeof FwaiDiagnosticsProcess.Type;

export const FwaiDiagnosticsToolResult = Schema.Struct({
  processes: Schema.optional(
    Schema.Struct({
      ...ServerProcessDiagnosticsResult.fields,
      processes: Schema.Array(FwaiDiagnosticsProcess),
    }),
  ),
  processHistory: Schema.optional(ServerProcessResourceHistoryResult),
  telemetryHistory: Schema.optional(ResourceTelemetryHistory),
  traces: Schema.optional(ServerTraceDiagnosticsResult),
  telemetryRetry: Schema.optional(ResourceTelemetryRetryResult),
  signal: Schema.optional(ServerSignalProcessResult),
});
export type FwaiDiagnosticsToolResult = typeof FwaiDiagnosticsToolResult.Type;

// Speech models

export const FwaiSpeechModelKind = Schema.Literals(["transcription", "synthesis"]);
export type FwaiSpeechModelKind = typeof FwaiSpeechModelKind.Type;

export const FwaiSpeechModelsToolInput = Schema.Struct({
  action: Schema.Literals([
    "status",
    "list",
    "download",
    "cancel",
    "remove",
    "link",
    "prepare",
    "unload",
  ]),
  kind: Schema.optional(FwaiSpeechModelKind),
  modelId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  path: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(4096)).annotate({
      description: "link: a model file, or a folder to search, on this machine.",
    }),
  ),
});
export type FwaiSpeechModelsToolInput = typeof FwaiSpeechModelsToolInput.Type;

export const FwaiSpeechModelsToolResult = Schema.Struct({
  status: Schema.optional(EnvironmentSpeechStatus),
  models: Schema.optional(EnvironmentSpeechModels),
  catalog: Schema.optional(SpeechSynthesisCatalog),
  /** download: it started and goes on after this call; list shows its progress. */
  downloadStarted: Schema.optional(Schema.Boolean),
});
export type FwaiSpeechModelsToolResult = typeof FwaiSpeechModelsToolResult.Type;
