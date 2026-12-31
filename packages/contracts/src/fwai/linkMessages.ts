import * as Schema from "effect/Schema";

import { NodeId, NonNegativeInt, PositiveInt } from "../baseSchemas.ts";
import { RuntimeMode } from "../providerPolicy.ts";
import { AuthAccountOrganization } from "./auth.ts";
import {
  LINK_ACTIVITY_PER_MEMBER,
  LINK_MAX_MEMBERS,
  LinkActivityEntry,
  LinkChainId,
  LinkGroupId,
  LinkGroupStatus,
  LinkMemberRemovalReason,
  LinkName,
  LinkTaskSender,
  LinkThreadRef,
} from "./linkGroups.ts";
import { relayMessageKey } from "./relayMessageKeys.ts";
import { defineRelayMessageType } from "./relayMessages.ts";
import {
  RELAY_LINK_TEXT_MAX_LENGTH,
  RelayLinkMemberInfo,
  RelayLinkReceipt,
  RelayLinkReceiptCode,
} from "./relayLinks.ts";

// fwai: linked threads on the message channel, replacing the envelopes of
// relayLinks.ts. Every body names its group and both threads; the relay checks them against
// `from` and adds `relay` on delivery, overwriting whatever the sender put there.

export const LINK_MESSAGES_FEATURE = "linkMessages";
/** Type prefix `relay.undelivered` notices are routed by. */
export const LINK_MESSAGE_TYPE_PREFIX = "link.";
const MINUTE_SECONDS = 60;
const DAY_SECONDS = 24 * 60 * 60;
const WEEK_SECONDS = 7 * DAY_SECONDS;
const RELAY_PUBLIC_KEY_MAX_LENGTH = 2048;

interface ThreadRefParts {
  readonly environmentId: string;
  readonly threadId: string;
}

/** `link.task`, `link.cancel` and `link.view` from one group to one target thread. */
export const linkTargetKey = (input: {
  readonly linkId: string;
  readonly target: ThreadRefParts;
}): string =>
  relayMessageKey("link", [input.linkId, input.target.environmentId, input.target.threadId]);

/** `link.membership` of a member's thread. */
export const linkMembershipKey = (input: {
  readonly linkId: string;
  readonly threadId: string;
}): string => relayMessageKey("member", [input.linkId, input.threadId]);

/** `link.answer`, `link.status` and `link.result` of one task. */
export const linkTaskKey = (taskId: string): string => relayMessageKey("task", [taskId]);

/** `link.activity` from one member thread to another. */
export const linkActivityKey = (input: {
  readonly linkId: string;
  readonly sender: ThreadRefParts;
  readonly target: ThreadRefParts;
}): string =>
  relayMessageKey("act", [
    input.linkId,
    input.sender.threadId,
    input.target.environmentId,
    input.target.threadId,
  ]);

/**
 * What the relay vouches for on delivery. The relay adds it after its check of the sender's body
 * size, so the link handler that adds it must check the size again with the stamp in.
 */
export const LinkRelayStamp = Schema.Struct({
  /** How the relay authorized it; the target re-checks `shared` against its own shares. */
  relation: Schema.Literals(["same_account", "shared"]),
  actingOrganization: Schema.NullOr(AuthAccountOrganization),
  /** The sender computer's key when it sent, so the receiver can tell a rebound sender apart. */
  senderPublicKey: Schema.String.check(Schema.isMaxLength(RELAY_PUBLIC_KEY_MAX_LENGTH)),
});
export type LinkRelayStamp = typeof LinkRelayStamp.Type;

const LinkMessageFields = {
  linkId: LinkGroupId,
  sender: LinkThreadRef,
  target: LinkThreadRef,
  /** Set by the relay; what a sender puts here is replaced. */
  relay: Schema.optionalKey(LinkRelayStamp),
} as const;

const defineLatest = <A>(type: string, body: Schema.Codec<A, unknown>) =>
  defineRelayMessageType({ type, body, latest: true, feature: LINK_MESSAGES_FEATURE });

const defineEvent = <A>(type: string, body: Schema.Codec<A, unknown>, maxTtlSeconds: number) =>
  defineRelayMessageType({
    type,
    body,
    latest: false,
    maxTtlSeconds,
    feature: LINK_MESSAGES_FEATURE,
  });

/** The group as its home computer holds it. */
export const LinkGroupView = Schema.Struct({
  linkName: LinkName,
  status: LinkGroupStatus,
  members: Schema.Array(RelayLinkMemberInfo).check(Schema.isMaxLength(LINK_MAX_MEMBERS)),
  /** Grows with every change at the home; a member ignores a view older than the one it holds. */
  version: NonNegativeInt,
});
export type LinkGroupView = typeof LinkGroupView.Type;

/** Home → member: the group now, or `null` once the member's thread is out of it. */
export const LinkViewBody = Schema.Struct({
  ...LinkMessageFields,
  view: Schema.NullOr(LinkGroupView),
  version: NonNegativeInt,
  reason: Schema.optionalKey(LinkMemberRemovalReason),
}).check(
  Schema.makeFilter(
    (body) => body.view === null || body.view.version === body.version || "one version per view",
  ),
);
export type LinkViewBody = typeof LinkViewBody.Type;
export const LinkViewMessage = defineLatest("link.view", LinkViewBody);

/** Member → home: whether the member's thread still holds its place in the group. */
export const LinkMembershipBody = Schema.Struct({
  ...LinkMessageFields,
  held: Schema.Boolean,
  /** The latest view version the member saw. */
  version: NonNegativeInt,
  reason: Schema.optionalKey(LinkMemberRemovalReason),
});
export type LinkMembershipBody = typeof LinkMembershipBody.Type;
export const LinkMembershipMessage = defineLatest("link.membership", LinkMembershipBody);

/** A task as the requester hands it over; the same fields as the `task` envelope. */
export const LinkTaskFields = Schema.Struct({
  /** The requester's task record. */
  taskId: NodeId,
  chainId: LinkChainId,
  hop: PositiveInt,
  parentTaskId: Schema.NullOr(NodeId),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(RELAY_LINK_TEXT_MAX_LENGTH)),
  sender: LinkTaskSender,
  /** The requester's mode; the assignee never runs broader than it. */
  requesterRuntimeMode: RuntimeMode,
});
export type LinkTaskFields = typeof LinkTaskFields.Type;

/** Requester → assignee. From the group's home, `view` is the group as the task was sent. */
export const LinkTaskBody = Schema.Struct({
  ...LinkMessageFields,
  task: LinkTaskFields,
  view: Schema.optionalKey(LinkGroupView),
});
export type LinkTaskBody = typeof LinkTaskBody.Type;
export const LinkTaskMessage = defineEvent("link.task", LinkTaskBody, 10 * MINUTE_SECONDS);

/** Requester → assignee: stop the task and the tasks derived from it. */
export const LinkCancelBody = Schema.Struct({
  ...LinkMessageFields,
  taskId: NodeId,
  stoppedBy: Schema.String.check(Schema.isMaxLength(200)),
});
export type LinkCancelBody = typeof LinkCancelBody.Type;
export const LinkCancelMessage = defineEvent("link.cancel", LinkCancelBody, WEEK_SECONDS);

/** Receipt codes, and `expired` for a task that waited too long to start. */
export const LinkAnswerCode = Schema.Literals([...RelayLinkReceiptCode.literals, "expired"]);
export type LinkAnswerCode = typeof LinkAnswerCode.Type;

/** Assignee → requester: whether it took the task. */
export const LinkAnswerBody = Schema.Struct({
  ...LinkMessageFields,
  ...RelayLinkReceipt.fields,
  taskId: NodeId,
  code: Schema.optionalKey(LinkAnswerCode),
});
export type LinkAnswerBody = typeof LinkAnswerBody.Type;
export const LinkAnswerMessage = defineEvent("link.answer", LinkAnswerBody, DAY_SECONDS);

/**
 * Assignee → requester, as its run changes state. With `ask`, requester → assignee: where is the
 * task? As the `status` envelope's `ask`.
 */
export const LinkStatusBody = Schema.Struct({
  ...LinkMessageFields,
  taskId: NodeId,
  state: Schema.Literals(["queued", "running", "waiting_for_owner_approval"]),
  ask: Schema.optionalKey(Schema.Literal(true)),
});
export type LinkStatusBody = typeof LinkStatusBody.Type;
export const LinkStatusMessage = defineLatest("link.status", LinkStatusBody);

/** Assignee → requester, once, when the run that handled the task ends. */
export const LinkResultBody = Schema.Struct({
  ...LinkMessageFields,
  taskId: NodeId,
  outcome: Schema.Literals(["completed", "failed", "interrupted", "stopped"]),
  text: Schema.String.check(Schema.isMaxLength(RELAY_LINK_TEXT_MAX_LENGTH)),
  /** Who stopped it on the assignee's side, for "stopped by …". */
  stoppedBy: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});
export type LinkResultBody = typeof LinkResultBody.Type;
export const LinkResultMessage = defineEvent("link.result", LinkResultBody, WEEK_SECONDS);

/** Member → member: the sender's latest lines, newest last. */
export const LinkActivityBody = Schema.Struct({
  ...LinkMessageFields,
  entries: Schema.Array(LinkActivityEntry).check(Schema.isMaxLength(LINK_ACTIVITY_PER_MEMBER)),
});
export type LinkActivityBody = typeof LinkActivityBody.Type;
export const LinkActivityMessage = defineLatest("link.activity", LinkActivityBody);

/** Every link type; each environment sends and receives all of them. */
export const LINK_MESSAGE_TYPES = [
  LinkViewMessage,
  LinkMembershipMessage,
  LinkTaskMessage,
  LinkCancelMessage,
  LinkAnswerMessage,
  LinkStatusMessage,
  LinkResultMessage,
  LinkActivityMessage,
] as const;
