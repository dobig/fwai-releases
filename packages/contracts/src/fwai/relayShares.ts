import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  ThreadId,
  ThreadShareId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { AuthAccountOrganization } from "./auth.ts";
import {
  THREAD_SHARE_LIMIT,
  ThreadShare,
  ThreadShareRevokedLink,
  ThreadShareRole,
  ThreadShareStatus,
  ThreadShareTargetKind,
} from "./threadShare.ts";

// fwai: relay schemas for thread sharing (#20) and invite links (#58). relay.ts re-exports this
// file; the endpoints are in ./relayApi.ts.

export const RelayAccountOrganization = AuthAccountOrganization;
export type RelayAccountOrganization = AuthAccountOrganization;

/**
 * Someone accepted an invite link (#58). The environment records it as an `account` share with
 * this id, `viaShareId: linkShareId`, and the link's role, if the link still allows it.
 */
export const RelayThreadShareClaim = Schema.Struct({
  threadId: ThreadId,
  shareId: ThreadShareId,
  linkShareId: ThreadShareId,
  accountId: TrimmedNonEmptyString,
  /** Empty when the relay does not know it yet. */
  username: Schema.String,
  claimedAt: TrimmedNonEmptyString,
});
export type RelayThreadShareClaim = typeof RelayThreadShareClaim.Type;

/** fwai fields of `RelayCloudMintCredentialProofPayload`. */
export const FwaiRelayCloudMintCredentialProofFields = {
  // Absent from relays older than thread sharing; null when the caller is in no organization.
  organization: Schema.optional(Schema.NullOr(RelayAccountOrganization)),
  // Set only for an account other than the linked one: the live shares (#20) the relay matched.
  shareIds: Schema.optional(Schema.Array(ThreadShareId)),
  // Invite links (#58) the caller accepted that the environment has not recorded yet.
  shareClaims: Schema.optional(Schema.Array(RelayThreadShareClaim)),
} as const;

/**
 * The highest share version a computer pushes, so the relay's version above a refused one is still
 * a safe integer. A computer never goes past it, whatever the relay says it holds.
 */
export const RELAY_SHARE_VERSION_MAX = 2 ** 52;

// fwai: thread sharing (#20). The owner's environment pushes its grants; the relay decides their
// status from the owner's organization, lists them to the people they match and admits them at
// connect. The environment still decides every access itself.
export const RelayThreadGrantSyncRequest = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(512)),
  /** Every share the thread has now; an empty list removes the thread's grants. */
  shares: Schema.Array(ThreadShare).check(Schema.isMaxLength(THREAD_SHARE_LIMIT)),
  /** Single links the owner revoked; computers older than it leave this out. */
  revokedLinks: Schema.optional(
    Schema.Array(ThreadShareRevokedLink).check(Schema.isMaxLength(THREAD_SHARE_LIMIT)),
  ),
  /**
   * Orders the computer's pushes of the thread on both paths: the relay applies one only
   * above the version it holds. Computers older than it leave this out.
   */
  version: Schema.optional(
    NonNegativeInt.check(Schema.isLessThanOrEqualTo(RELAY_SHARE_VERSION_MAX)),
  ),
});
export type RelayThreadGrantSyncRequest = typeof RelayThreadGrantSyncRequest.Type;

export const RelayThreadGrantStatus = Schema.Struct({
  id: ThreadShareId,
  status: ThreadShareStatus,
});
export type RelayThreadGrantStatus = typeof RelayThreadGrantStatus.Type;

export const RelayThreadGrantSyncResponse = Schema.Struct({
  shares: Schema.Array(RelayThreadGrantStatus),
  /** Absent from relays older than invite links. */
  claims: Schema.optional(Schema.Array(RelayThreadShareClaim)),
  /**
   * For a push with a version: the version the relay holds now. Above the one sent when the relay
   * kept what it had; the computer then sends the thread again above it.
   */
  version: Schema.optional(NonNegativeInt),
});
export type RelayThreadGrantSyncResponse = typeof RelayThreadGrantSyncResponse.Type;

export const RelayThreadGrantListResponse = Schema.Struct({
  grants: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      id: ThreadShareId,
      status: ThreadShareStatus,
    }),
  ),
  claims: Schema.optional(Schema.Array(RelayThreadShareClaim)),
});
export type RelayThreadGrantListResponse = typeof RelayThreadGrantListResponse.Type;

export const RelayOrgShareRequestId = TrimmedNonEmptyString;

export const RelayOrgShareRequest = Schema.Struct({
  /** The relay's id for the request; not the environment's share id. */
  id: RelayOrgShareRequestId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  shareId: ThreadShareId,
  title: Schema.String,
  ownerSub: TrimmedNonEmptyString,
  role: ThreadShareRole,
  requestedAt: TrimmedNonEmptyString,
});
export type RelayOrgShareRequest = typeof RelayOrgShareRequest.Type;

export const RelayOrgShareRequestListResponse = Schema.Struct({
  requests: Schema.Array(RelayOrgShareRequest),
});
export type RelayOrgShareRequestListResponse = typeof RelayOrgShareRequestListResponse.Type;

export const RelayOrgShareDecisionResponse = Schema.Struct({
  id: RelayOrgShareRequestId,
  status: ThreadShareStatus,
});
export type RelayOrgShareDecisionResponse = typeof RelayOrgShareDecisionResponse.Type;

export class RelayOrgShareNotAuthorizedError extends Schema.TaggedError<RelayOrgShareNotAuthorizedError>()(
  "RelayOrgShareNotAuthorizedError",
  {
    code: Schema.Literal("org_share_not_authorized"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return "Only organization owners can decide whole-organization shares";
  }
}

export class RelayOrgShareRequestNotFoundError extends Schema.TaggedError<RelayOrgShareRequestNotFoundError>()(
  "RelayOrgShareRequestNotFoundError",
  {
    code: Schema.Literal("org_share_request_not_found"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "The share request does not exist or was already withdrawn";
  }
}

export const RelaySharedThread = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  ownerSub: TrimmedNonEmptyString,
  role: ThreadShareRole,
  targetKind: ThreadShareTargetKind,
  /** The owner's environment reported in recently; it may still be unreachable. */
  online: Schema.Boolean,
  /** Collaborators only: the owner approves their commands and file changes. Absent: assume so. */
  requireApproval: Schema.optional(Schema.Boolean),
});
export type RelaySharedThread = typeof RelaySharedThread.Type;

export const RelaySharedThreadsResponse = Schema.Struct({
  threads: Schema.Array(RelaySharedThread),
});
export type RelaySharedThreadsResponse = typeof RelaySharedThreadsResponse.Type;

// fwai: invite links (#58). The token travels only in the path; the relay looks it up by hash.
export const RelayThreadInviteToken = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const RelayThreadInvitePreview = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  /** Empty when the relay does not know it yet. */
  ownerUsername: Schema.String,
  role: ThreadShareRole,
  requireApproval: Schema.Boolean,
  mode: Schema.Literals(["single", "multi"]),
  /** The caller already joined through this link. */
  joined: Schema.Boolean,
  /** The caller owns the thread. */
  own: Schema.Boolean,
});
export type RelayThreadInvitePreview = typeof RelayThreadInvitePreview.Type;

export const RelayThreadInviteAcceptResponse = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  role: ThreadShareRole,
  own: Schema.Boolean,
});
export type RelayThreadInviteAcceptResponse = typeof RelayThreadInviteAcceptResponse.Type;

/** Unknown, expired, revoked, used by someone else or full: the caller cannot tell which. */
export class RelayThreadInviteUnavailableError extends Schema.TaggedError<RelayThreadInviteUnavailableError>()(
  "RelayThreadInviteUnavailableError",
  {
    code: Schema.Literal("invite_unavailable"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "This link no longer works. Ask for a new one.";
  }
}

export class RelayThreadInviteRateLimitedError extends Schema.TaggedError<RelayThreadInviteRateLimitedError>()(
  "RelayThreadInviteRateLimitedError",
  {
    code: Schema.Literal("rate_limited"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 429 },
) {
  override get message(): string {
    return "Too many attempts. Try again in a minute.";
  }
}

/**
 * Share push channel (#20): `GET` with `Upgrade: websocket`, authenticated once at the upgrade with
 * the same DPoP access token (`environment:connect`) as `GET /v1/shared-threads`. Browsers cannot
 * set headers on a WebSocket, so the token and a proof for `GET https://<relay>/v1/shared-threads/events`
 * (no query) travel as query parameters. The socket carries only control hints, never content.
 */
export const RelaySharedThreadEventsPath = "/v1/shared-threads/events";
export const RelaySharedThreadEventsTokenParam = "access_token";
export const RelaySharedThreadEventsProofParam = "dpop";
/** Sent as text; the relay answers `pong` without waking the channel. */
export const RelaySharedThreadEventsPing = "ping";
export const RelaySharedThreadEventsPong = "pong";
/**
 * `shares-changed`: re-read `GET /v1/shared-threads`. `org-share-requests-changed`, sent only to
 * organization owners: re-read `GET /v1/org-share-requests`. Unknown messages are ignored.
 */
export const RelaySharedThreadEvent = Schema.Struct({
  type: Schema.Literals(["shares-changed", "org-share-requests-changed"]),
});
export type RelaySharedThreadEvent = typeof RelaySharedThreadEvent.Type;
