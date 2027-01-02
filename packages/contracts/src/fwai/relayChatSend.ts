import * as Schema from "effect/Schema";

import {
  ChatBotMentionOutcome,
  ChatConversationId,
  ChatSeq,
  RelayChatSendRequest,
} from "./chat.ts";
import { CHAT_BOT_MENTIONS_MAX } from "./chatBots.ts";
import { defineRelayMessageType } from "./relayMessages.ts";

// fwai: sending a chat message on the clients' message channel. The client's `clientMessageId`
// makes a resend safe on either path, so the relay keeps no receipt for it; a message written
// offline waits on the device for up to a day.

/** How long a message written offline may wait for an answer before it shows as not sent. */
export const CHAT_SEND_TTL_SECONDS = 24 * 60 * 60;

/** Keyed by conversation id: messages to one conversation go out in the order written. */
export const ChatSendOperation = defineRelayMessageType({
  type: "chat.send",
  latest: false,
  maxTtlSeconds: CHAT_SEND_TTL_SECONDS,
  body: Schema.Struct({ conversationId: ChatConversationId, ...RelayChatSendRequest.fields }),
});
export type ChatSendBody = typeof ChatSendOperation.body.Type;

/**
 * An accepted send's `data`: its seq and, for a message stored by this send, what each AI it
 * names was told. The message itself is read back with the conversation's `chat.messages`.
 */
export const ChatSendAccepted = Schema.Struct({
  seq: ChatSeq,
  botMentions: Schema.optionalKey(
    Schema.Array(ChatBotMentionOutcome).check(Schema.isMaxLength(CHAT_BOT_MENTIONS_MAX)),
  ),
});
export type ChatSendAccepted = typeof ChatSendAccepted.Type;
