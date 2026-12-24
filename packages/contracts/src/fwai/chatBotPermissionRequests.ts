import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ChatConversationId, ChatSeq, ChatUserId } from "./chat.ts";
import { ChatBotHighRiskConfirmation } from "./chatBotGrants.ts";
import { FwaiPermissionId } from "./permissions.ts";

// fwai: a group bot asking its owner for permissions it lacks (the permissions design §7, §7a).
// The request ends normally; the relay keeps the card (pending → approved / denied / expired /
// void) and, on approval, makes exactly one continuation per asking delivery, which runs in the
// same topic side chat for the same person who asked.

/** A card left unanswered this long expires, as if denied, without telling the bot. */
export const CHAT_BOT_PERMISSION_REQUEST_TTL_SECONDS = 60 * 60;
/** Pending cards one bot may have at once, across its groups. */
export const CHAT_BOT_PENDING_PERMISSION_REQUESTS_MAX = 3;
/** "Deny and don't ask again" keeps the bot from asking for that permission here this long. */
export const CHAT_BOT_PERMISSION_SNOOZE_DAYS = 30;
export const CHAT_BOT_PERMISSION_REQUEST_ITEMS_MAX = 10;
export const CHAT_BOT_PERMISSION_REASON_MAX_LENGTH = 500;
/** The trigger message shown on the card, cut to this. */
export const CHAT_BOT_PERMISSION_EXCERPT_MAX_LENGTH = 280;

export const ChatBotPermissionRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(36));
export type ChatBotPermissionRequestId = typeof ChatBotPermissionRequestId.Type;

export const ChatBotPermissionRequestState = Schema.Literals([
  "pending",
  "approved",
  "denied",
  "expired",
  "void",
]);
export type ChatBotPermissionRequestState = typeof ChatBotPermissionRequestState.Type;

const PermissionResource = Schema.String.check(Schema.isMaxLength(200));

/** One permission a bot asks for, with the resource its refused call named. */
export const ChatBotPermissionRequestItem = Schema.Struct({
  permission: FwaiPermissionId,
  resource: Schema.optional(PermissionResource),
  /**
   * Past the bot's machine cap on its owner's environment, as the environment said when it asked:
   * the owner raises the cap there first, and the environment checks the cap again on the
   * continuation either way.
   */
  aboveCap: Schema.optional(Schema.Boolean),
});
export type ChatBotPermissionRequestItem = typeof ChatBotPermissionRequestItem.Type;

/** Why a card ended without approval, beyond its state. */
export const ChatBotPermissionRequestEnd = Schema.Literals([
  /** Whoever asked, the bot's owner or an admin cancelled every request on it. */
  "cancelled",
  /** Every asking request failed or was cancelled before the bot replied. */
  "delivery_ended",
  /** The owner ignored it: denied, the bot not told. */
  "ignored",
  /** Denied, and the bot may not ask for these here again for a while. */
  "snoozed",
]);
export type ChatBotPermissionRequestEnd = typeof ChatBotPermissionRequestEnd.Type;

/** A request of the group that asked; one card may gather several, merged by permission. */
export const ChatBotPermissionRequester = Schema.Struct({
  deliveryId: TrimmedNonEmptyString.check(Schema.isMaxLength(36)),
  rootUserId: ChatUserId,
  rootUsername: Schema.optional(Schema.NullOr(Schema.String)),
  triggerSeq: ChatSeq,
  /** The bot's "I asked my owner" reply, which the card hangs under; null until it replies. */
  replySeq: Schema.NullOr(ChatSeq),
  /** The trigger message, cut; for the owner only. */
  excerpt: Schema.optional(Schema.String),
  /** The one continuation the approval made; absent while none, or when none could be made. */
  continuationDeliveryId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(36))),
  /** Approved, but the group's limits or who may wake the bot kept the continuation from going. */
  continuationRefused: Schema.optional(Schema.Boolean),
  /** Taken off the card by this person before it was answered. */
  cancelledBy: Schema.optional(ChatUserId),
  cancelledByUsername: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ChatBotPermissionRequester = typeof ChatBotPermissionRequester.Type;

/**
 * A card. Its bot's owner reads all of it; whoever asked and the group's admins read only that it
 * waits (no permissions, reason or excerpt: §10 "only the bot's owner sees requests").
 */
export const ChatBotPermissionRequest = Schema.Struct({
  id: ChatBotPermissionRequestId,
  botId: TrimmedNonEmptyString.check(Schema.isMaxLength(36)),
  conversationId: ChatConversationId,
  /** The AI (environment and thread) the card counts against in every group; the owner's only. */
  environmentId: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
  /** The group's title, in the owner's list across groups. */
  conversationTitle: Schema.optional(Schema.NullOr(Schema.String)),
  state: ChatBotPermissionRequestState,
  requesters: Schema.Array(ChatBotPermissionRequester),
  /** The owner's only. */
  items: Schema.optional(Schema.Array(ChatBotPermissionRequestItem)),
  /** Written by the bot, so possibly steered by the group: shown as untrusted. The owner's only. */
  reason: Schema.optional(Schema.String),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  decidedAt: Schema.NullOr(IsoDateTime),
  /** For this one continuation and what it starts. */
  grantedOnce: Schema.optional(Schema.Array(FwaiPermissionId)),
  /** Written into the bot's grant in this group. */
  grantedAlways: Schema.optional(Schema.Array(FwaiPermissionId)),
  end: Schema.optional(ChatBotPermissionRequestEnd),
});
export type ChatBotPermissionRequest = typeof ChatBotPermissionRequest.Type;

export const ChatBotPermissionRequestFields = {
  /** Cards of the group's bots that concern the reader; absent from an older relay. */
  permissionRequests: Schema.optional(Schema.Array(ChatBotPermissionRequest)),
};

// The environment asks.

export const RelayChatBotPermissionAskRequest = Schema.Struct({
  items: Schema.Array(ChatBotPermissionRequestItem).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CHAT_BOT_PERMISSION_REQUEST_ITEMS_MAX),
  ),
  reason: Schema.String.check(Schema.isMaxLength(CHAT_BOT_PERMISSION_REASON_MAX_LENGTH)),
});
export type RelayChatBotPermissionAskRequest = typeof RelayChatBotPermissionAskRequest.Type;

export const ChatBotPermissionAskRefusal = Schema.Literals([
  /** This request already asked once. */
  "already_requested",
  /** The bot has as many pending cards as it may; nothing pushed. */
  "limit",
  /** Its owner paused this bot's requests. */
  "paused",
  /** Its owner denied these here and asked not to be asked again for a while. */
  "snoozed",
  /** Not a permission this bot may ask for here (⛔, past its owner's own, or 普通). */
  "not_requestable",
  /** A scheduled or webhook request never asks. */
  "unattended",
  /** The request is no longer open. */
  "closed",
]);
export type ChatBotPermissionAskRefusal = typeof ChatBotPermissionAskRefusal.Type;

export const RelayChatBotPermissionAskResponse = Schema.Struct({
  outcome: Schema.Literals(["submitted", "merged", "refused"]),
  requestId: Schema.optional(ChatBotPermissionRequestId),
  refusal: Schema.optional(ChatBotPermissionAskRefusal),
});
export type RelayChatBotPermissionAskResponse = typeof RelayChatBotPermissionAskResponse.Type;

// The owner answers.

export const ChatBotPermissionDecisionKind = Schema.Literals([
  "approve",
  "deny",
  /** Deny, and the bot may not ask for these here for `CHAT_BOT_PERMISSION_SNOOZE_DAYS`. */
  "deny_snooze",
  /** Deny without telling the bot. */
  "ignore",
]);
export type ChatBotPermissionDecisionKind = typeof ChatBotPermissionDecisionKind.Type;

/**
 * With `approve`, each checked permission either for this once (the continuation and what it
 * starts) or always in this group; ★ ones only once here, and confirmed (`confirmHighRisk`).
 */
export const RelayChatBotPermissionDecisionRequest = Schema.Struct({
  decision: ChatBotPermissionDecisionKind,
  once: Schema.optional(Schema.Array(FwaiPermissionId)),
  always: Schema.optional(Schema.Array(FwaiPermissionId)),
  confirmHighRisk: Schema.optional(ChatBotHighRiskConfirmation),
});
export type RelayChatBotPermissionDecisionRequest =
  typeof RelayChatBotPermissionDecisionRequest.Type;

/** Every card of the owner's bots, across groups, with what was held back meanwhile. */
export const RelayChatBotPermissionRequestsResponse = Schema.Struct({
  requests: Schema.Array(ChatBotPermissionRequest),
  /**
   * Requests refused for the card limit since the owner last answered one of the AI's cards. The
   * count is the AI's, across its groups: each of its bots (one per group) carries it.
   */
  silenced: Schema.Array(
    Schema.Struct({
      botId: TrimmedNonEmptyString.check(Schema.isMaxLength(36)),
      count: Schema.Int,
    }),
  ),
  /** Bots whose requests the owner paused: every group binding of a paused AI. */
  pausedBotIds: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(36))),
});
export type RelayChatBotPermissionRequestsResponse =
  typeof RelayChatBotPermissionRequestsResponse.Type;

export const RelayChatBotPermissionPauseRequest = Schema.Struct({ paused: Schema.Boolean });
export type RelayChatBotPermissionPauseRequest = typeof RelayChatBotPermissionPauseRequest.Type;

/**
 * What a continuation's envelope adds: the card it continues, what it holds for this once, and
 * the bot's reply after which other people's messages are context only.
 */
export const ChatBotContinuation = Schema.Struct({
  requestId: ChatBotPermissionRequestId,
  ofDeliveryId: TrimmedNonEmptyString.check(Schema.isMaxLength(36)),
  /**
   * Approved, or denied: a denial is told once per card with nothing granted, and that
   * continuation may not ask again. Absent from an older relay: approved.
   */
  outcome: Schema.optional(Schema.Literals(["approved", "denied"])),
  grantedOnce: Schema.Array(FwaiPermissionId),
  grantedAlways: Schema.Array(FwaiPermissionId),
  afterSeq: Schema.NullOr(ChatSeq),
});
export type ChatBotContinuation = typeof ChatBotContinuation.Type;

// What a refused call tells the bot (§7 step 1, §7a.5).

export const FwaiPermissionDenied = Schema.Struct({
  code: Schema.Literal("permission_denied"),
  permission: FwaiPermissionId,
  /** Every permission the call lacks; `permission` is the first. */
  permissions: Schema.Array(FwaiPermissionId),
  description: Schema.String,
  resource: Schema.optional(Schema.String),
  requestable: Schema.Boolean,
  hint: Schema.String,
});
export type FwaiPermissionDenied = typeof FwaiPermissionDenied.Type;
