import type { ChatMessage, RelayChatSendResponse } from "@t3tools/contracts";
import {
  CHAT_SEND_TTL_SECONDS,
  ChatSendAccepted,
  RelayMessageRefusal,
  type ChatSendBody,
} from "@t3tools/contracts/fwai/relayApi";
import * as Schema from "effect/Schema";

import type { ChatFailure, ChatPendingMessage } from "./chatConversations.ts";
import type { ChatOutboxRow } from "./fwaiChatOutbox.ts";

// fwai: the rules of chat's send queue on the message channel, apart from the conversation service
// that runs them.

/** A queued message's day: past it without an answer it shows as not sent. */
const CHAT_SEND_DAY_MS = CHAT_SEND_TTL_SECONDS * 1_000;

/** What an accepted send carries: the channel's short value, or the old endpoint's answer. */
export interface ChatSendLanded {
  readonly seq: number;
  readonly botMentions?: ChatSendAccepted["botMentions"];
  /** The old endpoint answers the message itself; the channel reads it back instead. */
  readonly message?: ChatMessage;
}

const decodeAccepted = Schema.decodeUnknownOption(ChatSendAccepted);

/** An accepted outcome's data, whichever path sent it; undefined when it does not read. */
export function chatSendLanded(data: unknown): ChatSendLanded | undefined {
  if (typeof data === "object" && data !== null && "message" in data) {
    const response = data as RelayChatSendResponse;
    return {
      seq: response.message.seq,
      message: response.message,
      ...(response.botMentions === undefined ? {} : { botMentions: response.botMentions }),
    };
  }
  const accepted = decodeAccepted(data);
  return accepted._tag === "Some" ? accepted.value : undefined;
}

/** The relay's refusal as the bubble names it; its own codes say only that it was not sent. */
export function chatSendFailure(code: string): ChatFailure {
  switch (code) {
    case RelayMessageRefusal.expired:
    case RelayMessageRefusal.invalid:
    case RelayMessageRefusal.denied:
    case RelayMessageRefusal.full:
    case RelayMessageRefusal.unsupported:
      return "failed";
    default:
      return code as ChatFailure;
  }
}

export function chatSendBody(row: ChatOutboxRow): ChatSendBody {
  return {
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    body: row.body,
    ...(row.mentions.length > 0 ? { mentions: row.mentions } : {}),
    ...(row.replyToSeq === undefined ? {} : { replyToSeq: row.replyToSeq }),
    ...((row.attachments?.length ?? 0) > 0
      ? { attachmentIds: row.attachments!.map((attachment) => attachment.id) }
      : {}),
  };
}

/** When a queued row's day ends; a clock set back since never makes it longer than a day. */
export const chatSendDeadline = (row: ChatOutboxRow, now: number) =>
  Math.min(row.attemptAt, now) + CHAT_SEND_DAY_MS;

/**
 * The bubble a row shows. Queued: `waiting` while offline or once an attempt went unanswered,
 * else `sending`; never `failed` before its day is over.
 */
export function chatOutboxPending(row: ChatOutboxRow, waiting: boolean): ChatPendingMessage {
  const status =
    row.state === "failed"
      ? "failed"
      : row.state === "sent"
        ? "sent"
        : waiting
          ? "waiting"
          : "sending";
  return {
    clientMessageId: row.clientMessageId,
    body: row.body,
    mentions: row.mentions,
    ...(row.attachments === undefined ? {} : { attachments: row.attachments }),
    ...(row.replyToSeq === undefined ? {} : { replyToSeq: row.replyToSeq }),
    createdAt: row.createdAt,
    status,
    failure: row.state === "failed" ? ((row.failure ?? "failed") as ChatFailure) : null,
    queued: true,
    ...(row.state !== "sent" && row.maybeSent ? { maybeSent: true } : {}),
    ...(row.seq === undefined ? {} : { seq: row.seq }),
  };
}
