import * as Schema from "effect/Schema";

import {
  ChatConversationId,
  ChatSeq,
  RelayChatDeliveredCursor,
  RelayChatDeliveredResponse,
  RelayChatEditRequest,
  RelayChatPreferencesUpdate,
} from "./chat.ts";
import { RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS } from "./relayClientSync.ts";
import { defineRelayMessageType } from "./relayMessages.ts";

// fwai: a person's own chat operations on the clients' message channel (U4b). Each body is what
// the old endpoint takes, with the conversation and message it names; what an operation changed
// comes back through the same request's `have`, so `data` never carries content.

const online = { latest: false, maxTtlSeconds: RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS } as const;

/** Delivered cursors per operation: their answer stays inside a result's 2 KB `data`. */
export const CHAT_DELIVERED_PER_OPERATION = 20;

export const ChatEditOperation = defineRelayMessageType({
  type: "chat.edit",
  ...online,
  body: Schema.Struct({
    conversationId: ChatConversationId,
    seq: ChatSeq,
    ...RelayChatEditRequest.fields,
  }),
});

export const ChatRecallOperation = defineRelayMessageType({
  type: "chat.recall",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId, seq: ChatSeq }),
});

export const ChatHideOperation = defineRelayMessageType({
  type: "chat.hide",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId, hidden: Schema.Boolean }),
});

export const ChatClearOperation = defineRelayMessageType({
  type: "chat.clear",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId }),
});

export const ChatMuteOperation = defineRelayMessageType({
  type: "chat.mute",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId, muted: Schema.Boolean }),
});

export const ChatPreferencesOperation = defineRelayMessageType({
  type: "chat.preferences",
  ...online,
  body: RelayChatPreferencesUpdate,
});

/** Only grows, so it keeps no receipt. */
export const ChatReadOperation = defineRelayMessageType({
  type: "chat.read",
  ...online,
  body: Schema.Struct({ conversationId: ChatConversationId, seq: ChatSeq }),
});

/** Only grows, so it keeps no receipt; the answer is the old endpoint's. */
export const ChatDeliveredOperation = defineRelayMessageType({
  type: "chat.delivered",
  ...online,
  body: Schema.Struct({
    cursors: Schema.Array(RelayChatDeliveredCursor).check(
      Schema.isMaxLength(CHAT_DELIVERED_PER_OPERATION),
    ),
  }),
});
export const ChatDeliveredResult = RelayChatDeliveredResponse;

/**
 * One key per thing an operation changes, so operations on it keep their order: a message's edits
 * and recall, a conversation's hidden state (hide, show, clear), its mute, the account's preferences;
 * for contact and group management (`relayClientChatOperations.ts`), a group's membership, title
 * and ownership share one, each link, invitation, contact request and person their own.
 */
export const chatOperationKeys = {
  message: (conversationId: string, seq: number) => `chat-message:${conversationId}:${seq}`,
  hidden: (conversationId: string) => `chat-hidden:${conversationId}`,
  muted: (conversationId: string) => `chat-muted:${conversationId}`,
  read: (conversationId: string) => `chat-read:${conversationId}`,
  preferences: "chat-preferences",
  delivered: "chat-delivered",
  contactRequest: (requestId: string) => `chat-contact-request:${requestId}`,
  person: (userId: string) => `chat-person:${userId}`,
  group: (conversationId: string) => `chat-group:${conversationId}`,
  groupLink: (conversationId: string, inviteId: string) =>
    `chat-group-link:${conversationId}:${inviteId}`,
  invitation: (invitationId: string) => `chat-invitation:${invitationId}`,
} as const;

/** The old endpoints' "not found", as an operation's refusal code. */
export const CHAT_OPERATION_NOT_FOUND = "chat_not_found";
