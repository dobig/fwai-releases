import {
  FwaiClientActionError,
  FwaiConnectToolInput,
  FwaiConnectToolResult,
  FwaiEnvironmentToolError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../../auth/SessionStore.ts";
import * as CloudLink from "../../../cloud/CloudLink.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: fwai Connect and who may connect to this environment, as Settings → Connections shows
// them. Owner only: collaboratorGate refuses it to other accounts' runs, and it is off the group
// chat list.

export const FWAI_CONNECT_TOOL = "fwai_connect";

const ConnectTool = Tool.make(FWAI_CONNECT_TOOL, {
  description:
    "fwai Connect and the clients and devices that may connect to this environment (the whole environment, not this thread). status: the Connect link and push preferences. enable / disconnect: link this environment to fwai Connect with the user's account, or unlink it, through the client the user sent this message from, as its Settings does. set_preferences: `publishAgentActivity` (push agent activity to the user's devices), `holdWebhooksWhileOffline`. clients: paired clients, unused pairing links and Connect devices (a device waiting for approval shows as a pairing link with `connectDeviceRequest` and its code). create_pairing_link (`label`): a one-time code a new client pairs with, shown only now; give it only to the user. revoke_pairing_link (`pairingLinkId`), revoke_client (`sessionId`; never the client the user is on), approve_device (`pairingLinkId` of a waiting device), revoke_device (`proofKeyThumbprint`; never the device the user is on).",
  parameters: FwaiConnectToolInput,
  success: FwaiConnectToolResult,
  failure: Schema.Union([FwaiClientActionError, FwaiEnvironmentToolError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    CloudLink.CloudLink,
    EnvironmentAuth.EnvironmentAuth,
    SessionStore.SessionStore,
    FwaiClientActions.FwaiClientActions,
  ],
})
  .annotate(Tool.Title, "fwai Connect and clients")
  .annotate(Tool.Destructive, true);

export const FwaiConnectToolkit = Toolkit.make(ConnectTool);
