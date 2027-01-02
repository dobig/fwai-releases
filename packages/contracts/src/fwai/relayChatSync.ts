import * as Schema from "effect/Schema";

import { NonNegativeInt } from "../baseSchemas.ts";
import {
  ChatBlock,
  ChatContact,
  ChatConversationSummary,
  ChatGroupLink,
  ChatInvitation,
  ChatMessage,
  ChatPreferences,
} from "./chat.ts";
import { RelayChatBotPermissionRequestsResponse } from "./chatBotPermissionRequests.ts";
import { RelayChatBotsResponse } from "./chatBots.ts";
import { RelayChatContactRequestsResponse } from "./chatContactRequests.ts";
import { RelayClientIncrementalPos, defineRelayClientTopic } from "./relayClientSync.ts";

// fwai: chat's reads on the clients' message channel. Each body is made of the parts the
// `chatEvents=2` push carries (chatEvents.ts), so a client applies a push and a read with one
// function. A version a push is compared on (`eventSeq`, `metaRevision`) is taken before the
// content is read and stays out of the whole-topic digest.

/** The key of a topic that is the account's own (one value per account). */
export const CHAT_SYNC_ACCOUNT_KEY = "";

export const ChatSyncPreferencesBody = Schema.Struct({
  eventSeq: NonNegativeInt,
  preferences: ChatPreferences,
});
export type ChatSyncPreferencesBody = typeof ChatSyncPreferencesBody.Type;

/** The `chat-contacts` parts other than invitations, every one present. */
export const ChatSyncContactsBody = Schema.Struct({
  eventSeq: NonNegativeInt,
  contacts: Schema.Array(ChatContact),
  blocks: Schema.Array(ChatBlock),
  contactRequests: RelayChatContactRequestsResponse,
});
export type ChatSyncContactsBody = typeof ChatSyncContactsBody.Type;

/** The `chat-contacts` invitations part: group invitations waiting for the person. */
export const ChatSyncInvitationsBody = Schema.Struct({
  eventSeq: NonNegativeInt,
  invitations: Schema.Array(ChatInvitation),
});
export type ChatSyncInvitationsBody = typeof ChatSyncInvitationsBody.Type;

/** Shown and hidden ones; each summary carries its `metaRevision`, as `chat-conversation` does. */
export const ChatSyncConversationsBody = Schema.Struct({
  conversations: Schema.Array(ChatConversationSummary),
});
export type ChatSyncConversationsBody = typeof ChatSyncConversationsBody.Type;

const ChatSyncPage = {
  messages: Schema.Array(ChatMessage),
  /** More past this page in the direction read. */
  hasMore: Schema.Boolean,
};

/**
 * One conversation's messages past the position the client holds (`after`: every message up to
 * this seq; `changedAfter`: every edit and recall up to this revision). Without a position, its
 * newest page; older history is read the old way. `forward` applies before `changes`, which
 * `chat-message` and `chat-message-changed` pushes join one at a time.
 */
export const ChatSyncMessagesBody = Schema.Struct({
  conversation: ChatConversationSummary,
  newest: Schema.optionalKey(Schema.Struct(ChatSyncPage)),
  forward: Schema.optionalKey(Schema.Struct({ after: NonNegativeInt, ...ChatSyncPage })),
  changes: Schema.optionalKey(
    Schema.Struct({ after: NonNegativeInt, reached: NonNegativeInt, ...ChatSyncPage }),
  ),
});
export type ChatSyncMessagesBody = typeof ChatSyncMessagesBody.Type;

/** An open group's details: the `chat-group-part` parts, every one present but the AIs. */
export const ChatSyncGroupBody = Schema.Struct({
  metaRevision: NonNegativeInt,
  /** Only for owners and admins; empty for everyone else. */
  links: Schema.Array(ChatGroupLink),
  invitations: Schema.Array(ChatInvitation),
  /** Left out when they could not be read: what is held stays. */
  bots: Schema.optionalKey(RelayChatBotsResponse),
});
export type ChatSyncGroupBody = typeof ChatSyncGroupBody.Type;

export const ChatPreferencesTopic = defineRelayClientTopic({
  topic: "chat.preferences",
  kind: "whole",
  neverGone: true,
  body: ChatSyncPreferencesBody,
});
export const ChatContactsTopic = defineRelayClientTopic({
  topic: "chat.contacts",
  kind: "whole",
  neverGone: true,
  body: ChatSyncContactsBody,
});
export const ChatInvitationsTopic = defineRelayClientTopic({
  topic: "chat.invitations",
  kind: "whole",
  neverGone: true,
  body: ChatSyncInvitationsBody,
});
export const ChatConversationsTopic = defineRelayClientTopic({
  topic: "chat.conversations",
  kind: "whole",
  neverGone: true,
  body: ChatSyncConversationsBody,
});
/** Keyed by conversation id. */
export const ChatMessagesTopic = defineRelayClientTopic({
  topic: "chat.messages",
  kind: "incremental",
  body: ChatSyncMessagesBody,
  pos: RelayClientIncrementalPos,
});
/** Keyed by conversation id; followed while a group's details are open. */
export const ChatGroupTopic = defineRelayClientTopic({
  topic: "chat.group",
  kind: "whole",
  body: ChatSyncGroupBody,
});
/** The permission cards of the caller's own AIs, across groups. */
export const ChatBotPermissionsTopic = defineRelayClientTopic({
  topic: "chat.bot-permissions",
  kind: "whole",
  neverGone: true,
  body: RelayChatBotPermissionRequestsResponse,
});
