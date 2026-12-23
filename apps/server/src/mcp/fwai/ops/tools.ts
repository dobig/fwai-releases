// fwai: tools an agent uses on the environment it runs in, as its owner does in Settings: the
// notification center, storage, device hosts, the server's own update, diagnostics and local
// speech models. Each acts on the whole environment, never only the calling thread, so a
// collaborator's run is refused them (collaboratorGate.ts) and a group chat run asks the owner.
import {
  FwaiDeviceHostsToolInput,
  FwaiDeviceHostsToolResult,
  FwaiDiagnosticsToolInput,
  FwaiDiagnosticsToolResult,
  FwaiNotificationsToolInput,
  FwaiNotificationsToolResult,
  FwaiServerUpdateToolInput,
  FwaiServerUpdateToolResult,
  FwaiSpeechModelsToolInput,
  FwaiSpeechModelsToolResult,
  FwaiStorageToolInput,
  FwaiStorageToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import { Tool, Toolkit } from "effect/ai";

import * as NpmRelease from "../../../cloud/npmRelease.ts";
import * as ServerSelfUpdate from "../../../cloud/selfUpdate.ts";
import * as ServerConfig from "../../../config.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as ProcessDiagnostics from "../../../diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../../../diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../../../diagnostics/TraceDiagnostics.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FwaiNotificationCenter from "../../../fwai/notifications/FwaiNotificationCenter.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DatabaseStorage from "../../../persistence/DatabaseStorage.ts";
import * as ResourceTelemetry from "../../../resourceTelemetry/ResourceTelemetry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as LocalSpeechSynthesis from "../../../speech/LocalSpeechSynthesis.ts";
import * as SpeechService from "../../../speech/SpeechService.ts";
import * as StorageCleanup from "../../../storageCleanup.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/**
 * Read actions; the rest change the environment, or connect out with its key files and saved
 * tokens (a device host `test`), and need a full-access caller, as their RPCs need a write scope.
 */
export const OPS_READ_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  fwai_notifications: new Set(["list"]),
  fwai_storage: new Set(["status"]),
  fwai_device_hosts: new Set(["list"]),
  fwai_server_update: new Set(["check"]),
  fwai_diagnostics: new Set(["processes", "resources", "traces"]),
  fwai_speech_models: new Set(["status", "list"]),
};

const caller = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];
const shared = { failure: OrchestratorMcpFailure, failureMode: "return" as const };

const NotificationsTool = Tool.make("fwai_notifications", {
  ...shared,
  description:
    "The owner's notification center, kept in their cloud environment for every computer: sync conflicts, held deletions, cloud ready. list: every item and computer. mark_read or clear `items`. act on a held-deletions `item`: `act` confirmDeletions deletes the files on that computer, discardDeletions brings them back. Changes what the owner sees on every device, not only this thread.",
  parameters: FwaiNotificationsToolInput,
  success: FwaiNotificationsToolResult,
  dependencies: [...caller, FwaiNotificationCenter.FwaiNotificationCenter],
})
  .annotate(Tool.Title, "Notifications")
  .annotate(Tool.Destructive, true);

const StorageTool = Tool.make("fwai_storage", {
  ...shared,
  description:
    "This environment's storage. status: the last storage cleanup (worktrees, archived threads) and the database's size and reclaimable space. cleanup: run storage cleanup now under the environment's storage settings. reclaim_database: compact the database; the server restarts, so this thread stops and resumes only if the environment continues threads after a restart.",
  parameters: FwaiStorageToolInput,
  success: FwaiStorageToolResult,
  dependencies: [...caller, StorageCleanup.StorageCleanup, DatabaseStorage.DatabaseStorage],
})
  .annotate(Tool.Title, "Storage")
  .annotate(Tool.Destructive, true);

const DeviceHostsTool = Tool.make("fwai_device_hosts", {
  ...shared,
  description:
    "The device hosts every thread in this environment opens simulators and emulators on: SSH machines, Expo cloud simulators (eas), Simlock pools. list: hosts (tokens never shown) and their status. save a `kind` of `host`; remove `hostId`. test `hostId`, or a `kind` and `host` before saving. configure turns the Device hub, agents' device access and Simlock hosts on or off. To open a device use device_open instead.",
  parameters: FwaiDeviceHostsToolInput,
  success: FwaiDeviceHostsToolResult,
  dependencies: [...caller, DeviceService.DeviceService, ServerSettings.ServerSettingsService],
})
  .annotate(Tool.Title, "Device hosts")
  .annotate(Tool.Destructive, true);

const ServerUpdateTool = Tool.make("fwai_server_update", {
  ...shared,
  description:
    "Update the server this thread runs on, when it runs as a background service (a remote or headless server). check: this version and the newest on its track. update: download `targetVersion` (the newest by default) and restart into it after this call answers; every thread here stops, and continues afterwards only if the environment is set to. The desktop app's own server updates with the app instead.",
  parameters: FwaiServerUpdateToolInput,
  success: FwaiServerUpdateToolResult,
  dependencies: [
    ...caller,
    ServerSelfUpdate.ServerSelfUpdate,
    NpmRelease.NpmRelease,
    ServerEnvironment.ServerEnvironment,
  ],
})
  .annotate(Tool.Title, "Server update")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const DiagnosticsTool = Tool.make("fwai_diagnostics", {
  ...shared,
  description:
    "This server's diagnostics. processes: its process tree, with the `threadId` whose agent runs each. resources: CPU, memory and I/O history over `windowMinutes`. traces: slow and failing operations and recent warnings. retry_telemetry: restart resource monitoring after it failed. signal: send SIGINT or SIGKILL to one of the server's processes by `pid` and `startTimeMs` from processes; it may stop another thread's agent.",
  parameters: FwaiDiagnosticsToolInput,
  success: FwaiDiagnosticsToolResult,
  dependencies: [
    ...caller,
    ProcessDiagnostics.ProcessDiagnostics,
    ProcessResourceMonitor.ProcessResourceMonitor,
    ResourceTelemetry.ResourceTelemetry,
    TraceDiagnostics.TraceDiagnostics,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
  ],
})
  .annotate(Tool.Title, "Diagnostics")
  .annotate(Tool.Destructive, true);

const SpeechModelsTool = Tool.make("fwai_speech_models", {
  ...shared,
  description:
    "Local speech models on this machine, for every thread and client here. `kind` transcription (dictation, the default) or synthesis (read aloud). status, list: models and download progress. download `modelId` (continues after this call; list shows progress), cancel, remove. link: use model files already at `path`. prepare: load a model ahead of use; unload frees a transcription model's memory. Which model is used is a voice setting.",
  parameters: FwaiSpeechModelsToolInput,
  success: FwaiSpeechModelsToolResult,
  dependencies: [...caller, SpeechService.SpeechService, LocalSpeechSynthesis.LocalSpeechSynthesis],
})
  .annotate(Tool.Title, "Speech models")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const OpsToolkit = Toolkit.make(
  NotificationsTool,
  StorageTool,
  DeviceHostsTool,
  ServerUpdateTool,
  DiagnosticsTool,
  SpeechModelsTool,
);
