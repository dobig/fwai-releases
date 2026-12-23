// fwai: what the desktop app the user holds, and each client's saved connections, do for an agent.
// They go to the client whose message started the run (client actions), never to another one.
import * as Schema from "effect/Schema";

import { EnvironmentId, PortSchema, SecretRef, TrimmedNonEmptyString } from "../baseSchemas.ts";
import {
  BrowserImportResult,
  BrowserImportSource,
  BrowserImportSourceId,
} from "../browserImport.ts";
import { BrowserProfileId } from "../browserProfile.ts";
import { EnvironmentName } from "../environment.ts";
import {
  DesktopCliCommandStateSchema,
  DesktopDiscoveredSshHostSchema,
  DesktopPortForwardSchema,
  DesktopSshEnvironmentTargetSchema,
  DesktopUpdateChannelSchema,
  DesktopUpdateStateSchema,
} from "../ipc.ts";

// `fwai_desktop_app`: updates, the `t3` command, and what closing the window does.

const FWAI_DESKTOP_APP_OPERATIONS = [
  "status",
  "update_check",
  "update_download",
  "update_install",
  "set_update_channel",
  "cli_install",
  "cli_uninstall",
  "set_quit_on_window_close",
] as const;
export const FwaiDesktopAppOperation = Schema.Literals(FWAI_DESKTOP_APP_OPERATIONS);
export type FwaiDesktopAppOperation = typeof FwaiDesktopAppOperation.Type;

export const FwaiDesktopTrayState = Schema.Struct({
  /** False on macOS, which keeps its own close behavior. */
  supported: Schema.Boolean,
  quitOnWindowClose: Schema.Boolean,
});
export type FwaiDesktopTrayState = typeof FwaiDesktopTrayState.Type;

export const FwaiDesktopAppAction = Schema.Struct({
  action: Schema.Literal("desktop_app"),
  operation: FwaiDesktopAppOperation,
  channel: Schema.optionalKey(DesktopUpdateChannelSchema),
  quitOnWindowClose: Schema.optionalKey(Schema.Boolean),
});
export type FwaiDesktopAppAction = typeof FwaiDesktopAppAction.Type;

export const FwaiDesktopAppState = Schema.Struct({
  updates: Schema.optionalKey(DesktopUpdateStateSchema),
  cli: Schema.optionalKey(DesktopCliCommandStateSchema),
  tray: Schema.optionalKey(FwaiDesktopTrayState),
  /** Whether the updater took the request, as Settings' buttons report it. */
  accepted: Schema.optionalKey(Schema.Boolean),
  /** `update_install`: the app quits to install once this answer is sent. */
  installing: Schema.optionalKey(Schema.Boolean),
});
export type FwaiDesktopAppState = typeof FwaiDesktopAppState.Type;

export const FwaiDesktopAppActionResult = Schema.Struct({
  action: Schema.Literal("desktop_app"),
  ...FwaiDesktopAppState.fields,
});

export const FwaiDesktopAppToolInput = Schema.Struct({
  action: FwaiDesktopAppOperation,
  channel: Schema.optionalKey(DesktopUpdateChannelSchema).annotate({
    description: "`set_update_channel`: `latest` (stable) or `nightly`.",
  }),
  quitOnWindowClose: Schema.optionalKey(Schema.Boolean),
});
export type FwaiDesktopAppToolInput = typeof FwaiDesktopAppToolInput.Type;

// `fwai_desktop_browser`: the in-app browser's port forwards, cookies and cache.

const FWAI_DESKTOP_BROWSER_OPERATIONS = [
  "port_forwards",
  "forward_port",
  "stop_port_forward",
  "clear_cookies",
  "clear_cache",
  "import_sources",
  "import_cookies",
] as const;
export const FwaiDesktopBrowserOperation = Schema.Literals(FWAI_DESKTOP_BROWSER_OPERATIONS);
export type FwaiDesktopBrowserOperation = typeof FwaiDesktopBrowserOperation.Type;

const BrowserFields = {
  /** The environment whose ports or browser data; the asking one when absent. */
  environmentId: Schema.optionalKey(EnvironmentId),
  remotePort: Schema.optionalKey(PortSchema),
  /** A browser profile; absent clears every profile, and imports go to `default`. */
  profileId: Schema.optionalKey(BrowserProfileId),
  sourceId: Schema.optionalKey(BrowserImportSourceId),
  sourceProfileDirectory: Schema.optionalKey(TrimmedNonEmptyString),
};

export const FwaiDesktopBrowserAction = Schema.Struct({
  action: Schema.Literal("desktop_browser"),
  operation: FwaiDesktopBrowserOperation,
  ...BrowserFields,
});
export type FwaiDesktopBrowserAction = typeof FwaiDesktopBrowserAction.Type;

export const FwaiDesktopBrowserState = Schema.Struct({
  forwards: Schema.optionalKey(Schema.Array(DesktopPortForwardSchema)),
  forward: Schema.optionalKey(DesktopPortForwardSchema),
  sources: Schema.optionalKey(Schema.Array(BrowserImportSource)),
  imported: Schema.optionalKey(BrowserImportResult),
  cleared: Schema.optionalKey(Schema.Boolean),
});
export type FwaiDesktopBrowserState = typeof FwaiDesktopBrowserState.Type;

export const FwaiDesktopBrowserActionResult = Schema.Struct({
  action: Schema.Literal("desktop_browser"),
  ...FwaiDesktopBrowserState.fields,
});

export const FwaiDesktopBrowserToolInput = Schema.Struct({
  action: FwaiDesktopBrowserOperation,
  environmentId: Schema.optionalKey(EnvironmentId),
  remotePort: Schema.optionalKey(PortSchema),
  profileId: Schema.optionalKey(BrowserProfileId),
  sourceId: Schema.optionalKey(BrowserImportSourceId),
  sourceProfileDirectory: Schema.optionalKey(TrimmedNonEmptyString).annotate({
    description: "`import_cookies`: a profile `directory` from `import_sources`.",
  }),
});
export type FwaiDesktopBrowserToolInput = typeof FwaiDesktopBrowserToolInput.Type;

// `fwai_client_connections`: the environments this client keeps, and SSH ones on the desktop.

const FWAI_CLIENT_CONNECTIONS_OPERATIONS = [
  "list",
  "add",
  "remove",
  "rename",
  "ssh_hosts",
  "ssh_resolve",
  "ssh_connect",
  "ssh_disconnect",
] as const;
export const FwaiClientConnectionsOperation = Schema.Literals(FWAI_CLIENT_CONNECTIONS_OPERATIONS);
export type FwaiClientConnectionsOperation = typeof FwaiClientConnectionsOperation.Type;

/** What only the desktop app can do: SSH runs from its main process. */
export const FWAI_CLIENT_CONNECTIONS_DESKTOP_ONLY: ReadonlyArray<FwaiClientConnectionsOperation> = [
  "ssh_hosts",
  "ssh_resolve",
  "ssh_connect",
  "ssh_disconnect",
];

export const FwaiClientConnection = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  kind: Schema.Literals(["local", "address", "relay", "ssh"]),
  /** The URL or SSH destination this client reaches it by, when it has one. */
  address: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  /** Someone else's environment, shared with this account. */
  shared: Schema.Boolean,
});
export type FwaiClientConnection = typeof FwaiClientConnection.Type;

export const FwaiClientConnectionsAction = Schema.Struct({
  action: Schema.Literal("client_connections"),
  operation: FwaiClientConnectionsOperation,
  environmentId: Schema.optionalKey(EnvironmentId),
  /** `add`: the host, with `pairing` its pairing code; without it, `pairing` is a pairing URL. */
  host: Schema.optionalKey(TrimmedNonEmptyString),
  /** A pairing code or URL, from `request_secret`; never seen by the agent. */
  pairing: Schema.optionalKey(TrimmedNonEmptyString),
  name: Schema.optionalKey(EnvironmentName),
  alias: Schema.optionalKey(TrimmedNonEmptyString),
  target: Schema.optionalKey(DesktopSshEnvironmentTargetSchema),
  /** The SSH password, from `request_secret`, answered to the prompts this connect raises. */
  password: Schema.optionalKey(Schema.String),
});
export type FwaiClientConnectionsAction = typeof FwaiClientConnectionsAction.Type;

export const FwaiClientConnectionsState = Schema.Struct({
  connections: Schema.optionalKey(Schema.Array(FwaiClientConnection)),
  /** The environment `add` or `ssh_connect` saved. */
  environmentId: Schema.optionalKey(EnvironmentId),
  hosts: Schema.optionalKey(Schema.Array(DesktopDiscoveredSshHostSchema)),
  target: Schema.optionalKey(DesktopSshEnvironmentTargetSchema),
});
export type FwaiClientConnectionsState = typeof FwaiClientConnectionsState.Type;

export const FwaiClientConnectionsActionResult = Schema.Struct({
  action: Schema.Literal("client_connections"),
  ...FwaiClientConnectionsState.fields,
});

const SecretRefOnly = Schema.Struct({ secretRef: SecretRef });

export const FwaiClientConnectionsToolInput = Schema.Struct({
  action: FwaiClientConnectionsOperation,
  environmentId: Schema.optionalKey(EnvironmentId),
  host: Schema.optionalKey(TrimmedNonEmptyString),
  pairing: Schema.optionalKey(SecretRefOnly).annotate({
    description: "`add`: `{ secretRef }` from `request_secret` holding the pairing code or URL.",
  }),
  name: Schema.optionalKey(EnvironmentName),
  alias: Schema.optionalKey(TrimmedNonEmptyString),
  target: Schema.optionalKey(DesktopSshEnvironmentTargetSchema),
  password: Schema.optionalKey(SecretRefOnly).annotate({
    description: "`ssh_connect`: `{ secretRef }` for the SSH password, if the host asks.",
  }),
});
export type FwaiClientConnectionsToolInput = typeof FwaiClientConnectionsToolInput.Type;
