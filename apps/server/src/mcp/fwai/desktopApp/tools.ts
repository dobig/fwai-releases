import {
  FwaiClientActionError,
  FwaiClientConnectionsState,
  FwaiClientConnectionsToolInput,
  FwaiDesktopAppState,
  FwaiDesktopAppToolInput,
  FwaiDesktopBrowserState,
  FwaiDesktopBrowserToolInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: the desktop app the user holds and the connections each client keeps, reached through the
// client whose message started this run. Owner only: collaboratorGate refuses these to other
// accounts' runs, and they are off the group chat list.

export const FWAI_DESKTOP_APP_TOOL = "fwai_desktop_app";
export const FWAI_DESKTOP_BROWSER_TOOL = "fwai_desktop_browser";
export const FWAI_CLIENT_CONNECTIONS_TOOL = "fwai_client_connections";

const failure = Schema.Union([FwaiClientActionError, OrchestratorMcpFailure]);
const dependencies = () => [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  FwaiClientActions.FwaiClientActions,
];

const NEEDS_CLIENT =
  "Fails when this run was not started from a client, or that client is gone or the wrong kind.";

const DesktopAppTool = Tool.make(FWAI_DESKTOP_APP_TOOL, {
  description: `The desktop app the user sent this message from (that app, not this thread or the server's computer). status: updates, the \`t3\` command and window close behavior. update_check / update_download / update_install: as Settings' update buttons; install quits and restarts that app after answering. set_update_channel (\`channel\`). cli_install / cli_uninstall: the \`t3\` command on PATH. set_quit_on_window_close (\`quitOnWindowClose\`): quit instead of staying in the tray. ${NEEDS_CLIENT}`,
  parameters: FwaiDesktopAppToolInput,
  success: FwaiDesktopAppState,
  failure,
  failureMode: "return",
  dependencies: dependencies(),
}).annotate(Tool.Title, "User's desktop app");

const DesktopBrowserTool = Tool.make(FWAI_DESKTOP_BROWSER_TOOL, {
  description: `The in-app browser of the desktop app the user sent this message from. port_forwards: forwarded ports. forward_port / stop_port_forward (\`remotePort\`): reach an environment's loopback port on that computer's 127.0.0.1. clear_cookies / clear_cache (\`profileId\`). import_sources: browsers and profiles to import from. import_cookies (\`sourceId\`, \`sourceProfileDirectory\`, \`profileId\`). Acts on this environment unless \`environmentId\` names another. ${NEEDS_CLIENT}`,
  parameters: FwaiDesktopBrowserToolInput,
  success: FwaiDesktopBrowserState,
  failure,
  failureMode: "return",
  dependencies: dependencies(),
}).annotate(Tool.Title, "Desktop in-app browser");

const ClientConnectionsTool = Tool.make(FWAI_CLIENT_CONNECTIONS_TOOL, {
  description: `The environments saved in the client (browser, desktop or phone) the user sent this message from; each client keeps its own list. list. add: pair one by \`host\` and a pairing code, or a pairing URL alone, as \`pairing: { secretRef }\` from request_secret. remove (\`environmentId\`). rename (\`environmentId\`, \`name\`): the environment's name on its server, which every device shows. Desktop only: ssh_hosts (from SSH config), ssh_resolve (\`alias\`), ssh_connect (\`alias\` or \`target\`; \`password: { secretRef }\` if the host asks) saves and connects an SSH environment, ssh_disconnect (\`environmentId\`) turns it off. Never put a secret itself in arguments. ${NEEDS_CLIENT}`,
  parameters: FwaiClientConnectionsToolInput,
  success: FwaiClientConnectionsState,
  failure,
  failureMode: "return",
  dependencies: [...dependencies(), SecretRequests.SecretRequests],
}).annotate(Tool.Title, "Client's saved connections");

export const FwaiDesktopAppToolkit = Toolkit.make(
  DesktopAppTool,
  DesktopBrowserTool,
  ClientConnectionsTool,
);
