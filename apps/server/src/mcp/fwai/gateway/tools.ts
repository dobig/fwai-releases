import {
  FwaiClientActionError,
  FwaiGatewayToolInput,
  FwaiGatewayToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiGatewayAuth from "../../../fwaiGateway/FwaiGatewayAuth.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: Settings → fwai Gateway, for agents.

const GatewayTool = Tool.make("fwai_gateway", {
  description:
    "fwai Gateway on this environment: whether Claude and Codex threads run on the owner's fwai plan, and the owner's quota. Changes apply to the whole environment (every project and new thread), not only this thread. status: connection, saved routing switches, what routes now, default quota project. quota: the owner's personal plan and its windows, and their organization's projects with quota use. colleagues: the owner's organization members (`query` username prefix, `projectId`, `limit`, `cursor`). quota and colleagues are read by the app the user sent this message from, with the fwai account signed in there (no environment connection needed); a run no app started, such as a scheduled task or webhook, cannot read them. connect: turns routing on; when not signed in, the app the user sent this message from approves the sign-in with their fwai account, as its Settings switch does, and routing turns on once the gateway hands over the token. disconnect: signs this environment out and turns routing off. set_routing: `routing` {enabled?, claude?, codex?}; enabled true needs a connection. set_project: `projectId` from quota's projects (`personal` for the personal plan, null for the account's default).",
  parameters: FwaiGatewayToolInput,
  success: FwaiGatewayToolResult,
  failure: Schema.Union([FwaiClientActionError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FwaiGatewayAuth.FwaiGatewayAuth,
    ServerSettings.ServerSettingsService,
    FwaiClientActions.FwaiClientActions,
  ],
})
  .annotate(Tool.Title, "fwai Gateway")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const GatewayToolkit = Toolkit.make(GatewayTool);
