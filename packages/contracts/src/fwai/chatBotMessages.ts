import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { IsoDateTime, ThreadId } from "../baseSchemas.ts";
import { ChatSeq } from "./chat.ts";
import { ChatBotProgressRound, RelayChatBotProgressRequest } from "./chatBotProgress.ts";
import {
  ChatBot,
  ChatBotDeliveryId,
  ChatBotEnvelope,
  ChatBotFireKey,
  ChatBotFirePausedReason,
  ChatBotId,
  ChatBotSchedule,
  ChatBotScheduleId,
  ChatBotSchedulePrompt,
  RelayChatBotCloseRequest,
  RelayChatBotDeliveryStateRequest,
  RelayChatBotFireRequest,
  RelayChatBotReplyRequest,
  RelayChatBotScheduleUpsertRequest,
  RelayChatBotStatusRequest,
} from "./chatBots.ts";
import { defineRelayMessageType } from "./relayMessages.ts";

// fwai: group AIs and group tasks on the message channel. The relay holds the group's side
// (bots, deliveries, chains, the task mirror and whether a task may run); the computer a bot
// runs on holds its runs and its tasks. Bodies reuse the HTTP requests they replace.

export const CHAT_BOT_MESSAGES_FEATURE = "chatBotMessages";
const DAY_SECONDS = 24 * 60 * 60;
/** Each list in a report; a full report still fits one message. */
export const CHAT_BOT_REPORT_LIST_MAX = 1_000;
export const CHAT_BOT_REPORT_KEY = "report";

/** Key of every message about one group task. */
export const chatBotScheduleKey = (schedule: {
  readonly botId: string;
  readonly scheduleId: string;
}): string => `${schedule.botId}/${schedule.scheduleId}`;
export const chatBotReplyPostedKey = (deliveryId: string): string => `${deliveryId}/reply`;
export const chatBotProgressPostedKey = (deliveryId: string, round: string): string =>
  `${deliveryId}/progress/${round}`;

const defineEvent = <A>(type: string, body: Schema.Codec<A, unknown>) =>
  defineRelayMessageType({
    type,
    body,
    latest: false,
    maxTtlSeconds: DAY_SECONDS,
    feature: CHAT_BOT_MESSAGES_FEATURE,
  });

const defineLatest = <A>(type: string, body: Schema.Codec<A, unknown>) =>
  defineRelayMessageType({ type, body, latest: true, feature: CHAT_BOT_MESSAGES_FEATURE });

// Relay → computer.

/**
 * A wake-up of a bot, the only way one reaches the computer; key `deliveryId`. The relay packs
 * the envelope to fit `RELAY_MESSAGES_MAX_BODY_BYTES`, as it packs context to its limits.
 */
export const ChatBotDeliveryBody = Schema.Struct({ envelope: ChatBotEnvelope });
export type ChatBotDeliveryBody = typeof ChatBotDeliveryBody.Type;
export const ChatBotDeliveryMessage = defineEvent("chatBot.delivery", ChatBotDeliveryBody);

export const ChatBotDeliveryEndReason = Schema.Literals([
  "cancelled",
  "chain_stopped",
  "bot_paused",
  "bot_removed",
  "trigger_changed",
  "expired",
]);
export type ChatBotDeliveryEndReason = typeof ChatBotDeliveryEndReason.Type;

/** The relay ended a delivery the computer may still run: stop it, post nothing more. */
export const ChatBotDeliveryEndedBody = Schema.Struct({
  deliveryId: ChatBotDeliveryId,
  botId: ChatBotId,
  reason: ChatBotDeliveryEndReason,
});
export type ChatBotDeliveryEndedBody = typeof ChatBotDeliveryEndedBody.Type;
export const ChatBotDeliveryEndedMessage = defineLatest(
  "chatBot.deliveryEnded",
  ChatBotDeliveryEndedBody,
);

/**
 * A reply or progress the computer sent is in the group as `seq`; key
 * `chatBotReplyPostedKey` or `chatBotProgressPostedKey`.
 */
export const ChatBotDeliveryPostedBody = Schema.Struct({
  deliveryId: ChatBotDeliveryId,
  kind: Schema.Literals(["reply", "progress"]),
  /** Progress only. */
  round: Schema.optionalKey(ChatBotProgressRound),
  seq: ChatSeq,
}).check(
  Schema.makeFilter((body) =>
    body.kind === "progress"
      ? body.round !== undefined || "progress names its round"
      : body.round === undefined || "a reply has no round",
  ),
);
export type ChatBotDeliveryPostedBody = typeof ChatBotDeliveryPostedBody.Type;
export const ChatBotDeliveryPostedMessage = defineLatest(
  "chatBot.deliveryPosted",
  ChatBotDeliveryPostedBody,
);

/** A bot of this computer as the relay holds it; null once it is gone. Key `botId`. */
export const ChatBotBotBody = Schema.Struct({ botId: ChatBotId, bot: Schema.NullOr(ChatBot) });
export type ChatBotBotBody = typeof ChatBotBotBody.Type;
export const ChatBotBotMessage = defineLatest("chatBot.bot", ChatBotBotBody);

/** A group task as the group sees it (confirmation included); null once it is gone. */
export const ChatBotScheduleStateBody = Schema.Struct({
  botId: ChatBotId,
  scheduleId: ChatBotScheduleId,
  schedule: Schema.NullOr(ChatBotSchedule),
});
export type ChatBotScheduleStateBody = typeof ChatBotScheduleStateBody.Type;
export const ChatBotScheduleStateMessage = defineLatest(
  "chatBot.scheduleState",
  ChatBotScheduleStateBody,
);

export const ChatBotFireOutcome = Schema.Literals([
  "fired",
  "accepted",
  "skipped",
  "paused",
  "deleted",
]);
export type ChatBotFireOutcome = typeof ChatBotFireOutcome.Type;

/**
 * The answer to `chatBot.scheduleFire`, outcomes as `RelayChatBotFireResponse`'s; `deleted`: the
 * task is gone from the group. What a `fired` run is told comes only as its `chatBot.delivery`.
 */
export const ChatBotScheduleFireResultBody = Schema.Struct({
  botId: ChatBotId,
  scheduleId: ChatBotScheduleId,
  fireKey: ChatBotFireKey,
  outcome: ChatBotFireOutcome,
  /** Required with `paused`. */
  reason: Schema.optionalKey(ChatBotFirePausedReason),
  /** Required with `fired`. */
  deliveryId: Schema.optionalKey(ChatBotDeliveryId),
  envelope: Schema.optionalKey(Schema.Never),
}).check(
  Schema.makeFilter((body) => {
    if (body.outcome === "fired" && body.deliveryId === undefined)
      return "fired names its delivery";
    if (body.outcome === "paused" && body.reason === undefined) return "paused says why";
    return true;
  }),
);
export type ChatBotScheduleFireResultBody = typeof ChatBotScheduleFireResultBody.Type;
export const ChatBotScheduleFireResultMessage = defineEvent(
  "chatBot.scheduleFireResult",
  ChatBotScheduleFireResultBody,
);

// Computer → relay.

/**
 * Where a delivery stands on the computer, whole: `background` left out is none, as null is. Key
 * `deliveryId`. Of the `running` ones, only the start of its model carries `threadId`: the relay
 * checks it all again, and cancels and refuses `closed` one that may not run.
 */
export const ChatBotDeliveryStateBody = Schema.Struct({
  deliveryId: ChatBotDeliveryId,
  ...RelayChatBotDeliveryStateRequest.fields,
});
export type ChatBotDeliveryStateBody = typeof ChatBotDeliveryStateBody.Type;
export const ChatBotDeliveryStateMessage = defineLatest(
  "chatBot.deliveryState",
  ChatBotDeliveryStateBody,
);

/** A turn's answer while the delivery goes on; it wakes nobody. Key `deliveryId`. */
export const ChatBotProgressBody = Schema.Struct({
  deliveryId: ChatBotDeliveryId,
  ...RelayChatBotProgressRequest.fields,
});
export type ChatBotProgressBody = typeof ChatBotProgressBody.Type;
export const ChatBotProgressMessage = defineEvent("chatBot.progress", ChatBotProgressBody);

/** The final reply, which ends the delivery. Key `deliveryId`. */
export const ChatBotReplyBody = Schema.Struct({
  deliveryId: ChatBotDeliveryId,
  body: RelayChatBotReplyRequest.fields.body,
  attachmentIds: RelayChatBotReplyRequest.fields.attachmentIds,
  mentionBotIds: Schema.optionalKey(RelayChatBotReplyRequest.fields.mentionBotIds),
});
export type ChatBotReplyBody = typeof ChatBotReplyBody.Type;
export const ChatBotReplyMessage = defineEvent("chatBot.reply", ChatBotReplyBody);

/** Ends a delivery whose last progress was its answer. Key `deliveryId`. */
export const ChatBotCloseBody = Schema.Struct({
  deliveryId: ChatBotDeliveryId,
  ...RelayChatBotCloseRequest.fields,
});
export type ChatBotCloseBody = typeof ChatBotCloseBody.Type;
export const ChatBotCloseMessage = defineEvent("chatBot.close", ChatBotCloseBody);

/** A bot's thread was archived or deleted (`invalid`), or its owner unbound it. Key `botId`. */
export const ChatBotBotStatusBody = Schema.Struct({
  botId: ChatBotId,
  threadId: ThreadId,
  ...RelayChatBotStatusRequest.fields,
});
export type ChatBotBotStatusBody = typeof ChatBotBotStatusBody.Type;
export const ChatBotBotStatusMessage = defineLatest("chatBot.botStatus", ChatBotBotStatusBody);

/**
 * A task's mirror, whole, so its prompt is always there. A change an AI makes inside its turn
 * stays on the synchronous HTTP call.
 */
export const ChatBotScheduleMirrorUpsert = RelayChatBotScheduleUpsertRequest.mapFields(
  (fields) => ({ ...Struct.omit(fields, ["requestDeliveryId"]), prompt: ChatBotSchedulePrompt }),
);
export type ChatBotScheduleMirrorUpsert = typeof ChatBotScheduleMirrorUpsert.Type;

/**
 * The computer's task as it is now. `base`: the group's version it last saw (`updatedAt` of its
 * `chatBot.scheduleState`), null when it saw none; `upsert` null: deleted.
 */
export const ChatBotScheduleMirrorBody = Schema.Struct({
  botId: ChatBotId,
  scheduleId: ChatBotScheduleId,
  base: Schema.NullOr(Schema.Struct({ updatedAt: IsoDateTime })),
  upsert: Schema.NullOr(ChatBotScheduleMirrorUpsert),
});
export type ChatBotScheduleMirrorBody = typeof ChatBotScheduleMirrorBody.Type;
export const ChatBotScheduleMirrorMessage = defineLatest(
  "chatBot.scheduleMirror",
  ChatBotScheduleMirrorBody,
);

/** A task is due; answered by `chatBot.scheduleFireResult`. */
export const ChatBotScheduleFireBody = Schema.Struct({
  botId: ChatBotId,
  scheduleId: ChatBotScheduleId,
  ...RelayChatBotFireRequest.fields,
});
export type ChatBotScheduleFireBody = typeof ChatBotScheduleFireBody.Type;
export const ChatBotScheduleFireMessage = defineEvent(
  "chatBot.scheduleFire",
  ChatBotScheduleFireBody,
);

/**
 * What the computer holds, so the relay sends what it misses; key `CHAT_BOT_REPORT_KEY`. A computer
 * holding more than a list takes sends the first ones: what the relay sends again it already has.
 */
export const ChatBotReportBody = Schema.Struct({
  botIds: Schema.Array(ChatBotId).check(Schema.isMaxLength(CHAT_BOT_REPORT_LIST_MAX)),
  openDeliveryIds: Schema.Array(ChatBotDeliveryId).check(
    Schema.isMaxLength(CHAT_BOT_REPORT_LIST_MAX),
  ),
  scheduleKeys: Schema.Array(
    Schema.Struct({ botId: ChatBotId, scheduleId: ChatBotScheduleId }),
  ).check(Schema.isMaxLength(CHAT_BOT_REPORT_LIST_MAX)),
});
export type ChatBotReportBody = typeof ChatBotReportBody.Type;
export const ChatBotReportMessage = defineLatest("chatBot.report", ChatBotReportBody);

/** What a computer accepts while the feature is open. */
export const CHAT_BOT_MESSAGES_TO_ENVIRONMENT = [
  ChatBotDeliveryMessage,
  ChatBotDeliveryEndedMessage,
  ChatBotDeliveryPostedMessage,
  ChatBotBotMessage,
  ChatBotScheduleStateMessage,
  ChatBotScheduleFireResultMessage,
] as const;

export const CHAT_BOT_MESSAGES_FROM_ENVIRONMENT = [
  ChatBotDeliveryStateMessage,
  ChatBotProgressMessage,
  ChatBotReplyMessage,
  ChatBotCloseMessage,
  ChatBotBotStatusMessage,
  ChatBotScheduleMirrorMessage,
  ChatBotScheduleFireMessage,
  ChatBotReportMessage,
] as const;

export const CHAT_BOT_MESSAGE_TYPES = [
  ...CHAT_BOT_MESSAGES_TO_ENVIRONMENT,
  ...CHAT_BOT_MESSAGES_FROM_ENVIRONMENT,
] as const;
