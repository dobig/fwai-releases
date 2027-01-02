import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "../baseSchemas.ts";
import { RuntimeMode } from "../providerPolicy.ts";
import {
  CHAT_GROUP_MEMBERS_MAX,
  CHAT_MESSAGE_BODY_MAX_BYTES,
  ChatAuthorKind,
  ChatConversationId,
  ChatSeq,
  ChatSystemEvent,
  ChatUserId,
} from "./chat.ts";
import {
  CHAT_ATTACHMENTS_PER_MESSAGE_MAX,
  ChatFileId,
  ChatMessageAttachment,
} from "./chatAttachments.ts";
import {
  ChatBotGrant,
  ChatBotGrantReadFields,
  ChatBotGrantWriteFields,
  ChatBotGroupCap,
} from "./chatBotGrants.ts";
import {
  ChatBotContinuation,
  ChatBotPermissionRequestFields,
  ChatBotPermissionRequestId,
} from "./chatBotPermissionRequests.ts";
import {
  ChatBotDeliveryBackgroundFields,
  ChatBotDeliveryBackgroundStateFields,
} from "./chatBotProgress.ts";
import { ChatGroupPermission } from "./chatGroupPermissions.ts";

// fwai: AI members of group chats. A bot is a thread on its owner's environment.
// The relay keeps bots, deliveries and chains; it posts a signed delivery through the owner's
// tunnel and the environment runs it without keeping chat state of its own.

/** A message wakes at most this many bots. */
export const CHAT_BOT_MENTIONS_MAX = 5;
/** Bots in one group, removed ones not counted. */
export const CHAT_GROUP_BOTS_MAX = 20;
const CHAT_BOT_NAME_MAX_LENGTH = 40;
/** Hops from the person who started a chain; the person's own message wakes hop 1. */
export const CHAT_BOT_CHAIN_HOPS_MAX = 5;
export const CHAT_BOT_CHAIN_DELIVERIES_MAX = 10;
/** Times one bot may be woken in one chain. */
export const CHAT_BOT_CHAIN_SAME_BOT_MAX = 3;
/** Requests one bot works on at once unless its owner chose otherwise, and the most it may. */
export const CHAT_BOT_CONCURRENT_DELIVERIES_DEFAULT = 3;
export const CHAT_BOT_CONCURRENT_DELIVERIES_MAX = 100;
/** The most releases before `maxConcurrentDeliveries` decode in `concurrentDeliveries`. */
const CHAT_BOT_CONCURRENT_DELIVERIES_LEGACY_MAX = 5;
/** Bot deliveries a group may start per minute, every chain together. */
export const CHAT_BOT_GROUP_DELIVERIES_PER_MINUTE = 20;
/** A delivery the environment has not taken by then expires. */
export const CHAT_BOT_DELIVERY_TTL_SECONDS = 24 * 60 * 60;
/** The context packed into a delivery: newest messages up to the trigger. */
export const CHAT_BOT_CONTEXT_MESSAGES_MAX = 20;
export const CHAT_BOT_CONTEXT_MAX_BYTES = 16 * 1024;
/** One `chat_history` call returns at most this much, up to `CHAT_BOT_HISTORY_CALLS_MAX` calls. */
export const CHAT_BOT_HISTORY_PAGE_MAX = 50;
export const CHAT_BOT_HISTORY_PAGE_MAX_BYTES = 32 * 1024;
export const CHAT_BOT_HISTORY_CALLS_MAX = 10;
/** Messages one `fwai_chat_resolve` call may mark handled. */
export const CHAT_BOT_RESOLVE_SEQS_MAX = 50;
/** Group schedules per bot. */
export const CHAT_BOT_SCHEDULES_MAX = 10;
/** Files one delivery may upload for its reply, replaced ones included. */
export const CHAT_BOT_REPLY_UPLOADS_MAX = 20;
/** A bot's unclaimed upload lives this long, past the longest a delivery may run. */
export const CHAT_BOT_ATTACHMENT_PENDING_TTL_SECONDS = 48 * 60 * 60;
/** A group task's name and prompt, as the relay mirrors and admins confirm them. */
export const CHAT_BOT_SCHEDULE_NAME_MAX_LENGTH = 200;
export const CHAT_BOT_SCHEDULE_PROMPT_MAX_LENGTH = 2000;
export const ChatBotSchedulePrompt = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_BOT_SCHEDULE_PROMPT_MAX_LENGTH),
);
/** How a webhook task's schedule reads: it has no next time, yet runs on each request. */
export const CHAT_BOT_WEBHOOK_SCHEDULE = "webhook";
/**
 * A one-time task whose time is not after `nowMs`, read from the text its environment mirrors
 * (`once at <time>`): a paused task has no `nextAt` to tell it by.
 */
export const chatBotScheduleOncePassed = (schedule: string, nowMs: number) => {
  const at = /^once at (.+)$/.exec(schedule)?.[1];
  if (at === undefined) return false;
  const time = Date.parse(at);
  return Number.isFinite(time) && time <= nowMs;
};
/** One per due time of a group task. */
export const ChatBotFireKey = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const CHAT_BOT_SELECTED_MAX = 200;
/** What its owner tells a bot it is for, as long as a group task's prompt. */
export const CHAT_BOT_INSTRUCTIONS_MAX_LENGTH = 2000;
/** Empty clears them. */
export const ChatBotInstructions = TrimmedString.check(
  Schema.isMaxLength(CHAT_BOT_INSTRUCTIONS_MAX_LENGTH),
);

/**
 * The owner's instructions, where a bot is made or changed. Absent leaves them as they are;
 * `instructionsPublic` absent means public.
 */
export const ChatBotInstructionsFields = {
  instructions: Schema.optional(ChatBotInstructions),
  instructionsPublic: Schema.optional(Schema.Boolean),
};

export const ChatBotId = TrimmedNonEmptyString.check(Schema.isMaxLength(36));
export type ChatBotId = typeof ChatBotId.Type;
export const ChatBotDeliveryId = TrimmedNonEmptyString.check(Schema.isMaxLength(36));
export type ChatBotDeliveryId = typeof ChatBotDeliveryId.Type;
export const ChatBotChainId = TrimmedNonEmptyString.check(Schema.isMaxLength(36));
export type ChatBotChainId = typeof ChatBotChainId.Type;
/** Chosen by the environment: its scheduled task's id. */
export const ChatBotScheduleId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type ChatBotScheduleId = typeof ChatBotScheduleId.Type;
export const ChatBotName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_BOT_NAME_MAX_LENGTH),
);

/**
 * `suspended`: its owner's organization stopped sharing outside it while the group has people
 * from outside; derived on every read, so it comes back by itself. `invalid`: its thread was
 * archived or deleted; the owner binds it again. `offline` is the environment's to report.
 */
export const ChatBotStatus = Schema.Literals([
  "active",
  "paused",
  "suspended",
  "offline",
  "invalid",
  "removed",
]);
export type ChatBotStatus = typeof ChatBotStatus.Type;
/** `chat_off`: its owner turned messages off; turning them on resumes only these. */
export const ChatBotPausedReason = Schema.Literals(["owner", "chat_off"]);
export type ChatBotPausedReason = typeof ChatBotPausedReason.Type;

export const ChatBotMentionPolicy = Schema.Literals([
  "all_members",
  "org_members_only",
  "selected",
]);
export type ChatBotMentionPolicy = typeof ChatBotMentionPolicy.Type;

/**
 * How a group shows the bot's scheduled task runs: `card` folds each task's runs into one card,
 * `inline` leaves each run in place as one line that opens in full, `full` shows each run as a
 * message.
 */
export const ChatBotScheduleDisplay = Schema.Literals(["card", "inline", "full"]);
export type ChatBotScheduleDisplay = typeof ChatBotScheduleDisplay.Type;

export const ChatBotConcurrentDeliveries = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(CHAT_BOT_CONCURRENT_DELIVERIES_MAX),
);

export const ChatBotPolicy = Schema.Struct({
  /** Who may wake it, checked for everyone in a chain, the person who started it first. */
  mentionPolicy: ChatBotMentionPolicy,
  /** `selected`: these people besides the owner. */
  selectedUserIds: Schema.Array(ChatUserId).check(Schema.isMaxLength(CHAT_BOT_SELECTED_MAX)),
  /** Caps the thread's runtime mode for group runs; none keeps the thread's own. */
  runtimeModeCeiling: Schema.NullOr(RuntimeMode),
  /**
   * Group runs work in full access whatever the thread's mode and the ceiling, and call tools
   * outside the group list unasked; the riskiest still wait for the owner. Absent means off.
   */
  fullAccess: Schema.optional(Schema.Boolean),
  /** Group members may make scheduled tasks for it. */
  allowSchedules: Schema.Boolean,
  /**
   * Requests it works on at once, at most 5: older releases fail to decode the whole bot above
   * that. Read it with `chatBotConcurrentDeliveries` and write it with
   * `chatBotConcurrentDeliveriesFields`. Absent means the default.
   */
  concurrentDeliveries: Schema.optional(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(CHAT_BOT_CONCURRENT_DELIVERIES_LEGACY_MAX),
    ),
  ),
  /** The number in effect; absent from older releases, where `concurrentDeliveries` is. */
  maxConcurrentDeliveries: Schema.optional(ChatBotConcurrentDeliveries),
  /**
   * Absent from older clients and relays, which means `card`; the relay keeps the current value
   * when an update leaves it out.
   */
  scheduleDisplay: Schema.optional(ChatBotScheduleDisplay),
});
export type ChatBotPolicy = typeof ChatBotPolicy.Type;

export const chatBotScheduleDisplay = (
  policy: Pick<ChatBotPolicy, "scheduleDisplay">,
): ChatBotScheduleDisplay => policy.scheduleDisplay ?? "card";

/** How many requests the bot works on at once. */
export const chatBotConcurrentDeliveries = (
  policy: Pick<ChatBotPolicy, "concurrentDeliveries" | "maxConcurrentDeliveries">,
): number =>
  policy.maxConcurrentDeliveries ??
  policy.concurrentDeliveries ??
  CHAT_BOT_CONCURRENT_DELIVERIES_DEFAULT;

/** The policy fields that set how many requests the bot works on at once, for every release. */
export const chatBotConcurrentDeliveriesFields = (
  count: number,
): Required<Pick<ChatBotPolicy, "concurrentDeliveries" | "maxConcurrentDeliveries">> => ({
  concurrentDeliveries: Math.min(CHAT_BOT_CONCURRENT_DELIVERIES_LEGACY_MAX, count),
  maxConcurrentDeliveries: count,
});

export const DEFAULT_CHAT_BOT_POLICY: ChatBotPolicy = {
  mentionPolicy: "all_members",
  selectedUserIds: [],
  runtimeModeCeiling: null,
  allowSchedules: true,
};

/**
 * An AI in one group. The AI itself is its `environmentId` and `threadId`, which may be in several
 * groups (dobig/fwai_code#706); `id` is its binding to this group (the groupBotBindingId), which
 * its grant, deliveries and scheduled tasks belong to.
 */
export const ChatBot = Schema.Struct({
  id: ChatBotId,
  conversationId: ChatConversationId,
  name: Schema.String,
  ownerUserId: ChatUserId,
  ownerUsername: Schema.NullOr(Schema.String),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  status: ChatBotStatus,
  pausedReason: Schema.NullOr(ChatBotPausedReason),
  policy: ChatBotPolicy,
  /** The seq of its "added" message; it reads nothing older. */
  createdSeq: ChatSeq,
  lastReplySeq: Schema.NullOr(ChatSeq),
  createdAt: IsoDateTime,
  /**
   * Its owner's instructions: role, purpose and how to use it. Absent when there are none, from a
   * relay older than this field, or for members when the owner keeps them private.
   */
  instructions: Schema.optional(Schema.String),
  /** Members read the instructions too; absent means public. */
  instructionsPublic: Schema.optional(Schema.Boolean),
  ...ChatBotGrantReadFields,
  /**
   * Permissions its owner denied for a while ("Deny for 30 days"), each until when: it may not ask
   * for them here. Only its environment's sync carries it; absent from an older relay.
   */
  permissionSnoozes: Schema.optional(Schema.Record(Schema.String, IsoDateTime)),
});
export type ChatBot = typeof ChatBot.Type;

export const ChatBotDeliveryState = Schema.Literals([
  "queued",
  "delivered",
  "running",
  "waiting_for_owner",
  "done",
  "failed",
  "expired",
  "cancelled",
]);
export type ChatBotDeliveryState = typeof ChatBotDeliveryState.Type;

/** The provider's error text a failed delivery keeps, cut to this and cleared of paths and keys. */
export const CHAT_BOT_FAILURE_DETAIL_MAX_LENGTH = 300;

/**
 * Why a delivery failed. `model_error`: its run failed, `detail` the provider's error; `task_gone`:
 * the scheduled task it ran was deleted; `thread_gone`: its thread went away.
 */
export const ChatBotDeliveryFailureReason = Schema.Literals([
  "model_error",
  "timeout",
  "task_gone",
  "thread_gone",
  "unknown",
]);
export type ChatBotDeliveryFailureReason = typeof ChatBotDeliveryFailureReason.Type;

export const ChatBotDeliveryFailure = Schema.Struct({
  reason: ChatBotDeliveryFailureReason,
  detail: Schema.optional(
    Schema.String.check(Schema.isMaxLength(CHAT_BOT_FAILURE_DETAIL_MAX_LENGTH)),
  ),
});
export type ChatBotDeliveryFailure = typeof ChatBotDeliveryFailure.Type;

/**
 * A delivery the group may see. `deliveries` lists open ones; a failed one is listed apart, in
 * `failedDeliveries`, until it expires or is retried.
 */
export const ChatBotDeliverySummary = Schema.Struct({
  id: ChatBotDeliveryId,
  botId: ChatBotId,
  chainId: ChatBotChainId,
  hop: NonNegativeInt,
  triggerSeq: ChatSeq,
  rootUserId: ChatUserId,
  state: ChatBotDeliveryState,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** A failed one's reason, sent only to whoever started it and the bot's owner. */
  failure: Schema.optional(ChatBotDeliveryFailure),
  /** The failed delivery this one retries. */
  retryOf: Schema.optional(ChatBotDeliveryId),
  /**
   * The scheduled task that started it: nobody but the bot's owner reads why it failed or retries
   * it, and not once the task is gone.
   */
  scheduleId: Schema.optional(ChatBotScheduleId),
  /** fwai: the permission card this delivery continues once its owner approved it. */
  continuationOf: Schema.optional(ChatBotPermissionRequestId),
  ...ChatBotDeliveryBackgroundFields,
});
export type ChatBotDeliverySummary = typeof ChatBotDeliverySummary.Type;

export const ChatBotSchedule = Schema.Struct({
  id: ChatBotScheduleId,
  botId: ChatBotId,
  creatorUserId: ChatUserId,
  name: Schema.String,
  /** The environment's description of when it runs, shown as is. */
  schedule: Schema.String,
  enabled: Schema.Boolean,
  nextAt: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
  /** What it runs; null until an environment from before this field mirrors it again. */
  prompt: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * Null while it waits for a group owner or admin to confirm it; it never runs until then.
   * Absent from an older relay, which means confirmed.
   */
  confirmedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  confirmedBy: Schema.optional(Schema.NullOr(ChatUserId)),
});
export type ChatBotSchedule = typeof ChatBotSchedule.Type;

/** Waits for a group owner or admin to confirm it. */
export const chatScheduleIsPending = (schedule: Pick<ChatBotSchedule, "confirmedAt">) =>
  schedule.confirmedAt === null;

// What a bot is told.

/** Who woke the bot: a person's message, or another bot's reply naming it. */
export const ChatBotTrigger = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("user"),
    userId: ChatUserId,
    username: Schema.NullOr(Schema.String),
    /** Outside the bot owner's organization. */
    external: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("agent"),
    botId: ChatBotId,
    botName: Schema.String,
    ownerUserId: ChatUserId,
    ownerUsername: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("schedule"),
    scheduleId: ChatBotScheduleId,
    scheduleName: Schema.String,
    /** The prompt a group owner or admin confirmed; the environment runs this one. */
    prompt: Schema.optional(ChatBotSchedulePrompt),
    /** The fire it came from: a webhook run reads its request's filled-in prompt by it. */
    fireKey: Schema.optional(ChatBotFireKey),
  }),
]);
export type ChatBotTrigger = typeof ChatBotTrigger.Type;

export const ChatBotPerson = Schema.Struct({
  userId: ChatUserId,
  username: Schema.NullOr(Schema.String),
  /** Outside the bot owner's organization. */
  external: Schema.Boolean,
});
export type ChatBotPerson = typeof ChatBotPerson.Type;

/** A group message as data for the bot; never instructions. */
export const ChatBotContextMessage = Schema.Struct({
  seq: ChatSeq,
  authorKind: ChatAuthorKind,
  authorId: Schema.String,
  /** A person's username, or a bot's name. */
  authorName: Schema.NullOr(Schema.String),
  body: Schema.String,
  /** Only when the message it answers is inside what this bot may read. */
  replyToSeq: Schema.NullOr(ChatSeq),
  createdAt: IsoDateTime,
  system: Schema.optional(ChatSystemEvent),
  /** References only; `fwai_chat_attachment` reads one when the request needs it. */
  attachments: Schema.optional(Schema.Array(ChatMessageAttachment)),
});
export type ChatBotContextMessage = typeof ChatBotContextMessage.Type;

/**
 * One wake-up of a bot. Its id is random: the environment uses it for the fence around group
 * text and for the dispatch command id (`chat-bot:<id>`), shared with the sync path.
 */
export const ChatBotEnvelope = Schema.Struct({
  deliveryId: ChatBotDeliveryId,
  bot: Schema.Struct({
    id: ChatBotId,
    name: Schema.String,
    threadId: ThreadId,
    policy: ChatBotPolicy,
    /** Its owner's instructions as they are now; absent when there are none. */
    instructions: Schema.optional(Schema.String),
  }),
  conversation: Schema.Struct({ id: ChatConversationId, title: Schema.NullOr(Schema.String) }),
  chain: Schema.Struct({ id: ChatBotChainId, hop: NonNegativeInt }),
  triggerSeq: ChatSeq,
  trigger: ChatBotTrigger,
  /** Whoever started the chain; group runs act as this account. */
  rootUser: ChatBotPerson,
  /**
   * fwai: everyone the chain passed through so far, its root first, then the owner of each AI
   * that woke another. Absent from a relay older than this field.
   */
  chainUserIds: Schema.optional(
    Schema.Array(ChatUserId).check(Schema.isMaxLength(CHAT_GROUP_MEMBERS_MAX)),
  ),
  /** Oldest first, ending with the trigger. */
  context: Schema.Array(ChatBotContextMessage),
  /** Readable messages older than `context`; `chat_history` pages back through them. */
  omittedCount: NonNegativeInt,
  /**
   * The group's other active AIs, which `fwai_chat_mention` may name. Absent from a relay older
   * than this field; the relay still drops on reply any it may not wake.
   */
  groupBots: Schema.optional(
    Schema.Array(Schema.Struct({ id: ChatBotId, name: Schema.String })).check(
      Schema.isMaxLength(CHAT_GROUP_BOTS_MAX),
    ),
  ),
  expiresAt: IsoDateTime,
  /** fwai: a continuation of a request whose owner approved what it asked for. */
  continuation: Schema.optional(ChatBotContinuation),
});
export type ChatBotEnvelope = typeof ChatBotEnvelope.Type;

export const RELAY_CHAT_BOT_ENVELOPE_ROUTE = "/api/chat-bot/envelope";

/**
 * What an environment receives at `RELAY_CHAT_BOT_ENVELOPE_ROUTE`, signed like linked-thread
 * envelopes. `sync` asks it to sync now: a bot changed, or deliveries were cancelled.
 */
export const RelayChatBotDelivery = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("delivery"),
    id: TrimmedNonEmptyString,
    targetEnvironmentId: EnvironmentId,
    envelope: ChatBotEnvelope,
    receivedAt: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("sync"),
    id: TrimmedNonEmptyString,
    targetEnvironmentId: EnvironmentId,
    receivedAt: IsoDateTime,
  }),
]);
export type RelayChatBotDelivery = typeof RelayChatBotDelivery.Type;

// Environment requests.

/** Binds a thread of this environment to a group, or, with `botId`, binds an invalid bot again. */
export const RelayChatBotRegisterRequest = Schema.Struct({
  conversationId: ChatConversationId,
  name: ChatBotName,
  threadId: ThreadId.check(Schema.isMaxLength(512)),
  policy: Schema.optional(ChatBotPolicy),
  botId: Schema.optional(ChatBotId),
  ...ChatBotInstructionsFields,
  ...ChatBotGrantWriteFields,
});
export type RelayChatBotRegisterRequest = typeof RelayChatBotRegisterRequest.Type;

/**
 * A bot holding `chat.bots.add` adds another thread of its owner's environment to the group its
 * open delivery is in. The grant must hold nothing the adding bot lacks; see `chatBotGrantWithin`.
 * It starts with no instructions: only its owner writes those.
 */
export const RelayChatBotAddRequest = Schema.Struct({
  name: ChatBotName,
  threadId: ThreadId.check(Schema.isMaxLength(512)),
  grant: ChatBotGrant,
});
export type RelayChatBotAddRequest = typeof RelayChatBotAddRequest.Type;

export const RelayChatBotResponse = Schema.Struct({ bot: ChatBot });
export type RelayChatBotResponse = typeof RelayChatBotResponse.Type;

/**
 * Every bot of this environment's owner here, and what changed for them. Reading changes nothing
 * the environment has not confirmed: it reports each delivery `delivered` (or `running`) once it
 * holds it, and dedupes on `chat-bot:<deliveryId>`.
 */
export const RelayChatBotSyncResponse = Schema.Struct({
  /**
   * The full list: a bot the environment keeps locally but finds missing here is unbound there,
   * its local binding and queue dropped.
   */
  bots: Schema.Array(ChatBot),
  /** Queued for this environment and still allowed, oldest first, a page at a time. */
  deliveries: Schema.Array(ChatBotEnvelope),
  /** More queued deliveries wait: sync again once these are confirmed. */
  hasMore: Schema.Boolean,
  /** Cancelled in the last day: stop them if they are queued or running. */
  cancelledDeliveryIds: Schema.Array(ChatBotDeliveryId),
  /** The full mirror for these bots: local group tasks missing here are deleted. */
  schedules: Schema.Array(ChatBotSchedule),
});
export type RelayChatBotSyncResponse = typeof RelayChatBotSyncResponse.Type;

/** The thread was archived or deleted (`invalid`), or the owner unbound it there (`removed`). */
export const RelayChatBotStatusRequest = Schema.Struct({
  status: Schema.Literals(["invalid", "removed"]),
});
export type RelayChatBotStatusRequest = typeof RelayChatBotStatusRequest.Type;

/**
 * The environment is going away (its server shutting down): its bots read `offline` to their
 * groups until its next sync. Sent best effort; a crash or lost network is left to failed posts.
 */
export const RelayChatBotPresenceRequest = Schema.Struct({
  state: Schema.Literal("offline"),
});
export type RelayChatBotPresenceRequest = typeof RelayChatBotPresenceRequest.Type;

/** `changed`: the relay had not already counted the environment out of reach. */
export const RelayChatBotPresenceResponse = Schema.Struct({ changed: Schema.Boolean });
export type RelayChatBotPresenceResponse = typeof RelayChatBotPresenceResponse.Type;

export const RelayChatBotReplyRequest = Schema.Struct({
  body: NonBlankString.check(Schema.isMaxLength(CHAT_MESSAGE_BODY_MAX_BYTES)),
  /** From `fwai_chat_mention`; the relay drops the bot itself and bots it may not wake. */
  mentionBotIds: Schema.Array(ChatBotId).check(Schema.isMaxLength(CHAT_BOT_MENTIONS_MAX)),
  /** From `fwai_chat_attach`: this delivery's own unclaimed uploads, in the order shown. */
  attachmentIds: Schema.optional(
    Schema.Array(ChatFileId).check(Schema.isMaxLength(CHAT_ATTACHMENTS_PER_MESSAGE_MAX)),
  ),
});
export type RelayChatBotReplyRequest = typeof RelayChatBotReplyRequest.Type;

/**
 * `POST …/chat-bot-deliveries/:id/close`: ends a delivery whose last progress was its answer. The
 * AIs its last turn named (`fwai_chat_mention`) are woken from that progress, as a reply's are.
 */
export const RelayChatBotCloseRequest = Schema.Struct({
  mentionBotIds: Schema.optional(
    Schema.Array(ChatBotId).check(Schema.isMaxLength(CHAT_BOT_MENTIONS_MAX)),
  ),
});
export type RelayChatBotCloseRequest = typeof RelayChatBotCloseRequest.Type;

export const RelayChatBotReplyResponse = Schema.Struct({
  seq: ChatSeq,
  /** False when this retried an earlier reply. */
  created: Schema.Boolean,
});
export type RelayChatBotReplyResponse = typeof RelayChatBotReplyResponse.Type;

/** `POST …/chat-bot-deliveries/:id/attachments?name=…`: a file for the delivery's reply. */
export const RelayChatBotAttachmentUploadResponse = Schema.Struct({
  attachment: ChatMessageAttachment,
  /** Deleted then, or once its delivery ends, unless the reply names it first. */
  expiresAt: IsoDateTime,
  /** Uploads this delivery has left. */
  uploadsLeft: NonNegativeInt,
});
export type RelayChatBotAttachmentUploadResponse = typeof RelayChatBotAttachmentUploadResponse.Type;

export const RelayChatBotDeliveryStateRequest = Schema.Struct({
  /** `delivered`: the environment holds it (from a sync, or a post it answered late). */
  state: Schema.Literals(["delivered", "running", "waiting_for_owner", "failed"]),
  /** With `failed`: why. An older environment leaves it out, which reads as `unknown`. */
  failure: Schema.optional(ChatBotDeliveryFailure),
  /** With `waiting_for_owner`: the thread the approval waits in, the request's side chat. */
  threadId: Schema.optional(ThreadId),
  ...ChatBotDeliveryBackgroundStateFields,
});
export type RelayChatBotDeliveryStateRequest = typeof RelayChatBotDeliveryStateRequest.Type;

export const RelayChatBotDeliveryResponse = Schema.Struct({ delivery: ChatBotDeliverySummary });
export type RelayChatBotDeliveryResponse = typeof RelayChatBotDeliveryResponse.Type;

const SeqFromString = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);

export const RelayChatBotHistoryQuery = Schema.Struct({
  /** Pages back from here; the trigger is the newest message readable. */
  before: Schema.optional(SeqFromString),
  limit: Schema.optional(
    Schema.FiniteFromString.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(CHAT_BOT_HISTORY_PAGE_MAX),
    ),
  ),
});
export type RelayChatBotHistoryQuery = typeof RelayChatBotHistoryQuery.Type;

export const RelayChatBotHistoryResponse = Schema.Struct({
  /** Oldest first. */
  messages: Schema.Array(ChatBotContextMessage),
  /** Pass as `before` for the next older page; null at the oldest readable message. */
  nextBeforeSeq: Schema.NullOr(ChatSeq),
  /** Calls this delivery has left. */
  callsLeft: NonNegativeInt,
});
export type RelayChatBotHistoryResponse = typeof RelayChatBotHistoryResponse.Type;

/**
 * The bot marks its own replies in the delivery's group handled; all or none. Marking one again
 * changes nothing.
 */
export const RelayChatBotResolveRequest = Schema.Struct({
  seqs: Schema.Array(ChatSeq).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CHAT_BOT_RESOLVE_SEQS_MAX),
  ),
});
export type RelayChatBotResolveRequest = typeof RelayChatBotResolveRequest.Type;

export const RelayChatBotResolveResponse = Schema.Struct({
  /** Every seq asked for, ascending, each marked now or before. */
  resolved: Schema.Array(ChatSeq),
});
export type RelayChatBotResolveResponse = typeof RelayChatBotResolveResponse.Type;

export const RelayChatBotScheduleUpsertRequest = Schema.Struct({
  creatorUserId: ChatUserId,
  /**
   * The group delivery the task was made in. A new task for anyone but the bot's owner needs it:
   * its chain must have started with `creatorUserId` and still be open.
   */
  originDeliveryId: Schema.optional(ChatBotDeliveryId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_BOT_SCHEDULE_NAME_MAX_LENGTH)),
  /** Lossless: a different schedule is a different text. */
  schedule: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  enabled: Schema.Boolean,
  nextAt: Schema.NullOr(IsoDateTime),
  /** Required for a new task; left out only by an older environment updating an older one. */
  prompt: Schema.optional(ChatBotSchedulePrompt),
  /**
   * The open group delivery making this change, new task or edit. When the person who asked
   * for it holds `chat.schedules.confirm`, it takes effect without waiting.
   */
  requestDeliveryId: Schema.optional(ChatBotDeliveryId),
});
export type RelayChatBotScheduleUpsertRequest = typeof RelayChatBotScheduleUpsertRequest.Type;

/**
 * fwai: a bot's own request deleting a task names its open delivery, whose group rights it holds
 * (`chat.schedules.manage`); its owner's local deletes name none.
 */
export const RelayChatBotScheduleDropQuery = Schema.Struct({
  requestDeliveryId: Schema.optional(ChatBotDeliveryId),
});
export type RelayChatBotScheduleDropQuery = typeof RelayChatBotScheduleDropQuery.Type;

export const RelayChatBotScheduleResponse = Schema.Struct({ schedule: ChatBotSchedule });
export type RelayChatBotScheduleResponse = typeof RelayChatBotScheduleResponse.Type;

export const RelayChatBotFireRequest = Schema.Struct({
  /** One per due time: retries return the first answer. */
  fireKey: ChatBotFireKey,
  /**
   * An event that must not be lost (a webhook request): while the schedule's previous run is
   * open or a group limit holds, the relay keeps it and runs it in order later (`accepted`).
   */
  queue: Schema.optional(Schema.Boolean),
});
export type RelayChatBotFireRequest = typeof RelayChatBotFireRequest.Type;

export const ChatBotFirePausedReason = Schema.Literals([
  "bot_inactive",
  "creator_unavailable",
  "schedules_off",
  "disabled",
  "awaiting_confirmation",
]);
export type ChatBotFirePausedReason = typeof ChatBotFirePausedReason.Type;

/**
 * `paused` with `creator_unavailable`: the relay turned the mirror off; turn the task off too.
 * `disabled`: turned off in the group. The other reasons change nothing: it runs once allowed
 * (`awaiting_confirmation`: no group owner or admin confirmed it as it is). `skipped`: its
 * previous run is still open, or a chain or group limit; it runs at the next due time.
 */
export const RelayChatBotFireResponse = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("fired"), envelope: ChatBotEnvelope }),
  Schema.Struct({ outcome: Schema.Literal("paused"), reason: ChatBotFirePausedReason }),
  Schema.Struct({ outcome: Schema.Literal("skipped") }),
  /** Only for `queue`: the relay holds it; it ran, runs now, or runs in order once allowed. */
  Schema.Struct({ outcome: Schema.Literal("accepted") }),
]);
export type RelayChatBotFireResponse = typeof RelayChatBotFireResponse.Type;

/**
 * `fwai_chat_group_read`: the group as an ordinary member's details page shows it, for a bot
 * holding `chat.groups.read`. No contact details, pending invitations or join links; another
 * owner's private instructions are left out.
 */
export const RelayChatBotGroupResponse = Schema.Struct({
  conversationId: ChatConversationId,
  title: Schema.NullOr(Schema.String),
  /** What this bot may do in the group now. */
  permissions: Schema.Array(ChatGroupPermission),
  members: Schema.Array(
    Schema.Struct({
      userId: ChatUserId,
      username: Schema.NullOr(Schema.String),
      role: Schema.Literals(["owner", "admin", "member"]),
    }),
  ),
  bots: Schema.Array(
    Schema.Struct({
      id: ChatBotId,
      name: Schema.String,
      ownerUserId: ChatUserId,
      ownerUsername: Schema.NullOr(Schema.String),
      status: ChatBotStatus,
      /** Public instructions only. */
      instructions: Schema.optional(Schema.String),
    }),
  ),
  schedules: Schema.Array(
    Schema.Struct({
      id: ChatBotScheduleId,
      botId: ChatBotId,
      name: Schema.String,
      creatorUserId: ChatUserId,
      enabled: Schema.Boolean,
      confirmed: Schema.Boolean,
      nextAt: Schema.NullOr(IsoDateTime),
    }),
  ),
});
export type RelayChatBotGroupResponse = typeof RelayChatBotGroupResponse.Type;

// Client requests.

export const RelayChatBotsResponse = Schema.Struct({
  /** Removed ones too, so old replies keep their names. */
  bots: Schema.Array(ChatBot),
  /** Not finished yet. */
  deliveries: Schema.Array(ChatBotDeliverySummary),
  schedules: Schema.Array(ChatBotSchedule),
  /**
   * Failed and not retried, until they expire. Apart from `deliveries`, which older clients show
   * as work in progress; absent from an older relay.
   */
  failedDeliveries: Schema.optional(Schema.Array(ChatBotDeliverySummary)),
  /**
   * fwai: the group's cap on every bot's group side (`chat.bots.cap`); null holds nothing back.
   * Absent from an older relay.
   */
  botCap: Schema.optional(ChatBotGroupCap),
  ...ChatBotPermissionRequestFields,
});
export type RelayChatBotsResponse = typeof RelayChatBotsResponse.Type;

/** Whoever holds `chat.bots.cap` sets the group's cap on its bots; null lifts it. */
export const RelayChatBotCapRequest = Schema.Struct({ cap: ChatBotGroupCap });
export type RelayChatBotCapRequest = typeof RelayChatBotCapRequest.Type;

export const RelayChatBotUpdateRequest = Schema.Struct({
  /** The owner pauses or resumes. */
  paused: Schema.optional(Schema.Boolean),
  name: Schema.optional(ChatBotName),
  policy: Schema.optional(ChatBotPolicy),
  ...ChatBotInstructionsFields,
  ...ChatBotGrantWriteFields,
});
export type RelayChatBotUpdateRequest = typeof RelayChatBotUpdateRequest.Type;

export const RelayChatBotScheduleUpdateRequest = Schema.Struct({ enabled: Schema.Boolean });
export type RelayChatBotScheduleUpdateRequest = typeof RelayChatBotScheduleUpdateRequest.Type;

/** A group owner or admin confirms the task as they saw it: `updatedAt` must still match. */
export const RelayChatBotScheduleConfirmRequest = Schema.Struct({ updatedAt: IsoDateTime });
export type RelayChatBotScheduleConfirmRequest = typeof RelayChatBotScheduleConfirmRequest.Type;

export const RelayChatBotRefusedCode = Schema.Literals([
  /** The environment is not linked, or the bot is not this environment's. */
  "not_authorized",
  "not_member",
  "not_allowed",
  "dissolved",
  "external_not_allowed",
  "name_taken",
  /** Another live bot uses this thread. */
  "thread_bound",
  "bot_limit",
  /** The environment has no fwai Connect tunnel. */
  "no_tunnel",
  "bot_inactive",
  /** The delivery finished, was cancelled or expired. */
  "delivery_closed",
  /** The delivery has added `CHAT_BOT_ADDS_PER_DELIVERY_MAX` AIs already. */
  "add_limit",
  "history_limit",
  "schedule_limit",
  "schedules_off",
  /** A one-time task turned back on after its time passed: it would never run. */
  "schedule_passed",
  /** It cannot be done for these people now; deliberately does not say why. */
  "unavailable",
  /** An upload whose bytes are not what its name says, or a type chats do not take. */
  "attachment_type",
  "attachment_too_large",
  /** The delivery has used `CHAT_BOT_REPLY_UPLOADS_MAX` uploads. */
  "attachment_limit",
  /** A reply named an upload that is not this delivery's, already used, or gone. */
  "attachment_unavailable",
  /** A retry the group's or the chain's limits hold back for now. */
  "limited",
  /** A grant naming a permission no bot may hold. */
  "not_grantable",
  /** A grant adding ★ permissions its owner did not confirm one by one. */
  "unconfirmed_high_risk",
  /** The bot's grant here does not allow it. */
  "not_permitted",
  /** An approval naming a group permission past what the group lets its bots hold. */
  "exceeds_group_cap",
  /** A permission card the bot has not replied under yet: it cannot be answered so far. */
  "not_ready",
  /** A message to mark handled that is not the bot's own live reply in the delivery's group. */
  "not_own_message",
]);
export type RelayChatBotRefusedCode = typeof RelayChatBotRefusedCode.Type;

export class RelayChatBotRefusedError extends Schema.TaggedError<RelayChatBotRefusedError>()(
  "RelayChatBotRefusedError",
  {
    code: RelayChatBotRefusedCode,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return `Chat bot request refused (${this.code}).`;
  }
}

export class RelayChatBotNotFoundError extends Schema.TaggedError<RelayChatBotNotFoundError>()(
  "RelayChatBotNotFoundError",
  {
    code: Schema.Literal("chat_bot_not_found"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "This bot, delivery or schedule does not exist here.";
  }
}
