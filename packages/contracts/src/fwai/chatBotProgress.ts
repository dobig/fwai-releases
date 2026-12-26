import * as Schema from "effect/Schema";

import { IsoDateTime, NonBlankString, PositiveInt } from "../baseSchemas.ts";
import { CHAT_MESSAGE_BODY_MAX_BYTES } from "./chat.ts";
import { CHAT_ATTACHMENTS_PER_MESSAGE_MAX, ChatFileId } from "./chatAttachments.ts";

// fwai: a group AI's request whose turn ended with work still running in the background.
// Its progress is posted to the group and the request stays open.

/** A background note's length: what the group sees, cut and cleaned by the environment. */
export const CHAT_BOT_BACKGROUND_NOTE_MAX_LENGTH = 120;

/**
 * A running request whose turns are over while its work goes on: since when, and what the first
 * of that work says it does (never its command), with how many there are.
 */
export const ChatBotDeliveryBackground = Schema.Struct({
  since: IsoDateTime,
  note: Schema.optional(
    Schema.String.check(Schema.isMaxLength(CHAT_BOT_BACKGROUND_NOTE_MAX_LENGTH)),
  ),
  tasks: Schema.optional(PositiveInt),
});
export type ChatBotDeliveryBackground = typeof ChatBotDeliveryBackground.Type;

/** Field bundle for `ChatBotDeliverySummary`: absent unless its work runs in the background. */
export const ChatBotDeliveryBackgroundFields = {
  background: Schema.optional(ChatBotDeliveryBackground),
} as const;

/**
 * Field bundle for `RelayChatBotDeliveryStateRequest` with `running`: null when its turns run
 * again. An older environment leaves it out, which changes nothing.
 */
export const ChatBotDeliveryBackgroundStateFields = {
  background: Schema.optional(Schema.NullOr(ChatBotDeliveryBackground)),
} as const;

/** A turn's key, stable across retries and restarts; with the delivery id, the message's id. */
export const ChatBotProgressRound = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,24}$/u));

/**
 * `POST …/chat-bot-deliveries/:id/progress`: a turn's answer while the request goes on. Checked
 * as a reply is; it wakes nobody and leaves the delivery open.
 */
export const RelayChatBotProgressRequest = Schema.Struct({
  round: ChatBotProgressRound,
  body: NonBlankString.check(Schema.isMaxLength(CHAT_MESSAGE_BODY_MAX_BYTES)),
  /** From `fwai_chat_attach`: this delivery's own unclaimed uploads, in the order shown. */
  attachmentIds: Schema.optional(
    Schema.Array(ChatFileId).check(Schema.isMaxLength(CHAT_ATTACHMENTS_PER_MESSAGE_MAX)),
  ),
});
export type RelayChatBotProgressRequest = typeof RelayChatBotProgressRequest.Type;
