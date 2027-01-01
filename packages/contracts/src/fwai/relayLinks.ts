import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { AuthAccountOrganization } from "./auth.ts";
import {
  LINK_MAX_MEMBERS,
  LinkActivityEntry,
  LinkChainId,
  LinkGroupId,
  LinkGroupStatus,
  LinkMemberRemovalReason,
  LinkName,
  LinkPurpose,
  LinkTaskSender,
  LinkThreadRef,
} from "./linkGroups.ts";
import { RuntimeMode } from "../providerPolicy.ts";

// Same claims as relay.ts's (unexported) RelaySignedJwtRegisteredClaims.
const RelaySignedJwtRegisteredClaims = {
  iss: TrimmedNonEmptyString,
  aud: TrimmedNonEmptyString,
  sub: TrimmedNonEmptyString,
  jti: TrimmedNonEmptyString,
  iat: Schema.Int,
  exp: Schema.Int,
} as const;

// fwai: linked threads across environments (#21 phase 2). An environment posts a small envelope
// with its environment credential; the relay authorizes it, sets the acting account from the
// sender's link, and forwards it through the target's tunnel with a signed delivery proof. The
// target environment decides again. Envelopes are rare and never a stream.
export const RELAY_LINK_TEXT_MAX_LENGTH = 32_000;
export const RELAY_LINK_PRESENCE_MAX_TARGETS = 16;
/** Where the relay posts an envelope on the target environment. */
export const RELAY_LINK_ENVELOPE_ROUTE = "/api/link/envelope";

/** Names what the envelope is about (a task, a membership), so a resend replaces it. */
export const RelayLinkEnvelopeId = TrimmedNonEmptyString.check(Schema.isMaxLength(1024));

/** A member as the group's home environment describes it to the others. */
export const RelayLinkMemberInfo = Schema.Struct({
  ...LinkThreadRef.fields,
  purpose: LinkPurpose,
  title: Schema.String.check(Schema.isMaxLength(512)),
  /** The owner's username where the home environment knows it. */
  owner: Schema.NullOr(Schema.String.check(Schema.isMaxLength(191))),
});
export type RelayLinkMemberInfo = typeof RelayLinkMemberInfo.Type;

const RelayLinkText = Schema.String.check(Schema.isMaxLength(RELAY_LINK_TEXT_MAX_LENGTH));

export const RelayLinkEnvelopeBody = Schema.Union([
  /** Requester to assignee. `taskId` is the requester's task record. */
  Schema.Struct({
    kind: Schema.Literal("task"),
    taskId: NodeId,
    chainId: LinkChainId,
    hop: PositiveInt,
    parentTaskId: Schema.NullOr(NodeId),
    text: RelayLinkText.check(Schema.isMinLength(1)),
    sender: LinkTaskSender,
    /** The requester's mode; the assignee never runs broader than it. */
    requesterRuntimeMode: RuntimeMode,
  }),
  /**
   * Assignee to requester, as its run changes state. Not in #21's list: approval waits need it.
   * With `ask`, requester to assignee: where is the task? The assignee reports it again, or, holding
   * no trace of it (lost to a power loss), returns it failed; it never starts it. `state` is ignored.
   */
  Schema.Struct({
    kind: Schema.Literal("status"),
    taskId: NodeId,
    state: Schema.Literals(["queued", "running", "waiting_for_owner_approval"]),
    ask: Schema.optional(Schema.Literal(true)),
  }),
  /** Assignee to requester, once, when the run that handled the task ends. */
  Schema.Struct({
    kind: Schema.Literal("result"),
    taskId: NodeId,
    outcome: Schema.Literals(["completed", "failed", "interrupted", "stopped"]),
    text: RelayLinkText,
    /** Who stopped it on the assignee's side, for "stopped by …". */
    stoppedBy: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  }),
  /** Requester to assignee: stop the task and the tasks derived from it. */
  Schema.Struct({
    kind: Schema.Literal("cancel"),
    taskId: NodeId,
    stoppedBy: Schema.String.check(Schema.isMaxLength(200)),
  }),
  /** Home to member: you are in this group, which now looks like this. */
  Schema.Struct({
    kind: Schema.Literal("member-joined"),
    linkName: LinkName,
    status: LinkGroupStatus,
    members: Schema.Array(RelayLinkMemberInfo).check(Schema.isMaxLength(LINK_MAX_MEMBERS)),
    /** Grows with every change at the home; a member ignores a view older than the one it holds. */
    version: Schema.optional(NonNegativeInt),
  }),
  /** Home to member: you left the group; or member to home: my thread left it. */
  Schema.Struct({
    kind: Schema.Literal("member-left"),
    reason: Schema.optional(LinkMemberRemovalReason),
    /**
     * As a `link.view`'s version. Home to member: the change that removed it; a member holding a
     * newer view ignores it, and a view no newer does not bring the group back. Member to home: the
     * last view the member held; a home that re-added it since ignores it.
     */
    version: Schema.optional(NonNegativeInt),
  }),
  /**
   * Member to home, as `link.membership` with `held`: my thread still holds its place, at the last
   * view it got. The home answers the old way, with `member-joined` or `member-left`. A home that
   * does not know this kind refuses it, and the member keeps what it holds.
   */
  Schema.Struct({
    kind: Schema.Literal("member-held"),
    version: NonNegativeInt,
  }),
  /** Member to member: one line on what the sender's run just did (#37). */
  Schema.Struct({
    kind: Schema.Literal("activity"),
    entry: LinkActivityEntry,
  }),
]);
export type RelayLinkEnvelopeBody = typeof RelayLinkEnvelopeBody.Type;
export type RelayLinkEnvelopeKind = RelayLinkEnvelopeBody["kind"];

export const RelayLinkEnvelope = Schema.Struct({
  id: RelayLinkEnvelopeId,
  linkId: LinkGroupId,
  sender: LinkThreadRef,
  target: LinkThreadRef,
  /** Ignored by the relay, which sets the acting account from the sender's link. */
  actingAccountId: Schema.optional(Schema.String),
  body: RelayLinkEnvelopeBody,
});
export type RelayLinkEnvelope = typeof RelayLinkEnvelope.Type;

/** What the target environment receives; every field outside the envelope is the relay's. */
export const RelayLinkDelivery = Schema.Struct({
  ...RelayLinkEnvelope.fields,
  actingAccountId: TrimmedNonEmptyString,
  actingOrganization: Schema.NullOr(AuthAccountOrganization),
  /** How the relay authorized it; the target re-checks `shared` against its own shares. */
  relation: Schema.Literals(["same_account", "shared"]),
  receivedAt: TrimmedNonEmptyString,
});
export type RelayLinkDelivery = typeof RelayLinkDelivery.Type;

export const RelayLinkReceiptCode = Schema.Literals([
  "not_authorized",
  "not_a_peer",
  "hop_limit",
  "cycle",
  "chain_stopped",
  "link_paused",
  "rate_limited",
  "unavailable",
  "invalid",
]);
export type RelayLinkReceiptCode = typeof RelayLinkReceiptCode.Type;

/** The target environment's answer, which the relay hands back to the sender. */
export const RelayLinkReceipt = Schema.Struct({
  accepted: Schema.Boolean,
  code: Schema.optional(RelayLinkReceiptCode),
  message: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  /** Whether the target's commands wait for its owner's approval, for this sender. */
  requiresApproval: Schema.optional(Schema.Boolean),
});
export type RelayLinkReceipt = typeof RelayLinkReceipt.Type;

export const RelayLinkSendResponse = Schema.Struct({
  outcome: Schema.Literals(["delivered", "not_authorized", "peer_offline", "rate_limited"]),
  /** Present when delivered. */
  receipt: Schema.optional(RelayLinkReceipt),
});
export type RelayLinkSendResponse = typeof RelayLinkSendResponse.Type;

export const RelayLinkPresenceRequest = Schema.Struct({
  sender: LinkThreadRef,
  targets: Schema.Array(LinkThreadRef).check(Schema.isMaxLength(RELAY_LINK_PRESENCE_MAX_TARGETS)),
});
export type RelayLinkPresenceRequest = typeof RelayLinkPresenceRequest.Type;

export const RelayLinkPresenceResponse = Schema.Struct({
  peers: Schema.Array(
    Schema.Struct({
      ...LinkThreadRef.fields,
      /** The relay would forward a task between the two threads. */
      authorized: Schema.Boolean,
      online: Schema.Boolean,
      relation: Schema.optional(Schema.Literals(["same_account", "shared"])),
    }),
  ),
});
export type RelayLinkPresenceResponse = typeof RelayLinkPresenceResponse.Type;

/** Signed with the relay mint key; binds the delivery to its exact body. */
export const RelayLinkDeliveryProofPayload = Schema.Struct({
  ...RelaySignedJwtRegisteredClaims,
  environmentId: EnvironmentId,
  envelopeId: RelayLinkEnvelopeId,
  bodySha256: TrimmedNonEmptyString,
});
export type RelayLinkDeliveryProofPayload = typeof RelayLinkDeliveryProofPayload.Type;
