import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt } from "../baseSchemas.ts";
import {
  ChatBlock,
  ChatContact,
  ChatConversationId,
  ChatConversationSummary,
  ChatGroupLink,
  ChatInvitation,
  ChatMessage,
  ChatMessagePreview,
  ChatPreferences,
  ChatSeq,
} from "./chat.ts";
import { ChatBotDeliverySummary, RelayChatBotsResponse } from "./chatBots.ts";
import { RelayChatContactRequestsResponse } from "./chatContactRequests.ts";

// fwai: chat changes pushed whole over the share channel (version 2). A socket opened with
// `?chatEvents=2` gets these in place of `chat-changed`; each is rendered for its recipient
// exactly as that person's own read would answer, so clients apply them without re-reading.
// Older sockets keep getting `chat-changed`.

/** The query a client adds to the share channel URL to receive these events. */
export const RELAY_CHAT_EVENTS_PARAM = "chatEvents";
export const RELAY_CHAT_EVENTS_VERSION = 2;

/** New messages, in seq order with no gap (an AI chain's stop note included). */
export const RelayChatMessageEvent = Schema.Struct({
  type: Schema.Literal("chat-message"),
  v: Schema.Literal(1),
  conversationId: ChatConversationId,
  messages: Schema.Array(ChatMessage).check(Schema.isMinLength(1)),
  lastMessage: Schema.NullOr(ChatMessagePreview),
  updatedAt: IsoDateTime,
  /** The conversation's edit and recall revision. */
  revision: NonNegativeInt,
  /** The whole summary, when the conversation is new to this person or just came back from hidden. */
  conversation: Schema.optional(ChatConversationSummary),
});
export type RelayChatMessageEvent = typeof RelayChatMessageEvent.Type;

/** A message edited or taken back; only to those who may read it. */
export const RelayChatMessageChangedEvent = Schema.Struct({
  type: Schema.Literal("chat-message-changed"),
  v: Schema.Literal(1),
  conversationId: ChatConversationId,
  message: ChatMessage,
  revision: NonNegativeInt,
  /** Set when the changed message is the latest one this person can read. */
  lastMessage: Schema.optional(ChatMessagePreview),
});
export type RelayChatMessageChangedEvent = typeof RelayChatMessageChangedEvent.Type;

/** The person read up to here on another device. */
export const RelayChatReadEvent = Schema.Struct({
  type: Schema.Literal("chat-read"),
  v: Schema.Literal(1),
  conversationId: ChatConversationId,
  lastReadSeq: ChatSeq,
});
export type RelayChatReadEvent = typeof RelayChatReadEvent.Type;

/** A conversation's summary changed for this person: name, members, roles, mute, hidden, rules. */
export const RelayChatConversationEvent = Schema.Struct({
  type: Schema.Literal("chat-conversation"),
  v: Schema.Literal(1),
  conversation: ChatConversationSummary,
  /** Clients drop an event older than the summary they hold. */
  metaRevision: NonNegativeInt,
});
export type RelayChatConversationEvent = typeof RelayChatConversationEvent.Type;

/** Parts of a group's details; each present part replaces the one held. */
export const RelayChatGroupPartEvent = Schema.Struct({
  type: Schema.Literal("chat-group-part"),
  v: Schema.Literal(1),
  conversationId: ChatConversationId,
  metaRevision: NonNegativeInt,
  bots: Schema.optional(RelayChatBotsResponse),
  /** Only to owners and admins. */
  links: Schema.optional(Schema.Array(ChatGroupLink)),
  /** Every waiting one for owners and admins; a member's own otherwise. */
  invitations: Schema.optional(Schema.Array(ChatInvitation)),
});
export type RelayChatGroupPartEvent = typeof RelayChatGroupPartEvent.Type;

/** One AI delivery moved on; a finished one leaves the group's list. */
export const RelayChatBotDeliveryEvent = Schema.Struct({
  type: Schema.Literal("chat-bot-delivery"),
  v: Schema.Literal(1),
  conversationId: ChatConversationId,
  delivery: ChatBotDeliverySummary,
});
export type RelayChatBotDeliveryEvent = typeof RelayChatBotDeliveryEvent.Type;

/** The person's own lists; each present part replaces the one held. Newer `eventSeq` wins. */
export const RelayChatContactsEvent = Schema.Struct({
  type: Schema.Literal("chat-contacts"),
  v: Schema.Literal(1),
  eventSeq: NonNegativeInt,
  contacts: Schema.optional(Schema.Array(ChatContact)),
  blocks: Schema.optional(Schema.Array(ChatBlock)),
  contactRequests: Schema.optional(RelayChatContactRequestsResponse),
  /** Group invitations waiting for the person. */
  invitations: Schema.optional(Schema.Array(ChatInvitation)),
});
export type RelayChatContactsEvent = typeof RelayChatContactsEvent.Type;

export const RelayChatPreferencesEvent = Schema.Struct({
  type: Schema.Literal("chat-preferences"),
  v: Schema.Literal(1),
  eventSeq: NonNegativeInt,
  preferences: ChatPreferences,
});
export type RelayChatPreferencesEvent = typeof RelayChatPreferencesEvent.Type;

export const RelayChatEvent = Schema.Union([
  RelayChatMessageEvent,
  RelayChatMessageChangedEvent,
  RelayChatReadEvent,
  RelayChatConversationEvent,
  RelayChatGroupPartEvent,
  RelayChatBotDeliveryEvent,
  RelayChatContactsEvent,
  RelayChatPreferencesEvent,
]);
export type RelayChatEvent = typeof RelayChatEvent.Type;

/** `PUT /v1/chat/conversations/:id/hidden`. */
export const RelayChatHiddenRequest = Schema.Struct({ hidden: Schema.Boolean });
export type RelayChatHiddenRequest = typeof RelayChatHiddenRequest.Type;

/** `GET /v1/chat/conversations?hidden=1` lists only the hidden ones, `hidden=all` both. */
export const RelayChatConversationsQuery = Schema.Struct({
  hidden: Schema.optional(Schema.Literals(["0", "1", "all"])),
});
export type RelayChatConversationsQuery = typeof RelayChatConversationsQuery.Type;
