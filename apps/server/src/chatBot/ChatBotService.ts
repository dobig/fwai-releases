import {
  CHAT_ATTACHMENTS_PER_MESSAGE_MAX,
  CHAT_BOT_CONCURRENT_DELIVERIES_DEFAULT,
  CHAT_BOT_MENTIONS_MAX,
  CHAT_BOT_REPLY_UPLOADS_MAX,
  CHAT_MESSAGE_BODY_MAX_BYTES,
  type ChatMessageAttachment,
  type ChatBot,
  type ChatBotDeliveryFailure,
  type ChatBotEnvelope,
  chatBotConcurrentDeliveries,
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  PreviewTabId,
  RuntimeRequestId,
  type OrchestrationV2StoredEvent,
  type RelayChatBotDelivery,
  type RelayChatBotSyncResponse,
  ThreadId,
} from "@t3tools/contracts";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ChatBotAttachmentFiles from "./ChatBotAttachmentFiles.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotScheduleHook from "./ChatBotScheduleHook.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";
import * as ChatBotTopicTriage from "./ChatBotTopicTriage.ts";
import { takeDeliveryTabs } from "./chatBotDeliveryTabs.ts";
import {
  DELIVERY_THREAD_PREFIX,
  deliveryThreadIdFor,
  deliveryThreadTitle,
  serialKeysOf,
} from "./chatBotLanes.ts";
import { TRIAGE_TOPICS_MAX } from "./chatBotTopicPrompt.ts";
import { runFailure } from "./chatBotFailure.ts";
import { type CheckedReplyFile, readCheckedReplyFile } from "./ChatBotReplyFiles.ts";
import { chatBotPrompt, formatGroupMessages } from "./chatBotPrompt.ts";
import { forgetScreenshots } from "./chatBotScreenshots.ts";

// fwai: group chat bots on this environment. The relay holds bots, deliveries and chains; this
// runs each delivery as a turn of its topic's side chat of the bot's thread, topics in parallel,
// and posts the answer. It syncs only when the server starts with bots bound, when fwai Connect
// reconnects and when the relay nudges it: never on a timer.

/** An approval or question unanswered this long fails the delivery and frees its bot (G38.2). */
const WAITING_FOR_OWNER_MS = 60 * 60 * 1000;
/** A delivery's run and everything it started must settle within this. */
const DELIVERY_MAX_MS = 24 * 60 * 60 * 1000;
/** Sync pages in one go; the relay sends 20 a page. */
const SYNC_PAGES_MAX = 25;
const CANCELLED_REMEMBERED = 2_000;
/** Shutdown waits at most this long to tell the relay; a relay without the endpoint refuses. */
export const OFFLINE_REPORT_TIMEOUT = "1500 millis";
/** Finished deliveries' side chats left unarchived per bound thread, for the owner to read. */
const DELIVERY_THREADS_KEPT = 10;
/** Topics left unarchived per bound thread, the latest active; triage chooses among them. */
const TOPICS_KEPT = TRIAGE_TOPICS_MAX;

export class ChatBotToolError extends Schema.TaggedError<ChatBotToolError>()("ChatBotToolError", {
  code: Schema.Literals([
    "not_group_chat_run",
    "unknown_bot",
    "self_mention",
    "too_many",
    "delivery_closed",
    "history_limit",
    "relay_unavailable",
    "attachment_unavailable",
    "attachment_rejected",
    "attachment_limit",
    "not_own_message",
  ]),
  message: Schema.String,
}) {}

export interface MentionInput {
  readonly threadId: ThreadId;
  /** The calling run's same-thread delivery; absent for a delegated child or another run. */
  readonly botDeliveryId: string | undefined;
  readonly subagent: boolean;
  readonly bots: ReadonlyArray<string>;
}

export interface AttachInput {
  readonly threadId: ThreadId;
  /** The calling run's same-thread delivery; absent for a delegated child or another run. */
  readonly botDeliveryId: string | undefined;
  readonly subagent: boolean;
  /** Checked by the caller, in the order the reply shows them; empty attaches none. */
  readonly files: ReadonlyArray<CheckedReplyFile>;
}

export interface ResolveInput {
  /** The calling run's same-thread delivery; absent for a delegated child or another run. */
  readonly botDeliveryId: string | undefined;
  readonly subagent: boolean;
  readonly seqs: ReadonlyArray<number>;
}

export interface HistoryInput {
  readonly originBotDeliveryId: string | undefined;
  readonly before?: number | undefined;
  readonly limit?: number | undefined;
}

export class ChatBotService extends Context.Service<
  ChatBotService,
  {
    /** A signed post from the relay: a delivery, or a nudge to sync. */
    readonly receive: (delivery: RelayChatBotDelivery) => Effect.Effect<void>;
    readonly sync: Effect.Effect<void>;
    /** A due group task's delivery, from the relay's fire answer: held and run like a sync's. */
    readonly acceptFired: (envelope: ChatBotEnvelope) => Effect.Effect<void>;
    /** `fwai_chat_mention`: replaces the bots the delivery's reply will wake. */
    readonly mention: (
      input: MentionInput,
    ) => Effect.Effect<
      { readonly mentioned: ReadonlyArray<{ readonly id: string; readonly name: string }> },
      ChatBotToolError
    >;
    /** `fwai_chat_attach`: uploads the files now and replaces what the delivery's reply carries. */
    readonly attach: (input: AttachInput) => Effect.Effect<
      {
        readonly attached: ReadonlyArray<ChatMessageAttachment>;
        readonly uploadsLeft: number;
      },
      ChatBotToolError
    >;
    /** Worktrees of the tasks this delivery delegated, whose files its reply may carry. */
    readonly deliveryWorktrees: (
      threadId: ThreadId,
      deliveryId: string,
    ) => Effect.Effect<ReadonlyArray<string>>;
    /** `fwai_chat_history`: older group messages the delivery may read, fenced as data. */
    readonly history: (input: HistoryInput) => Effect.Effect<
      {
        readonly messages: string;
        readonly nextBeforeSeq: number | null;
        readonly callsLeft: number;
      },
      ChatBotToolError
    >;
    /** `fwai_chat_resolve`: marks the bot's own earlier replies in the group handled. */
    readonly resolve: (
      input: ResolveInput,
    ) => Effect.Effect<{ readonly resolved: ReadonlyArray<number> }, ChatBotToolError>;
    /** `fwai_chat_attachment`: the relay's link to a file the delivery may read. */
    readonly attachmentLink: ChatBotRelay.ChatBotRelay["Service"]["attachment"];
    /** Running here and not cancelled: what a delivery's tools may still write for. */
    readonly isDeliveryActive: (deliveryId: string) => Effect.Effect<boolean>;
    /** The approvals and questions a delivery's runs wait on, with the thread each waits in. */
    readonly waitingRequests: (
      deliveryId: string,
    ) => Effect.Effect<ReadonlyArray<{ readonly requestId: string; readonly threadId: ThreadId }>>;
    /** The bytes behind an attachment link; null once it no longer serves them. */
    readonly download: ChatBotRelay.ChatBotRelay["Service"]["download"];
    /** Runtime requests and thread archive/delete events, from the event stream. */
    readonly onEvent: (stored: OrchestrationV2StoredEvent) => Effect.Effect<void>;
    /** Picks up what a restart left: queued deliveries and runs still owed an answer. */
    readonly recover: Effect.Effect<void>;
    /** Settles once every delivery started so far has finished; for tests. */
    readonly idle: Effect.Effect<void>;
  }
>()("t3/chatBot/ChatBotService") {}

type StopReason = "cancelled" | "timeout";

interface ActiveDelivery {
  readonly deliveryId: string;
  readonly botId: string;
  readonly boundThreadId: ThreadId;
  /** Where its runs are: its side chat, or the bound thread when it could not open one. */
  threadId: ThreadId;
  readonly stop: Deferred.Deferred<StopReason>;
  /** Pending approvals and questions of its runs, by request, with the thread each waits in. */
  readonly waiting: Map<string, ThreadId>;
  /** Its owner let an hour pass once: those requests were declined, so another one fails it. */
  timedOut: boolean;
  timer: Fiber.Fiber<void> | undefined;
  /** One `fwai_chat_attach` at a time, so the stored choice is the last call's. */
  readonly attachLock: Semaphore.Semaphore;
}

interface Waiting {
  readonly deliveryId: string;
  readonly keys: ReadonlyArray<string>;
}

/** A bot's deliveries: waiting in arrival order, and those it works on with their serial keys. */
interface Lane {
  readonly waiting: Array<Waiting>;
  readonly running: Map<string, ReadonlyArray<string>>;
}

const OPEN_RUN_STATUSES = [
  "queued",
  ...ThreadManagementService.ACTIVE_RUN_STATUSES,
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;

const commandIdFor = (deliveryId: string) => CommandId.make(`chat-bot:${deliveryId}`);

const topicForkCommandId = (topicId: string) => CommandId.make(`chat-bot:fork-topic:${topicId}`);

/** Who sent the request and what, as a topic's recent line. */
const requestLine = (envelope: ChatBotEnvelope) => {
  const trigger = envelope.trigger;
  if (trigger.kind === "schedule") {
    return ChatBotTopicStore.topicLine(trigger.scheduleName, trigger.prompt ?? "");
  }
  const body = envelope.context.find((message) => message.seq === envelope.triggerSeq)?.body ?? "";
  return ChatBotTopicStore.topicLine(
    (trigger.kind === "user" ? trigger.username : trigger.botName) ?? "member",
    body,
  );
};

/** UTF-8 safe cut to `max` bytes, marked as cut. */
const fitBody = (text: string, max: number): string => {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= max) return text;
  const marker = "\n\n[cut: the reply was too long for the group]";
  let end = Math.min(text.length, max);
  while (end > 0 && encoder.encode(text.slice(0, end) + marker).length > max) end -= 256;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, Math.max(0, end)) + marker;
};

/** UTF-8 safe cut to the relay's body limit. */
const fitReplyBody = (text: string): string => fitBody(text, CHAT_MESSAGE_BODY_MAX_BYTES);

/** Said in the reply when its files were gone by the time it was posted. */
const FILES_LOST_NOTE = "\n\n[files not attached: they are no longer available]";

/** The body with `note` at its end, the body cut first so the note always fits. */
export const appendReplyNote = (body: string, note: string): string =>
  fitBody(body, CHAT_MESSAGE_BODY_MAX_BYTES - new TextEncoder().encode(note).length) + note;

/**
 * Bots a delivery's run may name: the group's other active AIs as the relay listed them, or, from
 * a relay that does not list them, those in its context and trigger and this owner's.
 */
const mentionableBots = (
  envelope: ChatBotEnvelope,
  ownBots: ReadonlyArray<ChatBot>,
): ReadonlyMap<string, string> => {
  if (envelope.groupBots !== undefined) {
    return new Map(envelope.groupBots.map((bot) => [bot.id, bot.name] as const));
  }
  const byId = new Map<string, string>();
  for (const message of envelope.context) {
    if (message.authorKind === "bot" && message.authorName !== null) {
      byId.set(message.authorId, message.authorName);
    }
  }
  if (envelope.trigger.kind === "agent") byId.set(envelope.trigger.botId, envelope.trigger.botName);
  for (const bot of ownBots) {
    if (bot.conversationId === envelope.conversation.id && bot.status !== "removed") {
      byId.set(bot.id, bot.name);
    }
  }
  return byId;
};

const make = Effect.gen(function* () {
  const relay = yield* ChatBotRelay.ChatBotRelay;
  const store = yield* ChatBotStore.ChatBotStore;
  const topics = yield* ChatBotTopicStore.ChatBotTopicStore;
  const triage = yield* Effect.serviceOption(ChatBotTopicTriage.ChatBotTopicTriage);
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const scope = yield* Scope.Scope;
  const scheduleHook = yield* Effect.serviceOption(ChatBotScheduleHook.ChatBotScheduleHook);
  const scheduleRunner = Option.isNone(scheduleHook) ? Effect.undefined : scheduleHook.value.runner;
  const attachmentFiles = yield* Effect.serviceOption(
    ChatBotAttachmentFiles.ChatBotAttachmentFiles,
  );
  // The per-thread teardown archive and delete use; absent in tests, which then release nothing.
  const resources = yield* ResourceCleanupService.ResourceCleanupService;
  const previews = yield* Effect.serviceOption(PreviewManager.PreviewManager);
  /** Files `fwai_chat_attachment` saved for the delivery go when it does. */
  const forgetFiles = (deliveryId: string) =>
    Option.isNone(attachmentFiles) ? Effect.void : attachmentFiles.value.forget(deliveryId);

  const lanes = new Map<string, Lane>();
  const active = new Map<string, ActiveDelivery>();
  const cancelled = new Set<string>();
  const autoSettleOff = new Set<string>();
  const running = new Set<Fiber.Fiber<unknown>>();
  const syncLock = yield* Semaphore.make(1);

  // A graceful shutdown says so, best effort: the groups see its AIs offline, not just silent.
  yield* Effect.addFinalizer(() =>
    store.bots.pipe(
      Effect.flatMap((bots) =>
        bots.some((bot) => bot.status !== "removed") ? relay.reportOffline : Effect.void,
      ),
      Effect.timeout(OFFLINE_REPORT_TIMEOUT),
      Effect.ignoreCause,
    ),
  );

  /** Delivery side chats already archived, so pruning reads each once. */
  const archivedThreads = new Set<string>();
  const rememberArchived = (threadId: string) => {
    archivedThreads.add(threadId);
    if (archivedThreads.size > CANCELLED_REMEMBERED) {
      const oldest = archivedThreads.values().next().value;
      if (oldest !== undefined) archivedThreads.delete(oldest);
    }
  };

  const remember = (deliveryId: string) => {
    cancelled.add(deliveryId);
    if (cancelled.size > CANCELLED_REMEMBERED) {
      const oldest = cancelled.values().next().value;
      if (oldest !== undefined) cancelled.delete(oldest);
    }
  };

  const fork = Effect.fn("ChatBotService.fork")(function* <A, E>(effect: Effect.Effect<A, E>) {
    const fiber = yield* effect.pipe(
      Effect.catchCause((cause) => Effect.logWarning("Chat bot work failed", { cause })),
      Effect.forkIn(scope),
    );
    running.add(fiber);
    fiber.addObserver(() => running.delete(fiber));
  });

  const laneOf = (botId: string) => {
    const existing = lanes.get(botId);
    if (existing !== undefined) return existing;
    const lane: Lane = { waiting: [], running: new Map() };
    lanes.set(botId, lane);
    return lane;
  };
  const resuming = new Set<string>();
  /** Deliveries being put in a topic, and each bot's last one, which the next waits for. */
  const routing = new Set<string>();
  const routingTail = new Map<string, Deferred.Deferred<void>>();

  /** Why each `failing` delivery failed, told with it again; after a restart, `unknown`. */
  const failures = new Map<string, ChatBotDeliveryFailure>();

  /** `failed` the relay did not hear stays `failing` and is told again at the next sync. */
  const reportFailed = Effect.fn("ChatBotService.reportFailed")(function* (
    deliveryId: string,
    failure: ChatBotDeliveryFailure,
  ) {
    const outcome = yield* relay.reportDelivery(deliveryId, "failed", failure);
    if (outcome === "unreachable") failures.set(deliveryId, failure);
    else failures.delete(deliveryId);
    yield* store.update(deliveryId, { state: outcome === "unreachable" ? "failing" : "failed" });
  });

  const threadRuns = (threadId: ThreadId, statuses?: ReadonlyArray<OrchestrationV2Run["status"]>) =>
    threads
      .getThreadRecords(threadId, ["runs"], statuses === undefined ? {} : { runStatuses: statuses })
      .pipe(
        Effect.map(({ runs }) => runs),
        Effect.orElseSucceed((): ReadonlyArray<OrchestrationV2Run> => []),
      );

  const deliveryRuns = (
    threadId: ThreadId,
    deliveryId: string,
    statuses?: typeof OPEN_RUN_STATUSES,
  ) =>
    threadRuns(threadId, statuses).pipe(
      Effect.map((runs) =>
        runs
          .filter((run) => run.botDeliveryId === deliveryId)
          .toSorted((left, right) => left.ordinal - right.ordinal),
      ),
    );

  /** Interrupts the delivery's runs in its thread, never the owner's, and stops what they started. */
  const stopDeliveryRuns = Effect.fn("ChatBotService.stopDeliveryRuns")(function* (
    threadId: ThreadId,
    deliveryId: string,
    reason: string,
  ) {
    const runs = yield* deliveryRuns(threadId, deliveryId, OPEN_RUN_STATUSES);
    for (const run of runs) {
      const commandId = CommandId.make(`chat-bot:stop:${deliveryId}:${run.id}`);
      yield* threads
        .dispatch(
          run.status === "queued"
            ? { type: "queued-run.cancel", commandId, threadId, runId: run.id }
            : { type: "run.interrupt", commandId, threadId, runId: run.id, reason },
        )
        .pipe(Effect.ignore);
    }
    // Only the tasks this delivery started; the owner's own background work keeps running.
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => ({ subagents: [] as const })));
    for (const task of subagents) {
      if (task.childThreadId === null) continue;
      const childRuns = yield* threadRuns(task.childThreadId);
      if (!childRuns.some((run) => run.originBotDeliveryId === deliveryId)) continue;
      const open = childRuns.some((run) =>
        (OPEN_RUN_STATUSES as ReadonlyArray<string>).includes(run.status),
      );
      if (!open && task.result !== null) continue;
      yield* threads
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`chat-bot:stop-task:${deliveryId}:${task.id}`),
          threadId: task.childThreadId,
          reason,
        })
        .pipe(Effect.ignore);
    }
  });

  /**
   * Where a delivery's runs are: its side chat, or the bound thread for one that could not open
   * a side chat (or ran before deliveries had their own).
   */
  const runThreadOf = Effect.fn("ChatBotService.runThreadOf")(function* (
    row: ChatBotStore.StoredDelivery,
  ) {
    const current = active.get(row.deliveryId);
    if (current !== undefined) return current.threadId;
    const topic = yield* topics.ofDelivery(row.deliveryId);
    if (topic !== undefined && (yield* deliveryRuns(topic.threadId, row.deliveryId)).length > 0) {
      return topic.threadId;
    }
    const child = deliveryThreadIdFor(row.deliveryId);
    if ((yield* deliveryRuns(child, row.deliveryId)).length > 0) return child;
    return ThreadId.make(row.threadId);
  });

  /** The thread a delivery's own run calls from: its topic's side chat, its own, or the bound. */
  const isDeliveryThread = Effect.fn("ChatBotService.isDeliveryThread")(function* (
    row: ChatBotStore.StoredDelivery,
    threadId: ThreadId,
  ) {
    if (threadId === deliveryThreadIdFor(row.deliveryId) || threadId === row.threadId) return true;
    return (yield* topics.ofDelivery(row.deliveryId))?.threadId === threadId;
  });

  /**
   * Cancelled at the relay, unbound, or out of time: dropped from its bot's queue; a running one
   * is interrupted, then gives up its place. The bot's other deliveries run on. Its mentions go.
   */
  const stopDelivery = Effect.fn("ChatBotService.stopDelivery")(function* (
    deliveryId: string,
    reason: StopReason,
  ) {
    remember(deliveryId);
    // A failure still owed to the relay is not owed once the relay cancelled it.
    if (reason !== "timeout") failures.delete(deliveryId);
    for (const lane of lanes.values()) {
      const index = lane.waiting.findIndex((entry) => entry.deliveryId === deliveryId);
      if (index !== -1) lane.waiting.splice(index, 1);
    }
    const row = yield* store.get(deliveryId);
    if (row === undefined || !ChatBotStore.OPEN_STATES.includes(row.state)) return;
    yield* store.update(deliveryId, { state: reason === "timeout" ? "failing" : "cancelled" });
    if (row.state !== "queued" || active.has(deliveryId)) {
      yield* stopDeliveryRuns(
        yield* runThreadOf(row),
        deliveryId,
        reason === "timeout"
          ? "Nobody answered the owner's approval for an hour."
          : "The group chat cancelled this request.",
      );
    }
    // Told before its place goes to the bot's next delivery.
    if (reason === "timeout") yield* reportFailed(deliveryId, { reason: "timeout" });
    const current = active.get(deliveryId);
    if (current !== undefined) yield* Deferred.succeed(current.stop, reason);
    else yield* forgetFiles(deliveryId);
  });

  const bindingFor = (envelope: ChatBotEnvelope) =>
    store.bots.pipe(
      Effect.map((bots) =>
        bots.find(
          (bot) =>
            bot.id === envelope.bot.id &&
            bot.threadId === envelope.bot.threadId &&
            bot.conversationId === envelope.conversation.id,
        ),
      ),
    );

  /** Gives up the delivery's place and lets the bot's next waiting ones start. */
  const release = (botId: string, deliveryId: string) =>
    Effect.suspend(() => {
      lanes.get(botId)?.running.delete(deliveryId);
      return pump(botId);
    });

  /**
   * Starts waiting deliveries in arrival order while the bot has room. One that shares a key with
   * a running one, or with an earlier one still waiting, waits on, so a chain or a person's
   * requests never overtake each other; unrelated ones behind it may start.
   */
  const pump: (botId: string) => Effect.Effect<void> = Effect.fn("ChatBotService.pump")(function* (
    botId: string,
  ) {
    const lane = lanes.get(botId);
    if (lane === undefined || lane.waiting.length === 0) return;
    const bot = (yield* store.bots).find((candidate) => candidate.id === botId);
    const limit =
      bot === undefined
        ? CHAT_BOT_CONCURRENT_DELIVERIES_DEFAULT
        : chatBotConcurrentDeliveries(bot.policy);
    const busy = new Set([...lane.running.values()].flat());
    const started: Array<string> = [];
    let index = 0;
    while (index < lane.waiting.length && lane.running.size < limit) {
      const next = lane.waiting[index]!;
      if (next.keys.some((key) => busy.has(key))) {
        for (const key of next.keys) busy.add(key);
        index += 1;
        continue;
      }
      lane.waiting.splice(index, 1);
      lane.running.set(next.deliveryId, next.keys);
      for (const key of next.keys) busy.add(key);
      started.push(next.deliveryId);
    }
    for (const deliveryId of started) {
      yield* fork(runDelivery(deliveryId).pipe(Effect.ensuring(release(botId, deliveryId))));
    }
  });

  const isPlaced = (botId: string, deliveryId: string) => {
    const lane = laneOf(botId);
    return (
      routing.has(deliveryId) ||
      lane.running.has(deliveryId) ||
      lane.waiting.some((entry) => entry.deliveryId === deliveryId) ||
      active.has(deliveryId)
    );
  };

  const enqueue = Effect.fn("ChatBotService.enqueue")(function* (
    botId: string,
    deliveryId: string,
    envelope: ChatBotEnvelope,
    topicId: string,
  ) {
    const lane = laneOf(botId);
    if (
      lane.running.has(deliveryId) ||
      lane.waiting.some((entry) => entry.deliveryId === deliveryId) ||
      active.has(deliveryId)
    ) {
      return;
    }
    lane.waiting.push({ deliveryId, keys: serialKeysOf(envelope, topicId) });
    yield* pump(botId);
  });

  /** A topic side chat the owner deleted takes no more turns; its requests open a new topic. */
  const topicUsable = Effect.fn("ChatBotService.topicUsable")(function* (
    topic: ChatBotTopicStore.ChatBotTopic,
  ) {
    const shell = yield* threads
      .getThreadShell(topic.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return shell === null || shell.deletedAt === null;
  });

  /**
   * The delivery's topic: the one its trigger or the message it replies to belongs to, its
   * scheduled task's, or, with neither, the open topic triage picks; else a new one.
   */
  const topicFor = Effect.fn("ChatBotService.topicFor")(function* (envelope: ChatBotEnvelope) {
    const placed = yield* topics.ofDelivery(envelope.deliveryId);
    if (placed !== undefined) return placed;
    const botId = envelope.bot.id;
    const trigger = envelope.trigger;
    const seqs = trigger.kind === "schedule" ? [] : [envelope.triggerSeq];
    const line = requestLine(envelope);
    const join = (topic: ChatBotTopicStore.ChatBotTopic) =>
      topics.assign({ deliveryId: envelope.deliveryId, topic, seqs, line });
    const open = (scheduleId: string | null) =>
      topics.assign({
        deliveryId: envelope.deliveryId,
        topic: {
          topicId: envelope.deliveryId,
          botId,
          conversationId: envelope.conversation.id,
          boundThreadId: envelope.bot.threadId,
          title: deliveryThreadTitle(envelope),
          scheduleId,
        },
        seqs,
        line,
      });
    if (trigger.kind === "schedule") {
      const existing = yield* topics.ofSchedule(botId, trigger.scheduleId);
      if (existing === undefined) return yield* open(trigger.scheduleId);
      if (yield* topicUsable(existing)) return yield* join(existing);
      yield* topics.detachSchedule(existing.topicId);
      return yield* open(trigger.scheduleId);
    }
    const replyToSeq =
      envelope.context.find((message) => message.seq === envelope.triggerSeq)?.replyToSeq ?? null;
    for (const seq of replyToSeq === null
      ? [envelope.triggerSeq]
      : [envelope.triggerSeq, replyToSeq]) {
      const topic = yield* topics.ofMessage(botId, seq);
      if (topic !== undefined && (yield* topicUsable(topic))) return yield* join(topic);
    }
    if (Option.isNone(triage)) return yield* open(null);
    const candidates: Array<ChatBotTopicStore.ChatBotTopic> = [];
    for (const topic of (yield* openedTopics(envelope.bot.threadId)).slice(0, TOPICS_KEPT)) {
      if (topic.botId !== botId) continue;
      const shell = yield* threads
        .getThreadShell(topic.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell !== null && (shell.deletedAt !== null || shell.archivedAt !== null)) continue;
      candidates.push(topic);
    }
    if (candidates.length === 0) return yield* open(null);
    const bound = yield* threads
      .getThreadShell(envelope.bot.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const chosen = yield* triage.value.choose({
      envelope,
      topics: candidates,
      projectId: bound?.projectId ?? null,
    });
    return chosen === null ? yield* open(null) : yield* join(chosen);
  });

  /**
   * Puts a held delivery in its topic, then in its bot's lane. A bot's deliveries are put in
   * topics one at a time in arrival order, so one that follows up on another finds its topic.
   */
  const place = Effect.fn("ChatBotService.place")(function* (
    botId: string,
    deliveryId: string,
    envelope: ChatBotEnvelope,
  ) {
    if (isPlaced(botId, deliveryId)) return;
    const placed = yield* topics.ofDelivery(deliveryId);
    if (placed !== undefined) return yield* enqueue(botId, deliveryId, envelope, placed.topicId);
    routing.add(deliveryId);
    const previous = routingTail.get(botId);
    const done = yield* Deferred.make<void>();
    routingTail.set(botId, done);
    yield* fork(
      Effect.gen(function* () {
        if (previous !== undefined) yield* Deferred.await(previous);
        if (cancelled.has(deliveryId)) return;
        const row = yield* store.get(deliveryId);
        if (row?.state !== "queued") return;
        const topic = yield* topicFor(envelope);
        routing.delete(deliveryId);
        yield* enqueue(botId, deliveryId, envelope, topic.topicId);
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            routing.delete(deliveryId);
            if (routingTail.get(botId) === done) routingTail.delete(botId);
            return Deferred.succeed(done, undefined);
          }),
        ),
      ),
    );
  });

  /**
   * Read, then confirm: a delivery is held once (its row, and `chat-bot:<id>` as the dispatch
   * command) before the relay hears `delivered`.
   */
  const accept = Effect.fn("ChatBotService.accept")(function* (
    envelope: ChatBotEnvelope,
    source: "post" | "sync",
  ) {
    if (cancelled.has(envelope.deliveryId)) return;
    const now = yield* DateTime.now;
    const expires = DateTime.make(envelope.expiresAt);
    if (expires._tag === "Some" && DateTime.isLessThan(expires.value, now)) return;
    const bot = yield* bindingFor(envelope);
    if (bot === undefined) {
      // A bot bound since the last sync: the sync returns this delivery if it is still allowed.
      if (source === "post") yield* syncNow;
      return;
    }
    if (bot.status !== "active") return;
    const held = yield* store.hold(envelope);
    if (!held) {
      const row = yield* store.get(envelope.deliveryId);
      if (row?.state !== "queued") return;
      // Held before but the relay may not have heard: it keeps listing it until it does.
      const again = yield* relay.reportDelivery(envelope.deliveryId, "delivered");
      if (again === "closed") {
        remember(envelope.deliveryId);
        yield* store.update(envelope.deliveryId, { state: "cancelled" });
        return;
      }
      yield* place(row.botId, envelope.deliveryId, row.envelope);
      return;
    }
    if (yield* threads.hasReceipt(commandIdFor(envelope.deliveryId))) {
      yield* store.update(envelope.deliveryId, { state: "running" });
      const row = yield* store.get(envelope.deliveryId);
      if (row !== undefined) yield* resume(row);
      return;
    }
    const confirmed = yield* relay.reportDelivery(envelope.deliveryId, "delivered");
    if (confirmed === "closed") {
      remember(envelope.deliveryId);
      yield* store.update(envelope.deliveryId, { state: "cancelled" });
      return;
    }
    yield* place(bot.id, envelope.deliveryId, envelope);
  });

  /** The delivery's final answer: the last of its own runs in its thread. */
  const answerOf = Effect.fn("ChatBotService.answerOf")(function* (
    threadId: ThreadId,
    deliveryId: string,
    resultRun: OrchestrationV2Run | undefined,
  ) {
    const runs = yield* deliveryRuns(threadId, deliveryId);
    const run =
      resultRun !== undefined && resultRun.botDeliveryId === deliveryId
        ? resultRun
        : runs.findLast((candidate) =>
            ThreadManagementService.isTerminalRunStatus(candidate.status),
          );
    if (run === undefined || run.status !== "completed") return undefined;
    const records = yield* threads
      .getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunId: run.id,
        turnItemTypes: ["assistant_message", "error"],
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (records === undefined) return undefined;
    const text = subagentResultForRun({ ...records, providerTurns: [] }, run).text.trim();
    return text.length === 0 ? undefined : fitReplyBody(text);
  });

  /** Why the delivery's run gave no answer, read from its last run's error. */
  const failureOf = Effect.fn("ChatBotService.failureOf")(function* (
    threadId: ThreadId,
    deliveryId: string,
    resultRun: OrchestrationV2Run | undefined,
  ) {
    const run =
      resultRun !== undefined && resultRun.botDeliveryId === deliveryId
        ? resultRun
        : (yield* deliveryRuns(threadId, deliveryId)).findLast((candidate) =>
            ThreadManagementService.isTerminalRunStatus(candidate.status),
          );
    if (run === undefined || run.status !== "failed") return runFailure(run, []);
    const { turnItems } = yield* threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemRunId: run.id,
        turnItemTypes: ["error"],
      })
      .pipe(Effect.orElseSucceed(() => ({ turnItems: [] as const })));
    return runFailure(run, turnItems);
  });

  /** Posts the answer, or reports the delivery failed. A missed post is tried again on recovery. */
  const finish = Effect.fn("ChatBotService.finish")(function* (
    deliveryId: string,
    threadId: ThreadId,
    resultRun: OrchestrationV2Run | undefined,
  ) {
    const row = yield* store.get(deliveryId);
    if (row === undefined || !ChatBotStore.OPEN_STATES.includes(row.state)) return;
    const body = yield* answerOf(threadId, deliveryId, resultRun);
    if (body === undefined)
      return yield* reportFailed(deliveryId, yield* failureOf(threadId, deliveryId, resultRun));
    const mentionBotIds = (row.mentionBotIds ?? []).slice(0, CHAT_BOT_MENTIONS_MAX);
    const attachmentIds = (row.attachments ?? [])
      .map((file) => file.id)
      .slice(0, CHAT_ATTACHMENTS_PER_MESSAGE_MAX);
    const postReply = (reply: Parameters<typeof relay.reply>[1]) =>
      relay.reply(deliveryId, reply).pipe(
        Effect.filterOrFail((result) => result.outcome !== "unreachable"),
        Effect.retry({ schedule: Schedule.exponential("2 seconds"), times: 4 }),
        Effect.orElseSucceed((): ChatBotRelay.ChatBotReplyResult => ({
          outcome: "unreachable",
          seq: null,
        })),
      );
    let posted = yield* postReply({
      body,
      mentionBotIds,
      ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
    });
    // Files kept past their time: the answer still goes, saying so at its end.
    if (posted.outcome === "attachments_gone") {
      posted = yield* postReply({
        body: appendReplyNote(body, FILES_LOST_NOTE),
        mentionBotIds,
      });
    }
    // Left running: the next sync posts it again (`resumeUnfinished`).
    if (posted.outcome === "unreachable") return;
    // A reply to the answer continues its topic.
    if (posted.outcome === "ok") {
      yield* topics.noteReply(
        deliveryId,
        posted.seq,
        ChatBotTopicStore.topicLine(row.envelope.bot.name, body),
      );
    }
    yield* store.update(deliveryId, { state: posted.outcome === "ok" ? "done" : "cancelled" });
  });

  /** Waits for the delivery's run and everything it started, unless the delivery is stopped. */
  const follow = Effect.fn("ChatBotService.follow")(function* (
    current: ActiveDelivery,
    runId: OrchestrationV2Run["id"],
  ) {
    const shell = yield* threads
      .getThreadShell(current.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return yield* reportFailed(current.deliveryId, { reason: "thread_gone" });
    const settled = threads
      .waitForThread({
        projectId: shell.projectId,
        threadId: current.threadId,
        runId,
        timeoutMs: DELIVERY_MAX_MS,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.map((result) => ({ type: "settled" as const, result })));
    const stopped = Deferred.await(current.stop).pipe(
      Effect.map((reason) => ({ type: "stopped" as const, reason })),
    );
    const outcome = yield* Effect.raceFirst(settled, stopped);
    if (outcome.type === "stopped") return;
    if (outcome.result.timedOut) {
      yield* stopDelivery(current.deliveryId, "timeout");
      return;
    }
    yield* finish(
      current.deliveryId,
      current.threadId,
      outcome.result.resultRun ?? outcome.result.run ?? undefined,
    );
  });

  const activate = Effect.fn("ChatBotService.activate")(function* (
    deliveryId: string,
    botId: string,
    boundThreadId: ThreadId,
    threadId: ThreadId,
  ) {
    const current: ActiveDelivery = {
      deliveryId,
      botId,
      boundThreadId,
      threadId,
      stop: yield* Deferred.make<StopReason>(),
      waiting: new Map(),
      timedOut: false,
      timer: undefined,
      attachLock: Semaphore.makeUnsafe(1),
    };
    active.set(deliveryId, current);
    return current;
  });

  /**
   * Archives the bound thread's delivery side chats past the newest few, once their deliveries
   * are over, so a busy bot does not grow every client's thread snapshot. Every older one is
   * checked, so one missed before (a restart, a failed archive) goes at the next end; those
   * archived here are remembered, so each is read once.
   */
  const pruneDeliveryThreads = Effect.fn("ChatBotService.pruneDeliveryThreads")(function* (
    boundThreadId: ThreadId,
  ) {
    const { contextTransfers } = yield* threads
      .getThreadRecords(boundThreadId, ["contextTransfers"])
      .pipe(Effect.orElseSucceed(() => ({ contextTransfers: [] as const })));
    const children = contextTransfers
      .filter(
        (transfer) =>
          transfer.type === "fork" &&
          transfer.sourceThreadId === boundThreadId &&
          transfer.targetThreadId.startsWith(DELIVERY_THREAD_PREFIX),
      )
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
      )
      .map((transfer) => transfer.targetThreadId);
    for (const child of children.slice(DELIVERY_THREADS_KEPT)) {
      if (archivedThreads.has(child)) continue;
      const deliveryId = child.slice(DELIVERY_THREAD_PREFIX.length);
      if (active.has(deliveryId)) continue;
      const row = yield* store.get(deliveryId);
      if (row !== undefined && ChatBotStore.OPEN_STATES.includes(row.state)) continue;
      const shell = yield* threads.getThreadShell(child).pipe(Effect.orElseSucceed(() => null));
      if (shell === null) continue;
      if (shell.archivedAt !== null || shell.deletedAt !== null) {
        rememberArchived(child);
        continue;
      }
      const archived = yield* threads
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`chat-bot:archive:${deliveryId}`),
          threadId: child,
        })
        .pipe(Effect.result);
      if (archived._tag === "Success") rememberArchived(child);
    }
  });

  /** Whether a delivery of the topic waits or runs: its side chat stays open meanwhile. */
  const topicBusy = (topicId: string) => {
    const key = `topic:${topicId}`;
    for (const lane of lanes.values()) {
      if (lane.waiting.some((entry) => entry.keys.includes(key))) return true;
      for (const keys of lane.running.values()) if (keys.includes(key)) return true;
    }
    return false;
  };

  /**
   * The bound thread's topics that have a side chat or a request still to run, the latest active
   * first. One whose only request was cancelled while queued, or ran in the bound thread, has
   * neither: it takes no place among those kept and is not offered to triage.
   */
  const openedTopics = Effect.fn("ChatBotService.openedTopics")(function* (boundThreadId: string) {
    const opened: Array<ChatBotTopicStore.ChatBotTopic> = [];
    for (const topic of yield* topics.ofBoundThread(boundThreadId)) {
      if (
        topicBusy(topic.topicId) ||
        (yield* threads.hasReceipt(topicForkCommandId(topic.topicId)))
      ) {
        opened.push(topic);
      }
    }
    return opened;
  });

  /**
   * Archives the bound thread's topic side chats past the latest active few, once nothing of
   * theirs waits or runs. A reply to an archived topic opens its side chat again.
   */
  const pruneTopics = Effect.fn("ChatBotService.pruneTopics")(function* (boundThreadId: ThreadId) {
    for (const topic of (yield* openedTopics(boundThreadId)).slice(TOPICS_KEPT)) {
      if (archivedThreads.has(topic.threadId) || topicBusy(topic.topicId)) continue;
      const shell = yield* threads
        .getThreadShell(topic.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null) continue;
      if (shell.archivedAt !== null || shell.deletedAt !== null) {
        rememberArchived(topic.threadId);
        continue;
      }
      const archived = yield* threads
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make(
            `chat-bot:archive-topic:${topic.topicId}:${topic.lastActiveAt}`,
          ),
          threadId: topic.threadId,
        })
        .pipe(Effect.result);
      if (archived._tag === "Success") rememberArchived(topic.threadId);
    }
  });

  /** Threads the tasks a delivery delegated from `threadId` run in. */
  const delegatedThreads = Effect.fn("ChatBotService.delegatedThreads")(function* (
    threadId: ThreadId,
    deliveryId: string,
  ) {
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => ({ subagents: [] as const })));
    const children: Array<ThreadId> = [];
    for (const task of subagents) {
      if (task.childThreadId === null) continue;
      const childRuns = yield* threadRuns(task.childThreadId);
      if (childRuns.some((run) => run.originBotDeliveryId === deliveryId)) {
        children.push(task.childThreadId);
      }
    }
    return children;
  });

  /**
   * What the delivery left open goes when it ends: in its side chat, that thread's and its
   * delegated tasks' tabs, terminals and devices, as archiving would; in the bound thread, only
   * the tabs it opened there. The owner's own never go.
   */
  const releaseResources = Effect.fn("ChatBotService.releaseResources")(function* (
    current: ActiveDelivery,
  ) {
    const tabs = takeDeliveryTabs(current.deliveryId);
    for (const tab of tabs) {
      if (tab.threadId !== current.boundThreadId || Option.isNone(previews)) continue;
      yield* previews.value
        .close({ threadId: ThreadId.make(tab.threadId), tabId: PreviewTabId.make(tab.tabId) })
        .pipe(Effect.ignore);
    }
    if (current.threadId === current.boundThreadId) return;
    const owned = new Set<ThreadId>([
      current.threadId,
      ...(yield* delegatedThreads(current.threadId, current.deliveryId)),
      ...tabs.map((tab) => ThreadId.make(tab.threadId)),
    ]);
    owned.delete(current.boundThreadId);
    for (const threadId of owned) {
      yield* resources.cleanupPreviews(threadId).pipe(Effect.ignore);
      yield* resources.cleanupTerminals(threadId).pipe(Effect.ignore);
      yield* resources.cleanupDevices(threadId).pipe(Effect.ignore);
    }
  });

  const deactivate = Effect.fn("ChatBotService.deactivate")(function* (current: ActiveDelivery) {
    active.delete(current.deliveryId);
    if (current.timer !== undefined) yield* Fiber.interrupt(current.timer);
    yield* forgetFiles(current.deliveryId);
    forgetScreenshots(current.deliveryId);
    yield* releaseResources(current).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not release a group chat delivery's tabs", { cause }),
      ),
    );
    if (current.threadId !== current.boundThreadId) {
      yield* pruneDeliveryThreads(current.boundThreadId).pipe(
        Effect.andThen(pruneTopics(current.boundThreadId)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not archive group chat side chats", { cause }),
        ),
      );
    }
  });

  /**
   * Opens the delivery's side chat of the bound thread: hidden from thread lists, it inherits the
   * thread's provider, model, modes and checkout, and starts from its conversation, which is how
   * what the owner told the bot there reaches it. Bound threads that cannot have one (a worktree
   * still being prepared) run the delivery in place, queued behind their own runs.
   */
  const openRunThread = Effect.fn("ChatBotService.openRunThread")(function* (
    deliveryId: string,
    boundThreadId: ThreadId,
    envelope: ChatBotEnvelope,
    topic: ChatBotTopicStore.ChatBotTopic | undefined,
  ) {
    const child = topic === undefined ? deliveryThreadIdFor(deliveryId) : topic.threadId;
    const commandId =
      topic === undefined
        ? CommandId.make(`chat-bot:fork:${deliveryId}`)
        : topicForkCommandId(topic.topicId);
    // A topic's later requests are new turns of the side chat its first one opened.
    if (yield* threads.hasReceipt(commandId)) {
      if (topic === undefined) return child;
      const shell = yield* threads.getThreadShell(child).pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null) {
        yield* Effect.logWarning("A group chat delivery runs in its bot's thread", {
          deliveryId,
          reason: "topic side chat gone",
        });
        return boundThreadId;
      }
      if (shell.archivedAt !== null) {
        yield* threads
          .dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make(`chat-bot:unarchive:${deliveryId}`),
            threadId: child,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not unarchive a group chat topic", { deliveryId, error }),
            ),
          );
        archivedThreads.delete(child);
      }
      return child;
    }
    const forked = yield* threads
      .dispatch({
        type: "thread.fork",
        commandId,
        sourceThreadId: boundThreadId,
        targetThreadId: child,
        sourcePoint: { type: "latest_stable" },
        title: topic?.title ?? deliveryThreadTitle(envelope),
        sideChat: true,
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.result);
    if (forked._tag === "Success") return child;
    yield* Effect.logWarning("A group chat delivery runs in its bot's thread", {
      deliveryId,
      error: forked.failure,
    });
    return boundThreadId;
  });

  /** The trigger replies to a message of the topic whose side chat it runs in: that turn is there. */
  const repliesInTopic = Effect.fn("ChatBotService.repliesInTopic")(function* (
    envelope: ChatBotEnvelope,
    topic: ChatBotTopicStore.ChatBotTopic | undefined,
    threadId: ThreadId,
  ) {
    if (topic === undefined || threadId !== topic.threadId) return false;
    const replyToSeq =
      envelope.context.find((message) => message.seq === envelope.triggerSeq)?.replyToSeq ?? null;
    if (replyToSeq === null) return false;
    return (yield* topics.ofMessage(envelope.bot.id, replyToSeq))?.topicId === topic.topicId;
  });

  /** One delivery, holding its place in its bot's lane until it is answered, failed or stopped. */
  const runDelivery: (deliveryId: string) => Effect.Effect<void> = Effect.fn(
    "ChatBotService.runDelivery",
  )(
    function* (deliveryId: string) {
      const row = yield* store.get(deliveryId);
      if (row === undefined || row.state !== "queued" || cancelled.has(deliveryId)) return;
      const boundThreadId = ThreadId.make(row.threadId);
      const bot = (yield* store.bots).find((candidate) => candidate.id === row.botId);
      if (bot === undefined || bot.status !== "active" || bot.threadId !== row.threadId) {
        yield* store.update(deliveryId, { state: "cancelled" });
        return;
      }
      // Confirmed before the model starts: a delivery cancelled meanwhile never runs.
      const started = yield* relay.reportDelivery(deliveryId, "running");
      if (started === "closed") {
        remember(deliveryId);
        yield* store.update(deliveryId, { state: "cancelled" });
        return;
      }
      if (started === "unreachable") return;
      if (cancelled.has(deliveryId)) return;
      const envelope = row.envelope;
      // A scheduled delivery's prompt is read now: a task deleted since it fired does not run. It
      // is the one a group owner or admin confirmed (or a webhook request filled in from it), not
      // a later local edit.
      let taskPrompt: string | undefined;
      if (envelope.trigger.kind === "schedule") {
        const runner = yield* scheduleRunner;
        taskPrompt = runner === undefined ? undefined : yield* runner.taskPrompt(envelope.trigger);
        if (taskPrompt === undefined) {
          return yield* reportFailed(deliveryId, { reason: "task_gone" });
        }
      }
      // Once the prompt is read and the delivery has left `queued`, a spent one-time task may go.
      const trigger = envelope.trigger;
      const promptUsed =
        trigger.kind === "schedule"
          ? scheduleRunner.pipe(
              Effect.flatMap((runner) =>
                runner === undefined ? Effect.void : runner.deliveryStarted(trigger),
              ),
            )
          : Effect.void;
      const topic = yield* topics.ofDelivery(deliveryId);
      const current = yield* activate(
        deliveryId,
        row.botId,
        boundThreadId,
        topic?.threadId ?? deliveryThreadIdFor(deliveryId),
      );
      yield* Effect.gen(function* () {
        const threadId = yield* openRunThread(deliveryId, boundThreadId, envelope, topic);
        current.threadId = threadId;
        const fullAccess = envelope.bot.policy.fullAccess === true;
        // Full access is the side chat's own mode; the bound thread's is the owner's to keep.
        if (fullAccess && threadId !== boundThreadId) {
          yield* threads
            .dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make(`chat-bot:full-access:${deliveryId}`),
              threadId,
              runtimeMode: "full-access",
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("A group chat delivery keeps its thread's mode", {
                  deliveryId,
                  error,
                }),
              ),
            );
        }
        // Made before the run starts: the prompt tells it to write its reply's files there.
        const folder = Option.isNone(attachmentFiles)
          ? undefined
          : yield* attachmentFiles.value.prepare(deliveryId);
        const dispatched = yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId: commandIdFor(deliveryId),
            messageId: MessageId.make(`chat-bot:${deliveryId}`),
            threadId,
            text: chatBotPrompt(
              envelope,
              taskPrompt,
              folder,
              threadId !== boundThreadId,
              yield* repliesInTopic(envelope, topic, threadId),
            ),
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            // Never steers the owner's own run, when it runs in the bound thread.
            dispatchMode: { type: "queue_after_active" },
            actingAccountId: envelope.rootUser.userId,
            originBotDeliveryId: deliveryId,
            botDeliveryId: deliveryId,
            ...(fullAccess || envelope.bot.policy.runtimeModeCeiling === null
              ? {}
              : { runtimeModeCeiling: envelope.bot.policy.runtimeModeCeiling }),
          })
          .pipe(Effect.result);
        if (dispatched._tag === "Failure") {
          yield* Effect.logWarning("Could not start a group chat delivery", {
            deliveryId,
            error: dispatched.failure,
          });
          yield* reportFailed(deliveryId, { reason: "unknown" });
          return yield* promptUsed;
        }
        const run = (yield* deliveryRuns(threadId, deliveryId))[0];
        if (run === undefined) {
          yield* reportFailed(deliveryId, { reason: "unknown" });
          return yield* promptUsed;
        }
        yield* store.update(deliveryId, { state: "running", runId: run.id });
        yield* promptUsed;
        // A stop that arrived while the run was being created missed it.
        if (yield* Deferred.isDone(current.stop)) {
          yield* stopDeliveryRuns(threadId, deliveryId, "The group chat cancelled this request.");
          return;
        }
        yield* follow(current, run.id);
      }).pipe(Effect.ensuring(deactivate(current)));
    },
    (effect, deliveryId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Group chat delivery failed", { deliveryId, cause }),
        ),
      ),
  );

  /** A delivery already dispatched (a retry, or before a restart): follow it in its place. */
  const finishLater: (deliveryId: string) => Effect.Effect<void> = Effect.fn(
    "ChatBotService.finishLater",
  )(
    function* (deliveryId: string) {
      const latest = yield* store.get(deliveryId);
      if (latest === undefined || !ChatBotStore.OPEN_STATES.includes(latest.state)) return;
      const threadId = yield* runThreadOf(latest);
      const runs = yield* deliveryRuns(threadId, deliveryId);
      const first = runs[0];
      if (first === undefined) {
        // Reported running but never dispatched: start it as if just confirmed.
        yield* store.update(deliveryId, { state: "queued" });
        return yield* runDelivery(deliveryId);
      }
      // Waiting before the restart: the hour runs from when it started waiting.
      let remaining = WAITING_FOR_OWNER_MS;
      if (latest.state === "waiting") {
        const since = DateTime.make(latest.updatedAt);
        const now = yield* DateTime.now;
        remaining =
          since._tag === "Some"
            ? WAITING_FOR_OWNER_MS -
              (DateTime.toEpochMillis(now) - DateTime.toEpochMillis(since.value))
            : 0;
        if (remaining <= 0) return yield* stopDelivery(deliveryId, "timeout");
      }
      const current = yield* activate(
        deliveryId,
        latest.botId,
        ThreadId.make(latest.threadId),
        threadId,
      );
      yield* Effect.gen(function* () {
        if (latest.state === "waiting") {
          const { runtimeRequests } = yield* threads
            .getThreadRecords(threadId, ["runtimeRequests"], {
              runtimeRequestStatuses: ["pending"],
            })
            .pipe(Effect.orElseSucceed(() => ({ runtimeRequests: [] as const })));
          for (const request of runtimeRequests) current.waiting.set(request.id, threadId);
          if (current.waiting.size > 0) yield* startWaitingTimer(current, remaining);
          else yield* markRunning(current);
        }
        yield* follow(current, first.id);
      }).pipe(Effect.ensuring(deactivate(current)));
    },
    (effect, deliveryId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not resume a group chat delivery", { deliveryId, cause }),
        ),
        Effect.ensuring(Effect.sync(() => resuming.delete(deliveryId))),
      ),
  );

  /**
   * Follows a dispatched delivery nobody follows now, once. It already runs, so it takes its place
   * in the bot's lane whatever the limit; new ones wait for room.
   */
  const resume = Effect.fn("ChatBotService.resume")(function* (row: ChatBotStore.StoredDelivery) {
    const { deliveryId, botId } = row;
    const lane = laneOf(botId);
    if (active.has(deliveryId) || resuming.has(deliveryId) || lane.running.has(deliveryId)) return;
    const index = lane.waiting.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index !== -1) lane.waiting.splice(index, 1);
    resuming.add(deliveryId);
    lane.running.set(deliveryId, serialKeysOf(row.envelope));
    const topic = yield* topics.ofDelivery(deliveryId);
    if (topic !== undefined)
      lane.running.set(deliveryId, serialKeysOf(row.envelope, topic.topicId));
    yield* fork(finishLater(deliveryId).pipe(Effect.ensuring(release(botId, deliveryId))));
  });

  const startWaitingTimer = Effect.fn("ChatBotService.startWaitingTimer")(function* (
    current: ActiveDelivery,
    millis: number,
  ) {
    current.timer = yield* Effect.sleep(Duration.millis(millis)).pipe(
      Effect.andThen(Effect.suspend(() => timeOutWaiting(current))),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not time out a group chat delivery", { cause }),
      ),
      Effect.forkIn(scope),
    );
  });

  const markRunning = Effect.fn("ChatBotService.markRunning")(function* (current: ActiveDelivery) {
    if (current.timer !== undefined) yield* Fiber.interrupt(current.timer);
    current.timer = undefined;
    const reported = yield* relay.reportDelivery(current.deliveryId, "running");
    if (reported === "closed") return yield* stopDelivery(current.deliveryId, "cancelled");
    yield* store.update(current.deliveryId, { state: "running" });
  });

  /**
   * An hour without the owner's answer declines what the delivery waits on, so its run tells the
   * group in a line that the owner did not approve it. One it cannot decline, or a second wait
   * after that, fails the delivery instead.
   */
  const timeOutWaiting = Effect.fn("ChatBotService.timeOutWaiting")(function* (
    current: ActiveDelivery,
  ) {
    current.timer = undefined;
    if (current.timedOut || current.waiting.size === 0) {
      return yield* stopDelivery(current.deliveryId, "timeout");
    }
    current.timedOut = true;
    let declined = true;
    for (const [requestId, threadId] of current.waiting) {
      const answered = yield* threads
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`chat-bot:decline:${current.deliveryId}:${requestId}`),
          threadId,
          requestId: RuntimeRequestId.make(requestId),
          decision: "decline",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.result);
      if (answered._tag === "Failure") declined = false;
    }
    if (!declined) yield* stopDelivery(current.deliveryId, "timeout");
  });

  /** Whether the delivery waits on its owner: any of its runs, its children's included. */
  const markWaiting = Effect.fn("ChatBotService.markWaiting")(function* (
    current: ActiveDelivery,
    requestId: string,
    threadId: ThreadId,
    pending: boolean,
  ) {
    const before = current.waiting.size;
    if (pending) current.waiting.set(requestId, threadId);
    else current.waiting.delete(requestId);
    const after = current.waiting.size;
    if (before === 0 && after > 0) {
      if (current.timedOut) return yield* stopDelivery(current.deliveryId, "timeout");
      // The owner's push opens the thread the approval waits in: the side chat, or a task's.
      const reported = yield* relay.reportDelivery(
        current.deliveryId,
        "waiting_for_owner",
        undefined,
        threadId,
      );
      if (reported === "closed") return yield* stopDelivery(current.deliveryId, "cancelled");
      yield* store.update(current.deliveryId, { state: "waiting" });
      yield* startWaitingTimer(current, WAITING_FOR_OWNER_MS);
    } else if (before > 0 && after === 0) {
      yield* markRunning(current);
    }
  });

  const unbind = Effect.fn("ChatBotService.unbind")(function* (botId: string) {
    for (const row of yield* store.open) {
      if (row.botId === botId) yield* stopDelivery(row.deliveryId, "cancelled");
    }
  });

  /** A bound thread never settles by itself, and a gone one makes its bot invalid. */
  const checkBoundThread = Effect.fn("ChatBotService.checkBoundThread")(function* (bot: ChatBot) {
    const shell = yield* threads
      .getThreadShell(bot.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
      yield* relay.reportBotStatus(bot.id, "invalid");
      yield* store.markInvalid(bot.id);
      yield* unbind(bot.id);
      return;
    }
    if (autoSettleOff.has(bot.threadId)) return;
    autoSettleOff.add(bot.threadId);
    if (shell.autoSettleDisabledAt !== null && shell.autoSettleDisabledAt !== undefined) return;
    yield* threads
      .dispatch({
        type: "thread.auto-settle.set",
        commandId: CommandId.make(`chat-bot:auto-settle:${bot.id}:${bot.threadId}`),
        threadId: bot.threadId,
        enabled: false,
      })
      .pipe(Effect.ignore);
  });

  /** What a sync owes besides new deliveries: held ones, unposted answers, unheard failures. */
  const resumeUnfinished = Effect.gen(function* () {
    const rows = (yield* store.open).filter((row) => !cancelled.has(row.deliveryId));
    // Those already running take their places before any queued one starts.
    for (const row of rows) {
      if (row.state === "failing") {
        yield* reportFailed(row.deliveryId, failures.get(row.deliveryId) ?? { reason: "unknown" });
      } else if (row.state !== "queued") yield* resume(row);
    }
    for (const row of rows) {
      if (row.state === "queued") yield* place(row.botId, row.deliveryId, row.envelope);
    }
    // A limit the owner raised since lets requests already waiting start now.
    for (const botId of lanes.keys()) yield* pump(botId);
  });

  const syncOnce = Effect.gen(function* () {
    let previousPage = "";
    let lastPage: RelayChatBotSyncResponse | undefined;
    let fetchedSeq = 0;
    for (let page = 0; page < SYNC_PAGES_MAX; page++) {
      const runner = yield* scheduleRunner;
      const askedSeq = runner === undefined ? 0 : yield* runner.mirrorSeq;
      const synced = yield* relay.sync;
      if (synced === null) return;
      lastPage = synced;
      fetchedSeq = askedSeq;
      const before = yield* store.bots;
      yield* store.replaceBots(synced.bots);
      const kept = new Set(synced.bots.map((bot) => bot.id));
      // Missing from the full list: unbound there (G42 R42).
      for (const bot of before) if (!kept.has(bot.id)) yield* unbind(bot.id);
      for (const bot of synced.bots) {
        if (bot.status === "active") yield* checkBoundThread(bot);
      }
      for (const id of synced.cancelledDeliveryIds) {
        remember(id);
        yield* stopDelivery(id, "cancelled");
      }
      for (const envelope of synced.deliveries) yield* accept(envelope, "sync");
      if (!synced.hasMore) break;
      // The same page again: confirming did not move the relay on; stop rather than spin.
      const thisPage = synced.deliveries.map((envelope) => envelope.deliveryId).join(",");
      if (thisPage === previousPage) break;
      previousPage = thisPage;
    }
    // Group scheduled tasks follow the relay's full mirror.
    const runner = yield* scheduleRunner;
    if (runner !== undefined && lastPage !== undefined) {
      yield* runner.synced({ bots: lastPage.bots, schedules: lastPage.schedules, fetchedSeq });
    }
    yield* resumeUnfinished;
  });

  const syncNow: Effect.Effect<void> = syncLock
    .withPermits(1)(syncOnce)
    .pipe(
      Effect.catchCause((cause) => Effect.logWarning("Chat bot sync failed", { cause })),
      Effect.withSpan("ChatBotService.sync"),
    );

  const receive: ChatBotService["Service"]["receive"] = Effect.fn("ChatBotService.receive")(
    function* (delivery) {
      if (delivery.type === "sync") return yield* syncNow;
      yield* accept(delivery.envelope, "post");
    },
    Effect.catchCause((cause) => Effect.logWarning("Chat bot delivery not taken", { cause })),
  );

  const mention: ChatBotService["Service"]["mention"] = Effect.fn("ChatBotService.mention")(
    function* (input) {
      if (input.subagent || input.botDeliveryId === undefined) {
        return yield* new ChatBotToolError({
          code: "not_group_chat_run",
          message:
            "Only the group chat request's own run can mention other AIs; a delegated task cannot.",
        });
      }
      const row = yield* store.get(input.botDeliveryId);
      if (
        row === undefined ||
        !(yield* isDeliveryThread(row, input.threadId)) ||
        !ChatBotStore.OPEN_STATES.includes(row.state)
      ) {
        return yield* new ChatBotToolError({
          code: "delivery_closed",
          message: "This group chat request is no longer open.",
        });
      }
      if (input.bots.length > CHAT_BOT_MENTIONS_MAX) {
        return yield* new ChatBotToolError({
          code: "too_many",
          message: `Mention at most ${CHAT_BOT_MENTIONS_MAX} AIs.`,
        });
      }
      const known = mentionableBots(row.envelope, yield* store.bots);
      const byName = new Map(
        [...known].map(([id, name]) => [name.trim().toLowerCase(), id] as const),
      );
      const ids: Array<string> = [];
      for (const raw of input.bots) {
        const wanted = raw.trim().replace(/^@/u, "");
        const id = known.has(wanted) ? wanted : byName.get(wanted.toLowerCase());
        if (id === undefined) {
          return yield* new ChatBotToolError({
            code: "unknown_bot",
            message: `No AI named "${wanted}" in this group's recent messages. Known: ${
              [...known.values()].filter((name) => name !== row.envelope.bot.name).join(", ") ||
              "none"
            }.`,
          });
        }
        if (id === row.envelope.bot.id) {
          return yield* new ChatBotToolError({
            code: "self_mention",
            message: "You cannot wake yourself.",
          });
        }
        if (!ids.includes(id)) ids.push(id);
      }
      yield* store.update(input.botDeliveryId, { mentionBotIds: ids });
      return { mentioned: ids.map((id) => ({ id, name: known.get(id) ?? id })) };
    },
  );

  /** The running delivery a tool call speaks for, if it is still running here. */
  const ownActive = Effect.fn("ChatBotService.ownActive")(function* (input: {
    readonly threadId: ThreadId;
    readonly botDeliveryId: string | undefined;
    readonly subagent: boolean;
  }) {
    if (input.subagent || input.botDeliveryId === undefined) {
      return yield* new ChatBotToolError({
        code: "not_group_chat_run",
        message: "Only the group chat request's own run can attach files; a delegated task cannot.",
      });
    }
    const current = active.get(input.botDeliveryId);
    const row = yield* store.get(input.botDeliveryId);
    if (
      current === undefined ||
      cancelled.has(input.botDeliveryId) ||
      row === undefined ||
      !(yield* isDeliveryThread(row, input.threadId)) ||
      !ChatBotStore.OPEN_STATES.includes(row.state)
    ) {
      return yield* new ChatBotToolError({
        code: "delivery_closed",
        message: "This group chat request is no longer open.",
      });
    }
    return { current, row };
  });

  const attach: ChatBotService["Service"]["attach"] = Effect.fn("ChatBotService.attach")(
    function* (input) {
      const { current } = yield* ownActive(input);
      return yield* current.attachLock.withPermits(1)(
        Effect.gen(function* () {
          // Checked again: the delivery may have ended while an earlier call held the lock.
          const { row } = yield* ownActive(input);
          const deliveryId = row.deliveryId;
          let uploadsLeft = row.uploadsLeft ?? CHAT_BOT_REPLY_UPLOADS_MAX;
          const attached: Array<ChatMessageAttachment> = [];
          // One file read and held at a time: a reply may carry ten videos.
          for (const file of input.files) {
            const bytes = yield* readCheckedReplyFile(file).pipe(
              Effect.tapError(() => store.update(deliveryId, { uploadsLeft })),
            );
            const result = yield* relay.uploadAttachment(deliveryId, file.name, bytes);
            if (result.type === "ok") {
              attached.push(result.value.attachment);
              uploadsLeft = result.value.uploadsLeft;
              continue;
            }
            yield* store.update(deliveryId, { uploadsLeft });
            if (result.type === "unreachable") {
              return yield* new ChatBotToolError({
                code: "relay_unavailable",
                message:
                  "fwai Connect cannot be reached right now; no files were attached. Try again, or answer without them.",
              });
            }
            switch (result.code) {
              case "attachment_type":
                return yield* new ChatBotToolError({
                  code: "attachment_rejected",
                  message: `"${file.name}" was not attached: its contents are not what its name says, or chats do not take this type. Nothing changed.`,
                });
              case "attachment_too_large":
                return yield* new ChatBotToolError({
                  code: "attachment_rejected",
                  message: `"${file.name}" was not attached: it is too large. Nothing changed.`,
                });
              case "attachment_limit":
                yield* store.update(deliveryId, { uploadsLeft: 0 });
                return yield* new ChatBotToolError({
                  code: "attachment_limit",
                  message:
                    "This request has uploaded all the files it may; the files chosen before stay attached.",
                });
              default:
                return yield* new ChatBotToolError({
                  code: "delivery_closed",
                  message: "This group chat request is no longer open.",
                });
            }
          }
          // Uploads can take minutes; a delivery stopped meanwhile keeps nothing.
          yield* ownActive(input);
          yield* store.update(deliveryId, { attachments: attached, uploadsLeft });
          return { attached, uploadsLeft };
        }),
      );
    },
  );

  const deliveryWorktrees: ChatBotService["Service"]["deliveryWorktrees"] = Effect.fn(
    "ChatBotService.deliveryWorktrees",
  )(function* (threadId, deliveryId) {
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => ({ subagents: [] as const })));
    const paths: Array<string> = [];
    for (const task of subagents) {
      if (task.childThreadId === null) continue;
      const childRuns = yield* threadRuns(task.childThreadId);
      if (!childRuns.some((run) => run.originBotDeliveryId === deliveryId)) continue;
      const shell = yield* threads
        .getThreadShell(task.childThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell?.worktreePath != null) paths.push(shell.worktreePath);
    }
    return paths;
  });

  const history: ChatBotService["Service"]["history"] = Effect.fn("ChatBotService.history")(
    function* (input) {
      if (input.originBotDeliveryId === undefined) {
        return yield* new ChatBotToolError({
          code: "not_group_chat_run",
          message: "Only a run started from a group chat can read its history.",
        });
      }
      const result = yield* relay.history(input.originBotDeliveryId, {
        before: input.before,
        limit: input.limit,
      });
      if (result.type === "unreachable") {
        return yield* new ChatBotToolError({
          code: "relay_unavailable",
          message: "fwai Connect cannot be reached right now.",
        });
      }
      if (result.type === "refused") {
        return yield* new ChatBotToolError(
          result.code === "history_limit"
            ? {
                code: "history_limit",
                message: "This request has read all the history it may read.",
              }
            : { code: "delivery_closed", message: "This group chat request is no longer open." },
        );
      }
      return {
        messages: formatGroupMessages(input.originBotDeliveryId, result.page.messages),
        nextBeforeSeq: result.page.nextBeforeSeq,
        callsLeft: result.page.callsLeft,
      };
    },
  );

  const resolve: ChatBotService["Service"]["resolve"] = Effect.fn("ChatBotService.resolve")(
    function* (input) {
      if (input.botDeliveryId === undefined || input.subagent) {
        return yield* new ChatBotToolError({
          code: "not_group_chat_run",
          message: "Only the run a group chat started in its own thread can mark messages handled.",
        });
      }
      const result = yield* relay.resolve(input.botDeliveryId, input.seqs);
      if (result.type === "unreachable") {
        return yield* new ChatBotToolError({
          code: "relay_unavailable",
          message: "fwai Connect cannot be reached right now.",
        });
      }
      if (result.type === "refused") {
        return yield* new ChatBotToolError(
          result.code === "not_own_message"
            ? {
                code: "not_own_message",
                message:
                  "Nothing was marked: every seq must be one of your own replies in this group, not taken back.",
              }
            : { code: "delivery_closed", message: "This group chat request is no longer open." },
        );
      }
      return { resolved: result.value.resolved };
    },
  );

  const onEvent: ChatBotService["Service"]["onEvent"] = Effect.fn("ChatBotService.onEvent")(
    function* (stored) {
      const event = stored.event;
      if (event.type === "runtime-request.updated") {
        if (active.size === 0 || event.runId === undefined) return;
        const runs: ReadonlyArray<OrchestrationV2Run> = yield* threads
          .getThreadRecords(event.threadId, ["runs"], { runIds: [event.runId] })
          .pipe(
            Effect.map((records) => records.runs),
            Effect.orElseSucceed((): ReadonlyArray<OrchestrationV2Run> => []),
          );
        const deliveryId = runs[0]?.originBotDeliveryId;
        const current = deliveryId === undefined ? undefined : active.get(deliveryId);
        if (current === undefined) return;
        yield* markWaiting(
          current,
          event.payload.id,
          event.threadId,
          event.payload.status === "pending",
        );
        return;
      }
      if (event.type === "thread.archived" || event.type === "thread.deleted") {
        // The relay binds a thread to one live bot; every match is told anyway.
        const bots = (yield* store.bots).filter(
          (candidate) => candidate.threadId === event.threadId && candidate.status !== "removed",
        );
        for (const bot of bots) {
          yield* relay.reportBotStatus(bot.id, "invalid");
          yield* store.markInvalid(bot.id);
          yield* unbind(bot.id);
        }
      }
    },
    Effect.catchCause((cause) => Effect.logWarning("Chat bot event not handled", { cause })),
  );

  const recover = Effect.gen(function* () {
    if ((yield* store.bots).length > 0) yield* fork(syncNow);
    yield* resumeUnfinished;
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Chat bot recovery failed", { cause })),
    Effect.withSpan("ChatBotService.recover"),
  );

  const idle: Effect.Effect<void> = Effect.suspend(() =>
    running.size === 0 ? Effect.void : Fiber.awaitAll([...running]).pipe(Effect.andThen(idle)),
  );

  const acceptFired: ChatBotService["Service"]["acceptFired"] = (envelope) =>
    accept(envelope, "sync").pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Scheduled chat delivery not taken", { cause }),
      ),
    );

  return ChatBotService.of({
    receive,
    sync: syncNow,
    acceptFired,
    mention,
    attach,
    deliveryWorktrees,
    history,
    resolve,
    attachmentLink: relay.attachment,
    isDeliveryActive: Effect.fn("ChatBotService.isDeliveryActive")(function* (deliveryId) {
      return yield* Effect.sync(() => active.has(deliveryId) && !cancelled.has(deliveryId));
    }),
    waitingRequests: Effect.fn("ChatBotService.waitingRequests")(function* (deliveryId) {
      return yield* Effect.sync(() =>
        [...(active.get(deliveryId)?.waiting ?? new Map<string, ThreadId>())].map(
          ([requestId, threadId]) => ({ requestId, threadId }),
        ),
      );
    }),
    download: relay.download,
    onEvent,
    recover,
    idle,
  });
});

export const layer = Layer.effect(ChatBotService, make);

/**
 * Follows runtime requests and bound threads going away, and syncs when the server starts with
 * bots bound and whenever fwai Connect reconnects. Nothing here runs on a timer.
 */
export const layerWatchers = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* ChatBotService;
    const eventSink = yield* EventSink.EventSinkV2;
    const endpoints = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
    const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
    const follow = (eventType: "runtime-request.updated" | "thread.archived" | "thread.deleted") =>
      eventSink.stream({ afterSequence, eventType }).pipe(
        Stream.runForEach(service.onEvent),
        Effect.catchCause((cause) => Effect.logWarning("Chat bot event stream ended", { cause })),
        Effect.forkScoped,
      );
    yield* follow("runtime-request.updated");
    yield* follow("thread.archived");
    yield* follow("thread.deleted");
    yield* (endpoints.tunnelConnectedBroadcast ?? Stream.empty).pipe(
      // cloudflared opens several connections per reconnect; one sync covers them.
      Stream.debounce("3 seconds"),
      Stream.runForEach(() => service.sync),
      Effect.forkScoped,
    );
    yield* service.recover;
  }),
);
