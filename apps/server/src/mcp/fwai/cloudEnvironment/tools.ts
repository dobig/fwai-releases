import {
  FwaiClientActionError,
  FwaiCloudEnvironmentToolInput,
  FwaiCloudEnvironmentToolResult,
  FwaiEnvironmentToolError,
  FwaiLocalDeviceSettingsToolInput,
  FwaiLocalDeviceSettingsToolResult,
  FwaiLocalDeviceToolInput,
  FwaiLocalDeviceToolResult,
  FwaiLocalExecRpcError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiLocalDevice from "../../../fwai/localDevice/FwaiLocalDevice.ts";
import * as LocalExecHub from "../../../fwai/localExec/LocalExecHub.ts";
import * as LocalExecService from "../../../fwai/localExec/LocalExecService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: the account's cloud environment and the computers its commands run on. Owner only:
// collaboratorGate refuses these to other accounts' runs, and they are off the group chat list.

export const FWAI_CLOUD_ENVIRONMENT_TOOL = "fwai_cloud_environment";
export const FWAI_LOCAL_DEVICE_TOOL = "fwai_local_device";
export const FWAI_LOCAL_DEVICE_SETTINGS_TOOL = "fwai_local_device_settings";

const CloudEnvironmentTool = Tool.make(FWAI_CLOUD_ENVIRONMENT_TOOL, {
  description:
    "The account's cloud environment (the whole account, not this thread). Everything goes through the client the user sent this message from, exactly as its Settings does. status: that client reads the cloud environment again (entitled: false means it is not enabled for this account; an administrator enables it). turn_on / turn_off / retry: flip the switch there (a first start signs in with that client's account); answers once settled or after about 20 seconds with settled: false while it goes on, then read status. Fails when this run was not started from a client or that client is gone.",
  parameters: FwaiCloudEnvironmentToolInput,
  success: FwaiCloudEnvironmentToolResult,
  failure: Schema.Union([FwaiClientActionError, FwaiEnvironmentToolError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FwaiClientActions.FwaiClientActions,
  ],
}).annotate(Tool.Title, "Cloud environment");

const LocalDeviceTool = Tool.make(FWAI_LOCAL_DEVICE_TOOL, {
  description:
    "In a cloud environment: the user's computers and the commands `run_on_local` ran there. computers: each one's status, shell and synced folders. cards: a thread's local commands (this thread when `threadId` is absent). pending: commands waiting for approval. read_log: a command's output by `executionId` (`offset`, `limitBytes`). approve / deny: answer a waiting command. abort: stop a running one.",
  parameters: FwaiLocalDeviceToolInput,
  success: FwaiLocalDeviceToolResult,
  failure: Schema.Union([FwaiLocalExecRpcError, FwaiEnvironmentToolError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    LocalExecService.LocalExecService,
    LocalExecHub.LocalExecHub,
  ],
}).annotate(Tool.Title, "User's computers");

const LocalDeviceSettingsTool = Tool.make(FWAI_LOCAL_DEVICE_SETTINGS_TOOL, {
  description:
    "On the user's own computer (a desktop app's environment): whether it is linked to the account's cloud environment and lets that environment run commands here. status: link and switch. audit: commands cloud environments ran here, newest first (`limit`, `before`). set_enabled: turn running commands from the cloud on or off with `enabled`.",
  parameters: FwaiLocalDeviceSettingsToolInput,
  success: FwaiLocalDeviceSettingsToolResult,
  failure: Schema.Union([FwaiLocalExecRpcError, FwaiEnvironmentToolError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FwaiLocalDevice.FwaiLocalDevice,
  ],
}).annotate(Tool.Title, "This computer and the cloud");

export const FwaiCloudEnvironmentToolkit = Toolkit.make(
  CloudEnvironmentTool,
  LocalDeviceTool,
  LocalDeviceSettingsTool,
);
