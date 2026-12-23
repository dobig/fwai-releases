import {
  FwaiAccountEnvironmentsToolInput,
  FwaiAccountEnvironmentsToolResult,
  FwaiClientActionError,
  FwaiEnvironmentToolError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: Settings → Account's environment list, for agents. Owner only: collaboratorGate refuses it
// to other accounts' runs, and it is off the group chat list.

export const FWAI_ACCOUNT_ENVIRONMENTS_TOOL = "fwai_account_environments";

const AccountEnvironmentsTool = Tool.make(FWAI_ACCOUNT_ENVIRONMENTS_TOOL, {
  description:
    "The environments on the owner's fwai Connect account (the whole account, not this thread), through the app the user sent this message from and its signed-in account. list: every environment with id, name, online, whether it is this one (`current`), how it is linked, and the account's managed tunnel use and cap. link: registers an environment the app is connected to (this one by default) with the account, as its Settings does; `mode` managed (a tunnel, counts against the cap) or publish_only. unlink: removes an environment (this one by default) from the account. link and unlink answer with the list after the change, `changed` false when it was already so; `settled` false when the app answered first because the change cuts the route its answer travels on, so list again. Fails when this run was not started from a client or that client is gone.",
  parameters: FwaiAccountEnvironmentsToolInput,
  success: FwaiAccountEnvironmentsToolResult,
  failure: Schema.Union([FwaiClientActionError, FwaiEnvironmentToolError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FwaiClientActions.FwaiClientActions,
  ],
})
  .annotate(Tool.Title, "Account environments")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const FwaiAccountEnvironmentsToolkit = Toolkit.make(AccountEnvironmentsTool);
