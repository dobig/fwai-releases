import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as OpenApi from "effect/http-api/OpenApi";

import { EnvironmentId, ThreadId } from "../baseSchemas.ts";
import { FeatureGuideSeen, RelayFeatureGuidesResponse } from "./featureGuides.ts";
import { AgentAccountId, AgentRequestId } from "./personalAgent.ts";
import {
  RelayAuthInvalidError,
  RelayBearerRequestHeaders,
  RelayClientAuth,
  RelayDpopClientAuth,
  RelayDpopRequestHeaders,
  RelayEnvironmentAuth,
  RelayInternalError,
} from "../relay.ts";
import {
  RelayVaultConflictError,
  RelayVaultEnrollRequest,
  RelayVaultEntriesQuery,
  RelayVaultEntriesResponse,
  RelayVaultNotEnrolledError,
  RelayVaultPutEntryRequest,
  RelayVaultPutEntryResponse,
  RelayVaultPutKeyRequest,
  RelayVaultQuotaError,
  RelayVaultRotateRequest,
  RelayVaultState,
} from "../relayVault.ts";
import { VaultEntryId } from "./vault.ts";
import {
  RelayAgentAvailabilityRequest,
  RelayAgentAvailabilityResponse,
  RelayAgentClaimRequest,
  RelayAgentClaimResponse,
  RelayAgentColleaguesResponse,
  RelayAgentCreateRequest,
  RelayAgentCreateResponse,
  RelayAgentDecisionRequest,
  RelayAgentEnableRequest,
  RelayAgentExecutionRequest,
  RelayAgentPriorRequestsResponse,
  RelayAgentProposalRequest,
  RelayAgentRecordResponse,
  RelayAgentRequestError,
  RelayAgentRequestResponse,
  RelayAgentRequestsResponse,
  RelayAgentRuleDecisionRequest,
  RelayAgentStateResponse,
  RelayAgentSyncResponse,
} from "./relayAgent.ts";
import {
  RELAY_CLIENT_SYNC_PATH,
  RelayClientSyncClosedError,
  RelayClientSyncConflictError,
  RelayClientSyncRequest,
  RelayClientSyncResponse,
} from "./relayClientSync.ts";
import {
  RelayLinkEnvelope,
  RelayLinkPresenceRequest,
  RelayLinkPresenceResponse,
  RelayLinkSendResponse,
} from "./relayLinks.ts";
import {
  RelayOrgShareDecisionResponse,
  RelayOrgShareNotAuthorizedError,
  RelayOrgShareRequestId,
  RelayOrgShareRequestListResponse,
  RelayOrgShareRequestNotFoundError,
  RelaySharedThreadsResponse,
  RelayThreadGrantListResponse,
  RelayThreadGrantSyncRequest,
  RelayThreadGrantSyncResponse,
  RelayThreadInviteAcceptResponse,
  RelayThreadInvitePreview,
  RelayThreadInviteRateLimitedError,
  RelayThreadInviteToken,
  RelayThreadInviteUnavailableError,
} from "./relayShares.ts";
import { RelayManagedTunnelUsage } from "./relayTunnels.ts";
import {
  RELAY_MESSAGES_SYNC_PATH,
  RelayMessagesConflictError,
  RelayMessagesSyncRequest,
  RelayMessagesSyncResponse,
} from "./relayMessages.ts";
import {
  ChatConversationId,
  ChatInvitationId,
  ChatInviteId,
  ChatInviteToken,
  ChatPreferences,
  ChatUserId,
  RelayChatBlocksResponse,
  RelayChatContactsResponse,
  RelayChatConversationResponse,
  RelayChatConversationsResponse,
  RelayChatCreateGroupRequest,
  RelayChatCreateInviteRequest,
  RelayChatEditRequest,
  RelayChatGroupLinksResponse,
  RelayChatInvitationPreview,
  RelayChatInvitationsResponse,
  RelayChatInviteContactsRequest,
  RelayChatInviteContactsResponse,
  RelayChatInviteAcceptResponse,
  RelayChatInviteCreated,
  RelayChatInvitePreview,
  RelayChatInviteUnavailableError,
  RelayChatMessageParams,
  RelayChatMessageResponse,
  RelayChatMessagesQuery,
  RelayChatMessagesResponse,
  RelayChatNotFoundError,
  RelayChatOpenDmRequest,
  RelayChatPreferencesUpdate,
  RelayChatRateLimitedError,
  RelayChatReadRequest,
  RelayChatReadResponse,
  RelayChatDeliveredRequest,
  RelayChatDeliveredResponse,
  RelayChatRefusedError,
  RelayChatMuteRequest,
  RelayChatRenameGroupRequest,
  RelayChatSendRequest,
  RelayChatSendResponse,
  RelayChatSetRoleRequest,
  RelayChatTransferRequest,
} from "./chat.ts";
import { RelayChatConversationsQuery, RelayChatHiddenRequest } from "./chatEvents.ts";
import { RelayChatSearchQuery, RelayChatSearchResponse } from "./chatSearch.ts";
import {
  ChatContactRequestId,
  RelayChatAddContactRequest,
  RelayChatAddContactResponse,
  RelayChatContactRequestAcceptResponse,
  RelayChatContactRequestsResponse,
} from "./chatContactRequests.ts";
import {
  ChatFileId,
  RelayChatAttachmentLinksRequest,
  RelayChatAttachmentLinksResponse,
  RelayChatAttachmentUploadQuery,
  RelayChatAttachmentUploadResponse,
  RelayChatBotAttachmentResponse,
} from "./chatAttachments.ts";
import {
  ChatBotChainId,
  ChatBotDeliveryId,
  ChatBotId,
  ChatBotScheduleId,
  RelayChatBotAttachmentUploadResponse,
  RelayChatBotDeliveryResponse,
  RelayChatBotDeliveryStateRequest,
  RelayChatBotFireRequest,
  RelayChatBotFireResponse,
  RelayChatBotGroupResponse,
  RelayChatBotHistoryQuery,
  RelayChatBotHistoryResponse,
  RelayChatBotNotFoundError,
  RelayChatBotPresenceRequest,
  RelayChatBotPresenceResponse,
  RelayChatBotRefusedError,
  RelayChatBotRegisterRequest,
  RelayChatBotAddRequest,
  RelayChatBotReplyRequest,
  RelayChatBotReplyResponse,
  RelayChatBotResolveRequest,
  RelayChatBotResolveResponse,
  RelayChatBotResponse,
  RelayChatBotScheduleConfirmRequest,
  RelayChatBotScheduleResponse,
  RelayChatBotScheduleUpdateRequest,
  RelayChatBotScheduleUpsertRequest,
  RelayChatBotStatusRequest,
  RelayChatBotSyncResponse,
  RelayChatBotUpdateRequest,
  RelayChatBotCapRequest,
  RelayChatBotScheduleDropQuery,
  RelayChatBotsResponse,
  RelayChatBotCloseRequest,
} from "./chatBots.ts";
import { RelayChatBotProgressRequest } from "./chatBotProgress.ts";
import {
  ChatBotPermissionRequestId,
  RelayChatBotPermissionAskRequest,
  RelayChatBotPermissionAskResponse,
  RelayChatBotPermissionDecisionRequest,
  RelayChatBotPermissionPauseRequest,
  RelayChatBotPermissionRequestsResponse,
} from "./chatBotPermissionRequests.ts";

// fwai: the relay endpoints fwai adds, as their own HttpApi so relay.ts does not import this file
// (that would be an import cycle). The relay serves both APIs on one router; paths are unchanged.
// Each endpoint carries the auth middleware of the upstream group it used to live in.

const RelayAuthAndInternalErrors = [RelayAuthInvalidError, RelayInternalError] as const;

const RelayOrgShareErrors = [
  RelayAuthInvalidError,
  RelayOrgShareNotAuthorizedError,
  RelayOrgShareRequestNotFoundError,
  RelayInternalError,
] as const;

const RelayThreadInviteErrors = [
  RelayAuthInvalidError,
  RelayThreadInviteUnavailableError,
  RelayThreadInviteRateLimitedError,
  RelayInternalError,
] as const;

export const RelayListSharedThreadsEndpoint = HttpApiEndpoint.get(
  "listSharedThreads",
  "/v1/shared-threads",
  {
    headers: RelayDpopRequestHeaders,
    success: RelaySharedThreadsResponse,
    error: RelayAuthAndInternalErrors,
  },
)
  .annotate(OpenApi.Summary, "List threads other accounts shared with the caller")
  .middleware(RelayDpopClientAuth);

/** Thread sharing (#20) and invite links (#58). */
const FwaiThreadSharesGroup = HttpApiGroup.make("fwaiThreadShares")
  .add(
    HttpApiEndpoint.get("listOrgShareRequests", "/v1/org-share-requests", {
      headers: RelayBearerRequestHeaders,
      success: RelayOrgShareRequestListResponse,
      error: RelayOrgShareErrors,
    })
      .annotate(OpenApi.Summary, "List whole-organization shares waiting for an org owner")
      .middleware(RelayClientAuth),
    HttpApiEndpoint.post("approveOrgShareRequest", "/v1/org-share-requests/:id/approve", {
      headers: RelayBearerRequestHeaders,
      params: Schema.Struct({ id: RelayOrgShareRequestId }),
      success: RelayOrgShareDecisionResponse,
      error: RelayOrgShareErrors,
    })
      .annotate(OpenApi.Summary, "Approve a whole-organization share")
      .middleware(RelayClientAuth),
    HttpApiEndpoint.post("rejectOrgShareRequest", "/v1/org-share-requests/:id/reject", {
      headers: RelayBearerRequestHeaders,
      params: Schema.Struct({ id: RelayOrgShareRequestId }),
      success: RelayOrgShareDecisionResponse,
      error: RelayOrgShareErrors,
    })
      .annotate(OpenApi.Summary, "Reject a whole-organization share")
      .middleware(RelayClientAuth),
    HttpApiEndpoint.get("previewThreadInvite", "/v1/thread-invites/:token", {
      headers: RelayBearerRequestHeaders,
      params: Schema.Struct({ token: RelayThreadInviteToken }),
      success: RelayThreadInvitePreview,
      error: RelayThreadInviteErrors,
    })
      .annotate(OpenApi.Summary, "Describe the thread an invite link shares")
      .middleware(RelayClientAuth),
    HttpApiEndpoint.post("acceptThreadInvite", "/v1/thread-invites/:token/accept", {
      headers: RelayBearerRequestHeaders,
      params: Schema.Struct({ token: RelayThreadInviteToken }),
      success: RelayThreadInviteAcceptResponse,
      error: RelayThreadInviteErrors,
    })
      .annotate(OpenApi.Summary, "Join the thread an invite link shares")
      .middleware(RelayClientAuth),
    RelayListSharedThreadsEndpoint,
    HttpApiEndpoint.put("syncThreadGrants", "/v1/environment/thread-grants/:threadId", {
      params: Schema.Struct({ threadId: ThreadId }),
      payload: RelayThreadGrantSyncRequest,
      success: RelayThreadGrantSyncResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Replace a thread's share grants")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get("listThreadGrants", "/v1/environment/thread-grants", {
      success: RelayThreadGrantListResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "List the status of every share grant of this environment")
      .middleware(RelayEnvironmentAuth),
  )
  .annotate(OpenApi.Description, "Thread shares, organization share approvals and invite links.");

const RelayAgentClientErrors = [
  RelayAuthInvalidError,
  RelayAgentRequestError,
  RelayInternalError,
] as const;
const RelayAgentRequestParams = Schema.Struct({ id: AgentRequestId });
const RelayAgentAccountParams = Schema.Struct({ accountId: AgentAccountId });

/** Personal agent (#22): clients with DPoP tokens, environments with their credential. */
const FwaiPersonalAgentGroup = HttpApiGroup.make("fwaiPersonalAgent")
  .add(
    HttpApiEndpoint.get("getAgent", "/v1/agent", {
      headers: RelayDpopRequestHeaders,
      success: RelayAgentStateResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Read the caller's agent environment and blocked people")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("disableAgent", "/v1/agent", {
      headers: RelayDpopRequestHeaders,
      success: RelayAgentStateResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Turn the caller's agent off")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("blockAgentSender", "/v1/agent/blocks/:accountId", {
      headers: RelayDpopRequestHeaders,
      params: RelayAgentAccountParams,
      success: RelayAgentStateResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Stop taking agent requests from a person")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("unblockAgentSender", "/v1/agent/blocks/:accountId", {
      headers: RelayDpopRequestHeaders,
      params: RelayAgentAccountParams,
      success: RelayAgentStateResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Take agent requests from a person again")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("agentAvailability", "/v1/agent/availability", {
      headers: RelayDpopRequestHeaders,
      payload: RelayAgentAvailabilityRequest,
      success: RelayAgentAvailabilityResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Which colleagues can be asked")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("listAgentRequests", "/v1/agent-requests", {
      headers: RelayDpopRequestHeaders,
      success: RelayAgentRequestsResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "List requests to and from the caller")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("decideAgentRequest", "/v1/agent-requests/:id/decision", {
      headers: RelayDpopRequestHeaders,
      params: RelayAgentRequestParams,
      payload: RelayAgentDecisionRequest,
      success: RelayAgentRequestResponse,
      error: RelayAgentClientErrors,
    })
      .annotate(OpenApi.Summary, "Accept, forward or reject a request to the caller's agent")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("cancelAgentRequest", "/v1/agent-requests/:id/cancel", {
      headers: RelayDpopRequestHeaders,
      params: RelayAgentRequestParams,
      success: RelayAgentRequestResponse,
      error: RelayAgentClientErrors,
    })
      .annotate(OpenApi.Summary, "Withdraw a pending request the caller sent")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("setAgentEnvironment", "/v1/environment/agent", {
      payload: RelayAgentEnableRequest,
      success: RelayAgentRecordResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Make this environment the account's agent environment, or stop")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post("claimAgentEnvironment", "/v1/environment/agent/claim", {
      payload: RelayAgentClaimRequest,
      success: RelayAgentClaimResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(
        OpenApi.Summary,
        "Make this environment the agent environment, unless one is set or the owner turned it off",
      )
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post("createAgentRequest", "/v1/environment/agent-requests", {
      payload: RelayAgentCreateRequest,
      success: RelayAgentCreateResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Ask a colleague's agent from one of this environment's threads")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get("listAgentColleagues", "/v1/environment/agent-colleagues", {
      success: RelayAgentColleaguesResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "List colleagues whose agents the owner can ask")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get("syncAgentRequests", "/v1/environment/agent-requests", {
      success: RelayAgentSyncResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Read this environment's agent inbox and sent requests")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get("listPriorAgentRequests", "/v1/environment/agent-requests/:id/prior", {
      params: Schema.Struct({ id: AgentRequestId }),
      success: RelayAgentPriorRequestsResponse,
      error: [RelayAuthInvalidError, RelayAgentRequestError, RelayInternalError],
    })
      .annotate(OpenApi.Summary, "Read the same sender's earlier requests to the owner")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post("proposeAgentRequest", "/v1/environment/agent-requests/:id/proposal", {
      params: Schema.Struct({ id: AgentRequestId }),
      payload: RelayAgentProposalRequest,
      success: RelayAgentRequestResponse,
      error: [RelayAuthInvalidError, RelayAgentRequestError, RelayInternalError],
    })
      .annotate(OpenApi.Summary, "Fill a request's approval card with the agent's proposal")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post(
      "decideAgentRequestByRules",
      "/v1/environment/agent-requests/:id/rule-decision",
      {
        params: Schema.Struct({ id: AgentRequestId }),
        payload: RelayAgentRuleDecisionRequest,
        success: RelayAgentRequestResponse,
        error: [RelayAuthInvalidError, RelayAgentRequestError, RelayInternalError],
      },
    )
      .annotate(OpenApi.Summary, "Accept what the owner's grants approve without asking")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post("reportAgentExecution", "/v1/environment/agent-requests/:id/execution", {
      params: Schema.Struct({ id: AgentRequestId }),
      payload: RelayAgentExecutionRequest,
      success: RelayAgentRequestResponse,
      error: [RelayAuthInvalidError, RelayAgentRequestError, RelayInternalError],
    })
      .annotate(OpenApi.Summary, "Report how an accepted action ran")
      .middleware(RelayEnvironmentAuth),
  )
  .annotate(OpenApi.Description, "Personal agent requests between colleagues.");

/** Vault sync: ciphertext and sealed keys only; see relayVault.ts. */
const FwaiVaultGroup = HttpApiGroup.make("fwaiVault")
  .add(
    HttpApiEndpoint.get("getVaultState", "/v1/environment/vault", {
      success: RelayVaultState,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Read the account's vault sync state for this environment")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post("enrollVault", "/v1/environment/vault/enrollment", {
      payload: RelayVaultEnrollRequest,
      success: RelayVaultState,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Join this environment to the account's vault sync")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.put("putVaultKey", "/v1/environment/vault/environments/:environmentId/key", {
      params: Schema.Struct({ environmentId: EnvironmentId }),
      payload: RelayVaultPutKeyRequest,
      error: [...RelayAuthAndInternalErrors, RelayVaultConflictError, RelayVaultNotEnrolledError],
    })
      .annotate(OpenApi.Summary, "Seal the vault key to an enrolled environment")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get("listVaultEntries", "/v1/environment/vault/entries", {
      query: RelayVaultEntriesQuery,
      success: RelayVaultEntriesResponse,
      error: [...RelayAuthAndInternalErrors, RelayVaultNotEnrolledError],
    })
      .annotate(OpenApi.Summary, "Read vault entries changed since a cursor")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.put("putVaultEntry", "/v1/environment/vault/entries/:entryId", {
      params: Schema.Struct({ entryId: VaultEntryId }),
      payload: RelayVaultPutEntryRequest,
      success: RelayVaultPutEntryResponse,
      error: [
        ...RelayAuthAndInternalErrors,
        RelayVaultConflictError,
        RelayVaultQuotaError,
        RelayVaultNotEnrolledError,
      ],
    })
      .annotate(OpenApi.Summary, "Write or delete one vault entry")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post("rotateVault", "/v1/environment/vault/rotation", {
      payload: RelayVaultRotateRequest,
      success: RelayVaultState,
      error: [
        ...RelayAuthAndInternalErrors,
        RelayVaultConflictError,
        RelayVaultQuotaError,
        RelayVaultNotEnrolledError,
      ],
    })
      .annotate(OpenApi.Summary, "Replace the vault key, optionally dropping environments")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.delete("leaveVault", "/v1/environment/vault/enrollment", {
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Remove this environment from vault sync")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.delete("deleteVault", "/v1/environment/vault", {
      error: [...RelayAuthAndInternalErrors, RelayVaultNotEnrolledError],
    })
      .annotate(OpenApi.Summary, "Turn vault sync off for the account and delete its rows")
      .middleware(RelayEnvironmentAuth),
  )
  .annotate(
    OpenApi.Description,
    "End-to-end encrypted vault sync between an account's environments.",
  );

/** Caps a sync request's body at `RELAY_MESSAGES_MAX_REQUEST_BYTES` while it is parsed. */
export class RelayMessagesBodyLimit extends HttpApiMiddleware.Service<RelayMessagesBodyLimit>()(
  "RelayMessagesBodyLimit",
) {}

/** The message channel between environments and the relay; see relayMessages.ts. */
export const FwaiMessagesGroup = HttpApiGroup.make("fwaiMessages")
  .add(
    HttpApiEndpoint.post("syncMessages", RELAY_MESSAGES_SYNC_PATH, {
      payload: RelayMessagesSyncRequest,
      success: RelayMessagesSyncResponse,
      error: [...RelayAuthAndInternalErrors, RelayMessagesConflictError],
    })
      .annotate(OpenApi.Summary, "Send, acknowledge and receive channel messages")
      .middleware(RelayMessagesBodyLimit)
      .middleware(RelayEnvironmentAuth),
  )
  .annotate(OpenApi.Description, "The one message channel between an environment and the relay.");

/** Clients on the message channel: the same messages, under the account's DPoP sign-in. */
const FwaiClientSyncGroup = HttpApiGroup.make("fwaiClientSync")
  .add(
    HttpApiEndpoint.post("syncClientMessages", RELAY_CLIENT_SYNC_PATH, {
      headers: RelayDpopRequestHeaders,
      payload: RelayClientSyncRequest,
      success: RelayClientSyncResponse,
      error: [
        ...RelayAuthAndInternalErrors,
        RelayClientSyncConflictError,
        RelayClientSyncClosedError,
      ],
    })
      .annotate(OpenApi.Summary, "Send operations and read topics on the message channel")
      .middleware(RelayMessagesBodyLimit)
      .middleware(RelayDpopClientAuth),
  )
  .annotate(OpenApi.Description, "Clients on the message channel, under their account sign-in.");

/** Linked threads across environments (#21). */
const FwaiLinksGroup = HttpApiGroup.make("fwaiLinks")
  .add(
    HttpApiEndpoint.post("sendLinkEnvelope", "/v1/environment/link-envelopes", {
      payload: RelayLinkEnvelope,
      success: RelayLinkSendResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Forward a linked-thread envelope to another environment")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post("linkPresence", "/v1/environment/link-presence", {
      payload: RelayLinkPresenceRequest,
      success: RelayLinkPresenceResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Whether linked threads in other environments are reachable")
      .middleware(RelayEnvironmentAuth),
  )
  .annotate(OpenApi.Description, "Envelopes between linked threads in different environments.");

/** fwai Connect managed tunnels; their cap comes from the gateway. */
const FwaiTunnelsGroup = HttpApiGroup.make("fwaiTunnels")
  .add(
    HttpApiEndpoint.get("getManagedTunnelUsage", "/v1/client/managed-tunnels/usage", {
      headers: RelayBearerRequestHeaders,
      success: RelayManagedTunnelUsage,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Count the account's managed tunnels against its cap")
      .middleware(RelayClientAuth),
  )
  .annotate(OpenApi.Description, "The account's fwai Connect managed tunnels.");

const RelayChatErrors = [
  RelayAuthInvalidError,
  RelayChatNotFoundError,
  RelayChatRefusedError,
  RelayChatRateLimitedError,
  RelayInternalError,
] as const;
const RelayChatInviteErrors = [
  RelayAuthInvalidError,
  RelayChatInviteUnavailableError,
  RelayChatRefusedError,
  RelayChatRateLimitedError,
  RelayInternalError,
] as const;
const RelayChatConversationParams = Schema.Struct({ id: ChatConversationId });
const RelayChatUserParams = Schema.Struct({ userId: ChatUserId });
const RelayChatInviteParams = Schema.Struct({ token: ChatInviteToken });
const RelayChatMemberParams = Schema.Struct({ id: ChatConversationId, userId: ChatUserId });
const RelayChatLinkParams = Schema.Struct({ id: ChatConversationId, inviteId: ChatInviteId });
const RelayChatInvitationParams = Schema.Struct({ invitationId: ChatInvitationId });
const RelayChatContactRequestParams = Schema.Struct({ requestId: ChatContactRequestId });
const RelayChatInvitationErrors = [
  RelayAuthInvalidError,
  RelayChatNotFoundError,
  RelayChatInviteUnavailableError,
  RelayChatRefusedError,
  RelayChatRateLimitedError,
  RelayInternalError,
] as const;

/**
 * Refuses an upload declaring more than the largest file of any type before anything reads it;
 * the handler reads the body itself, capped by its type.
 */
export class RelayChatAttachmentBodyLimit extends HttpApiMiddleware.Service<RelayChatAttachmentBodyLimit>()(
  "RelayChatAttachmentBodyLimit",
  { error: RelayChatRefusedError },
) {}

/** Messages and group chats: clients with DPoP tokens, like the personal agent. */
const FwaiChatGroup = HttpApiGroup.make("fwaiChat")
  .add(
    HttpApiEndpoint.get("getChatPreferences", "/v1/chat/preferences", {
      headers: RelayDpopRequestHeaders,
      success: ChatPreferences,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Read the account's messages switch")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("setChatPreferences", "/v1/chat/preferences", {
      headers: RelayDpopRequestHeaders,
      payload: RelayChatPreferencesUpdate,
      success: ChatPreferences,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Turn messages on or off for every device of the account")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("listChatConversations", "/v1/chat/conversations", {
      headers: RelayDpopRequestHeaders,
      query: RelayChatConversationsQuery,
      success: RelayChatConversationsResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(
        OpenApi.Summary,
        "List the caller's conversations with seq and unread counts (hidden=1: the hidden ones)",
      )
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("getChatConversation", "/v1/chat/conversations/:id", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "One conversation's summary, as the list shows it")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("setChatHidden", "/v1/chat/conversations/:id/hidden", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      payload: RelayChatHiddenRequest,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Hide a conversation from the caller's list, or bring it back")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("clearChatConversation", "/v1/chat/conversations/:id/clear", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(
        OpenApi.Summary,
        "Delete a conversation on the caller's side: its messages so far, and hide it",
      )
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("openChatDm", "/v1/chat/conversations/dm", {
      headers: RelayDpopRequestHeaders,
      payload: RelayChatOpenDmRequest,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Open, or create, the direct conversation with a contact")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("listChatMessages", "/v1/chat/conversations/:id/messages", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      query: RelayChatMessagesQuery,
      success: RelayChatMessagesResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Read a page of the messages the caller may see")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("searchChatMessages", "/v1/chat/search", {
      headers: RelayDpopRequestHeaders,
      query: RelayChatSearchQuery,
      success: RelayChatSearchResponse,
      error: RelayChatErrors,
    })
      .annotate(
        OpenApi.Summary,
        "Search the messages the caller may read, in one or every conversation",
      )
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("sendChatMessage", "/v1/chat/conversations/:id/messages", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      payload: RelayChatSendRequest,
      success: RelayChatSendResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Send a message; retries with one client id are idempotent")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.patch("editChatMessage", "/v1/chat/conversations/:id/messages/:seq", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatMessageParams,
      payload: RelayChatEditRequest,
      success: RelayChatMessageResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Edit one's own message within the edit window")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("deleteChatMessage", "/v1/chat/conversations/:id/messages/:seq", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatMessageParams,
      success: RelayChatMessageResponse,
      error: RelayChatErrors,
    })
      .annotate(
        OpenApi.Summary,
        "Take back one's own message within the recall window, or delete one as a group owner or admin",
      )
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("uploadChatAttachment", "/v1/chat/conversations/:id/attachments", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      query: RelayChatAttachmentUploadQuery,
      payload: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
      success: RelayChatAttachmentUploadResponse,
      error: RelayChatErrors,
    })
      .annotate(
        OpenApi.Summary,
        "Upload an image or file for a message the caller is about to send",
      )
      .middleware(RelayChatAttachmentBodyLimit)
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("linkChatAttachments", "/v1/chat/conversations/:id/attachments/links", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      payload: RelayChatAttachmentLinksRequest,
      success: RelayChatAttachmentLinksResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Short-lived download links for attachments the caller may read")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("markChatRead", "/v1/chat/conversations/:id/read", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      payload: RelayChatReadRequest,
      success: RelayChatReadResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Record how far the caller has read")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("markChatDelivered", "/v1/chat/delivered", {
      headers: RelayDpopRequestHeaders,
      payload: RelayChatDeliveredRequest,
      success: RelayChatDeliveredResponse,
      error: RelayChatErrors,
    })
      .annotate(
        OpenApi.Summary,
        "Record that one of the caller's devices holds these messages, so the relay may drop them",
      )
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("listChatContacts", "/v1/chat/contacts", {
      headers: RelayDpopRequestHeaders,
      success: RelayChatContactsResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "List the caller's contacts outside their organization")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("removeChatContact", "/v1/chat/contacts/:userId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatUserParams,
      success: RelayChatContactsResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Remove an external contact")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("createChatInvite", "/v1/chat/invites", {
      headers: RelayDpopRequestHeaders,
      payload: RelayChatCreateInviteRequest,
      success: RelayChatInviteCreated,
      error: RelayChatInviteErrors,
    })
      .annotate(OpenApi.Summary, "Make an add-contact link")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("previewChatInvite", "/v1/chat/invites/:token", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatInviteParams,
      success: RelayChatInvitePreview,
      error: RelayChatInviteErrors,
    })
      .annotate(OpenApi.Summary, "Describe an add-contact link")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("acceptChatInvite", "/v1/chat/invites/:token/accept", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatInviteParams,
      success: RelayChatInviteAcceptResponse,
      error: RelayChatInviteErrors,
    })
      .annotate(OpenApi.Summary, "Become contacts through an add-contact link")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("listChatBlocks", "/v1/chat/blocks", {
      headers: RelayDpopRequestHeaders,
      success: RelayChatBlocksResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "List the people the caller blocked")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("blockChatUser", "/v1/chat/blocks/:userId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatUserParams,
      success: RelayChatBlocksResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Stop hearing from a person")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("unblockChatUser", "/v1/chat/blocks/:userId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatUserParams,
      success: RelayChatBlocksResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Hear from a person again")
      .middleware(RelayDpopClientAuth),
    // Groups.
    HttpApiEndpoint.post("createChatGroup", "/v1/chat/conversations/group", {
      headers: RelayDpopRequestHeaders,
      payload: RelayChatCreateGroupRequest,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Start a group the caller owns")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("setChatMuted", "/v1/chat/conversations/:id/muted", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      payload: RelayChatMuteRequest,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(
        OpenApi.Summary,
        "Turn the caller's push notifications for a conversation off or on",
      )
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("renameChatGroup", "/v1/chat/conversations/:id/title", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      payload: RelayChatRenameGroupRequest,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Rename a group (owner or admin)")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("setChatMemberRole", "/v1/chat/conversations/:id/members/:userId/role", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatMemberParams,
      payload: RelayChatSetRoleRequest,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Make a member an admin, or an admin a member (owner)")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("removeChatMember", "/v1/chat/conversations/:id/members/:userId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatMemberParams,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Remove someone from a group (owner, or admin for members)")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("leaveChatGroup", "/v1/chat/conversations/:id/leave", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Leave a group; its history stays readable up to leaving")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("transferChatGroup", "/v1/chat/conversations/:id/transfer", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      payload: RelayChatTransferRequest,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Hand a group to another member; the owner becomes an admin")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("dissolveChatGroup", "/v1/chat/conversations/:id", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      success: RelayChatConversationResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Dissolve a group (owner); everyone keeps its history")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("listChatGroupLinks", "/v1/chat/conversations/:id/links", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      success: RelayChatGroupLinksResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "List a group's live links (owner or admin)")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("revokeChatGroupLink", "/v1/chat/conversations/:id/links/:inviteId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatLinkParams,
      success: RelayChatGroupLinksResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Revoke a group link (owner or admin)")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("joinChatGroup", "/v1/chat/invites/:token/join", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatInviteParams,
      success: RelayChatConversationResponse,
      error: RelayChatInviteErrors,
    })
      .annotate(OpenApi.Summary, "Join a group through its link")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("inviteChatContacts", "/v1/chat/conversations/:id/invitations", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      payload: RelayChatInviteContactsRequest,
      success: RelayChatInviteContactsResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Invite contacts or colleagues into a group; they confirm")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("listChatGroupInvitations", "/v1/chat/conversations/:id/invitations", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      success: RelayChatInvitationsResponse,
      error: RelayChatErrors,
    })
      .annotate(
        OpenApi.Summary,
        "List a group's waiting invitations: the caller's own, or all for owners and admins",
      )
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("listChatInvitations", "/v1/chat/invitations", {
      headers: RelayDpopRequestHeaders,
      success: RelayChatInvitationsResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "List the group invitations waiting for the caller")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("previewChatInvitation", "/v1/chat/invitations/:invitationId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatInvitationParams,
      success: RelayChatInvitationPreview,
      error: RelayChatInvitationErrors,
    })
      .annotate(OpenApi.Summary, "Preview the group an invitation is for")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("acceptChatInvitation", "/v1/chat/invitations/:invitationId/accept", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatInvitationParams,
      success: RelayChatConversationResponse,
      error: RelayChatInvitationErrors,
    })
      .annotate(OpenApi.Summary, "Join the group an invitation is for")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("declineChatInvitation", "/v1/chat/invitations/:invitationId/decline", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatInvitationParams,
      success: RelayChatInvitationsResponse,
      error: RelayChatInvitationErrors,
    })
      .annotate(OpenApi.Summary, "Ignore an invitation; the inviter is not told")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("revokeChatInvitation", "/v1/chat/invitations/:invitationId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatInvitationParams,
      success: RelayChatInvitationsResponse,
      error: RelayChatInvitationErrors,
    })
      .annotate(OpenApi.Summary, "Withdraw an invitation (its inviter, or the group's admins)")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.get("listChatContactRequests", "/v1/chat/contact-requests", {
      headers: RelayDpopRequestHeaders,
      success: RelayChatContactRequestsResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "List contact requests waiting for the caller and sent by them")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("addChatContact", "/v1/chat/contact-requests", {
      headers: RelayDpopRequestHeaders,
      payload: RelayChatAddContactRequest,
      success: RelayChatAddContactResponse,
      error: RelayChatErrors,
    })
      .annotate(OpenApi.Summary, "Ask someone found by exact username or email to be a contact")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post(
      "acceptChatContactRequest",
      "/v1/chat/contact-requests/:requestId/accept",
      {
        headers: RelayDpopRequestHeaders,
        params: RelayChatContactRequestParams,
        success: RelayChatContactRequestAcceptResponse,
        error: RelayChatInvitationErrors,
      },
    )
      .annotate(OpenApi.Summary, "Accept a contact request; both become contacts")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post(
      "ignoreChatContactRequest",
      "/v1/chat/contact-requests/:requestId/ignore",
      {
        headers: RelayDpopRequestHeaders,
        params: RelayChatContactRequestParams,
        success: RelayChatContactRequestsResponse,
        error: RelayChatInvitationErrors,
      },
    )
      .annotate(OpenApi.Summary, "Ignore a contact request; its sender is not told")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post("blockChatContactRequest", "/v1/chat/contact-requests/:requestId/block", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatContactRequestParams,
      success: RelayChatContactRequestsResponse,
      error: RelayChatInvitationErrors,
    })
      .annotate(OpenApi.Summary, "Ignore a contact request and block its sender")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("withdrawChatContactRequest", "/v1/chat/contact-requests/:requestId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatContactRequestParams,
      success: RelayChatContactRequestsResponse,
      error: RelayChatInvitationErrors,
    })
      .annotate(OpenApi.Summary, "Withdraw the caller's own contact request")
      .middleware(RelayDpopClientAuth),
  )
  .annotate(
    OpenApi.Description,
    "Direct messages, groups, contacts, blocks, links and group invitations.",
  );

const RelayChatBotErrors = [
  RelayAuthInvalidError,
  RelayChatBotNotFoundError,
  RelayChatBotRefusedError,
  RelayInternalError,
] as const;
const RelayChatBotParams = Schema.Struct({ botId: ChatBotId });

/** `RelayChatAttachmentBodyLimit` for a group AI's uploads, refused as a bot error. */
export class RelayChatBotAttachmentBodyLimit extends HttpApiMiddleware.Service<RelayChatBotAttachmentBodyLimit>()(
  "RelayChatBotAttachmentBodyLimit",
  { error: RelayChatBotRefusedError },
) {}
const RelayChatBotDeliveryParams = Schema.Struct({ deliveryId: ChatBotDeliveryId });
const RelayChatBotScheduleParams = Schema.Struct({
  botId: ChatBotId,
  scheduleId: ChatBotScheduleId,
});
const RelayChatGroupBotParams = Schema.Struct({ id: ChatConversationId, botId: ChatBotId });
const RelayChatGroupScheduleParams = Schema.Struct({
  id: ChatConversationId,
  botId: ChatBotId,
  scheduleId: ChatBotScheduleId,
});

/** AI members of groups: the bot's environment, and the group's members. */
const FwaiChatBotsGroup = HttpApiGroup.make("fwaiChatBots")
  .add(
    HttpApiEndpoint.post("registerChatBot", "/v1/environment/chat-bots", {
      payload: RelayChatBotRegisterRequest,
      success: RelayChatBotResponse,
      error: RelayChatBotErrors,
    })
      .annotate(OpenApi.Summary, "Bind one of this environment's threads to a group as its AI")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get("syncChatBots", "/v1/environment/chat-bots", {
      success: RelayChatBotSyncResponse,
      error: RelayChatBotErrors,
    })
      .annotate(OpenApi.Summary, "Read this environment's bots, queued deliveries and schedules")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.put("reportChatBotStatus", "/v1/environment/chat-bots/:botId/status", {
      params: RelayChatBotParams,
      payload: RelayChatBotStatusRequest,
      success: RelayChatBotResponse,
      error: RelayChatBotErrors,
    })
      .annotate(OpenApi.Summary, "Report a bot's thread gone, or the bot unbound by its owner")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.put("reportChatBotPresence", "/v1/environment/chat-bot-presence", {
      payload: RelayChatBotPresenceRequest,
      success: RelayChatBotPresenceResponse,
      error: RelayChatBotErrors,
    })
      .annotate(OpenApi.Summary, "Report this environment going offline until its next sync")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post(
      "replyChatBotDelivery",
      "/v1/environment/chat-bot-deliveries/:deliveryId/reply",
      {
        params: RelayChatBotDeliveryParams,
        payload: RelayChatBotReplyRequest,
        success: RelayChatBotReplyResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Post a delivery's final reply to its group")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post(
      "progressChatBotDelivery",
      "/v1/environment/chat-bot-deliveries/:deliveryId/progress",
      {
        params: RelayChatBotDeliveryParams,
        payload: RelayChatBotProgressRequest,
        success: RelayChatBotReplyResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Post a turn's progress while its delivery goes on")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post(
      "closeChatBotDelivery",
      "/v1/environment/chat-bot-deliveries/:deliveryId/close",
      {
        params: RelayChatBotDeliveryParams,
        payload: RelayChatBotCloseRequest,
        success: RelayChatBotDeliveryResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "End a delivery whose last progress was its answer")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.put(
      "reportChatBotDelivery",
      "/v1/environment/chat-bot-deliveries/:deliveryId/state",
      {
        params: RelayChatBotDeliveryParams,
        payload: RelayChatBotDeliveryStateRequest,
        success: RelayChatBotDeliveryResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Report a delivery running, waiting for its owner, or failed")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get(
      "readChatBotHistory",
      "/v1/environment/chat-bot-deliveries/:deliveryId/history",
      {
        params: RelayChatBotDeliveryParams,
        query: RelayChatBotHistoryQuery,
        success: RelayChatBotHistoryResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Page back through the group messages a delivery may read")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post(
      "resolveChatBotMessages",
      "/v1/environment/chat-bot-deliveries/:deliveryId/resolve",
      {
        params: RelayChatBotDeliveryParams,
        payload: RelayChatBotResolveRequest,
        success: RelayChatBotResolveResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Mark the bot's own earlier replies in the group handled")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get(
      "readChatBotGroup",
      "/v1/environment/chat-bot-deliveries/:deliveryId/group",
      {
        params: RelayChatBotDeliveryParams,
        success: RelayChatBotGroupResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "The group as a member reads it, for a bot that may")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post(
      "addChatBotByBot",
      "/v1/environment/chat-bot-deliveries/:deliveryId/bots",
      {
        params: RelayChatBotDeliveryParams,
        payload: RelayChatBotAddRequest,
        success: RelayChatBotResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(
        OpenApi.Summary,
        "A bot that may adds another thread of its environment to its group",
      )
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get(
      "linkChatBotAttachment",
      "/v1/environment/chat-bot-deliveries/:deliveryId/attachments/:attachmentId",
      {
        params: Schema.Struct({ deliveryId: ChatBotDeliveryId, attachmentId: ChatFileId }),
        success: RelayChatBotAttachmentResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "A download link for an attachment a delivery may read")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post(
      "uploadChatBotAttachment",
      "/v1/environment/chat-bot-deliveries/:deliveryId/attachments",
      {
        params: RelayChatBotDeliveryParams,
        query: RelayChatAttachmentUploadQuery,
        payload: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
        success: RelayChatBotAttachmentUploadResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Upload an image or file for a delivery's reply")
      .middleware(RelayChatBotAttachmentBodyLimit)
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.put(
      "putChatBotSchedule",
      "/v1/environment/chat-bots/:botId/schedules/:scheduleId",
      {
        params: RelayChatBotScheduleParams,
        payload: RelayChatBotScheduleUpsertRequest,
        success: RelayChatBotScheduleResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Mirror a group scheduled task the bot's environment keeps")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.delete(
      "dropChatBotSchedule",
      "/v1/environment/chat-bots/:botId/schedules/:scheduleId",
      {
        params: RelayChatBotScheduleParams,
        query: RelayChatBotScheduleDropQuery,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Remove a group scheduled task's mirror")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.post(
      "fireChatBotSchedule",
      "/v1/environment/chat-bots/:botId/schedules/:scheduleId/fire",
      {
        params: RelayChatBotScheduleParams,
        payload: RelayChatBotFireRequest,
        success: RelayChatBotFireResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Run a due group scheduled task: check it again, get its delivery")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get("listChatBots", "/v1/chat/conversations/:id/bots", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      success: RelayChatBotsResponse,
      error: RelayChatBotErrors,
    })
      .annotate(OpenApi.Summary, "List a group's AI members, unfinished deliveries and schedules")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("updateChatBot", "/v1/chat/conversations/:id/bots/:botId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatGroupBotParams,
      payload: RelayChatBotUpdateRequest,
      success: RelayChatBotsResponse,
      error: RelayChatBotErrors,
    })
      .annotate(OpenApi.Summary, "Pause, resume, rename or set the policy of one's own bot")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("setChatBotCap", "/v1/chat/conversations/:id/bot-cap", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatConversationParams,
      payload: RelayChatBotCapRequest,
      success: RelayChatBotsResponse,
      error: RelayChatBotErrors,
    })
      .annotate(OpenApi.Summary, "Set or lift the group's cap on what its bots may do there")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete("removeChatBot", "/v1/chat/conversations/:id/bots/:botId", {
      headers: RelayDpopRequestHeaders,
      params: RelayChatGroupBotParams,
      success: RelayChatBotsResponse,
      error: RelayChatBotErrors,
    })
      .annotate(OpenApi.Summary, "Remove a bot (its owner, or the group's owner or admins)")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post(
      "cancelChatBotDelivery",
      "/v1/chat/conversations/:id/bot-deliveries/:deliveryId/cancel",
      {
        headers: RelayDpopRequestHeaders,
        params: Schema.Struct({ id: ChatConversationId, deliveryId: ChatBotDeliveryId }),
        success: RelayChatBotsResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Cancel one bot delivery")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post(
      "retryChatBotDelivery",
      "/v1/chat/conversations/:id/bot-deliveries/:deliveryId/retry",
      {
        headers: RelayDpopRequestHeaders,
        params: Schema.Struct({ id: ChatConversationId, deliveryId: ChatBotDeliveryId }),
        success: RelayChatBotsResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(
        OpenApi.Summary,
        "Run a failed bot delivery again as a new one (whoever started it, or the bot's owner)",
      )
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post(
      "stopChatBotChain",
      "/v1/chat/conversations/:id/bot-chains/:chainId/stop",
      {
        headers: RelayDpopRequestHeaders,
        params: Schema.Struct({ id: ChatConversationId, chainId: ChatBotChainId }),
        success: RelayChatBotsResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Stop a chain of bots and cancel what it has not finished")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put(
      "setChatBotScheduleEnabled",
      "/v1/chat/conversations/:id/bots/:botId/schedules/:scheduleId",
      {
        headers: RelayDpopRequestHeaders,
        params: RelayChatGroupScheduleParams,
        payload: RelayChatBotScheduleUpdateRequest,
        success: RelayChatBotsResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Turn a group scheduled task off or on")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put(
      "confirmChatBotSchedule",
      "/v1/chat/conversations/:id/bots/:botId/schedules/:scheduleId/confirmation",
      {
        headers: RelayDpopRequestHeaders,
        params: RelayChatGroupScheduleParams,
        payload: RelayChatBotScheduleConfirmRequest,
        success: RelayChatBotsResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Confirm a group scheduled task, as a group owner or admin")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.delete(
      "deleteChatBotSchedule",
      "/v1/chat/conversations/:id/bots/:botId/schedules/:scheduleId",
      {
        headers: RelayDpopRequestHeaders,
        params: RelayChatGroupScheduleParams,
        success: RelayChatBotsResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Delete a group scheduled task")
      .middleware(RelayDpopClientAuth),
  )
  .annotate(OpenApi.Description, "AI members of groups, their deliveries and scheduled tasks.");

const RelayChatBotPermissionRequestParams = Schema.Struct({
  id: ChatConversationId,
  requestId: ChatBotPermissionRequestId,
});

/** A group bot asking its owner for permissions (the permissions design §7). */
const FwaiChatBotPermissionsGroup = HttpApiGroup.make("fwaiChatBotPermissions")
  .add(
    HttpApiEndpoint.post(
      "askChatBotPermissions",
      "/v1/environment/chat-bot-deliveries/:deliveryId/permission-request",
      {
        params: RelayChatBotDeliveryParams,
        payload: RelayChatBotPermissionAskRequest,
        success: RelayChatBotPermissionAskResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Ask the bot's owner for permissions its request lacks")
      .middleware(RelayEnvironmentAuth),
    HttpApiEndpoint.get("listChatBotPermissionRequests", "/v1/chat/bot-permission-requests", {
      headers: RelayDpopRequestHeaders,
      success: RelayChatBotPermissionRequestsResponse,
      error: RelayChatBotErrors,
    })
      .annotate(OpenApi.Summary, "The caller's bots' permission requests, across groups")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post(
      "decideChatBotPermissionRequest",
      "/v1/chat/conversations/:id/bot-permission-requests/:requestId/decision",
      {
        headers: RelayDpopRequestHeaders,
        params: RelayChatBotPermissionRequestParams,
        payload: RelayChatBotPermissionDecisionRequest,
        success: RelayChatBotPermissionRequestsResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Approve or deny a bot's permission request, as its owner")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.post(
      "cancelChatBotPermissionRequest",
      "/v1/chat/conversations/:id/bot-permission-requests/:requestId/cancel",
      {
        headers: RelayDpopRequestHeaders,
        params: RelayChatBotPermissionRequestParams,
        success: RelayChatBotsResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(
        OpenApi.Summary,
        "Withdraw a permission request (whoever asked, the bot's owner, or an admin)",
      )
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put(
      "pauseChatBotPermissionRequests",
      "/v1/chat/conversations/:id/bots/:botId/permission-requests",
      {
        headers: RelayDpopRequestHeaders,
        params: RelayChatGroupBotParams,
        payload: RelayChatBotPermissionPauseRequest,
        success: RelayChatBotPermissionRequestsResponse,
        error: RelayChatBotErrors,
      },
    )
      .annotate(OpenApi.Summary, "Pause or resume every permission request of one's own bot")
      .middleware(RelayDpopClientAuth),
  )
  .annotate(OpenApi.Description, "Group bots asking their owners for permissions.");

/** Feature guides: what the caller has seen, on any of its devices. */
const FwaiFeatureGuidesGroup = HttpApiGroup.make("fwaiFeatureGuides")
  .add(
    HttpApiEndpoint.get("listSeenFeatureGuides", "/v1/feature-guides", {
      headers: RelayDpopRequestHeaders,
      success: RelayFeatureGuidesResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "List the guides the caller has seen, by kind of device")
      .middleware(RelayDpopClientAuth),
    HttpApiEndpoint.put("markFeatureGuideSeen", "/v1/feature-guides/:guideId/:end", {
      headers: RelayDpopRequestHeaders,
      params: FeatureGuideSeen,
      success: RelayFeatureGuidesResponse,
      error: RelayAuthAndInternalErrors,
    })
      .annotate(OpenApi.Summary, "Remember that the caller has seen a guide on a kind of device")
      .middleware(RelayDpopClientAuth),
  )
  .annotate(OpenApi.Description, "Which feature guides an account has seen.");

export const FwaiRelayApi = HttpApi.make("FwaiRelayApi")
  .add(
    FwaiThreadSharesGroup,
    FwaiPersonalAgentGroup,
    FwaiVaultGroup,
    FwaiLinksGroup,
    FwaiTunnelsGroup,
    FwaiChatGroup,
    FwaiChatBotsGroup,
    FwaiChatBotPermissionsGroup,
    FwaiMessagesGroup,
    FwaiClientSyncGroup,
    FwaiFeatureGuidesGroup,
  )
  .annotate(OpenApi.Title, "fwai Relay API")
  .annotate(OpenApi.Version, "1.0.0")
  .annotate(
    OpenApi.Description,
    "fwai's additions to the relay control plane: sharing, personal agents, vault sync, linked threads, tunnel usage, chat and feature guides.",
  );
export type FwaiRelayApi = typeof FwaiRelayApi;

export * from "./featureGuides.ts";
export * from "./relayMessages.ts";
export * from "./relayClientSync.ts";
export * from "./relaySyncReason.ts";
export * from "./relayChatSync.ts";
export * from "./relayChatSend.ts";
export * from "./relayChatOperations.ts";
export * from "./relayClientAgentShares.ts";
export * from "./relayClientChatBots.ts";
export * from "./relayClientChatOperations.ts";
export * from "./agentMessages.ts";
export * from "./chatBotMessages.ts";
export * from "./shareMessages.ts";
export * from "./linkMessages.ts";
export * from "./relayHintMessages.ts";
