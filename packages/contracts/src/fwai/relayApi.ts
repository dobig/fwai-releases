import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as OpenApi from "effect/http-api/OpenApi";

import { EnvironmentId, ThreadId } from "../baseSchemas.ts";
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

export const FwaiRelayApi = HttpApi.make("FwaiRelayApi")
  .add(
    FwaiThreadSharesGroup,
    FwaiPersonalAgentGroup,
    FwaiVaultGroup,
    FwaiLinksGroup,
    FwaiTunnelsGroup,
  )
  .annotate(OpenApi.Title, "fwai Relay API")
  .annotate(OpenApi.Version, "1.0.0")
  .annotate(
    OpenApi.Description,
    "fwai's additions to the relay control plane: sharing, personal agents, vault sync, linked threads and tunnel usage.",
  );
export type FwaiRelayApi = typeof FwaiRelayApi;
