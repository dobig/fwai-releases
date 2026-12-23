import {
  FwaiClientActionError,
  FwaiCurrentClientToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: the client whose message started this run, asked through client actions. Owner only:
// collaboratorGate refuses it to other accounts' runs, and it is off the group chat list.

export const FWAI_CURRENT_CLIENT_TOOL = "fwai_current_client";

const CurrentClientTool = Tool.make(FWAI_CURRENT_CLIENT_TOOL, {
  description:
    "Ask the client the user sent this message from (web, desktop or mobile app) what it is: its kind and app version. Fails when this run was not started from a client, or that client is no longer connected; no other client is asked.",
  success: FwaiCurrentClientToolResult,
  failure: Schema.Union([FwaiClientActionError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, FwaiClientActions.FwaiClientActions],
}).annotate(Tool.Title, "Current client");

export const FwaiCurrentClientToolkit = Toolkit.make(CurrentClientTool);
