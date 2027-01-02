import type { LinkThreadRef } from "@t3tools/contracts";
import {
  linkActivityKey,
  linkMembershipKey,
  linkTargetKey,
  linkTaskKey,
  type LinkGroupView,
  type LinkRelayStamp,
  type LinkTaskBody,
  type RelayMessageSender,
} from "@t3tools/contracts/fwai/relayApi";
import type {
  RelayLinkDelivery,
  RelayLinkEnvelope,
  RelayLinkEnvelopeBody,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";

import type { LinkOutgoing } from "./LinkChannelPort.ts";

// fwai: link messages on the channel and the old envelopes, each way. Envelope ids are the ones
// LinkService gives the same envelope, so the old outbox replaces rather than duplicates it.

export type LinkOutgoingTask = {
  readonly type: "link.task";
  readonly body: Omit<LinkTaskBody, "relay">;
};

const refKey = (ref: LinkThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** The channel key a message goes under: the one the contracts' key functions give. */
export const outgoingKey = (message: LinkOutgoing | LinkOutgoingTask): string => {
  switch (message.type) {
    case "link.view":
    case "link.task":
    case "link.cancel":
      return linkTargetKey(message.body);
    case "link.membership":
      return linkMembershipKey({
        linkId: message.body.linkId,
        threadId: message.body.sender.threadId,
      });
    case "link.answer":
    case "link.status":
    case "link.result":
      return linkTaskKey(message.body.taskId);
    case "link.activity":
      return linkActivityKey(message.body);
  }
};

const envelope = (
  message: LinkOutgoing | LinkOutgoingTask,
  id: string,
  body: RelayLinkEnvelopeBody,
): RelayLinkEnvelope => ({
  id,
  linkId: message.body.linkId,
  sender: message.body.sender,
  target: message.body.target,
  body,
});

/**
 * The same message as old envelopes, for a peer that cannot take the channel. Empty where the
 * old path had no such envelope: an answer was the HTTP response.
 */
export const legacyEnvelopes = (
  message: LinkOutgoing | LinkOutgoingTask,
): ReadonlyArray<RelayLinkEnvelope> => {
  switch (message.type) {
    case "link.task": {
      const { task } = message.body;
      return [
        envelope(message, `task:${task.taskId}`, {
          kind: "task",
          taskId: task.taskId,
          chainId: task.chainId,
          hop: task.hop,
          parentTaskId: task.parentTaskId,
          text: task.text,
          sender: task.sender,
          requesterRuntimeMode: task.requesterRuntimeMode,
        }),
      ];
    }
    case "link.view": {
      const { body } = message;
      return body.view === null
        ? [
            envelope(message, `left:${body.linkId}:${refKey(body.target)}`, {
              kind: "member-left",
              ...(body.reason === undefined ? {} : { reason: body.reason }),
              // The version that removed the member; 0 (none known) is left out, as in `sendView`.
              ...(body.version === 0 ? {} : { version: body.version }),
            }),
          ]
        : [
            envelope(
              message,
              `joined:${body.linkId}:${refKey(body.target)}`,
              joinedBody(body.view),
            ),
          ];
    }
    case "link.membership": {
      const { body } = message;
      return body.held
        ? [
            envelope(message, `held:${body.linkId}:${refKey(body.sender)}`, {
              kind: "member-held",
              version: body.version,
            }),
          ]
        : [
            envelope(message, `left:${body.linkId}:${refKey(body.sender)}`, {
              kind: "member-left",
              ...(body.reason === undefined ? {} : { reason: body.reason }),
              // 0: the member held no versioned view; the old path then sends none, as before.
              ...(body.version === 0 ? {} : { version: body.version }),
            }),
          ];
    }
    case "link.cancel":
      return [
        envelope(message, `cancel:${message.body.taskId}`, {
          kind: "cancel",
          taskId: message.body.taskId,
          stoppedBy: message.body.stoppedBy,
        }),
      ];
    case "link.answer":
      return [];
    case "link.status":
      return [
        envelope(message, `status:${message.body.taskId}`, {
          kind: "status",
          taskId: message.body.taskId,
          state: message.body.state,
          ...(message.body.ask === true ? { ask: true as const } : {}),
        }),
      ];
    case "link.result": {
      const { body } = message;
      return [
        envelope(message, `result:${body.taskId}`, {
          kind: "result",
          taskId: body.taskId,
          outcome: body.outcome,
          text: body.text,
          ...(body.stoppedBy === undefined ? {} : { stoppedBy: body.stoppedBy }),
        }),
      ];
    }
    case "link.activity":
      return message.body.entries.map((entry) =>
        envelope(
          message,
          `activity:${message.body.linkId}:${entry.id}:${refKey(message.body.target)}`,
          { kind: "activity", entry },
        ),
      );
  }
};

const joinedBody = (view: LinkGroupView): RelayLinkEnvelopeBody => ({
  kind: "member-joined",
  linkName: view.linkName,
  status: view.status,
  members: view.members,
  version: view.version,
});

/** The fields every channel body names, and what the relay stamped on it. */
export interface Addressed {
  readonly linkId: RelayLinkEnvelope["linkId"];
  readonly sender: LinkThreadRef;
  readonly target: LinkThreadRef;
  readonly relay?: LinkRelayStamp | undefined;
}

/**
 * The sender as the relay vouches for it, when it agrees with the body: the sending computer is
 * the sender thread's, the relay stamped it, and `same_account` holds exactly when the sending
 * account is this environment's own. Null when anything disagrees: the delivery is dropped.
 */
export const vouchedSender = (
  from: RelayMessageSender | undefined,
  body: Addressed,
  ownAccount: string,
): { readonly accountId: string; readonly relay: LinkRelayStamp } | null => {
  if (from === undefined || from.environmentId === undefined || body.relay === undefined) {
    return null;
  }
  if (from.accountId.trim().length === 0) return null;
  if (from.environmentId !== body.sender.environmentId) return null;
  if ((body.relay.relation === "same_account") !== (from.accountId === ownAccount)) return null;
  return { accountId: from.accountId, relay: body.relay };
};

/** A channel delivery in the old delivery's shape, so LinkService's checks apply unchanged. */
export const deliveryOf = (input: {
  readonly id: string;
  readonly body: Addressed;
  readonly sender: { readonly accountId: string; readonly relay: LinkRelayStamp };
  readonly receivedAt: number;
  readonly envelope: RelayLinkEnvelopeBody;
}): RelayLinkDelivery => ({
  id: input.id,
  linkId: input.body.linkId,
  sender: input.body.sender,
  target: input.body.target,
  actingAccountId: input.sender.accountId,
  actingOrganization: input.sender.relay.actingOrganization,
  relation: input.sender.relay.relation,
  receivedAt: DateTime.formatIso(DateTime.makeUnsafe(input.receivedAt)),
  body: input.envelope,
});
