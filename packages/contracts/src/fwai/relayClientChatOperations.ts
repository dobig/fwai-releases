import * as Schema from "effect/Schema";

import {
  ChatConversationId,
  ChatGroupTitle,
  ChatInvitationId,
  ChatInvitationOutcome,
  ChatInviteId,
  ChatUserId,
  CHAT_INVITATIONS_PER_REQUEST_MAX,
  RelayChatSetRoleRequest,
} from "./chat.ts";
import { ChatContactRequestId } from "./chatContactRequests.ts";
import { RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS } from "./relayClientSync.ts";
import { defineRelayMessageType } from "./relayMessages.ts";

// fwai: chat's contact and group management on the clients' message channel. Each type runs the
// chat service method its old endpoint runs, once per id, with a receipt; what it changed comes
// back through the request's own `have`. A refusal's code is the old endpoint's error code
// (`chat_not_found`, `invite_unavailable` or a `RelayChatRefusedCode`).

const online = { latest: false, maxTtlSeconds: RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS } as const;

const ContactRequestBody = Schema.Struct({ requestId: ChatContactRequestId });

export const ChatContactRequestAccept = defineRelayMessageType({
  type: "chat.contact-request.accept",
  ...online,
  body: ContactRequestBody,
});
export const ChatContactRequestIgnore = defineRelayMessageType({
  type: "chat.contact-request.ignore",
  ...online,
  body: ContactRequestBody,
});
export const ChatContactRequestBlock = defineRelayMessageType({
  type: "chat.contact-request.block",
  ...online,
  body: ContactRequestBody,
});
export const ChatContactRequestWithdraw = defineRelayMessageType({
  type: "chat.contact-request.withdraw",
  ...online,
  body: ContactRequestBody,
});

export const ChatContactRemove = defineRelayMessageType({
  type: "chat.contact.remove",
  ...online,
  body: Schema.Struct({ userId: ChatUserId }),
});

/** Block, or with `blocked: false` unblock. */
export const ChatBlockSet = defineRelayMessageType({
  type: "chat.block",
  ...online,
  body: Schema.Struct({ userId: ChatUserId, blocked: Schema.Boolean }),
});

export const ChatGroupRename = defineRelayMessageType({
  type: "chat.group.rename",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId, title: ChatGroupTitle }),
});
export const ChatGroupSetRole = defineRelayMessageType({
  type: "chat.group.role",
  ...online,
  body: Schema.Struct({
    conversationId: ChatConversationId,
    userId: ChatUserId,
    role: RelayChatSetRoleRequest.fields.role,
  }),
});
export const ChatGroupRemoveMember = defineRelayMessageType({
  type: "chat.group.remove-member",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId, userId: ChatUserId }),
});
export const ChatGroupLeave = defineRelayMessageType({
  type: "chat.group.leave",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId }),
});
export const ChatGroupTransfer = defineRelayMessageType({
  type: "chat.group.transfer",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId, userId: ChatUserId }),
});
export const ChatGroupDissolve = defineRelayMessageType({
  type: "chat.group.dissolve",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId }),
});
export const ChatGroupRevokeLink = defineRelayMessageType({
  type: "chat.group.revoke-link",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId, inviteId: ChatInviteId }),
});
export const ChatGroupInvite = defineRelayMessageType({
  type: "chat.group.invite",
  ...online,
  body: Schema.Struct({
    conversationId: ChatConversationId,
    userIds: Schema.Array(ChatUserId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(CHAT_INVITATIONS_PER_REQUEST_MAX),
    ),
  }),
});

export const ChatInvitationAccept = defineRelayMessageType({
  type: "chat.invitation.accept",
  ...online,
  body: Schema.Struct({ invitationId: ChatInvitationId }),
});
export const ChatInvitationDecline = defineRelayMessageType({
  type: "chat.invitation.decline",
  ...online,
  body: Schema.Struct({ invitationId: ChatInvitationId }),
});
/** `conversationId`: the group the invitation is for, read back with it. */
export const ChatInvitationRevoke = defineRelayMessageType({
  type: "chat.invitation.revoke",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId, invitationId: ChatInvitationId }),
});

/** An accepted contact request's `data`: who became a contact. */
export const ChatContactRequestAccepted = Schema.Struct({ userId: ChatUserId });
/** An accepted invitation's `data`: the group joined. */
export const ChatInvitationAccepted = Schema.Struct({ conversationId: ChatConversationId });
/** An invite's `data`: each person's outcome in the order of `userIds`; null for one skipped. */
export const ChatGroupInvited = Schema.Struct({
  outcomes: Schema.Array(Schema.NullOr(ChatInvitationOutcome.fields.outcome)),
});
