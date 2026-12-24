import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import {
  CHAT_ATTACHMENTS_PER_MESSAGE_MAX,
  ChatFileId,
  ChatAttachmentPreview,
  ChatMessageAttachment,
} from "./chatAttachments.ts";
import { ChatGroupPermission } from "./chatGroupPermissions.ts";

// fwai: messages and group chats. The relay keeps conversations in Postgres and pushes
// `chat-changed` hints over the share channel; clients re-read with these endpoints.

/** UTF-8 bytes; the relay table checks the same bound. */
export const CHAT_MESSAGE_BODY_MAX_BYTES = 32 * 1024;
export const CHAT_MESSAGE_PREVIEW_MAX_LENGTH = 140;
const CHAT_MESSAGES_PAGE_MAX = 200;
/** Mentions one message may carry; clients stop collecting past it. */
export const CHAT_MENTIONS_MAX = 20;
/** Add-contact links: one use and a week by default. */
export const CHAT_INVITE_DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
const CHAT_INVITE_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;
const CHAT_INVITE_MAX_USES = 100;
/** Active people in one group. */
export const CHAT_GROUP_MEMBERS_MAX = 200;
const CHAT_GROUP_TITLE_MAX_LENGTH = 100;
/** Invitations to a group wait this long for an answer. */
export const CHAT_INVITATION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** People one invite request may name; pickers stop selecting past it. */
export const CHAT_INVITATIONS_PER_REQUEST_MAX = 20;
/** An author may take back their own message this long after sending it. */
export const CHAT_MESSAGE_RECALL_WINDOW_SECONDS = 2 * 60;
/** An author may edit their own message this long after sending it. */
export const CHAT_MESSAGE_EDIT_WINDOW_SECONDS = 15 * 60;
/**
 * Devices hold the history. The relay keeps a message until it is this many days old and every
 * active recipient has it on a device, and never past `CHAT_RELAY_MAX_RETENTION_DAYS`.
 */
export const CHAT_RELAY_RETENTION_DAYS = 7;
export const CHAT_RELAY_MAX_RETENTION_DAYS = 30;
/** Cursors in one `POST /v1/chat/delivered`. */
const CHAT_DELIVERED_CURSORS_MAX = 100;

export const ChatUserId = TrimmedNonEmptyString.check(Schema.isMaxLength(191));
export type ChatUserId = typeof ChatUserId.Type;
export const ChatConversationId = TrimmedNonEmptyString.check(Schema.isMaxLength(36));
export type ChatConversationId = typeof ChatConversationId.Type;
export const ChatClientMessageId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type ChatClientMessageId = typeof ChatClientMessageId.Type;
/** Travels only in the path; the relay keeps its hash. */
export const ChatInviteToken = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type ChatInviteToken = typeof ChatInviteToken.Type;
export const ChatSeq = NonNegativeInt;

export const ChatConversationKind = Schema.Literals(["dm", "group"]);
export type ChatConversationKind = typeof ChatConversationKind.Type;
export const ChatMemberRole = Schema.Literals(["owner", "admin", "member"]);
export type ChatMemberRole = typeof ChatMemberRole.Type;
export const ChatMemberState = Schema.Literals(["active", "left", "removed"]);
export type ChatMemberState = typeof ChatMemberState.Type;
export const ChatAuthorKind = Schema.Literals(["user", "bot", "system"]);
export type ChatAuthorKind = typeof ChatAuthorKind.Type;
export const ChatInvitationId = TrimmedNonEmptyString.check(Schema.isMaxLength(36));
export type ChatInvitationId = typeof ChatInvitationId.Type;
export const ChatInviteId = TrimmedNonEmptyString.check(Schema.isMaxLength(36));
export type ChatInviteId = typeof ChatInviteId.Type;
export const ChatGroupTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_GROUP_TITLE_MAX_LENGTH),
);

/** Why the caller cannot send, derived on every read, never stored. */
export const ChatReadonlyReason = Schema.Literals([
  /** No longer in one organization and not external contacts. */
  "not_contact",
  /** One side's organization does not allow sharing outside it. */
  "external_not_allowed",
  /** The caller blocked the other person. */
  "blocked",
  /** The other side cannot take messages; deliberately does not say why. */
  "unavailable",
  "left",
  "removed",
  /** The owner dissolved the group. */
  "dissolved",
]);
export type ChatReadonlyReason = typeof ChatReadonlyReason.Type;

export const ChatMention = Schema.Struct({
  kind: Schema.Literals(["user", "bot"]),
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(191)),
});
export type ChatMention = typeof ChatMention.Type;

/** A person named in a system message, with their username when it was written. */
export const ChatSystemPerson = Schema.Struct({
  userId: ChatUserId,
  username: Schema.NullOr(Schema.String),
});
export type ChatSystemPerson = typeof ChatSystemPerson.Type;

/**
 * What a system message records; clients render it in their own language. `actor` did it, to
 * `targets` when it has any.
 */
export const ChatSystemEvent = Schema.Struct({
  type: Schema.Literals([
    "created",
    "joined",
    "left",
    "removed",
    "renamed",
    "invited",
    "role_changed",
    "transferred",
    "dissolved",
    "bot_added",
    "bot_removed",
    /** A chain of bots hit a limit; written once per chain. */
    "chain_truncated",
    /** A group scheduled task ran; `actor` made it. */
    "schedule_fired",
  ]),
  actor: ChatSystemPerson,
  targets: Schema.optional(Schema.Array(ChatSystemPerson)),
  /** `created` and `renamed`: the new title. */
  title: Schema.optional(Schema.String),
  /** `role_changed`: the target's new role. */
  role: Schema.optional(ChatMemberRole),
  /** `joined`: through a group link or an invitation. */
  via: Schema.optional(Schema.Literals(["link", "invitation"])),
  /** Bot events: the bot, by its name then. */
  bot: Schema.optional(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** `bot_added` by an AI of `actor`'s rather than by `actor`: that AI, by its name then. */
  addedBy: Schema.optional(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** `schedule_fired`: the task's name. */
  scheduleName: Schema.optional(Schema.String),
});
export type ChatSystemEvent = typeof ChatSystemEvent.Type;

export const ChatParticipant = Schema.Struct({
  userId: ChatUserId,
  /** Live from the relay's account cache, else the snapshot taken when they joined. */
  username: Schema.NullOr(Schema.String),
  role: ChatMemberRole,
  state: ChatMemberState,
});
export type ChatParticipant = typeof ChatParticipant.Type;

/**
 * What woke an AI reply, as the group may see it. Only people and AIs a member already sees appear,
 * and a viewer who cannot read the chain's start or the trigger gets no root or trigger.
 */
export const ChatBotRunTrigger = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("user"),
    userId: ChatUserId,
    username: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("agent"),
    botId: TrimmedNonEmptyString,
    /** Its name when it replied. */
    botName: Schema.String,
    ownerUserId: ChatUserId,
    ownerUsername: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("schedule"),
    scheduleId: TrimmedNonEmptyString,
    scheduleName: Schema.String,
  }),
]);
export type ChatBotRunTrigger = typeof ChatBotRunTrigger.Type;

/** On an AI reply from a relay that records it; older replies have none. */
export const ChatBotRun = Schema.Struct({
  deliveryId: TrimmedNonEmptyString,
  /** 1 when a person or a schedule woke it. */
  hop: NonNegativeInt,
  trigger: Schema.optional(ChatBotRunTrigger),
  rootUserId: Schema.optional(ChatUserId),
  rootUsername: Schema.optional(Schema.NullOr(Schema.String)),
  /** When its environment reported it running; absent when it replied without saying so. */
  startedAt: Schema.optional(IsoDateTime),
  finishedAt: IsoDateTime,
  /** Time after `startedAt` spent waiting for its owner's approval. */
  waitedMs: Schema.optional(NonNegativeInt),
});
export type ChatBotRun = typeof ChatBotRun.Type;

/** Who took a message back: its author (recalled) or a group owner or admin (deleted). */
export const ChatMessageRecall = Schema.Struct({
  userId: ChatUserId,
  username: Schema.NullOr(Schema.String),
  at: IsoDateTime,
});
export type ChatMessageRecall = typeof ChatMessageRecall.Type;

/** Its AI marked the run handled: schedule cards leave it out, their history still lists it. */
export const ChatBotResolved = Schema.Struct({ at: IsoDateTime });
export type ChatBotResolved = typeof ChatBotResolved.Type;

export const ChatMessage = Schema.Struct({
  conversationId: ChatConversationId,
  seq: ChatSeq,
  authorKind: ChatAuthorKind,
  authorId: Schema.String,
  authorUsername: Schema.NullOr(Schema.String),
  clientMessageId: Schema.NullOr(ChatClientMessageId),
  body: Schema.String,
  mentions: Schema.Array(ChatMention),
  replyToSeq: Schema.NullOr(ChatSeq),
  createdAt: IsoDateTime,
  /** On system messages; `body` is then an English fallback. */
  system: Schema.optional(ChatSystemEvent),
  botRun: Schema.optional(ChatBotRun),
  /** Set when its author changed the body after sending. */
  editedAt: Schema.optional(IsoDateTime),
  /** Set once taken back; `body` is then empty and mentions, reply and run are gone. */
  recalled: Schema.optional(ChatMessageRecall),
  /** The conversation's `revision` at its last change; absent if never changed. */
  revision: Schema.optional(NonNegativeInt),
  /** Images and files, in the order sent; gone once the message is taken back. */
  attachments: Schema.optional(Schema.Array(ChatMessageAttachment)),
  /** On an AI reply its AI marked handled; gone once the message is taken back. */
  botResolved: Schema.optional(ChatBotResolved),
});
export type ChatMessage = typeof ChatMessage.Type;

export const ChatMessagePreview = Schema.Struct({
  seq: ChatSeq,
  authorKind: ChatAuthorKind,
  authorId: Schema.String,
  authorUsername: Schema.NullOr(Schema.String),
  /** The body cut to `CHAT_MESSAGE_PREVIEW_MAX_LENGTH` characters. */
  text: Schema.String,
  createdAt: IsoDateTime,
  system: Schema.optional(ChatSystemEvent),
  /** Taken back: `text` is empty; clients say who took it back. */
  recalled: Schema.optional(ChatMessageRecall),
  /** What the message carries, for a list line when `text` is empty. */
  attachments: Schema.optional(Schema.Array(ChatAttachmentPreview)),
});
export type ChatMessagePreview = typeof ChatMessagePreview.Type;

export const ChatConversationSummary = Schema.Struct({
  id: ChatConversationId,
  kind: ChatConversationKind,
  title: Schema.NullOr(Schema.String),
  /** The conversation's latest seq the caller may read; pull messages up to it. */
  seq: ChatSeq,
  /**
   * Counts edits, recalls and AI runs marked handled in the conversation. Past what a client has synced, it reads the
   * changed messages with `changedAfter`. Absent from relays without edits.
   */
  revision: Schema.optional(NonNegativeInt),
  lastReadSeq: ChatSeq,
  unreadCount: NonNegativeInt,
  lastMessage: Schema.NullOr(ChatMessagePreview),
  muted: Schema.Boolean,
  state: ChatMemberState,
  members: Schema.Array(ChatParticipant),
  canSend: Schema.Boolean,
  readonlyReason: Schema.NullOr(ChatReadonlyReason),
  /**
   * The last change the caller may see: for someone who left, was removed or reads only up to a
   * point, the time of the last message they can read. Lists sort by it, newest first.
   */
  updatedAt: IsoDateTime,
  /** Hidden from the caller's list until a message arrives or they open it again. */
  hidden: Schema.optional(Schema.Boolean),
  /** The first seq the caller may read: after joining, and after what they deleted. */
  readableFrom: Schema.optional(NonNegativeInt),
  /** Counts changes to what the summary shows; events older than it are stale. */
  metaRevision: Schema.optional(NonNegativeInt),
  /**
   * The first seq the relay still serves pages from (at least `readableFrom`); older messages
   * live only on devices. Absent from relays that keep everything.
   */
  retainedFrom: Schema.optional(NonNegativeInt),
  /**
   * Groups: what the caller's role lets them do here, empty once they are no longer active.
   * Rights that come from owning an AI, starting a chain or making a task are not listed; they
   * depend on the AI, chain or task. Absent from older relays and for direct messages.
   */
  permissions: Schema.optional(ForwardCompatibleArray(ChatGroupPermission)),
});
export type ChatConversationSummary = typeof ChatConversationSummary.Type;

export const ChatContact = Schema.Struct({
  userId: ChatUserId,
  username: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type ChatContact = typeof ChatContact.Type;

export const ChatBlock = Schema.Struct({
  userId: ChatUserId,
  username: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type ChatBlock = typeof ChatBlock.Type;

/** BCP 47 tag of the language phones show; the relay writes push notifications in it. */
const ChatPushLocale = TrimmedNonEmptyString.check(Schema.isMaxLength(35));

export const ChatPreferences = Schema.Struct({
  /**
   * The "messages and group chats" switch; on unless the account turns it off. The relay counts
   * an account with no stored preference as on.
   */
  enabled: Schema.Boolean,
  updatedAt: Schema.NullOr(IsoDateTime),
  /** Push notifications show the message text; absent from older relays, which means on. */
  pushPreview: Schema.optional(Schema.Boolean),
  /** The language push notifications are written in; null until a phone reports one. */
  pushLocale: Schema.optional(Schema.NullOr(ChatPushLocale)),
  /** Others can find the account by exact email or username; absent means on. */
  discoverable: Schema.optional(Schema.Boolean),
});
export type ChatPreferences = typeof ChatPreferences.Type;

export const ChatInviteKind = Schema.Literals(["contact", "group"]);
export type ChatInviteKind = typeof ChatInviteKind.Type;

// HTTP bodies.

export const RelayChatMuteRequest = Schema.Struct({ muted: Schema.Boolean });
export type RelayChatMuteRequest = typeof RelayChatMuteRequest.Type;

/** Every field is optional: a client changes only what it names. */
export const RelayChatPreferencesUpdate = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  pushPreview: Schema.optional(Schema.Boolean),
  pushLocale: Schema.optional(ChatPushLocale),
  discoverable: Schema.optional(Schema.Boolean),
});
export type RelayChatPreferencesUpdate = typeof RelayChatPreferencesUpdate.Type;

export const RelayChatConversationsResponse = Schema.Struct({
  conversations: Schema.Array(ChatConversationSummary),
});
export type RelayChatConversationsResponse = typeof RelayChatConversationsResponse.Type;

export const RelayChatOpenDmRequest = Schema.Struct({ userId: ChatUserId });
export type RelayChatOpenDmRequest = typeof RelayChatOpenDmRequest.Type;

export const RelayChatConversationResponse = Schema.Struct({
  conversation: ChatConversationSummary,
});
export type RelayChatConversationResponse = typeof RelayChatConversationResponse.Type;

const SeqFromString = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);

/**
 * `after` reads forward from a synced seq, `before` pages back; neither reads the newest page.
 * `changedAfter` reads instead the readable messages edited, recalled or marked handled past that revision,
 * oldest change first.
 */
export const RelayChatMessagesQuery = Schema.Struct({
  after: Schema.optional(SeqFromString),
  before: Schema.optional(SeqFromString),
  changedAfter: Schema.optional(SeqFromString),
  limit: Schema.optional(
    Schema.FiniteFromString.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(CHAT_MESSAGES_PAGE_MAX),
    ),
  ),
});
export type RelayChatMessagesQuery = typeof RelayChatMessagesQuery.Type;

/** One message, by its seq, in the path. */
export const RelayChatMessageParams = Schema.Struct({
  id: ChatConversationId,
  seq: SeqFromString,
});

export const RelayChatMessagesResponse = Schema.Struct({
  messages: Schema.Array(ChatMessage),
  /** More readable messages lie past the page in the direction read. */
  hasMore: Schema.Boolean,
  conversation: ChatConversationSummary,
});
export type RelayChatMessagesResponse = typeof RelayChatMessagesResponse.Type;

export const RelayChatSendRequest = Schema.Struct({
  /** Retries with the same id return the first message. */
  clientMessageId: ChatClientMessageId,
  /**
   * Kept as typed; also capped at `CHAT_MESSAGE_BODY_MAX_BYTES` UTF-8 bytes by the relay. Blank
   * only with attachments.
   */
  body: Schema.String.check(Schema.isMaxLength(CHAT_MESSAGE_BODY_MAX_BYTES)),
  mentions: Schema.optional(Schema.Array(ChatMention).check(Schema.isMaxLength(CHAT_MENTIONS_MAX))),
  replyToSeq: Schema.optional(ChatSeq),
  /** The caller's own uploads to this conversation that no message has claimed yet. */
  attachmentIds: Schema.optional(
    Schema.Array(ChatFileId).check(Schema.isMaxLength(CHAT_ATTACHMENTS_PER_MESSAGE_MAX)),
  ),
});
export type RelayChatSendRequest = typeof RelayChatSendRequest.Type;

/** A bot named in a message, and whether it was woken; refusals never say why. */
export const ChatBotMentionOutcome = Schema.Struct({
  botId: Schema.String,
  outcome: Schema.Literals(["queued", "paused", "unavailable", "limited"]),
});
export type ChatBotMentionOutcome = typeof ChatBotMentionOutcome.Type;

export const RelayChatSendResponse = Schema.Struct({
  message: ChatMessage,
  /** False when this retried an earlier send. */
  created: Schema.Boolean,
  /** Bots the message names: `unavailable` means the caller may not wake it, without why. */
  botMentions: Schema.optional(Schema.Array(ChatBotMentionOutcome)),
});
export type RelayChatSendResponse = typeof RelayChatSendResponse.Type;

/**
 * `POST /v1/chat/delivered`: this device holds every message the relay still keeps in
 * `[from, seq]`. The relay moves the account's cursor only when `from` joins what it already
 * counts as delivered, so a device with a hole never vouches for it.
 */
export const RelayChatDeliveredCursor = Schema.Struct({
  conversationId: ChatConversationId,
  from: ChatSeq,
  seq: ChatSeq,
});
export type RelayChatDeliveredCursor = typeof RelayChatDeliveredCursor.Type;

export const RelayChatDeliveredRequest = Schema.Struct({
  cursors: Schema.Array(RelayChatDeliveredCursor).check(
    Schema.isMaxLength(CHAT_DELIVERED_CURSORS_MAX),
  ),
});
export type RelayChatDeliveredRequest = typeof RelayChatDeliveredRequest.Type;

/** The account's cursor per conversation after the update; none for conversations it is not in. */
export const RelayChatDeliveredResponse = Schema.Struct({
  cursors: Schema.Array(
    Schema.Struct({ conversationId: ChatConversationId, deliveredThrough: ChatSeq }),
  ),
});
export type RelayChatDeliveredResponse = typeof RelayChatDeliveredResponse.Type;

/** A new body for one's own message; bots it names are kept, never woken again. */
export const RelayChatEditRequest = Schema.Struct({
  body: NonBlankString.check(Schema.isMaxLength(CHAT_MESSAGE_BODY_MAX_BYTES)),
  mentions: Schema.optional(Schema.Array(ChatMention).check(Schema.isMaxLength(CHAT_MENTIONS_MAX))),
});
export type RelayChatEditRequest = typeof RelayChatEditRequest.Type;

export const RelayChatMessageResponse = Schema.Struct({ message: ChatMessage });
export type RelayChatMessageResponse = typeof RelayChatMessageResponse.Type;

export const RelayChatReadRequest = Schema.Struct({ seq: ChatSeq });
export type RelayChatReadRequest = typeof RelayChatReadRequest.Type;

export const RelayChatReadResponse = Schema.Struct({ lastReadSeq: ChatSeq });
export type RelayChatReadResponse = typeof RelayChatReadResponse.Type;

export const RelayChatContactsResponse = Schema.Struct({ contacts: Schema.Array(ChatContact) });
export type RelayChatContactsResponse = typeof RelayChatContactsResponse.Type;

export const RelayChatBlocksResponse = Schema.Struct({ blocks: Schema.Array(ChatBlock) });
export type RelayChatBlocksResponse = typeof RelayChatBlocksResponse.Type;

const InviteExpiresInSeconds = Schema.optional(
  Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(60),
    Schema.isLessThanOrEqualTo(CHAT_INVITE_MAX_TTL_SECONDS),
  ),
);
const InviteMaxUses = Schema.optional(
  Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(CHAT_INVITE_MAX_USES),
  ),
);

/** An add-contact link, or a group link (owners and admins; one use and a week by default). */
export const RelayChatCreateInviteRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("contact"),
    expiresInSeconds: InviteExpiresInSeconds,
    maxUses: InviteMaxUses,
  }),
  Schema.Struct({
    kind: Schema.Literal("group"),
    conversationId: ChatConversationId,
    expiresInSeconds: InviteExpiresInSeconds,
    maxUses: InviteMaxUses,
  }),
]);
export type RelayChatCreateInviteRequest = typeof RelayChatCreateInviteRequest.Type;

export const RelayChatInviteCreated = Schema.Struct({
  /** Revokes a group link. */
  id: ChatInviteId,
  /** Shown once; the link is `<hosted web>/chat/invite/<token>`. */
  token: ChatInviteToken,
  kind: ChatInviteKind,
  expiresAt: IsoDateTime,
  maxUses: NonNegativeInt,
});
export type RelayChatInviteCreated = typeof RelayChatInviteCreated.Type;

export const RelayChatInvitePreview = Schema.Struct({
  kind: ChatInviteKind,
  inviterUserId: ChatUserId,
  inviterUsername: Schema.NullOr(Schema.String),
  expiresAt: IsoDateTime,
  /** The caller made this link. */
  own: Schema.Boolean,
  /** Already contacts, by organization or an earlier link; accepting changes nothing. */
  alreadyContact: Schema.Boolean,
  /** Accepting (contact links) or joining (group links) would be refused for this reason. */
  /** `removed`: whoever was removed comes back only on a new invitation. */
  refusal: Schema.NullOr(Schema.Literals(["external_not_allowed", "own", "group_full", "removed"])),
  /** Group links: the group, as someone about to join sees it. */
  group: Schema.optional(
    Schema.Struct({
      conversationId: ChatConversationId,
      title: Schema.NullOr(Schema.String),
      memberCount: NonNegativeInt,
      /** Someone in the group is outside the caller's organization. */
      hasExternalMembers: Schema.Boolean,
      /** AIs in the group, removed ones not counted; absent from an older relay. */
      botCount: Schema.optional(NonNegativeInt),
      /** The caller is in it already; joining changes nothing. */
      alreadyMember: Schema.Boolean,
    }),
  ),
});
export type RelayChatInvitePreview = typeof RelayChatInvitePreview.Type;

export const RelayChatInviteAcceptResponse = Schema.Struct({ contact: ChatContact });
export type RelayChatInviteAcceptResponse = typeof RelayChatInviteAcceptResponse.Type;

/** A live group link, for its group's owner and admins. */
export const ChatGroupLink = Schema.Struct({
  id: ChatInviteId,
  createdBy: ChatUserId,
  createdByUsername: Schema.NullOr(Schema.String),
  expiresAt: IsoDateTime,
  maxUses: NonNegativeInt,
  useCount: NonNegativeInt,
  createdAt: IsoDateTime,
});
export type ChatGroupLink = typeof ChatGroupLink.Type;

export const RelayChatGroupLinksResponse = Schema.Struct({ links: Schema.Array(ChatGroupLink) });
export type RelayChatGroupLinksResponse = typeof RelayChatGroupLinksResponse.Type;

export const RelayChatCreateGroupRequest = Schema.Struct({ title: ChatGroupTitle });
export type RelayChatCreateGroupRequest = typeof RelayChatCreateGroupRequest.Type;

export const RelayChatRenameGroupRequest = Schema.Struct({ title: ChatGroupTitle });
export type RelayChatRenameGroupRequest = typeof RelayChatRenameGroupRequest.Type;

export const RelayChatSetRoleRequest = Schema.Struct({
  role: Schema.Literals(["admin", "member"]),
});
export type RelayChatSetRoleRequest = typeof RelayChatSetRoleRequest.Type;

export const RelayChatTransferRequest = Schema.Struct({ userId: ChatUserId });
export type RelayChatTransferRequest = typeof RelayChatTransferRequest.Type;

/**
 * An invitation still waiting for an answer. Its inviter and the group's admins see a declined one
 * as waiting too, until it expires.
 */
export const ChatInvitation = Schema.Struct({
  id: ChatInvitationId,
  conversationId: ChatConversationId,
  title: Schema.NullOr(Schema.String),
  inviterUserId: ChatUserId,
  inviterUsername: Schema.NullOr(Schema.String),
  inviteeUserId: ChatUserId,
  inviteeUsername: Schema.NullOr(Schema.String),
  memberCount: NonNegativeInt,
  /** Someone in the group is outside the invitee's organization. */
  hasExternalMembers: Schema.Boolean,
  /** AIs in the group, removed ones not counted; absent from an older relay. */
  botCount: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type ChatInvitation = typeof ChatInvitation.Type;

export const RelayChatInvitationsResponse = Schema.Struct({
  invitations: Schema.Array(ChatInvitation),
});
export type RelayChatInvitationsResponse = typeof RelayChatInvitationsResponse.Type;

/** The group an invitation is for, as its invitee previews it. */
export const RelayChatInvitationPreview = Schema.Struct({
  invitation: ChatInvitation,
  members: Schema.Array(
    Schema.Struct({
      userId: ChatUserId,
      username: Schema.NullOr(Schema.String),
      role: ChatMemberRole,
      /** Outside the invitee's organization. */
      external: Schema.Boolean,
    }),
  ),
  /** The group's AIs and whose they are; absent from an older relay. */
  bots: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        ownerUserId: ChatUserId,
        ownerUsername: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});
export type RelayChatInvitationPreview = typeof RelayChatInvitationPreview.Type;

export const RelayChatInviteContactsRequest = Schema.Struct({
  userIds: Schema.Array(ChatUserId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CHAT_INVITATIONS_PER_REQUEST_MAX),
  ),
});
export type RelayChatInviteContactsRequest = typeof RelayChatInviteContactsRequest.Type;

export const ChatInvitationOutcome = Schema.Struct({
  userId: ChatUserId,
  /** `invited` also when an earlier invitation is still waiting. */
  outcome: Schema.Literals([
    "invited",
    "already_member",
    "unknown_account",
    "not_contact",
    "external_not_allowed",
    "blocked",
    "group_full",
  ]),
});
export type ChatInvitationOutcome = typeof ChatInvitationOutcome.Type;

export const RelayChatInviteContactsResponse = Schema.Struct({
  results: Schema.Array(ChatInvitationOutcome),
  invitations: Schema.Array(ChatInvitation),
});
export type RelayChatInviteContactsResponse = typeof RelayChatInviteContactsResponse.Type;

// Errors.

export class RelayChatNotFoundError extends Schema.TaggedError<RelayChatNotFoundError>()(
  "RelayChatNotFoundError",
  {
    code: Schema.Literal("chat_not_found"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "This conversation does not exist or you are not in it.";
  }
}

export const RelayChatRefusedCode = Schema.Literals([
  "self",
  /** The account has not used fwai since sharing shipped; the relay cannot place it. */
  "unknown_account",
  "not_contact",
  "external_not_allowed",
  "blocked",
  "unavailable",
  "left",
  "removed",
  "invalid_reply",
  "body_too_large",
  /** The caller's role does not allow this. */
  "not_allowed",
  /** Not a group, or the person named is not an active member of it. */
  "not_member",
  "group_full",
  "dissolved",
  /** The owner hands the group to someone first, or dissolves it. */
  "owner_must_transfer",
  /** The group has as many live links as it may; revoke one first. */
  "link_limit",
  /** A message names more bots than it may wake. */
  "too_many_bots",
  /** The time to edit or take back one's own message has passed. */
  "too_late",
  /** The message cannot be changed: a system message, already taken back, or out of reach. */
  "message_unavailable",
  /** Neither text nor attachments. */
  "empty_message",
  /** An attachment named is not the caller's unsent upload to this conversation. */
  "attachment_unavailable",
  /** Not a type the relay takes, or its bytes are not what its name says. */
  "attachment_type",
  "attachment_too_large",
  /** The caller holds as many unsent uploads as they may; send or wait for them to expire. */
  "attachment_limit",
  /** A search matched too much to finish in time; fewer or longer terms will. */
  "search_too_broad",
]);
export type RelayChatRefusedCode = typeof RelayChatRefusedCode.Type;

export class RelayChatRefusedError extends Schema.TaggedError<RelayChatRefusedError>()(
  "RelayChatRefusedError",
  {
    code: RelayChatRefusedCode,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return `Chat request refused (${this.code}).`;
  }
}

/** Unknown, expired, revoked or used up: the caller cannot tell which. */
export class RelayChatInviteUnavailableError extends Schema.TaggedError<RelayChatInviteUnavailableError>()(
  "RelayChatInviteUnavailableError",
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

export class RelayChatRateLimitedError extends Schema.TaggedError<RelayChatRateLimitedError>()(
  "RelayChatRateLimitedError",
  {
    code: Schema.Literal("rate_limited"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 429 },
) {
  override get message(): string {
    return "Too many requests. Try again in a minute.";
  }
}

/**
 * Share channel hint: something in the caller's chat changed. With a conversation, pull its
 * messages after the synced seq and re-read the list (and its invitations and links, for those
 * who see them); without one, re-read preferences, contacts, blocks and received invitations. Every device of the account gets it, including the one that acted.
 */
export const RelayChatChangedEvent = Schema.Struct({
  type: Schema.Literal("chat-changed"),
  conversationId: Schema.optional(ChatConversationId),
  seq: Schema.optional(ChatSeq),
});
export type RelayChatChangedEvent = typeof RelayChatChangedEvent.Type;
