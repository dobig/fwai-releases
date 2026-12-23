import {
  FWAI_CLIENT_CONNECTIONS_DESKTOP_ONLY,
  type FwaiClientAction,
  type FwaiClientActionResult,
  type FwaiClientActionSurface,
  type FwaiClientConnectionsAction,
  type FwaiClientConnectionsState,
  type FwaiClientConnectionsToolInput,
  type FwaiDesktopAppAction,
  type FwaiDesktopAppState,
  type FwaiDesktopAppToolInput,
  type FwaiDesktopBrowserAction,
  type FwaiDesktopBrowserState,
  type FwaiDesktopBrowserToolInput,
  OrchestratorMcpFailure,
  type ProjectId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { checkSecretInput, resolveSecretInput } from "../secretInput.ts";
import {
  FWAI_CLIENT_CONNECTIONS_TOOL,
  FWAI_DESKTOP_APP_TOOL,
  FWAI_DESKTOP_BROWSER_TOOL,
  FwaiDesktopAppToolkit,
} from "./tools.ts";

const DESKTOP = ["desktop"] as const;
// Each of these keeps its own list of saved environments.
const ANY_CLIENT = ["web", "desktop", "mobile"] as const;
// Downloads and SSH set-up (which may install the server remotely) take minutes, not seconds.
const SLOW = Duration.minutes(10);
const MEDIUM = Duration.seconds(90);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const need = <A>(value: A | undefined, message: string) =>
  value === undefined ? Effect.fail(invalid(message)) : Effect.succeed(value);

/** Asks the client and takes its answer to the same action, without the `action` tag. */
const ask = Effect.fn("fwai.mcp.desktopAppAsk")(function* <
  K extends FwaiClientActionResult["action"],
>(
  action: FwaiClientAction & { readonly action: K },
  options: {
    readonly surfaces: ReadonlyArray<FwaiClientActionSurface>;
    readonly timeout: Duration.Duration;
  },
) {
  const result = yield* requestOriginClient(action, options);
  if (result.action !== action.action) {
    return yield* invalid("The client answered another action.");
  }
  const { action: _action, ...state } = result as Extract<FwaiClientActionResult, { action: K }>;
  return state;
});

const desktopApp = Effect.fn("fwai.mcp.desktopApp")(function* (input: FwaiDesktopAppToolInput) {
  const request: FwaiDesktopAppAction = {
    action: "desktop_app",
    operation: input.action,
    ...(input.action === "set_update_channel"
      ? { channel: yield* need(input.channel, "`set_update_channel` needs `channel`.") }
      : {}),
    ...(input.action === "set_quit_on_window_close"
      ? {
          quitOnWindowClose: yield* need(
            input.quitOnWindowClose,
            "`set_quit_on_window_close` needs `quitOnWindowClose`.",
          ),
        }
      : {}),
  };
  const timeout = input.action === "update_download" ? SLOW : MEDIUM;
  const state: FwaiDesktopAppState = yield* ask(request, { surfaces: DESKTOP, timeout });
  return state;
});

const desktopBrowser = Effect.fn("fwai.mcp.desktopBrowser")(function* (
  input: FwaiDesktopBrowserToolInput,
) {
  const { action: operation, ...fields } = input;
  if (operation === "forward_port" || operation === "stop_port_forward") {
    yield* need(input.remotePort, `\`${operation}\` needs \`remotePort\`.`);
  }
  if (operation === "import_cookies") {
    yield* need(input.sourceId, "`import_cookies` needs `sourceId` from `import_sources`.");
    yield* need(
      input.sourceProfileDirectory,
      "`import_cookies` needs `sourceProfileDirectory` from `import_sources`.",
    );
  }
  const request: FwaiDesktopBrowserAction = { action: "desktop_browser", operation, ...fields };
  const state: FwaiDesktopBrowserState = yield* ask(request, {
    surfaces: DESKTOP,
    timeout: MEDIUM,
  });
  return state;
});

/**
 * Checks the call, then that its client is there and of the right kind, before any secret is
 * spent: a `secretRef` is good once, and a call that cannot run must leave it unspent.
 */
const connectionsRequest = Effect.fn("fwai.mcp.clientConnectionsRequest")(function* (
  input: FwaiClientConnectionsToolInput,
  projectId: ProjectId | undefined,
  surfaces: ReadonlyArray<FwaiClientActionSurface>,
) {
  const { action: operation, pairing, password, ...fields } = input;
  switch (operation) {
    case "add":
      yield* need(pairing, "`add` needs `pairing: { secretRef }` (a pairing code or URL).");
      break;
    case "remove":
    case "ssh_disconnect":
      yield* need(input.environmentId, `\`${operation}\` needs \`environmentId\` from \`list\`.`);
      break;
    case "rename":
      yield* need(input.environmentId, "`rename` needs `environmentId` from `list`.");
      yield* need(input.name, "`rename` needs `name`.");
      break;
    case "ssh_resolve":
      yield* need(input.alias, "`ssh_resolve` needs `alias` from `ssh_hosts`.");
      break;
    case "ssh_connect":
      if (input.alias === undefined && input.target === undefined) {
        return yield* invalid("`ssh_connect` needs `alias` or `target`.");
      }
      break;
  }
  yield* checkSecretInput(pairing, projectId);
  yield* checkSecretInput(password, projectId);
  const spends =
    (operation === "add" && pairing !== undefined) ||
    (operation === "ssh_connect" && password !== undefined);
  if (spends) yield* ask({ action: "info" }, { surfaces, timeout: MEDIUM });
  const pairingValue =
    operation === "add" && pairing !== undefined
      ? (yield* resolveSecretInput(pairing, projectId)).trim()
      : undefined;
  if (pairingValue === "") {
    return yield* invalid("The pairing secret is empty; ask for the pairing code or URL again.");
  }
  const request: FwaiClientConnectionsAction = {
    action: "client_connections",
    operation,
    ...fields,
    ...(pairingValue === undefined ? {} : { pairing: pairingValue }),
    ...(operation === "ssh_connect" && password !== undefined
      ? { password: yield* resolveSecretInput(password, projectId) }
      : {}),
  };
  return request;
});

const clientConnections = Effect.fn("fwai.mcp.clientConnections")(function* (
  input: FwaiClientConnectionsToolInput,
  projectId: ProjectId | undefined,
) {
  const surfaces = FWAI_CLIENT_CONNECTIONS_DESKTOP_ONLY.includes(input.action)
    ? DESKTOP
    : ANY_CLIENT;
  const request = yield* connectionsRequest(input, projectId, surfaces);
  const state: FwaiClientConnectionsState = yield* ask(request, {
    surfaces,
    timeout: input.action === "ssh_connect" || input.action === "add" ? SLOW : MEDIUM,
  });
  return state;
});

export const layer = McpToolAccess.toLayer(FwaiDesktopAppToolkit, {
  [FWAI_DESKTOP_APP_TOOL]: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads(desktopApp),
    McpToolAccess.writesEnvironment((input) => desktopApp(input)),
  ),
  [FWAI_DESKTOP_BROWSER_TOOL]: McpToolAccess.either(
    (input) => input.action === "port_forwards" || input.action === "import_sources",
    McpToolAccess.reads(desktopBrowser),
    McpToolAccess.writesEnvironment((input) => desktopBrowser(input)),
  ),
  [FWAI_CLIENT_CONNECTIONS_TOOL]: McpToolAccess.either(
    (input) =>
      input.action === "list" || input.action === "ssh_hosts" || input.action === "ssh_resolve",
    McpToolAccess.reads((input) => clientConnections(input, undefined)),
    McpToolAccess.writesEnvironment((input, check) =>
      Effect.gen(function* () {
        const { caller } = yield* check;
        return yield* clientConnections(input, caller?.projectId);
      }),
    ),
  ),
});
