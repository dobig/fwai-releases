import {
  FwaiDesktopCallError,
  FwaiDesktopToolInput,
  FwaiDesktopToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiDesktopCalls from "../../../fwai/desktop/FwaiDesktopCalls.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: the desktop app on the computer running this server, through its desktop calls channel,
// for operations on that computer. What acts on the app the user holds goes through the client
// actions instead (the client whose message started the run).
// Owner only: collaboratorGate refuses it to other accounts' runs, and it is off the group list.

const DesktopTool = Tool.make("fwai_desktop", {
  description:
    "The desktop app on the computer that runs this server (the whole computer, not this thread); it may not be the app the user is writing from. read: its version, OS and CPU. network: how this server is reached (exposure, endpoints, Tailscale Serve), the local environment switch and the WSL backend. set_exposure (`mode`), set_tailscale_serve (`enabled`, `port`), set_local_environment, set_wsl_backend, set_wsl_only (`enabled`), set_wsl_distro (`distro`): change them as its Settings does; `relaunching: true` means the app and this server restart right after answering, so this run may end. Fails at once when that desktop app is not open. Port forwarding: fwai_code_desktop_browser.",
  parameters: FwaiDesktopToolInput,
  success: FwaiDesktopToolResult,
  failure: Schema.Union([FwaiDesktopCallError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FwaiDesktopCalls.FwaiDesktopCalls,
  ],
}).annotate(Tool.Title, "Desktop app");

export const FwaiDesktopToolkit = Toolkit.make(DesktopTool);
