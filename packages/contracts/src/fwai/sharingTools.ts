import * as Schema from "effect/Schema";

import { AuthAccessSnapshot, AuthPairingCredentialResult } from "../auth.ts";
import {
  AuthSessionId,
  GuestMessageId,
  ThreadId,
  ThreadShareId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { EnvironmentCloudLinkStateResult } from "../environmentHttp.ts";
import { ThreadGuestShare } from "../guestShare.ts";
import { ModelSelection } from "../modelSelection.ts";
import {
  AgentAccountId,
  AgentProposedAction,
  AgentRequest,
  AgentRequestId,
  AgentInboxEntry,
  AgentOutboxEntry,
  PersonalAgentPermissions,
  PersonalAgentProjectOverrides,
  PersonalAgentState,
  PERSONAL_AGENT_INSTRUCTIONS_MAX_LENGTH,
} from "./personalAgent.ts";
import {
  RelayOrgShareDecisionResponse,
  RelayOrgShareRequest,
  RelayOrgShareRequestId,
  RelayThreadInviteAcceptResponse,
  RelayThreadInvitePreview,
  RelayThreadInviteToken,
} from "./relayShares.ts";
import {
  ThreadShare,
  ThreadShareLinkExpiry,
  ThreadShareLinkMode,
  ThreadShareRole,
  ThreadShareTarget,
} from "./threadShare.ts";

/**
 * The MCP tools for sharing and access: `fwai_thread_shares`, `fwai_connect` and
 * `fwai_personal_agent`. What the account does on the relay goes through the client the run's
 * message came from; what the environment owns stays on the server.
 */

const FWAI_THREAD_SHARES_ACTIONS = [
  "list",
  "share",
  "revoke",
  "approve",
  "reject",
  "org_requests",
  "approve_org_request",
  "reject_org_request",
  "create_guest_link",
  "close_guest_link",
  "dismiss_guest_message",
  "create_invite_link",
  "preview_invite",
  "accept_invite",
] as const;

export const FwaiThreadSharesToolInput = Schema.Struct({
  action: Schema.optional(Schema.Literals(FWAI_THREAD_SHARES_ACTIONS)).annotate({
    description:
      "Default `list`. On a thread (omit `threadId` for this one): list, share, revoke, approve / reject (a proposed share), create_guest_link, close_guest_link, dismiss_guest_message, create_invite_link. As the user's account: org_requests, approve_org_request / reject_org_request (an org owner deciding a member's whole-organization share), preview_invite / accept_invite (an invite link someone sent the user).",
  }),
  threadId: Schema.optional(ThreadId),
  target: Schema.optional(ThreadShareTarget),
  role: Schema.optional(ThreadShareRole),
  requireApproval: Schema.optional(Schema.Boolean),
  shareId: Schema.optional(ThreadShareId),
  /** revoke of an invite link: also remove everyone who joined through it. */
  removeJoined: Schema.optional(Schema.Boolean),
  orgRequestId: Schema.optional(RelayOrgShareRequestId),
  mode: Schema.optional(ThreadShareLinkMode),
  expiresIn: Schema.optional(ThreadShareLinkExpiry),
  guestMessageId: Schema.optional(GuestMessageId),
  /** preview_invite, accept_invite: the token from the link's `/invite/<token>`. */
  token: Schema.optional(RelayThreadInviteToken),
});
export type FwaiThreadSharesToolInput = typeof FwaiThreadSharesToolInput.Type;

export const FwaiThreadSharesToolResult = Schema.Struct({
  shares: Schema.optional(Schema.Array(ThreadShare)),
  /** create_invite_link: the link to send; shown only now. */
  inviteLink: Schema.optional(
    Schema.Struct({ shareId: ThreadShareId, url: TrimmedNonEmptyString }),
  ),
  /** create_guest_link: the link to send, and the guest share; close_guest_link: null. */
  guestLink: Schema.optional(
    Schema.NullOr(Schema.Struct({ url: TrimmedNonEmptyString, share: ThreadGuestShare })),
  ),
  /** list: the guest link's state as the share dialog shows it (not the link); null when none is open. */
  guestShare: Schema.optional(Schema.NullOr(ThreadGuestShare)),
  /** Null when the user is not an organization owner. */
  orgRequests: Schema.optional(Schema.NullOr(Schema.Array(RelayOrgShareRequest))),
  orgDecision: Schema.optional(RelayOrgShareDecisionResponse),
  /** Null when the link does not work. */
  invite: Schema.optional(Schema.NullOr(RelayThreadInvitePreview)),
  accepted: Schema.optional(Schema.NullOr(RelayThreadInviteAcceptResponse)),
});
export type FwaiThreadSharesToolResult = typeof FwaiThreadSharesToolResult.Type;

const FWAI_CONNECT_ACTIONS = [
  "status",
  "enable",
  "disconnect",
  "set_preferences",
  "clients",
  "create_pairing_link",
  "revoke_pairing_link",
  "revoke_client",
  "approve_device",
  "revoke_device",
] as const;

export const FwaiConnectToolInput = Schema.Struct({
  action: Schema.Literals(FWAI_CONNECT_ACTIONS),
  /** set_preferences: at least one. */
  publishAgentActivity: Schema.optional(Schema.Boolean),
  holdWebhooksWhileOffline: Schema.optional(Schema.Boolean),
  label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  /** revoke_pairing_link, approve_device (a device waiting, from `clients`) */
  pairingLinkId: Schema.optional(TrimmedNonEmptyString),
  sessionId: Schema.optional(AuthSessionId),
  proofKeyThumbprint: Schema.optional(TrimmedNonEmptyString),
});
export type FwaiConnectToolInput = typeof FwaiConnectToolInput.Type;

export const FwaiConnectToolResult = Schema.Struct({
  link: Schema.optional(EnvironmentCloudLinkStateResult),
  access: Schema.optional(AuthAccessSnapshot),
  /** create_pairing_link: the one-time code a new client pairs with; shown only now. */
  pairing: Schema.optional(AuthPairingCredentialResult),
  /** revoke_*, approve_device: false when nothing matched. */
  changed: Schema.optional(Schema.Boolean),
});
export type FwaiConnectToolResult = typeof FwaiConnectToolResult.Type;

const FWAI_PERSONAL_AGENT_ACTIONS = [
  "read",
  "set_enabled",
  "configure",
  "set_permissions",
  "requests",
  "decide_request",
  "block",
  "unblock",
] as const;

/** Fields of the permissions to change; the rest stay as they are. */
export const FwaiPersonalAgentPermissionsPatch = Schema.Struct({
  allProjects: Schema.optional(PersonalAgentProjectOverrides),
  /** Replaces the per-project rows. */
  projects: Schema.optional(PersonalAgentPermissions.fields.projects),
  extraReadPaths: Schema.optional(PersonalAgentPermissions.fields.extraReadPaths),
  /** Whether a request waits for the user's consent before the agent handles it at all. */
  handle: Schema.optional(Schema.Literals(["auto", "ask"])),
  reply: Schema.optional(PersonalAgentPermissions.fields.reply),
  share: Schema.optional(PersonalAgentPermissions.fields.share),
  /** Puts the agent's COLLEAGUES.md in each request's prompt; MEMORY.md stays private. */
  readMemory: Schema.optional(Schema.Boolean),
  usePriorRequests: Schema.optional(Schema.Boolean),
});
export type FwaiPersonalAgentPermissionsPatch = typeof FwaiPersonalAgentPermissionsPatch.Type;

export const FwaiPersonalAgentToolInput = Schema.Struct({
  action: Schema.Literals(FWAI_PERSONAL_AGENT_ACTIONS),
  enabled: Schema.optional(Schema.Boolean),
  /** set_enabled, configure: the agent's model; its provider must enforce read-only triage. */
  modelSelection: Schema.optional(ModelSelection),
  instructions: Schema.optional(
    Schema.String.check(Schema.isMaxLength(PERSONAL_AGENT_INSTRUCTIONS_MAX_LENGTH)),
  ),
  permissions: Schema.optional(FwaiPersonalAgentPermissionsPatch),
  requestId: Schema.optional(AgentRequestId),
  decision: Schema.optional(Schema.Literals(["accept", "reject", "forward"])),
  /** accept: the reply sent; default the agent's draft. forward: the note to the next person. */
  text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32_000))),
  /** accept: another action than the one the agent proposed. */
  proposedAction: Schema.optional(AgentProposedAction),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  /** forward: to whom; block, unblock: whose requests. */
  accountId: Schema.optional(AgentAccountId),
});
export type FwaiPersonalAgentToolInput = typeof FwaiPersonalAgentToolInput.Type;

export const FwaiPersonalAgentToolResult = Schema.Struct({
  state: Schema.optional(PersonalAgentState),
  /** The agent's window and its tasks get the reduced entries. */
  inbox: Schema.optional(Schema.Union([Schema.Array(AgentRequest), Schema.Array(AgentInboxEntry)])),
  outbox: Schema.optional(
    Schema.Union([Schema.Array(AgentRequest), Schema.Array(AgentOutboxEntry)]),
  ),
  blocked: Schema.optional(Schema.Array(Schema.String)),
  request: Schema.optional(AgentRequest),
});
export type FwaiPersonalAgentToolResult = typeof FwaiPersonalAgentToolResult.Type;
