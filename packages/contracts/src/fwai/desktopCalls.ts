import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  type AuthEnvironmentScope,
  AuthEnvironmentMaintainScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import {
  DesktopServerExposureModeSchema,
  DesktopServerExposureStateSchema,
  DesktopWslStateSchema,
} from "../ipc.ts";
import { AdvertisedEndpoint } from "../remoteAccess.ts";
import { PortSchema, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

/**
 * Desktop calls: a server asks the desktop app on its computer for what only the Electron main
 * process can do. The desktop keeps `fwai.desktop.serve` open and answers with
 * `fwai.desktop.respond`; with no desktop serving, a call fails at once.
 */
export const FWAI_DESKTOP_WS_METHODS = {
  desktopServe: "fwai.desktop.serve",
  desktopRespond: "fwai.desktop.respond",
} as const;

const M = FWAI_DESKTOP_WS_METHODS;

/** How long the server waits for the desktop's answer to one call, unless the call says otherwise. */
export const FWAI_DESKTOP_CALL_TIMEOUT_MS = 30_000;

/**
 * On a server the desktop did not launch, this loopback-only route writes a one-time code bound to
 * the desktop's DPoP key into the server's state directory and answers with its path, so only a
 * process on that computer that can read the directory signs in with it.
 */
export const FWAI_DESKTOP_LOCAL_GRANT_PATH = "/api/fwai/desktop-calls/local-grant";

/** The file name the desktop accepts; it never reads a path the server names otherwise. */
export const FWAI_DESKTOP_LOCAL_GRANT_FILE = /^fwai-desktop-grant-[0-9a-f]{32}$/;

/** The private directory, in the server's state directory, that holds the grant file. */
export const FWAI_DESKTOP_LOCAL_GRANT_DIRECTORY = "fwai-desktop-calls";

export const FwaiDesktopLocalGrantRequest = Schema.Struct({
  /** RFC 7638 thumbprint of the desktop's DPoP key; only that key spends the code. */
  proofKeyThumbprint: TrimmedNonEmptyString,
});
export type FwaiDesktopLocalGrantRequest = typeof FwaiDesktopLocalGrantRequest.Type;

export const FwaiDesktopLocalGrant = Schema.Struct({
  /** Absolute path of the file holding the code. */
  path: TrimmedNonEmptyString,
});
export type FwaiDesktopLocalGrant = typeof FwaiDesktopLocalGrant.Type;

/** The desktop app the server's owner runs on this computer. */
export const FwaiDesktopInfo = Schema.Struct({
  appVersion: TrimmedNonEmptyString,
  /** Node's `process.platform`, e.g. `darwin`, `win32`, `linux`. */
  platform: TrimmedNonEmptyString,
  arch: TrimmedNonEmptyString,
});
export type FwaiDesktopInfo = typeof FwaiDesktopInfo.Type;

/** How the server on this computer is reached and where it runs, as the desktop's Settings shows. */
export const FwaiDesktopNetworkState = Schema.Struct({
  exposure: DesktopServerExposureStateSchema,
  endpoints: Schema.Array(AdvertisedEndpoint),
  localEnvironmentEnabled: Schema.Boolean,
  wsl: DesktopWslStateSchema,
});
export type FwaiDesktopNetworkState = typeof FwaiDesktopNetworkState.Type;

const Toggle = { enabled: Schema.Boolean };

// Each call names its operation by `action`; later operations join both unions.
export const FwaiDesktopCall = Schema.Union([
  Schema.Struct({ action: Schema.Literal("read") }),
  Schema.Struct({ action: Schema.Literal("network") }),
  Schema.Struct({ action: Schema.Literal("set_exposure"), mode: DesktopServerExposureModeSchema }),
  Schema.Struct({
    action: Schema.Literal("set_tailscale_serve"),
    ...Toggle,
    port: Schema.optionalKey(PortSchema),
  }),
  Schema.Struct({ action: Schema.Literal("set_local_environment"), ...Toggle }),
  Schema.Struct({ action: Schema.Literal("set_wsl_backend"), ...Toggle }),
  /** `null` follows WSL's default distro. */
  Schema.Struct({ action: Schema.Literal("set_wsl_distro"), distro: Schema.NullOr(Schema.String) }),
  Schema.Struct({ action: Schema.Literal("set_wsl_only"), ...Toggle }),
]);
export type FwaiDesktopCall = typeof FwaiDesktopCall.Type;

export const FwaiDesktopCallResult = Schema.Union([
  Schema.Struct({ action: Schema.Literal("read"), desktop: FwaiDesktopInfo }),
  /** Every network call answers with the state after it. */
  Schema.Struct({
    action: Schema.Literal("network"),
    network: FwaiDesktopNetworkState,
    /** The desktop app restarts, and the server with it, once this answer is sent. */
    relaunching: Schema.Boolean,
  }),
]);
export type FwaiDesktopCallResult = typeof FwaiDesktopCallResult.Type;

export const FwaiDesktopRequestId = TrimmedNonEmptyString.pipe(
  Schema.brand("FwaiDesktopRequestId"),
);
export type FwaiDesktopRequestId = typeof FwaiDesktopRequestId.Type;

/** Who asked for a call: logged by the desktop, so a call is traceable to its thread. */
export const FwaiDesktopCallOrigin = Schema.Union([
  /** An agent's run in a thread: started by the owner's message in an app, or by automation. */
  Schema.Struct({
    caller: Schema.Literal("thread"),
    threadId: ThreadId,
    startedBy: Schema.Literals(["message", "automation"]),
  }),
  /** An MCP client outside a thread, by its label. */
  Schema.Struct({
    caller: Schema.Literal("client"),
    clientLabel: Schema.optionalKey(Schema.String),
  }),
]);
export type FwaiDesktopCallOrigin = typeof FwaiDesktopCallOrigin.Type;

/** One request down the `serve` stream. */
export const FwaiDesktopRequest = Schema.Struct({
  requestId: FwaiDesktopRequestId,
  call: FwaiDesktopCall,
  origin: Schema.optionalKey(FwaiDesktopCallOrigin),
});
export type FwaiDesktopRequest = typeof FwaiDesktopRequest.Type;

/** The desktop's answer to one request. */
export const FwaiDesktopResponse = Schema.Struct({
  requestId: FwaiDesktopRequestId,
  outcome: Schema.Union([
    Schema.Struct({ type: Schema.Literal("ok"), result: FwaiDesktopCallResult }),
    Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  ]),
});
export type FwaiDesktopResponse = typeof FwaiDesktopResponse.Type;

export const FwaiDesktopRpcErrorCode = Schema.Literals([
  /** Only a desktop app on this server's computer may serve it. */
  "not_local",
  /** The calling session is not the desktop serving now. */
  "not_serving",
]);
export class FwaiDesktopRpcError extends Schema.TaggedError<FwaiDesktopRpcError>()(
  "FwaiDesktopRpcError",
  { code: FwaiDesktopRpcErrorCode, message: Schema.String },
) {}

export const FwaiDesktopCallErrorCode = Schema.Literals([
  /** No desktop app serves this server now; nothing is queued. */
  "desktop_not_connected",
  /** The desktop app ran the call and it failed. */
  "desktop_failed",
  /** The desktop app did not answer in time, or went away before it did. */
  "no_answer",
]);
/** A desktop call that did not complete; what MCP tools return to the agent. */
export class FwaiDesktopCallError extends Schema.TaggedError<FwaiDesktopCallError>()(
  "FwaiDesktopCallError",
  { code: FwaiDesktopCallErrorCode, message: Schema.String },
) {}

// The `fwai_desktop` MCP tool: one tool, one `action` per operation.

const FWAI_DESKTOP_TOOL_ACTIONS = [
  "read",
  "network",
  "set_exposure",
  "set_tailscale_serve",
  "set_local_environment",
  "set_wsl_backend",
  "set_wsl_distro",
  "set_wsl_only",
] as const;

export const FwaiDesktopToolInput = Schema.Struct({
  action: Schema.Literals(FWAI_DESKTOP_TOOL_ACTIONS),
  mode: Schema.optionalKey(DesktopServerExposureModeSchema),
  enabled: Schema.optionalKey(Schema.Boolean),
  port: Schema.optionalKey(PortSchema),
  distro: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
    description:
      "`set_wsl_distro`: a name from `network`'s `wsl.distros`, or null for the default.",
  }),
});
export type FwaiDesktopToolInput = typeof FwaiDesktopToolInput.Type;

export const FwaiDesktopToolResult = Schema.Struct({
  desktop: Schema.optionalKey(FwaiDesktopInfo),
  network: Schema.optionalKey(FwaiDesktopNetworkState),
  relaunching: Schema.optionalKey(Schema.Boolean),
});
export type FwaiDesktopToolResult = typeof FwaiDesktopToolResult.Type;

const error = Schema.Union([FwaiDesktopRpcError, EnvironmentAuthorizationError]);

/** Registers the caller as this server's desktop until the stream ends; carries its requests. */
const DesktopServeRpc = Rpc.make(M.desktopServe, {
  payload: Schema.Struct({}),
  success: FwaiDesktopRequest,
  error,
  stream: true,
});
const DesktopRespondRpc = Rpc.make(M.desktopRespond, {
  payload: FwaiDesktopResponse,
  error,
});

export const FWAI_DESKTOP_RPCS = [DesktopServeRpc, DesktopRespondRpc] as const;

/**
 * Owner only and never on `ThreadAccessPolicy`'s collaborator allowlist. The service itself takes
 * only a desktop's local session (its bootstrap session or a local grant); MCP clients hold no
 * maintain scope.
 */
export const FWAI_DESKTOP_RPC_SCOPES = {
  [M.desktopServe]: AuthEnvironmentMaintainScope,
  [M.desktopRespond]: AuthEnvironmentMaintainScope,
} as const satisfies Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>;
