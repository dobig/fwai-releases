import * as Schema from "effect/Schema";

import { PositiveInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import {
  CHAT_INVITATIONS_PER_REQUEST_MAX,
  CHAT_MENTIONS_MAX,
  CHAT_MESSAGE_BODY_MAX_BYTES,
  ChatBlock,
  ChatContact,
  ChatConversationId,
  ChatConversationSummary,
  ChatGroupLink,
  ChatGroupTitle,
  ChatInvitation,
  ChatInvitationId,
  ChatInvitationOutcome,
  ChatInviteId,
  ChatMention,
  ChatMessage,
  ChatSeq,
  ChatUserId,
} from "./chat.ts";
import {
  ChatAddContactOutcome,
  ChatContactRequestId,
  RelayChatContactRequestsResponse,
} from "./chatContactRequests.ts";
import { CHAT_SEARCH_QUERY_MAX_LENGTH, ChatSearchHit } from "./chatSearch.ts";

// The `fwai_chat_read`, `fwai_chat_send`, `fwai_chat_group`, `fwai_chat_contacts` and
// `fwai_chat_preferences` MCP tools: the owner's messages and group chats, run by the client the
// owner's message came from, as that client's own chat screens would.

const conversationId = Schema.optional(ChatConversationId);
const userId = Schema.optional(ChatUserId);

export const FwaiChatReadToolInput = Schema.Struct({
  action: Schema.Literals([
    "conversations",
    "conversation",
    "messages",
    "search",
    "contacts",
    "pending",
  ]),
  conversationId,
  hidden: Schema.optional(Schema.Boolean).annotate({
    description: "`conversations`: list the hidden ones instead.",
  }),
  before: Schema.optional(ChatSeq).annotate({ description: "`messages`: older than this seq." }),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
  q: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_SEARCH_QUERY_MAX_LENGTH))),
  cursor: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
});
export type FwaiChatReadToolInput = typeof FwaiChatReadToolInput.Type;

export const FwaiChatSendToolInput = Schema.Struct({
  action: Schema.Literals([
    "open_dm",
    "send",
    "edit",
    "recall",
    "mark_read",
    "mute",
    "unmute",
    "hide",
    "unhide",
    "clear",
  ]),
  conversationId,
  userId,
  seq: Schema.optional(ChatSeq),
  body: Schema.optional(Schema.String.check(Schema.isMaxLength(CHAT_MESSAGE_BODY_MAX_BYTES))),
  replyToSeq: Schema.optional(ChatSeq),
  mentions: Schema.optional(Schema.Array(ChatMention).check(Schema.isMaxLength(CHAT_MENTIONS_MAX))),
});
export type FwaiChatSendToolInput = typeof FwaiChatSendToolInput.Type;

export const FwaiChatGroupToolInput = Schema.Struct({
  action: Schema.Literals([
    "create",
    "rename",
    "invite",
    "uninvite",
    "link",
    "links",
    "revoke_link",
    "join",
    "accept",
    "decline",
    "role",
    "remove",
    "leave",
    "transfer",
    "dissolve",
  ]),
  conversationId,
  title: Schema.optional(ChatGroupTitle),
  userId,
  userIds: Schema.optional(
    Schema.Array(ChatUserId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(CHAT_INVITATIONS_PER_REQUEST_MAX),
    ),
  ),
  role: Schema.optional(Schema.Literals(["admin", "member"])),
  invitationId: Schema.optional(ChatInvitationId),
  inviteId: Schema.optional(ChatInviteId),
  token: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))).annotate({
    description: "`join`: the group link, or its token.",
  }),
  days: Schema.optional(Schema.Literals([1, 7, 30])),
  uses: Schema.optional(Schema.Literals([1, 10, 100])),
});
export type FwaiChatGroupToolInput = typeof FwaiChatGroupToolInput.Type;

export const FwaiChatContactsToolInput = Schema.Struct({
  action: Schema.Literals([
    "add",
    "accept",
    "ignore",
    "block_request",
    "withdraw",
    "link",
    "accept_link",
    "delete",
    "block",
    "unblock",
  ]),
  query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(320))).annotate({
    description: "`add`: their exact username or email.",
  }),
  requestId: Schema.optional(ChatContactRequestId),
  userId,
  token: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))).annotate({
    description: "`accept_link`: the add-contact link, or its token.",
  }),
});
export type FwaiChatContactsToolInput = typeof FwaiChatContactsToolInput.Type;

export const FwaiChatPreferencesToolInput = Schema.Struct({
  action: Schema.Literals(["read", "update", "clear_local_history"]),
  enabled: Schema.optional(Schema.Boolean).annotate({
    description: "`update`: messages and group chats on or off, on every device of the account.",
  }),
  discoverable: Schema.optional(Schema.Boolean).annotate({
    description: "`update`: others can find the account by exact username or email to add it.",
  }),
  pushPreview: Schema.optional(Schema.Boolean).annotate({
    description: "`update`: push notifications show the message text.",
  }),
});
export type FwaiChatPreferencesToolInput = typeof FwaiChatPreferencesToolInput.Type;

/** One chat tool call, as the client runs it. */
export const FwaiChatClientRequest = Schema.Union([
  Schema.Struct({ tool: Schema.Literal("read"), input: FwaiChatReadToolInput }),
  Schema.Struct({ tool: Schema.Literal("send"), input: FwaiChatSendToolInput }),
  Schema.Struct({ tool: Schema.Literal("group"), input: FwaiChatGroupToolInput }),
  Schema.Struct({ tool: Schema.Literal("contacts"), input: FwaiChatContactsToolInput }),
  Schema.Struct({ tool: Schema.Literal("preferences"), input: FwaiChatPreferencesToolInput }),
]);
export type FwaiChatClientRequest = typeof FwaiChatClientRequest.Type;

/** What a chat tool answers; each action fills the fields it reads or changed. */
export const FwaiChatToolResult = Schema.Struct({
  conversations: Schema.optional(Schema.Array(ChatConversationSummary)),
  conversation: Schema.optional(ChatConversationSummary),
  /** A group's live links (owners and admins) and its waiting invitations. */
  links: Schema.optional(Schema.Array(ChatGroupLink)),
  invitations: Schema.optional(Schema.Array(ChatInvitation)),
  /** Oldest first. */
  messages: Schema.optional(Schema.Array(ChatMessage)),
  hasOlder: Schema.optional(Schema.Boolean),
  hits: Schema.optional(Schema.Array(ChatSearchHit)),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
  contacts: Schema.optional(Schema.Array(ChatContact)),
  blocks: Schema.optional(Schema.Array(ChatBlock)),
  requests: Schema.optional(RelayChatContactRequestsResponse),
  /** A new group or add-contact link; its token is shown only now. */
  link: Schema.optional(
    Schema.Struct({
      id: ChatInviteId,
      url: Schema.String,
      expiresAt: Schema.String,
      maxUses: Schema.Number,
    }),
  ),
  invited: Schema.optional(Schema.Array(ChatInvitationOutcome)),
  added: Schema.optional(
    Schema.Struct({
      outcome: ChatAddContactOutcome,
      person: Schema.optional(
        Schema.Struct({ userId: ChatUserId, username: Schema.NullOr(Schema.String) }),
      ),
    }),
  ),
  contact: Schema.optional(ChatContact),
  /** The seq of the message just sent. */
  seq: Schema.optional(ChatSeq),
  preferences: Schema.optional(
    Schema.Struct({
      enabled: Schema.Boolean,
      discoverable: Schema.Boolean,
      pushPreview: Schema.Boolean,
      /** This device holds chat history for the account. */
      localHistory: Schema.Boolean,
    }),
  ),
  done: Schema.optional(Schema.Boolean),
});
export type FwaiChatToolResult = typeof FwaiChatToolResult.Type;

type Inputs = {
  readonly read: FwaiChatReadToolInput;
  readonly send: FwaiChatSendToolInput;
  readonly group: FwaiChatGroupToolInput;
  readonly contacts: FwaiChatContactsToolInput;
  readonly preferences: FwaiChatPreferencesToolInput;
};

const NEEDS: {
  readonly [Tool in keyof Inputs]: Partial<
    Record<Inputs[Tool]["action"], ReadonlyArray<Exclude<keyof Inputs[Tool], "action">>>
  >;
} = {
  read: {
    conversation: ["conversationId"],
    messages: ["conversationId"],
    search: ["q"],
  },
  send: {
    open_dm: ["userId"],
    send: ["conversationId", "body"],
    edit: ["conversationId", "seq", "body"],
    recall: ["conversationId", "seq"],
    mark_read: ["conversationId"],
    mute: ["conversationId"],
    unmute: ["conversationId"],
    hide: ["conversationId"],
    unhide: ["conversationId"],
    clear: ["conversationId"],
  },
  group: {
    create: ["title"],
    rename: ["conversationId", "title"],
    invite: ["conversationId", "userIds"],
    uninvite: ["conversationId", "invitationId"],
    link: ["conversationId"],
    links: ["conversationId"],
    revoke_link: ["conversationId", "inviteId"],
    join: ["token"],
    accept: ["invitationId"],
    decline: ["invitationId"],
    role: ["conversationId", "userId", "role"],
    remove: ["conversationId", "userId"],
    leave: ["conversationId"],
    transfer: ["conversationId", "userId"],
    dissolve: ["conversationId"],
  },
  contacts: {
    add: ["query"],
    accept: ["requestId"],
    ignore: ["requestId"],
    block_request: ["requestId"],
    withdraw: ["requestId"],
    accept_link: ["token"],
    delete: ["userId"],
    block: ["userId"],
    unblock: ["userId"],
  },
  preferences: {},
};

/** The fields a chat tool's action needs that the call left out, or why it cannot run. */
export function fwaiChatToolInputProblem(request: FwaiChatClientRequest): string | undefined {
  const input = request.input as Record<string, unknown> & { readonly action: string };
  const needs = (NEEDS[request.tool] as Record<string, ReadonlyArray<string> | undefined>)[
    input.action
  ];
  const missing = (needs ?? []).filter((field) => input[field] === undefined);
  if (missing.length > 0) {
    return `\`${input.action}\` needs ${missing.map((field) => `\`${field}\``).join(", ")}.`;
  }
  if (request.tool === "send" && request.input.body?.trim() === "") return "`body` is empty.";
  if (
    request.tool === "preferences" &&
    request.input.action === "update" &&
    request.input.enabled === undefined &&
    request.input.discoverable === undefined &&
    request.input.pushPreview === undefined
  ) {
    return "`update` needs `enabled`, `discoverable` or `pushPreview`.";
  }
  return undefined;
}
