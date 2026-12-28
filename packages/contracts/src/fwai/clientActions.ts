import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "../auth.ts";
import { EnvironmentId, ProjectId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { ProviderAuthState } from "../providerSetup.ts";
import { FwaiChatClientRequest, FwaiChatToolResult } from "./chatTools.ts";
import {
  FwaiAccountEnvironmentLinkMode,
  FwaiAccountEnvironmentsOperation,
  FwaiAccountEnvironmentsReport,
} from "./accountEnvironments.ts";
import { FwaiClientPreferencesReport } from "./clientPreferences.ts";
import { FwaiCloudEnvironmentStage } from "./cloudEnvironment.ts";
import {
  FwaiClientConnectionsAction,
  FwaiClientConnectionsActionResult,
  FwaiDesktopAppAction,
  FwaiDesktopAppActionResult,
  FwaiDesktopBrowserAction,
  FwaiDesktopBrowserActionResult,
} from "./desktopClientActions.ts";
import { FwaiClientGroupAiOperation, FwaiGroupAiGroupView } from "./groupAiTools.ts";
import { FwaiGatewayAccountQuota, FwaiGatewayColleagues } from "./usageGatewayTools.ts";
import {
  AGENT_REPLY_MAX_LENGTH,
  AgentAccountId,
  AgentDecision,
  AgentProposedAction,
  AgentRequest,
  AgentRequestId,
} from "./personalAgent.ts";
import {
  RelayOrgShareDecisionResponse,
  RelayOrgShareRequest,
  RelayOrgShareRequestId,
  RelaySharedThread,
  RelayThreadInviteAcceptResponse,
  RelayThreadInvitePreview,
  RelayThreadInviteToken,
} from "./relayShares.ts";

/**
 * Client actions: a tool asks the client whose message started the calling run to do what only a
 * client can. Owner clients keep `fwai.clientActions.serve` open and answer with `respond`; a
 * request goes to that one client's session or fails at once. Only a chat send whose client is
 * gone may go to another client signed in to the same account.
 */
export const FWAI_CLIENT_ACTIONS_WS_METHODS = {
  clientActionsServe: "fwai.clientActions.serve",
  clientActionsRespond: "fwai.clientActions.respond",
} as const;

const M = FWAI_CLIENT_ACTIONS_WS_METHODS;

/** How long the server waits for a client's answer, unless the action says otherwise. */
export const FWAI_CLIENT_ACTION_TIMEOUT_MS = 30_000;

export const FwaiClientActionSurface = Schema.Literals(["web", "desktop", "mobile"]);
export type FwaiClientActionSurface = typeof FwaiClientActionSurface.Type;

/** What a client says about itself when it starts serving. */
export const FwaiClientActionServeInput = Schema.Struct({
  surface: FwaiClientActionSurface,
  appVersion: Schema.optional(TrimmedNonEmptyString),
  /**
   * The fwai account signed in on this client, absent while signed out. A chat send whose own
   * client is gone may go to another client of the same account instead.
   */
  accountId: Schema.optional(TrimmedNonEmptyString),
});
export type FwaiClientActionServeInput = typeof FwaiClientActionServeInput.Type;

/** The client a tool reached, as the tool reports it. */
export const FwaiClientActionClient = Schema.Struct({
  surface: FwaiClientActionSurface,
  appVersion: Schema.optional(TrimmedNonEmptyString),
});
export type FwaiClientActionClient = typeof FwaiClientActionClient.Type;

/** The cloud environment switch as the client's own controller shows it. */
export const FwaiClientCloudEnvironmentState = Schema.Struct({
  phase: Schema.Literals([
    "unknown",
    "loading",
    "off",
    "initializing",
    "connecting",
    "connected",
    "stopping",
    "error",
  ]),
  /** What the switch shows: on or off. */
  desired: Schema.Boolean,
  /** False: not enabled for this account (an administrator enables it); null: not read yet. */
  entitled: Schema.NullOr(Schema.Boolean),
  environmentId: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  stage: Schema.NullOr(FwaiCloudEnvironmentStage),
  error: Schema.NullOr(
    Schema.Struct({ code: Schema.String, detail: Schema.NullOr(Schema.String) }),
  ),
});
export type FwaiClientCloudEnvironmentState = typeof FwaiClientCloudEnvironmentState.Type;

export const FwaiClientCloudEnvironmentOperation = Schema.Literals([
  "status",
  "turn_on",
  "turn_off",
  "retry",
]);
export type FwaiClientCloudEnvironmentOperation = typeof FwaiClientCloudEnvironmentOperation.Type;

/** Sharing as the client's account does it on the relay: what its sharing screens call. */
export const FwaiClientRelaySharingOperation = Schema.Literals([
  "shared_threads",
  "org_requests",
  "approve_org_request",
  "reject_org_request",
  "preview_invite",
  "accept_invite",
]);
export type FwaiClientRelaySharingOperation = typeof FwaiClientRelaySharingOperation.Type;

/** The account's personal agent requests and blocked people, as the client reads them. */
export const FwaiClientRelayPersonalAgentOperation = Schema.Literals([
  "requests",
  /** Accepts what the agent proposed, as its approval card does; `text` / `proposedAction` edit it. */
  "accept",
  "decide",
  "cancel",
  "block",
  "unblock",
]);
export type FwaiClientRelayPersonalAgentOperation =
  typeof FwaiClientRelayPersonalAgentOperation.Type;

export const FwaiClientConnectLinkOperation = Schema.Literals(["enable", "disconnect"]);
export type FwaiClientConnectLinkOperation = typeof FwaiClientConnectLinkOperation.Type;

// Each action is named by `action`; later actions join both unions.

const PreferenceValues = Schema.Record(Schema.String, Schema.Json);

/** An environment a thread can be copied to, as the client's Copy to environment dialog lists it. */
export const FwaiClientThreadCopyTarget = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  projects: Schema.Array(
    Schema.Struct({
      projectId: ProjectId,
      title: Schema.String,
      /** The branch and uncommitted work can come too: a checkout of the same repository. */
      withCode: Schema.Boolean,
    }),
  ),
});
export type FwaiClientThreadCopyTarget = typeof FwaiClientThreadCopyTarget.Type;

export const FwaiClientAction = Schema.Union([
  Schema.Struct({ action: Schema.Literal("info") }),
  /** Applies these preferences in the client, as its own settings screens would; none to read. */
  Schema.Struct({
    action: Schema.Literal("client_preferences"),
    clientSettings: Schema.optionalKey(PreferenceValues),
    webPreferences: Schema.optionalKey(PreferenceValues),
    mobilePreferences: Schema.optionalKey(PreferenceValues),
  }),
  /** Reads or flips the client's cloud environment switch, as the person would in Settings. */
  Schema.Struct({
    action: Schema.Literal("cloud_environment"),
    operation: FwaiClientCloudEnvironmentOperation,
    /** The asking agent runs in the cloud environment: answer before stopping it. */
    stopsThisEnvironment: Schema.optionalKey(Schema.Boolean),
  }),
  /** Starts a provider sign-in on the asking environment, as the client's Settings would. */
  Schema.Struct({
    action: Schema.Literal("provider_sign_in"),
    instanceId: ProviderInstanceId,
    /** A Codex instance fwai manages: Settings signs its ChatGPT account in by its own rules. */
    managedChatGpt: Schema.optionalKey(Schema.Boolean),
    methodId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  }),
  /** Approves the environment's fwai Gateway device sign-in with the client's own account. */
  Schema.Struct({
    action: Schema.Literal("gateway_device_code"),
    userCode: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  }),
  /** Reads the account's gateway quota or colleagues with the client's own account session. */
  Schema.Struct({
    action: Schema.Literal("gateway_account"),
    operation: Schema.Literals(["quota", "colleagues"]),
    /**
     * `colleagues`: username prefix, one project's members, and paging. `quota`: `projectId` is
     * the environment's saved quota project, listed even when not usable.
     */
    query: Schema.optionalKey(TrimmedNonEmptyString),
    projectId: Schema.optionalKey(TrimmedNonEmptyString),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    cursor: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  FwaiDesktopAppAction,
  FwaiDesktopBrowserAction,
  FwaiClientConnectionsAction,
  Schema.Struct({
    action: Schema.Literal("relay_sharing"),
    operation: FwaiClientRelaySharingOperation,
    requestId: Schema.optionalKey(RelayOrgShareRequestId),
    token: Schema.optionalKey(RelayThreadInviteToken),
    /** What the client names the owner's environment after joining. */
    label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  }),
  Schema.Struct({
    action: Schema.Literal("relay_personal_agent"),
    operation: FwaiClientRelayPersonalAgentOperation,
    requestId: Schema.optionalKey(AgentRequestId),
    decision: Schema.optionalKey(AgentDecision),
    text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(AGENT_REPLY_MAX_LENGTH))),
    proposedAction: Schema.optionalKey(AgentProposedAction),
    accountId: Schema.optionalKey(AgentAccountId),
  }),
  /** Links the asking environment to fwai Connect, or disconnects it, as Settings does. */
  Schema.Struct({
    action: Schema.Literal("connect_link"),
    operation: FwaiClientConnectLinkOperation,
  }),
  /** Where a thread of the asking environment in `sourceProjectId` can be copied. */
  Schema.Struct({
    action: Schema.Literal("thread_copy_targets"),
    sourceProjectId: Schema.NullOr(ProjectId),
  }),
  /** Copies a thread of the asking environment, as the client's Copy to environment does. */
  Schema.Struct({
    action: Schema.Literal("thread_copy"),
    threadId: ThreadId,
    sourceProjectId: Schema.NullOr(ProjectId),
    targetEnvironmentId: EnvironmentId,
    projectId: ProjectId,
    withCode: Schema.Boolean,
    copyId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  /** Runs a chat tool call as the client's own chat screens would, as its signed-in account. */
  Schema.Struct({ action: Schema.Literal("chat"), chat: FwaiChatClientRequest }),
  /** Lists, links or unlinks the account's environments with the client's own account session. */
  Schema.Struct({
    action: Schema.Literal("account_environments"),
    operation: FwaiAccountEnvironmentsOperation,
    /** `link` / `unlink`: the target; the asking environment when absent. */
    environmentId: Schema.optionalKey(EnvironmentId),
    mode: Schema.optionalKey(FwaiAccountEnvironmentLinkMode),
  }),
  /** Group AI calls the relay takes only from the person's own account, as the chat screens make. */
  Schema.Struct({ action: Schema.Literal("group_ai"), operation: FwaiClientGroupAiOperation }),
]);
export type FwaiClientAction = typeof FwaiClientAction.Type;

export const FwaiClientActionResult = Schema.Union([
  Schema.Struct({ action: Schema.Literal("info"), client: FwaiClientActionClient }),
  Schema.Struct({
    action: Schema.Literal("client_preferences"),
    /** What the client has in effect now. */
    report: FwaiClientPreferencesReport,
    /** `block/key` of values this client did not take: another client's block, or invalid. */
    rejected: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("cloud_environment"),
    state: FwaiClientCloudEnvironmentState,
    /** False while the switch is still on its way (the client goes on in the background). */
    settled: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("provider_sign_in"),
    flow: ProviderAuthState,
    /** The client opened the sign-in page itself; otherwise the user opens the link. */
    opened: Schema.Boolean,
  }),
  Schema.Struct({ action: Schema.Literal("gateway_device_code"), approved: Schema.Boolean }),
  Schema.Struct({
    action: Schema.Literal("gateway_account"),
    quota: Schema.optionalKey(FwaiGatewayAccountQuota),
    colleagues: Schema.optionalKey(FwaiGatewayColleagues),
  }),
  FwaiDesktopAppActionResult,
  FwaiDesktopBrowserActionResult,
  FwaiClientConnectionsActionResult,
  Schema.Struct({
    action: Schema.Literal("relay_sharing"),
    sharedThreads: Schema.optionalKey(Schema.Array(RelaySharedThread)),
    /** Null when the account is not an organization owner. */
    orgRequests: Schema.optionalKey(Schema.NullOr(Schema.Array(RelayOrgShareRequest))),
    orgDecision: Schema.optionalKey(RelayOrgShareDecisionResponse),
    /** Null when the link does not work, whatever the reason. */
    invite: Schema.optionalKey(Schema.NullOr(RelayThreadInvitePreview)),
    accepted: Schema.optionalKey(Schema.NullOr(RelayThreadInviteAcceptResponse)),
  }),
  Schema.Struct({
    action: Schema.Literal("relay_personal_agent"),
    /** Requests to the account's agent, newest first. */
    inbox: Schema.optionalKey(Schema.Array(AgentRequest)),
    /** Requests the account sent. */
    outbox: Schema.optionalKey(Schema.Array(AgentRequest)),
    blocked: Schema.optionalKey(Schema.Array(Schema.String)),
    request: Schema.optionalKey(AgentRequest),
  }),
  Schema.Struct({ action: Schema.Literal("connect_link"), linked: Schema.Boolean }),
  Schema.Struct({
    action: Schema.Literal("thread_copy_targets"),
    targets: Schema.Array(FwaiClientThreadCopyTarget),
  }),
  Schema.Struct({
    action: Schema.Literal("thread_copy"),
    threadId: ThreadId,
    /** Code was asked for, but the thread is not in a git checkout: only the conversation came. */
    codeSkipped: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ action: Schema.Literal("chat"), result: FwaiChatToolResult }),
  Schema.Struct({
    action: Schema.Literal("account_environments"),
    /** After the change; before it when `settled` is false. */
    report: FwaiAccountEnvironmentsReport,
    changed: Schema.optionalKey(Schema.Boolean),
    /** False when the client answered first because the change cuts the relay route its answer travels on. */
    settled: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("group_ai"),
    /** Each group asked about, after the change, as the relay answers this account. */
    groups: Schema.Array(FwaiGroupAiGroupView),
  }),
]);
export type FwaiClientActionResult = typeof FwaiClientActionResult.Type;

export const FwaiClientActionRequestId = TrimmedNonEmptyString.pipe(
  Schema.brand("FwaiClientActionRequestId"),
);
export type FwaiClientActionRequestId = typeof FwaiClientActionRequestId.Type;

/** One request down the `serve` stream. */
export const FwaiClientActionRequest = Schema.Struct({
  requestId: FwaiClientActionRequestId,
  request: FwaiClientAction,
  /** The thread whose agent asked, so the client can show it there. */
  threadId: Schema.optional(TrimmedNonEmptyString),
});
export type FwaiClientActionRequest = typeof FwaiClientActionRequest.Type;

/** The client's answer to one request. */
export const FwaiClientActionResponse = Schema.Struct({
  requestId: FwaiClientActionRequestId,
  outcome: Schema.Union([
    Schema.Struct({ type: Schema.Literal("ok"), result: FwaiClientActionResult }),
    Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  ]),
});
export type FwaiClientActionResponse = typeof FwaiClientActionResponse.Type;

export const FwaiClientActionRpcErrorCode = Schema.Literals([
  /** Only the environment owner's own clients serve client actions. */
  "not_owner",
  /** The calling session was not asked this request. */
  "not_serving",
]);
export class FwaiClientActionRpcError extends Schema.TaggedError<FwaiClientActionRpcError>()(
  "FwaiClientActionRpcError",
  { code: FwaiClientActionRpcErrorCode, message: Schema.String },
) {}

export const FwaiClientActionErrorCode = Schema.Literals([
  /** The calling run was not started by a person's message from a client. */
  "no_origin_client",
  /** The run was not the owner's own: a collaborator's, a group chat's, or another account's. */
  "not_owner_run",
  /** The client that started the run is not connected now; no other client is asked. */
  "client_not_connected",
  /** The action needs another kind of client, e.g. the desktop app. */
  "wrong_client",
  /** The client ran the action and it failed. */
  "client_failed",
  /** The client did not answer in time, or went away before it did. */
  "no_answer",
]);
/** A client action that did not complete; what MCP tools return to the agent. */
export class FwaiClientActionError extends Schema.TaggedError<FwaiClientActionError>()(
  "FwaiClientActionError",
  { code: FwaiClientActionErrorCode, message: Schema.String },
) {}

// The `fwai_current_client` MCP tool.

export const FwaiCurrentClientToolResult = Schema.Struct({ client: FwaiClientActionClient });
export type FwaiCurrentClientToolResult = typeof FwaiCurrentClientToolResult.Type;

const error = Schema.Union([FwaiClientActionRpcError, EnvironmentAuthorizationError]);

/** Makes the calling session serve client actions until the stream ends; carries its requests. */
const ClientActionsServeRpc = Rpc.make(M.clientActionsServe, {
  payload: FwaiClientActionServeInput,
  success: FwaiClientActionRequest,
  error,
  stream: true,
});
const ClientActionsRespondRpc = Rpc.make(M.clientActionsRespond, {
  payload: FwaiClientActionResponse,
  error,
});

export const FWAI_CLIENT_ACTIONS_RPCS = [ClientActionsServeRpc, ClientActionsRespondRpc] as const;

/**
 * Every owner client serves, whatever else it may do. Collaborators are refused: the methods are
 * not on `ThreadAccessPolicy`'s allowlist, and the service refuses them too.
 */
export const FWAI_CLIENT_ACTIONS_RPC_SCOPES = {
  [M.clientActionsServe]: AuthOrchestrationReadScope,
  [M.clientActionsRespond]: AuthOrchestrationReadScope,
} as const;
