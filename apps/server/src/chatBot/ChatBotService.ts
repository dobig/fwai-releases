import {
  CHAT_ATTACHMENTS_PER_MESSAGE_MAX,
  CHAT_BOT_CONCURRENT_DELIVERIES_DEFAULT,
  CHAT_BOT_MENTIONS_MAX,
  CHAT_BOT_REPLY_UPLOADS_MAX,
  CHAT_MESSAGE_BODY_MAX_BYTES,
  type ChatMessageAttachment,
  type ChatBot,
  type ChatBotDeliveryBackground,
  type ChatBotDeliveryFailure,
  type ChatBotEnvelope,
  CHAT_BOT_PERMISSION_REQUEST_TTL_SECONDS,
  type FwaiPermissionId,
  type RelayChatBotPermissionAskResponse,
  chatBotConcurrentDeliveries,
  chatBotTopicRuntimeMode,
  CommandId,
  FwaiConfirmCardId,
  type ChatBotMachineCeiling,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  isRuntimeModeAbove,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  PreviewTabId,
  RuntimeRequestId,
  type RuntimeMode,
  type OrchestrationV2StoredEvent,
  type RelayChatBotDelivery,
  type RelayChatBotSyncResponse,
  ThreadId,
  ChatBotDeliveryId,
  ChatBotId,
  ChatBotScheduleId,
} from "@t3tools/contracts";
import {
  CHAT_BOT_REPORT_KEY,
  CHAT_BOT_REPORT_LIST_MAX,
  ChatBotBotStatusMessage,
  ChatBotCloseMessage,
  ChatBotDeliveryStateMessage,
  ChatBotProgressMessage,
  ChatBotReplyMessage,
  ChatBotReportMessage,
  type ChatBotDeliveryStateBody,
  RelayMessageRefusal,
} from "@t3tools/contracts/fwai/relayApi";
import { splitPermissionAsk } from "./chatBotPermissionAsk.ts";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as FwaiConfirmCards from "../fwai/confirmCards/FwaiConfirmCards.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as ChatBotAttachmentFiles from "./ChatBotAttachmentFiles.ts";
import {
  chatBotReportUnanswered,
  holdChatBotDelivery,
  type ChatBotServiceJob,
} from "./ChatBotChannel.ts";
import { makeChatBotChannelOps } from "./chatBotChannelOps.ts";
import * as ChatBotGrants from "./ChatBotGrants.ts";
import {
  type SessionPermissions,
  sessionNarrowed,
  topicToolOverrides,
} from "./chatBotRunPolicy.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotScheduleHook from "./ChatBotScheduleHook.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";
import * as ChatBotTopicTriage from "./ChatBotTopicTriage.ts";
import { takeDeliveryTabs } from "./chatBotDeliveryTabs.ts";
import {
  cameOfDelivery,
  type DeliveryThreadRecords,
  deliverySubtree,
  isDeliveryRun,
  isOwnDelegatedTask,
} from "./chatBotDeliveryThreads.ts";
import {
  DELIVERY_THREAD_PREFIX,
  deliveryThreadIdFor,
  deliveryThreadTitle,
  serialKeysOf,
} from "./chatBotLanes.ts";
import { TRIAGE_TOPICS_MAX } from "./chatBotTopicPrompt.ts";
import { runFailure } from "./chatBotFailure.ts";
import {
  BACKGROUND_REPORT_PROMPT,
  backgroundOf,
  type DeliveryWork,
  deliveryWork,
  firstReportAt,
  nextReportAt,
  progressRoundOf,
} from "./chatBotBackground.ts";
import { registerWakeDeliveryResolver } from "../orchestration-v2/fwai/fwaiWakeIdentity.ts";
import { type CheckedReplyFile, readCheckedReplyFile } from "./ChatBotReplyFiles.ts";
import { chatBotPrompt, formatGroupInfo, formatGroupMessages } from "./chatBotPrompt.ts";
import * as ChatBotSentContext from "./chatBotSentContext.ts";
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
/** Topics left unarchived per bot, in each group, the latest active; triage picks among them. */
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
    "relay_unsupported",
    "attachment_unavailable",
    "attachment_rejected",
    "attachment_limit",
    "not_permitted",
    /** `fwai_chat_add_bot`: the thread or the group would not take the AI. */
    "add_refused",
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

export interface PermissionRequestInput {
  /** The calling run's same-thread delivery; absent for a delegated child or another run. */
  readonly botDeliveryId: string | undefined;
  readonly subagent: boolean;
  /** As the bot wrote them; each must name a permission of the catalog. */
  readonly permissions: ReadonlyArray<{
    readonly permission: string;
    readonly resource?: string | undefined;
  }>;
  readonly reason: string;
}

/** A topic with a card pending keeps its side chat unarchived this long (the card's life). */
const PENDING_ASK_MS = CHAT_BOT_PERMISSION_REQUEST_TTL_SECONDS * 1000;

export class ChatBotService extends Context.Service<
  ChatBotService,
  {
    /**
     * A signed post from the relay: a nudge to sync, done before it returns; or a delivery, which
     * returns once it is held and dies when it could not be, the rest going on in the background.
     */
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
    /** `fwai_chat_group_read`: the group's details for a bot holding `chat.groups.read`, fenced as data. */
    readonly groupRead: (input: {
      readonly originBotDeliveryId: string | undefined;
    }) => Effect.Effect<{ readonly group: string }, ChatBotToolError>;
    /**
     * `fwai_permission_request`: asks the bot's owner, from the request's own run, for what its
     * calls were refused (the permissions design §7). Returns at once; approval continues later.
     */
    readonly requestPermissions: (input: PermissionRequestInput) => Effect.Effect<
      {
        /** `not_sent`: nothing it asked for is a permission, so the owner was not asked. */
        readonly outcome: RelayChatBotPermissionAskResponse["outcome"] | "not_sent";
        readonly message: string;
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
    /**
     * Its owner allowed approvals of this kind for the rest of the request: later ones are
     * accepted as they come, until it ends. False when it is not running here.
     */
    readonly allowForRun: (deliveryId: string, requestKind: string) => Effect.Effect<boolean>;
    /** A confirm card of a delivery's run opening or closing: it waits for its owner meanwhile. */
    readonly onConfirmCard: (wait: FwaiConfirmCards.ConfirmCardWait) => Effect.Effect<void>;
    /** Runtime requests and thread archive/delete events, from the event stream. */
    readonly onEvent: (stored: OrchestrationV2StoredEvent) => Effect.Effect<void>;
    /** Picks up what a restart left: queued deliveries and runs still owed an answer. */
    readonly recover: Effect.Effect<void>;
    /** Settles once every delivery started so far has finished; for tests. */
    readonly idle: Effect.Effect<void>;
    /** What a bot's sessions start with now: its side chats' mode and MCP servers. */
    readonly sessionPermissions: (botId: string) => Effect.Effect<SessionPermissions | undefined>;
    /**
     * After the bot's permissions changed here or on the relay: narrowed since `before`, its
     * running requests stop (the permissions design §5); they are not run again.
     */
    readonly permissionsChanged: (
      botId: string,
      before: SessionPermissions | undefined,
    ) => Effect.Effect<void>;
    /** fwai: on the message channel, what its callbacks left: deliveries to run or stop. */
    readonly channelWork: Effect.Effect<void>;
    /** Tells the relay what this computer holds; its answer decides the channel or the old path. */
    readonly channelReport: Effect.Effect<void>;
    readonly channelJob: (job: ChatBotServiceJob) => Effect.Effect<void>;
  }
>()("t3/chatBot/ChatBotService") {}

/** `narrowed`: its owner took away what its session started with. */
type StopReason = "cancelled" | "timeout" | "narrowed";

interface ActiveDelivery {
  readonly deliveryId: string;
  readonly botId: string;
  readonly boundThreadId: ThreadId;
  /** Where its runs are: its topic's side chat, or its own. */
  threadId: ThreadId;
  readonly stop: Deferred.Deferred<StopReason>;
  /** Its run here is over and everything it held let go. */
  readonly done: Deferred.Deferred<void>;
  /** Pending approvals and questions of its runs, by request, with the thread each waits in. */
  readonly waiting: Map<string, ThreadId>;
  /** Its owner let an hour pass once: those requests were declined, so another one fails it. */
  timedOut: boolean;
  timer: Fiber.Fiber<void> | undefined;
  /** One `fwai_chat_attach` at a time, so the stored choice is the last call's. */
  readonly attachLock: Semaphore.Semaphore;
  /** What the relay and the store were last told: waiting for the owner, or running. */
  ownerWaiting: boolean;
  /** One report of waiting or running at a time, so the last one told matches `waiting`. */
  readonly stateLock: Semaphore.Semaphore;
  /** Stopped or ended: a report or card still in flight must not write over its final state. */
  stopped: boolean;
  /** Approval kinds its owner allowed for the rest of the request: later ones are accepted. */
  readonly allowedForRun: Set<string>;
  /** Its turns are over while work they started goes on. */
  idleWithWork: boolean;
  /** It went to the background and its work has not settled: its side chat's wakes are its turns. */
  leftWork: boolean;
  /** The background phase the relay was last told; null while its turns run. */
  background: ChatBotDeliveryBackground | null;
  /** The relay takes its progress: it shows it in the background and gives up its place. */
  progressSupported: boolean;
}

interface Waiting {
  readonly deliveryId: string;
  readonly keys: ReadonlyArray<string>;
}

/**
 * A bot's deliveries: waiting in arrival order, and those it works on with their serial keys.
 * `parked` running ones wait for their owner: they keep their keys but not their slot.
 */
interface Lane {
  readonly waiting: Array<Waiting>;
  readonly running: Map<string, ReadonlyArray<string>>;
  readonly parked: Set<string>;
}

const sameBackground = (
  left: ChatBotDeliveryBackground | null,
  right: ChatBotDeliveryBackground | null,
) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.since === right.since &&
    left.note === right.note &&
    left.tasks === right.tasks);

/** The same reading of a delivery's work: nothing it must act on changed. */
const sameWork = (left: DeliveryWork, right: DeliveryWork) =>
  left.state === right.state &&
  (left.state !== "background" ||
    right.state !== "background" ||
    (left.resultRun.id === right.resultRun.id && left.notes.join("\n") === right.notes.join("\n")));

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

/** When it went to the background, for the wakes of a side chat several requests share. */
const backgroundSince = (current: ActiveDelivery) => current.background?.since ?? "\uffff";

/** A confirm card in a delivery's `waiting`, beside its runs' runtime requests. */
const CARD_REQUEST_PREFIX = "confirm-card:";

const OPEN_RUN_STATUSES = [
  "queued",
  ...ThreadManagementService.ACTIVE_RUN_STATUSES,
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;

/** Passes over a delivery's subtree a stop makes, until one finds nothing new to stop. */
const STOP_PASSES = 3;

const NO_SIDE_CHAT = {
  fork_failed:
    "Could not open a side chat of the AI's thread for this request (its worktree may still be getting ready). Try again in a moment.",
  topic_gone:
    "This topic's side chat was deleted, so the request could not run there. Send it again as a new message to start a new topic.",
} as const;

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
const FILES_NOT_PERMITTED_NOTE =
  "\n\n[files not attached: this AI may no longer attach files here]";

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
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const previews = yield* Effect.serviceOption(PreviewManager.PreviewManager);
  const confirmCards = yield* Effect.serviceOption(FwaiConfirmCards.FwaiConfirmCards);
  const withdrawCards = (deliveryId: string) =>
    Option.isNone(confirmCards) ? Effect.void : confirmCards.value.withdrawByDelivery(deliveryId);
  // Absent in tests, which then read each bot's synced grant within the default cap.
  const grants = yield* Effect.serviceOption(ChatBotGrants.ChatBotGrants);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  // Absent in tests; a narrowed bot's threads lose the MCP routes their sessions started with.
  const mcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
  // fwai: the message channel; null where its stage is closed, which keeps the old path.
  const channel = yield* makeChatBotChannelOps();
  const onChannel = channel === null ? Effect.succeed(false) : channel.on;
  /** Group tasks look again: a delivery reached its end. */
  const nudgeSchedules = channel === null ? Effect.void : channel.signals.taskWake;
  /** A delivery stopped or cancelled here: what waits on its sends sees it at once. */
  const deliveryChanged = (deliveryId: string) =>
    channel === null ? Effect.void : channel.deliveryChanged(deliveryId);
  /** Files `fwai_chat_attachment` saved for the delivery go when it does. */
  const forgetFiles = (deliveryId: string) =>
    Option.isNone(attachmentFiles) ? Effect.void : attachmentFiles.value.forget(deliveryId);

  const lanes = new Map<string, Lane>();
  /** Whether the relay took a progress post last time it was asked; unknown until then. */
  let progressRoute: boolean | undefined;
  /** fwai: topics whose request asked the owner, until the card would expire; kept unarchived. */
  const pendingAsks = new Map<string, number>();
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

  // A wake in a side chat where a request's work runs in the background is that request's turn;
  // with several, the one longest there.
  const unregisterWakes = registerWakeDeliveryResolver((threadId) => {
    let chosen: ActiveDelivery | undefined;
    for (const current of active.values()) {
      if (!current.leftWork || !isLive(current) || current.threadId !== threadId) continue;
      if (chosen === undefined || backgroundSince(current) < backgroundSince(chosen)) {
        chosen = current;
      }
    }
    return chosen?.deliveryId;
  });
  yield* Effect.addFinalizer(() => Effect.sync(unregisterWakes));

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
    const lane: Lane = { waiting: [], running: new Map(), parked: new Set() };
    lanes.set(botId, lane);
    return lane;
  };
  const resuming = new Set<string>();
  /** Deliveries being put in a topic, and each bot's last one, which the next waits for. */
  const routing = new Set<string>();
  const routingTail = new Map<string, Deferred.Deferred<void>>();

  /** What each side chat was sent, so a topic's later turns carry only what is new. */
  const sentContexts = ChatBotSentContext.makeSentContexts();

  /** Why each `failing` delivery failed, told with it again; after a restart, `unknown`. */
  const failures = new Map<string, ChatBotDeliveryFailure>();

  /** `failed` the relay did not hear stays `failing` and is told again at the next sync. */
  const reportFailed = Effect.fn("ChatBotService.reportFailed")(function* (
    deliveryId: string,
    failure: ChatBotDeliveryFailure,
  ) {
    if (channel !== null && (yield* channel.on)) {
      // The outbox holds it until the relay has it: final here at once.
      failures.delete(deliveryId);
      yield* channel
        .sendPlain({
          type: ChatBotDeliveryStateMessage.type,
          key: deliveryId,
          body: { deliveryId, state: "failed", failure } satisfies ChatBotDeliveryStateBody,
          writes: store.update(deliveryId, { state: "failed" }),
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not record a failed group chat delivery", { cause }).pipe(
              Effect.andThen(store.update(deliveryId, { state: "failing" })),
            ),
          ),
        );
      return yield* nudgeSchedules;
    }
    const outcome = yield* relay.reportDelivery(deliveryId, "failed", failure);
    if (outcome === "unreachable") failures.set(deliveryId, failure);
    else failures.delete(deliveryId);
    yield* store.update(deliveryId, { state: outcome === "unreachable" ? "failing" : "failed" });
  });

  /**
   * Where a delivery stands, for the relay. On the channel it answers `ok` once queued: a refusal
   * stops the delivery there, through `chatBot.deliveryState`'s callback.
   */
  const reportState = Effect.fn("ChatBotService.reportState")(function* (
    ...args: Parameters<ChatBotRelay.ChatBotRelay["Service"]["reportDelivery"]>
  ) {
    if (channel === null || !(yield* channel.on)) return yield* relay.reportDelivery(...args);
    const [deliveryId, state, failure, threadId, background] = args;
    return yield* channel
      .sendPlain({
        type: ChatBotDeliveryStateMessage.type,
        key: deliveryId,
        body: {
          deliveryId,
          state,
          ...(failure === undefined ? {} : { failure }),
          ...(threadId === undefined ? {} : { threadId }),
          ...(background === undefined ? {} : { background }),
        } as ChatBotDeliveryStateBody,
      })
      .pipe(
        Effect.as("ok" as const),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not queue a group chat delivery's state", { cause }).pipe(
            Effect.as("unreachable" as const),
          ),
        ),
      );
  });

  /** A bot's thread is gone here, or its owner unbound it. */
  const reportBotStatus = Effect.fn("ChatBotService.reportBotStatus")(function* (
    bot: ChatBot,
    status: "invalid" | "removed",
  ) {
    if (channel === null || !(yield* channel.on)) {
      return yield* relay.reportBotStatus(bot.id, status);
    }
    yield* channel
      .sendPlain({
        type: ChatBotBotStatusMessage.type,
        key: bot.id,
        body: { botId: bot.id, threadId: bot.threadId, status },
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not queue a group AI's status", { cause }),
        ),
      );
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

  const readDeliveryThread = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["runs", "subagents"]).pipe(
      Effect.map(({ thread, runs, subagents }): DeliveryThreadRecords => ({
        thread,
        runs,
        subagents,
      })),
      Effect.orElseSucceed((): DeliveryThreadRecords => ({
        thread: undefined,
        runs: [],
        subagents: [],
      })),
    );

  /** The delivery's whole subtree from `threadId`, where its runs are: that thread first. */
  const subtreeOf = (threadId: ThreadId, deliveryId: string) =>
    deliverySubtree([threadId], deliveryId, readDeliveryThread, sql);

  const isOpen = (run: OrchestrationV2Run) =>
    (OPEN_RUN_STATUSES as ReadonlyArray<string>).includes(run.status);

  const stopRun = (
    threadId: ThreadId,
    deliveryId: string,
    run: OrchestrationV2Run,
    reason: string,
  ) => {
    const commandId = CommandId.make(`chat-bot:stop:${deliveryId}:${run.id}`);
    return threads
      .dispatch(
        run.status === "queued"
          ? { type: "queued-run.cancel", commandId, threadId, runId: run.id }
          : { type: "run.interrupt", commandId, threadId, runId: run.id, reason },
      )
      .pipe(Effect.ignore);
  };

  /**
   * One pass over the delivery's subtree; what it stopped goes into `stopped`, so a later pass
   * stops only what started since. Returns whether it stopped anything.
   */
  const stopDeliveryPass = Effect.fn("ChatBotService.stopDeliveryPass")(function* (
    threadId: ThreadId,
    deliveryId: string,
    reason: string,
    stopped: Set<string>,
  ) {
    let progressed = false;
    const stopOnce = (key: string, stop: Effect.Effect<void>) =>
      stopped.has(key)
        ? Effect.void
        : Effect.suspend(() => {
            stopped.add(key);
            progressed = true;
            return stop;
          });
    const tree = yield* subtreeOf(threadId, deliveryId);
    // Delegated tasks it started, by child thread; never a link or assigned task, nor the owner's.
    const ownTasks = new Map<ThreadId, OrchestrationV2Subagent>();
    for (const [parent, records] of tree) {
      for (const task of records.subagents) {
        const child = task.childThreadId === null ? undefined : tree.get(task.childThreadId);
        if (child !== undefined && isOwnDelegatedTask(task, records, child, deliveryId)) {
          ownTasks.set(task.childThreadId!, task);
        }
        // A link task one of its runs assigned is stopped, as its requester would stop it.
        if (
          task.link !== undefined &&
          task.result === null &&
          records.runs.some((run) => run.id === task.runId && isDeliveryRun(run, deliveryId))
        ) {
          yield* stopOnce(
            `link:${task.id}`,
            threads
              .dispatch({
                type: "link_task.mark-stopped",
                commandId: CommandId.make(`chat-bot:stop-link:${deliveryId}:${task.id}`),
                requesterThreadId: parent,
                taskId: task.id,
                stoppedBy: "the group chat request's stop",
              })
              .pipe(Effect.ignore),
          );
        }
      }
    }
    for (const [other, records] of tree) {
      const open = records.runs.filter(isOpen);
      if (other === threadId) {
        // Its own runs and its work's here, never the owner's.
        for (const run of open) {
          if (isDeliveryRun(run, deliveryId)) {
            yield* stopOnce(run.id, stopRun(other, deliveryId, run, reason));
          }
        }
        continue;
      }
      const task = ownTasks.get(other);
      if (task !== undefined) {
        if (open.length === 0 && task.result !== null) continue;
        // Keyed by the run it stops, so a later stop of a newer run is not a replay of this one.
        const key = `${task.id}:${open[0]?.id ?? "idle"}`;
        yield* stopOnce(
          `task:${key}`,
          threads
            .dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`chat-bot:stop-task:${deliveryId}:${key}`),
              threadId: other,
              reason,
            })
            .pipe(Effect.ignore),
        );
        continue;
      }
      // A linked, sent-to or launched thread, or the owner's: only the delivery's work's runs.
      for (const run of open) {
        if (run.originBotDeliveryId === deliveryId) {
          yield* stopOnce(run.id, stopRun(other, deliveryId, run, reason));
        }
      }
    }
    return progressed;
  });

  /**
   * Interrupts the delivery's runs in its thread, never the owner's, and stops all its work
   * started, at any depth: its delegated tasks, and its runs in any other thread. Work that starts
   * while it stops (a continuation, a task's wake) is caught by another pass.
   */
  const stopDeliveryRuns = Effect.fn("ChatBotService.stopDeliveryRuns")(function* (
    threadId: ThreadId,
    deliveryId: string,
    reason: string,
  ) {
    const stopped = new Set<string>();
    for (let pass = 0; pass < STOP_PASSES; pass++) {
      if (!(yield* stopDeliveryPass(threadId, deliveryId, reason, stopped))) return;
    }
  });

  /**
   * The threads the delivery owns from `threadId`, at any depth: its side chat, its delegated tasks
   * and the threads its work created or forked; never the bound thread, nor an owner's thread it
   * only sent to.
   */
  const ownedThreads = Effect.fn("ChatBotService.ownedThreads")(function* (
    threadId: ThreadId,
    deliveryId: string,
    boundThreadId: string,
  ) {
    const owned: Array<ThreadId> = [];
    for (const [other, records] of yield* subtreeOf(threadId, deliveryId)) {
      if (other !== boundThreadId && cameOfDelivery(records, deliveryId)) owned.push(other);
    }
    return owned;
  });

  /**
   * Where a delivery's runs are: its side chat, or the bound thread for one that ran there before
   * a request that cannot open a side chat failed instead (dobig/fwai_code#706).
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
  const stopText = (reason: StopReason) =>
    reason === "timeout"
      ? "Nobody answered the owner's approval for an hour."
      : reason === "narrowed"
        ? "The AI's owner changed what it may do; ask it again."
        : "The group chat cancelled this request.";

  const stopDelivery = Effect.fn("ChatBotService.stopDelivery")(function* (
    deliveryId: string,
    reason: StopReason,
    /** fwai: a delivery the relay ended (`stopping`): `cancelled` only once its runs stopped. */
    settle = false,
  ) {
    remember(deliveryId);
    // A failure still owed to the relay is not owed once the relay cancelled it.
    if (reason === "cancelled") failures.delete(deliveryId);
    for (const lane of lanes.values()) {
      const index = lane.waiting.findIndex((entry) => entry.deliveryId === deliveryId);
      if (index !== -1) lane.waiting.splice(index, 1);
    }
    const row = yield* store.get(deliveryId);
    if (row === undefined) return;
    // fwai: one the relay already ended settles that way, or no later sync would pick it up.
    if (row.state === "stopping" && !settle) return yield* fork(settleStopping(deliveryId));
    if (!(ChatBotStore.OPEN_STATES.includes(row.state) || (settle && row.state === "stopping"))) {
      return;
    }
    const stopping = active.get(deliveryId);
    if (stopping !== undefined) stopping.stopped = true;
    if (!settle) {
      yield* store.update(deliveryId, { state: reason === "cancelled" ? "cancelled" : "failing" });
    }
    yield* deliveryChanged(deliveryId);
    if ((row.state !== "queued" && row.state !== "starting") || active.has(deliveryId)) {
      const runThread = yield* runThreadOf(row);
      yield* stopDeliveryRuns(runThread, deliveryId, stopText(reason));
      // Its background commands live in its side chat's session, which only a stop of that
      // thread ends: done only while no other open request shares it.
      if (
        stopping?.leftWork === true &&
        runThread !== row.threadId &&
        ![...active.values()].some(
          (other) => other.deliveryId !== deliveryId && other.threadId === runThread,
        )
      ) {
        yield* threads
          .dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`chat-bot:stop-background:${deliveryId}`),
            threadId: runThread,
            reason: stopText(reason),
          })
          .pipe(Effect.ignore);
      }
      // Its sessions' gateway routes were granted with the old permissions: they go now. The
      // bound thread's, and owner threads it only messaged, are the owner's.
      if (reason === "narrowed" && Option.isSome(mcpGateway)) {
        for (const threadId of yield* ownedThreads(runThread, deliveryId, row.threadId)) {
          yield* mcpGateway.value.forgetThread(threadId);
        }
      }
    }
    // Its cards go with it: nobody is left to retry what they approve.
    yield* withdrawCards(deliveryId);
    // Told before its place goes to the bot's next delivery.
    if (reason === "timeout") yield* reportFailed(deliveryId, { reason: "timeout" });
    if (reason === "narrowed") {
      yield* reportFailed(deliveryId, {
        reason: "unknown",
        detail: "The AI's owner changed what it may do while it ran.",
      });
    }
    const current = active.get(deliveryId);
    if (current !== undefined) yield* Deferred.succeed(current.stop, reason);
    else yield* forgetFiles(deliveryId);
    if (settle) {
      if (current !== undefined) yield* Deferred.await(current.done);
      // A reply the relay took meanwhile ended it as `done`; only `stopping` becomes cancelled.
      const cancelStopping = Effect.gen(function* () {
        if ((yield* store.get(deliveryId))?.state === "stopping") {
          yield* store.update(deliveryId, { state: "cancelled" });
        }
      });
      // fwai: a server started without the channel (another stage, the switch off) still settles
      // what an earlier one left stopping.
      const transactions = channel?.sql ?? Option.getOrUndefined(sql);
      yield* transactions === undefined
        ? cancelStopping
        : transactions.withTransaction(cancelStopping).pipe(Effect.orDie);
      yield* nudgeSchedules;
    }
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
      lanes.get(botId)?.parked.delete(deliveryId);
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
    // Waiting for its owner frees a slot; on resuming the bot may briefly run over its limit.
    while (index < lane.waiting.length && lane.running.size - lane.parked.size < limit) {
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
    // fwai: a continuation runs in the side chat of the request it continues (§7.7).
    if (envelope.continuation !== undefined) {
      const asked = yield* topics.ofDelivery(envelope.continuation.ofDeliveryId);
      if (asked !== undefined && (yield* topicUsable(asked))) {
        return yield* topics.assign({
          deliveryId: envelope.deliveryId,
          topic: asked,
          seqs: [],
          line: requestLine(envelope),
        });
      }
    }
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
    for (const topic of (yield* openedTopics(botId)).slice(0, TOPICS_KEPT)) {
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

  /** Not stopped here, expired or ended ahead on the channel: the relay's delivery may still run. */
  const mayRun = Effect.fn("ChatBotService.mayRun")(function* (envelope: ChatBotEnvelope) {
    if (cancelled.has(envelope.deliveryId)) return false;
    const now = yield* DateTime.now;
    const expires = DateTime.make(envelope.expiresAt);
    if (expires._tag === "Some" && DateTime.isLessThan(expires.value, now)) return false;
    if (channel === null) return true;
    const ended = yield* channel.rows.tombstones
      .has(envelope.deliveryId, DateTime.toEpochMillis(now))
      .pipe(Effect.orDie);
    return !ended;
  });

  /**
   * A delivery is held once (its row, and `chat-bot:<id>` as the dispatch command) before the
   * relay hears `delivered`; then it goes to its bot's lane.
   */
  const confirm = Effect.fn("ChatBotService.confirm")(function* (
    botId: string,
    envelope: ChatBotEnvelope,
    held: boolean,
  ) {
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
    yield* place(botId, envelope.deliveryId, envelope);
  });

  /** A delivery a sync listed, held only once its bot is active here. */
  const accept = Effect.fn("ChatBotService.accept")(function* (envelope: ChatBotEnvelope) {
    if (!(yield* mayRun(envelope))) return;
    const bot = yield* bindingFor(envelope);
    if (bot === undefined || bot.status !== "active") return;
    yield* confirm(bot.id, envelope, yield* store.hold(envelope));
  });

  /**
   * A delivery the relay pushed, held before the route answers: the relay counts it delivered
   * then and lists it in no sync again. What it may run goes on in the background; a bot not
   * active here yet gets a sync, after which the held delivery runs once its bot is.
   */
  const holdPosted = Effect.fn("ChatBotService.holdPosted")(function* (envelope: ChatBotEnvelope) {
    if (!(yield* mayRun(envelope))) return;
    // One step: an interrupt landing while the write commits would otherwise skip the fork.
    yield* Effect.uninterruptible(
      Effect.flatMap(store.hold(envelope), (held) =>
        fork(
          Effect.gen(function* () {
            const bot = yield* bindingFor(envelope);
            if (bot === undefined || bot.status !== "active") return yield* syncNow;
            yield* confirm(bot.id, envelope, held);
          }),
        ),
      ),
    );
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

  /** Still the delivery's to post for: not stopped, ended or answered meanwhile. */
  const stillOpen = (deliveryId: string) =>
    store
      .get(deliveryId)
      .pipe(Effect.map((row) => row !== undefined && ChatBotStore.OPEN_STATES.includes(row.state)));

  /** Its files were refused: the post goes again without them, saying so. */
  const filesRefused = (code: string | null) =>
    code === "attachments_gone" || code === "attachment_unavailable" || code === "not_permitted";
  const filesNote = (code: string | null) =>
    code === "not_permitted" ? FILES_NOT_PERMITTED_NOTE : FILES_LOST_NOTE;

  /** Ends here as the relay already ended it, unless it already finished. */
  const cancelIfOpen = Effect.fn("ChatBotService.cancelIfOpen")(function* (deliveryId: string) {
    remember(deliveryId);
    if (yield* stillOpen(deliveryId)) yield* store.update(deliveryId, { state: "cancelled" });
    yield* deliveryChanged(deliveryId);
    yield* nudgeSchedules;
  });

  /**
   * One of a delivery's posts on the channel, answered: an earlier one still waiting is waited
   * for instead of sent again, so a restart never posts twice. Undefined once it stopped.
   */
  const postOnChannel = Effect.fn("ChatBotService.postOnChannel")(function* (input: {
    readonly deliveryId: string;
    readonly kind: "progress" | "reply" | "close";
    readonly type: string;
    readonly body: Record<string, unknown>;
    readonly retried?: boolean;
  }) {
    const ops = channel!;
    const held = yield* ops.rows.sends.get(input.deliveryId, input.kind).pipe(Effect.orDie);
    const same =
      held !== undefined &&
      held.state === "pending" &&
      (input.kind !== "progress" || held.body.round === input.body.round);
    if (!same) {
      yield* ops.sendForDelivery({
        deliveryId: input.deliveryId,
        kind: input.kind,
        type: input.type,
        body: input.body,
        ...(input.retried === true ? { retried: true } : {}),
      });
    }
    return yield* ops.awaitSend(input.deliveryId, input.kind, stillOpen(input.deliveryId));
  });

  /** The progress a delivery sent earlier, answered before anything else of it goes. */
  const progressGate = Effect.fn("ChatBotService.progressGate")(function* (deliveryId: string) {
    const ops = channel!;
    const held = yield* ops.rows.sends.get(deliveryId, "progress").pipe(Effect.orDie);
    if (held === undefined || held.state !== "pending") return held;
    return yield* ops.awaitSend(deliveryId, "progress", stillOpen(deliveryId));
  });

  /**
   * The reply on the channel: `done` only once the relay took it. False when the relay has no
   * channel for it, so the old path posts it.
   */
  const replyOnChannel = Effect.fn("ChatBotService.replyOnChannel")(function* (
    row: ChatBotStore.StoredDelivery,
    body: string,
    mentionBotIds: ReadonlyArray<string>,
    attachmentIds: ReadonlyArray<string>,
  ) {
    const deliveryId = row.deliveryId;
    const send = (text: string, files: ReadonlyArray<string>, retried: boolean) =>
      postOnChannel({
        deliveryId,
        kind: "reply",
        type: ChatBotReplyMessage.type,
        body: {
          deliveryId,
          body: text,
          mentionBotIds: [...mentionBotIds],
          ...(files.length === 0 ? {} : { attachmentIds: [...files] }),
        },
        retried,
      });
    let answer = yield* send(body, attachmentIds, false);
    if (
      answer?.state === "refused" &&
      !answer.retried &&
      (answer.body.attachmentIds as ReadonlyArray<string> | undefined)?.length &&
      filesRefused(answer.code)
    ) {
      answer = yield* send(appendReplyNote(body, filesNote(answer.code)), [], true);
    }
    if (answer === undefined) return true;
    if (answer.state === "accepted") {
      yield* nudgeSchedules;
      return true;
    }
    if (answer.code === RelayMessageRefusal.unsupported) return false;
    if (answer.code === "not_permitted" || filesRefused(answer.code)) {
      yield* reportFailed(deliveryId, {
        reason: "unknown",
        detail: "The AI's owner no longer lets it post this answer here.",
      });
      return true;
    }
    yield* cancelIfOpen(deliveryId);
    return true;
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
    if (channel !== null && (yield* channel.on)) {
      if (yield* replyOnChannel(row, body, mentionBotIds, attachmentIds)) return;
    }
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
    // Files kept past their time, or no longer its to attach: the answer still goes, saying so.
    if (
      attachmentIds.length > 0 &&
      (posted.outcome === "attachments_gone" || posted.outcome === "not_permitted")
    ) {
      posted = yield* postReply({
        body: appendReplyNote(
          body,
          posted.outcome === "attachments_gone" ? FILES_LOST_NOTE : FILES_NOT_PERMITTED_NOTE,
        ),
        mentionBotIds,
      });
    }
    // Left running: the next sync posts it again (`resumeUnfinished`).
    if (posted.outcome === "unreachable") return;
    // Its owner took away posting here meanwhile: the group hears it failed, not nothing.
    if (posted.outcome === "not_permitted" || posted.outcome === "attachments_gone") {
      return yield* reportFailed(deliveryId, {
        reason: "unknown",
        detail: "The AI's owner no longer lets it post this answer here.",
      });
    }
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

  /** Its runs, subagents and background work in its thread, as `deliveryWork` reads them. */
  const readWork = (current: ActiveDelivery) =>
    threads
      .getThreadRecords(current.threadId, ["runs", "messages", "subagents", "providerThreads"], {
        messageRoles: ["user"],
        monitorNotificationsOnly: true,
      })
      .pipe(
        Effect.map((records): DeliveryWork =>
          deliveryWork(
            {
              runs: records.runs ?? [],
              messages: records.messages ?? [],
              subagents: records.subagents ?? [],
              providerThreads: records.providerThreads ?? [],
            },
            current.deliveryId,
          ),
        ),
        Effect.orElseSucceed((): DeliveryWork => ({ state: "working" })),
      );

  /** Gives up its place in its bot's lane, its serial keys too: others may start meanwhile. */
  const releasePlace = (current: ActiveDelivery) =>
    Effect.suspend(() => {
      const lane = lanes.get(current.botId);
      if (lane === undefined || !lane.running.has(current.deliveryId)) return Effect.void;
      lane.running.delete(current.deliveryId);
      lane.parked.delete(current.deliveryId);
      return pump(current.botId);
    });

  /**
   * The turn's answer as progress on the channel, one at a time: what it sent before is answered
   * first, and every answer lets the next post go. `old`: the relay has no channel for it.
   */
  const progressOnChannel = Effect.fn("ChatBotService.progressOnChannel")(function* (
    current: ActiveDelivery,
    round: string,
    body: string,
    attachmentIds: ReadonlyArray<string>,
  ) {
    const deliveryId = current.deliveryId;
    const gate = yield* progressGate(deliveryId);
    if (gate === undefined && !(yield* stillOpen(deliveryId))) return "closed" as const;
    const row = yield* store.get(deliveryId);
    if (row === undefined) return "closed" as const;
    if (row.progressRounds.includes(round)) return "posted" as const;
    const send = (text: string, files: ReadonlyArray<string>, retried: boolean) =>
      postOnChannel({
        deliveryId,
        kind: "progress",
        type: ChatBotProgressMessage.type,
        body: {
          deliveryId,
          round,
          body: text,
          ...(files.length === 0 ? {} : { attachmentIds: [...files] }),
        },
        retried,
      });
    let answer = yield* send(body, attachmentIds, false);
    if (
      answer?.state === "refused" &&
      !answer.retried &&
      (answer.body.attachmentIds as ReadonlyArray<string> | undefined)?.length &&
      filesRefused(answer.code)
    ) {
      answer = yield* send(appendReplyNote(body, filesNote(answer.code)), [], true);
    }
    if (answer === undefined) return "closed" as const;
    if (answer.state === "accepted") return "posted" as const;
    switch (answer.code) {
      case RelayMessageRefusal.unsupported:
        return "old" as const;
      case "closed":
        yield* stopDelivery(deliveryId, "cancelled");
        return "closed" as const;
      default:
        // Not counted; the group hears the final answer instead.
        return "none" as const;
    }
  });

  /**
   * Posts the turn's answer as progress, once per turn; the files it attached go with it. The
   * relay without the route says `unsupported`, and then the request waits as it always did.
   */
  const postProgress = Effect.fn("ChatBotService.postProgress")(function* (
    current: ActiveDelivery,
    run: OrchestrationV2Run,
  ) {
    const round = progressRoundOf(run);
    const row = yield* store.get(current.deliveryId);
    if (row === undefined || row.progressRounds.includes(round)) return "posted" as const;
    if (run.status !== "completed") return "none" as const;
    const body = yield* answerOf(current.threadId, current.deliveryId, run);
    if (body === undefined) return "none" as const;
    const attachmentIds = (row.attachments ?? [])
      .map((file) => file.id)
      .slice(0, CHAT_ATTACHMENTS_PER_MESSAGE_MAX);
    if (channel !== null && (yield* channel.on)) {
      const posted = yield* progressOnChannel(current, round, body, attachmentIds);
      if (posted !== "old") return posted;
    }
    const post = (payload: { readonly body: string; readonly attachmentIds?: Array<string> }) =>
      relay.progress(current.deliveryId, { round, ...payload }).pipe(
        Effect.filterOrFail((result) => result.outcome !== "unreachable"),
        Effect.retry({ schedule: Schedule.exponential("2 seconds"), times: 4 }),
        Effect.orElseSucceed(() => ({ outcome: "unreachable" as const, seq: null })),
      );
    let posted = yield* post({
      body,
      ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
    });
    if (
      attachmentIds.length > 0 &&
      (posted.outcome === "attachments_gone" || posted.outcome === "not_permitted")
    ) {
      posted = yield* post({
        body: appendReplyNote(
          body,
          posted.outcome === "attachments_gone" ? FILES_LOST_NOTE : FILES_NOT_PERMITTED_NOTE,
        ),
      });
    }
    switch (posted.outcome) {
      case "unsupported":
        return "unsupported" as const;
      case "closed":
        yield* stopDelivery(current.deliveryId, "cancelled");
        return "closed" as const;
      case "ok":
        yield* store.update(current.deliveryId, {
          progressRounds: [...row.progressRounds, round],
          ...(attachmentIds.length === 0 ? {} : { attachments: [] }),
        });
        if (posted.seq !== null) {
          yield* topics.noteReply(
            current.deliveryId,
            posted.seq,
            ChatBotTopicStore.topicLine(row.envelope.bot.name, body),
          );
        }
        return "posted" as const;
      default:
        // Unreachable, or not its to post now: the group hears the final answer instead.
        return "none" as const;
    }
  });

  /**
   * Its turns are over while their work goes on: the turn's answer goes to the group as
   * progress, the group sees it in the background, and its place goes to the next request.
   * False while the relay cannot show it so: the request then waits as it always did.
   */
  const enterBackground = Effect.fn("ChatBotService.enterBackground")(function* (
    current: ActiveDelivery,
    work: Extract<DeliveryWork, { readonly state: "background" }>,
  ) {
    current.idleWithWork = true;
    current.leftWork = true;
    const posted = yield* postProgress(current, work.resultRun);
    if (posted === "closed") return false;
    if (posted === "unsupported") {
      progressRoute = false;
      current.progressSupported = false;
    } else if (posted === "posted" || (channel !== null && (yield* channel.on))) {
      progressRoute = true;
      current.progressSupported = true;
    }
    if (!current.progressSupported && progressRoute !== true) return false;
    current.progressSupported = true;
    const row = yield* store.get(current.deliveryId);
    if (row === undefined || !isLive(current)) return false;
    const now = yield* Clock.currentTimeMillis;
    const since = row.background?.since ?? isoAt(now);
    const background = backgroundOf(since, work.notes);
    const due = row.nextReportAt ?? isoAt(firstReportAt(Date.parse(since)));
    if (!sameBackground(background, current.background) && current.waiting.size === 0) {
      const reported = yield* reportState(
        current.deliveryId,
        "running",
        undefined,
        undefined,
        background,
      );
      if (!isLive(current)) return false;
      if (reported === "closed") {
        yield* stopDelivery(current.deliveryId, "cancelled");
        return false;
      }
      if (reported === "ok") current.background = background;
    }
    yield* store.update(current.deliveryId, { background, nextReportAt: due });
    yield* releasePlace(current);
    return true;
  });

  /** A turn of its runs started again: the group sees it working, not in the background. */
  const leaveBackground = Effect.fn("ChatBotService.leaveBackground")(function* (
    current: ActiveDelivery,
  ) {
    current.idleWithWork = false;
    if (current.background === null) return;
    current.background = null;
    yield* store.update(current.deliveryId, { background: null });
    if (current.waiting.size > 0 || !isLive(current)) return;
    const reported = yield* reportState(current.deliveryId, "running", undefined, undefined, null);
    if (reported === "closed") yield* stopDelivery(current.deliveryId, "cancelled");
  });

  /**
   * A due report: a turn of its own in its side chat that only reads how the work goes, held to
   * the request's account and limits. Skipped while it waits for its owner; missed ones are not
   * made up, the next is two hours on.
   */
  const sendReport = Effect.fn("ChatBotService.sendReport")(function* (current: ActiveDelivery) {
    const row = yield* store.get(current.deliveryId);
    if (row === undefined || !ChatBotStore.OPEN_STATES.includes(row.state)) return;
    const now = yield* Clock.currentTimeMillis;
    const next = isoAt(nextReportAt(now));
    if (current.waiting.size > 0)
      return yield* store.update(current.deliveryId, { nextReportAt: next });
    const count = row.reportsSent + 1;
    const held = yield* permissionsNow(row.botId);
    const grantMode =
      held === undefined || held.runtimeMode === null ? null : clampToManaged(held.runtimeMode);
    const dispatched = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`chat-bot:report:${current.deliveryId}:${count}`),
        messageId: MessageId.make(`chat-bot:report:${current.deliveryId}:${count}`),
        threadId: current.threadId,
        text: BACKGROUND_REPORT_PROMPT,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        // Behind any turn of the side chat, another request's included; never steers it.
        dispatchMode: { type: "queue_after_active" },
        actingAccountId: row.envelope.rootUser.userId,
        originBotDeliveryId: current.deliveryId,
        botDeliveryId: current.deliveryId,
        ...(row.envelope.trigger.kind === "schedule" ? { unattended: true } : {}),
        ...(grantMode === null || grantMode === "full-access"
          ? {}
          : { runtimeModeCeiling: grantMode }),
      })
      .pipe(Effect.result);
    if (dispatched._tag === "Failure") {
      yield* Effect.logWarning("Could not start a group chat request's report", {
        deliveryId: current.deliveryId,
        error: dispatched.failure,
      });
    }
    yield* store.update(current.deliveryId, { reportsSent: count, nextReportAt: next });
  });

  /**
   * Waits until its work reads otherwise than `work`, or `until`: a turn of its started, its
   * work settled, or what runs in the background changed. A due report starts a turn first.
   */
  const awaitChange = Effect.fn("ChatBotService.awaitChange")(function* (
    current: ActiveDelivery,
    afterSequence: number,
    work: DeliveryWork,
    until: number,
  ) {
    const changes = Stream.mergeAll(
      (["run.updated", "subagent.updated", "provider-thread.updated"] as const).map((eventType) =>
        threads.streamStoredEventsFrom({ threadId: current.threadId, afterSequence, eventType }),
      ),
      { concurrency: "unbounded" },
    ).pipe(
      Stream.mapEffect(() => readWork(current)),
      Stream.filter((next) => !sameWork(next, work)),
      Stream.runHead,
      Effect.map(() => "changed" as const),
      Effect.orElseSucceed(() => "changed" as const),
    );
    const row = yield* store.get(current.deliveryId);
    const now = yield* Clock.currentTimeMillis;
    const due =
      current.background === null || row?.nextReportAt == null
        ? undefined
        : Date.parse(row.nextReportAt);
    const deadline = Math.min(until, due ?? until);
    const waited = yield* changes.pipe(
      Effect.timeoutOption(Duration.millis(Math.max(0, deadline - now))),
    );
    if (Option.isSome(waited)) return "changed" as const;
    if (due !== undefined && due <= until) {
      yield* sendReport(current);
      return "changed" as const;
    }
    return "timeout" as const;
  });

  /**
   * Follows the delivery's turns until its work settles, unless it is stopped: a turn that ends
   * with work still running posts its answer as progress and the request waits in the
   * background, its place given up, its wakes its own turns.
   */
  const follow = Effect.fn("ChatBotService.follow")(function* (
    current: ActiveDelivery,
    _runId: OrchestrationV2Run["id"],
  ) {
    const shell = yield* threads
      .getThreadShell(current.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return yield* reportFailed(current.deliveryId, { reason: "thread_gone" });
    const until = (yield* Clock.currentTimeMillis) + DELIVERY_MAX_MS;
    const row = yield* store.get(current.deliveryId);
    // Shown in the background before a restart: the relay took its progress then.
    current.progressSupported =
      row !== undefined && (row.background !== null || row.progressRounds.length > 0);
    const settled = Effect.gen(function* () {
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        if (now >= until) return { type: "timeout" as const };
        const latest = (yield* deliveryRuns(current.threadId, current.deliveryId)).at(-1);
        let unread = false;
        if (latest !== undefined) {
          if (current.idleWithWork && !ThreadManagementService.isTerminalRunStatus(latest.status)) {
            yield* leaveBackground(current);
          }
          // An ended run returns at once, unless a restart cut it: its continuation answers then.
          const waited = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId: current.threadId,
              runId: latest.id,
              timeoutMs: until - now,
            })
            .pipe(Effect.orElseSucceed(() => ({ timedOut: false, unread: true })));
          if (waited.timedOut) return { type: "timeout" as const };
          unread = "unread" in waited;
        }
        const afterSequence = yield* threads
          .getThreadEventSequence(current.threadId)
          .pipe(Effect.orElseSucceed(() => 0));
        const work = yield* readWork(current);
        if (work.state === "settled")
          return { type: "settled" as const, resultRun: work.resultRun };
        if (work.state === "background") {
          yield* enterBackground(current, work);
          if (!isLive(current)) return { type: "stopped" as const };
        } else if (current.idleWithWork) {
          yield* leaveBackground(current);
        }
        const latestNow = (yield* deliveryRuns(current.threadId, current.deliveryId)).at(-1);
        // A turn still to run or running: wait for it as above, not for an event.
        if (
          !unread &&
          work.state === "working" &&
          latestNow !== undefined &&
          !ThreadManagementService.isTerminalRunStatus(latestNow.status)
        ) {
          continue;
        }
        if ((yield* awaitChange(current, afterSequence, work, until)) === "timeout") {
          return { type: "timeout" as const };
        }
      }
    });
    const stopped = Deferred.await(current.stop).pipe(
      Effect.map((reason) => ({ type: "stopped" as const, reason })),
    );
    const outcome = yield* Effect.raceFirst(settled, stopped);
    current.idleWithWork = false;
    current.leftWork = false;
    if (outcome.type === "stopped") return;
    if (outcome.type === "timeout") {
      yield* stopDelivery(current.deliveryId, "timeout");
      return;
    }
    yield* finishAfterWork(current, outcome.resultRun);
  });

  /**
   * Its work settled: the answer posts as the reply, unless the group already read it as the
   * last progress, when the delivery only ends.
   */
  const finishAfterWork = Effect.fn("ChatBotService.finishAfterWork")(function* (
    current: ActiveDelivery,
    resultRun: OrchestrationV2Run | undefined,
  ) {
    const viaChannel = channel !== null && (yield* channel.on);
    // Its last progress is answered before it closes or replies.
    if (viaChannel && (yield* progressGate(current.deliveryId)) === undefined) {
      if (!(yield* stillOpen(current.deliveryId))) return;
    }
    const row = yield* store.get(current.deliveryId);
    if (row === undefined || !ChatBotStore.OPEN_STATES.includes(row.state)) return;
    const posted =
      resultRun !== undefined &&
      resultRun.status === "completed" &&
      (row.progressRounds.includes(progressRoundOf(resultRun)) ||
        (row.progressRounds.length > 0 &&
          (yield* answerOf(current.threadId, current.deliveryId, resultRun)) === undefined));
    if (!posted) return yield* finish(current.deliveryId, current.threadId, resultRun);
    const mentionBotIds = (row.mentionBotIds ?? []).slice(0, CHAT_BOT_MENTIONS_MAX);
    if (viaChannel) {
      const answer = yield* postOnChannel({
        deliveryId: current.deliveryId,
        kind: "close",
        type: ChatBotCloseMessage.type,
        body: {
          deliveryId: current.deliveryId,
          ...(mentionBotIds.length === 0 ? {} : { mentionBotIds: [...mentionBotIds] }),
        },
      });
      if (answer === undefined) return;
      if (answer.state === "accepted") {
        yield* store.update(current.deliveryId, { background: null, nextReportAt: null });
        return yield* nudgeSchedules;
      }
      if (answer.code !== RelayMessageRefusal.unsupported) {
        return yield* cancelIfOpen(current.deliveryId);
      }
    }
    const closed = yield* relay.close(
      current.deliveryId,
      mentionBotIds.length === 0 ? {} : { mentionBotIds },
    );
    // Left running: the next sync follows it again and ends it then.
    if (closed === "unreachable" || closed === "unsupported") return;
    yield* store.update(current.deliveryId, {
      state: closed === "ok" ? "done" : "cancelled",
      background: null,
      nextReportAt: null,
    });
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
      done: yield* Deferred.make<void>(),
      waiting: new Map(),
      timedOut: false,
      timer: undefined,
      attachLock: Semaphore.makeUnsafe(1),
      ownerWaiting: false,
      stopped: false,
      stateLock: Semaphore.makeUnsafe(1),
      allowedForRun: new Set(),
      idleWithWork: false,
      leftWork: false,
      background: null,
      progressSupported: false,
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

  /**
   * Whether a delivery of the topic waits or runs, in the background too (it gave up its lane
   * place): its side chat stays open meanwhile.
   */
  const topicBusy = (topic: Pick<ChatBotTopicStore.ChatBotTopic, "topicId" | "threadId">) => {
    const key = `topic:${topic.topicId}`;
    for (const lane of lanes.values()) {
      if (lane.waiting.some((entry) => entry.keys.includes(key))) return true;
      for (const keys of lane.running.values()) if (keys.includes(key)) return true;
    }
    for (const current of active.values()) if (current.threadId === topic.threadId) return true;
    return false;
  };

  /**
   * The bot's topics that have a side chat or a request still to run, the latest active first;
   * each group its thread is in keeps its own. One whose only request was cancelled while queued
   * has neither: it takes no place among those kept and is not offered to triage.
   */
  const openedTopics = Effect.fn("ChatBotService.openedTopics")(function* (botId: string) {
    const opened: Array<ChatBotTopicStore.ChatBotTopic> = [];
    for (const topic of yield* topics.ofBot(botId)) {
      if (topicBusy(topic) || (yield* threads.hasReceipt(topicForkCommandId(topic.topicId)))) {
        opened.push(topic);
      }
    }
    return opened;
  });

  /**
   * Archives the bot's topic side chats past the latest active few, once nothing of theirs waits
   * or runs. A reply to an archived topic opens its side chat again.
   */
  const pruneTopics = Effect.fn("ChatBotService.pruneTopics")(function* (botId: string) {
    for (const topic of (yield* openedTopics(botId)).slice(TOPICS_KEPT)) {
      if (archivedThreads.has(topic.threadId) || topicBusy(topic)) continue;
      const now = yield* Clock.currentTimeMillis;
      const asked = pendingAsks.get(topic.topicId);
      if (asked !== undefined && asked <= now) pendingAsks.delete(topic.topicId);
      if ((asked ?? 0) > now) continue;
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

  /**
   * What the delivery left open goes when it ends: in the threads it owns (its side chat, its
   * delegated tasks, the threads its work created), their tabs, terminals and devices, as archiving
   * would; anywhere else, the bound thread included, only the tabs it opened there. The owner's own
   * never go.
   */
  const releaseResources = Effect.fn("ChatBotService.releaseResources")(function* (
    current: ActiveDelivery,
  ) {
    const tabs = takeDeliveryTabs(current.deliveryId);
    const owned = new Set<string>(
      yield* ownedThreads(current.threadId, current.deliveryId, current.boundThreadId),
    );
    for (const tab of tabs) {
      if (owned.has(tab.threadId) || Option.isNone(previews)) continue;
      yield* previews.value
        .close({ threadId: ThreadId.make(tab.threadId), tabId: PreviewTabId.make(tab.tabId) })
        .pipe(Effect.ignore);
    }
    for (const threadId of owned) {
      yield* resources.cleanupPreviews(ThreadId.make(threadId)).pipe(Effect.ignore);
      yield* resources.cleanupTerminals(ThreadId.make(threadId)).pipe(Effect.ignore);
      yield* resources.cleanupDevices(ThreadId.make(threadId)).pipe(Effect.ignore);
      yield* unwatchPullRequests(current.deliveryId, ThreadId.make(threadId));
    }
  });

  /**
   * A pull request watch a group request started ends with it: a closed request has nobody to
   * wake, and a wake would run in its side chat as nobody's request.
   */
  const unwatchPullRequests = Effect.fn("ChatBotService.unwatchPullRequests")(function* (
    deliveryId: string,
    threadId: ThreadId,
  ) {
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return;
    for (const link of threadPullRequestsOf(shell)) {
      if (link.watch === undefined) continue;
      yield* threads
        .dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(
            `chat-bot:unwatch:${deliveryId}:${threadId}:${link.host}/${link.repository}#${link.number}`,
          ),
          threadId,
          host: link.host,
          repository: link.repository,
          number: link.number,
          watching: false,
        })
        .pipe(Effect.ignore);
    }
  });

  const deactivate = Effect.fn("ChatBotService.deactivate")(function* (current: ActiveDelivery) {
    current.stopped = true;
    if (active.get(current.deliveryId) === current) active.delete(current.deliveryId);
    if (current.timer !== undefined) yield* Fiber.interrupt(current.timer);
    // The run ended: a card it left (an ACP call told to retry) has nobody to retry it.
    yield* withdrawCards(current.deliveryId);
    yield* forgetFiles(current.deliveryId);
    forgetScreenshots(current.deliveryId);
    yield* releaseResources(current).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not release a group chat delivery's tabs", { cause }),
      ),
      Effect.ensuring(Deferred.succeed(current.done, undefined)),
    );
    if (current.threadId !== current.boundThreadId) {
      yield* pruneDeliveryThreads(current.boundThreadId).pipe(
        Effect.andThen(pruneTopics(current.botId)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not archive group chat side chats", { cause }),
        ),
      );
    }
  });

  /**
   * Opens the delivery's hidden side chat of the bound thread, from its conversation and settings.
   * Null when it cannot (a worktree still being prepared, a topic's side chat gone): a request never
   * runs in the bound thread, which every group the thread is in shares (dobig/fwai_code#706).
   */
  const openRunThread = Effect.fn("ChatBotService.openRunThread")(function* (
    deliveryId: string,
    boundThreadId: ThreadId,
    envelope: ChatBotEnvelope,
    topic: ChatBotTopicStore.ChatBotTopic | undefined,
  ): Effect.fn.Return<
    | { readonly type: "opened"; readonly threadId: ThreadId }
    | { readonly type: "none"; readonly reason: keyof typeof NO_SIDE_CHAT }
  > {
    const child = topic === undefined ? deliveryThreadIdFor(deliveryId) : topic.threadId;
    const commandId =
      topic === undefined
        ? CommandId.make(`chat-bot:fork:${deliveryId}`)
        : topicForkCommandId(topic.topicId);
    // A topic's later requests are new turns of the side chat its first one opened.
    if (yield* threads.hasReceipt(commandId)) {
      if (topic === undefined) return { type: "opened", threadId: child };
      const shell = yield* threads.getThreadShell(child).pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null) {
        yield* Effect.logWarning("A group chat delivery has no side chat to run in", {
          deliveryId,
          reason: "topic side chat gone",
        });
        return { type: "none", reason: "topic_gone" };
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
      return { type: "opened", threadId: child };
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
    if (forked._tag === "Success") return { type: "opened", threadId: child };
    yield* Effect.logWarning("A group chat delivery has no side chat to run in", {
      deliveryId,
      error: forked.failure,
    });
    return { type: "none", reason: "fork_failed" };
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

  /** What decides whether the side chat's next turn needs the whole briefing again. */
  const sideChatFacts = Effect.fn("ChatBotService.sideChatFacts")(function* (
    threadId: ThreadId,
    envelope: ChatBotEnvelope,
  ) {
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const compactions = yield* threads
      .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["compaction"] })
      .pipe(
        Effect.map(({ turnItems }) => turnItems.length),
        Effect.orElseSucceed(() => null),
      );
    return {
      briefing: ChatBotSentContext.briefingOf(envelope),
      provider: shell?.modelSelection.instanceId ?? null,
      compactions,
    } satisfies ChatBotSentContext.ChatBotSideChatFacts;
  });

  // An organization's policy caps every run here; a grant never lifts a side chat above it.
  const managedMaxRuntimeMode =
    Option.getOrUndefined(serverSettings)?.managedPolicy?.limits?.maxRuntimeMode;
  const clampToManaged = (mode: RuntimeMode): RuntimeMode =>
    managedMaxRuntimeMode !== undefined && isRuntimeModeAbove(mode, managedMaxRuntimeMode)
      ? managedMaxRuntimeMode
      : mode;

  /** What the bot holds now: its synced grant within this environment's ceiling. */
  const permissionsNow = Effect.fn("ChatBotService.permissionsNow")(function* (botId: string) {
    if (Option.isSome(grants)) return yield* grants.value.effective(botId);
    const bot = (yield* store.bots).find((candidate) => candidate.id === botId);
    return bot === undefined || bot.status === "removed" || bot.status === "invalid"
      ? undefined
      : ChatBotGrants.effectiveOf(bot, DEFAULT_CHAT_BOT_MACHINE_CEILING);
  });

  const sessionPermissions = Effect.fn("ChatBotService.sessionPermissions")(function* (
    botId: string,
  ) {
    const held = yield* permissionsNow(botId);
    return held === undefined
      ? undefined
      : ({
          runtimeMode: held.runtimeMode,
          mcpServers: held.mcpServers,
        } satisfies SessionPermissions);
  });

  /**
   * Sets the side chat up for this request from the bot's permissions now (the permissions design
   * §6a.10): its mode up or down from the bound thread's, and the owner's MCP servers it was not
   * granted off. A topic's side chat also takes the bound thread's model as it is now, so the
   * owner's change reaches the next request without a message there.
   */
  const setUpSideChat = Effect.fn("ChatBotService.setUpSideChat")(function* (
    deliveryId: string,
    boundThreadId: ThreadId,
    threadId: ThreadId,
    held: ChatBotGrants.ChatBotEffectivePermissions | undefined,
  ) {
    const warn = (message: string) => (error: unknown) =>
      Effect.logWarning(message, { deliveryId, error });
    const bound = yield* threads
      .getThreadShell(boundThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    const side = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (bound === null || side === null) return;
    const mode = clampToManaged(
      chatBotTopicRuntimeMode(held?.runtimeMode ?? null, bound.runtimeMode),
    );
    if (!modelSelectionsEqual(side.modelSelection, bound.modelSelection)) {
      yield* threads
        .dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`chat-bot:model:${deliveryId}`),
          threadId,
          modelSelection: bound.modelSelection,
        })
        .pipe(Effect.catch(warn("A group chat delivery keeps its side chat's model")));
    }
    if (side.runtimeMode !== mode) {
      yield* threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`chat-bot:mode:${deliveryId}`),
          threadId,
          runtimeMode: mode,
        })
        .pipe(Effect.catch(warn("A group chat delivery keeps its thread's mode")));
    }
    if (Option.isNone(serverSettings)) return;
    const settings = yield* serverSettings.value.getSettings.pipe(Effect.option);
    if (Option.isNone(settings)) return;
    const servers = Object.keys(
      resolveProjectSettings(settings.value, side.projectId).settings.mcpServers,
    );
    const overrides = topicToolOverrides(
      side.toolOverrides,
      bound.toolOverrides,
      servers,
      held?.mcpServers ?? new Set(),
    );
    if (overrides !== undefined) {
      yield* threads
        .dispatch({
          type: "thread.tool-overrides.set",
          commandId: CommandId.make(`chat-bot:tools:${deliveryId}`),
          threadId,
          toolOverrides: overrides,
        })
        .pipe(Effect.catch(warn("A group chat delivery keeps its thread's MCP servers")));
    }
  });

  const stopIfNarrowed = Effect.fn("ChatBotService.stopIfNarrowed")(function* (
    botId: string,
    before: SessionPermissions | undefined,
    after: SessionPermissions | undefined,
  ) {
    if (before === undefined || after === undefined || !sessionNarrowed(before, after)) return;
    for (const row of yield* store.open) {
      // Running, or past `queued` only in this process: dispatching its run now.
      if (
        row.botId === botId &&
        row.state !== "stopping" &&
        ((row.state !== "queued" && row.state !== "starting") || active.has(row.deliveryId))
      )
        yield* stopDelivery(row.deliveryId, "narrowed");
    }
  });

  const permissionsChanged = Effect.fn("ChatBotService.permissionsChanged")(function* (
    botId: string,
    before: SessionPermissions | undefined,
  ) {
    yield* stopIfNarrowed(botId, before, yield* sessionPermissions(botId));
  });

  /**
   * Before a sync: the bots whose requests have a session that could be narrowed (running, or
   * dispatching here), with the ceiling and their session now. Nobody else is read.
   */
  const liveSessions = Effect.gen(function* () {
    const live = new Set(
      (yield* store.open)
        .filter(
          (row) =>
            (row.state !== "queued" && row.state !== "starting" && row.state !== "stopping") ||
            active.has(row.deliveryId),
        )
        .map((row) => row.botId),
    );
    const sessions = new Map<
      string,
      { readonly ceiling: ChatBotMachineCeiling; readonly session: SessionPermissions }
    >();
    if (live.size === 0) return sessions;
    const ceiling = Option.isSome(grants)
      ? (yield* grants.value.ceiling).ceiling
      : DEFAULT_CHAT_BOT_MACHINE_CEILING;
    for (const bot of yield* store.bots) {
      if (!live.has(bot.id)) continue;
      const held = ChatBotGrants.effectiveOf(bot, ceiling);
      sessions.set(bot.id, {
        ceiling,
        session: { runtimeMode: held.runtimeMode, mcpServers: held.mcpServers },
      });
    }
    return sessions;
  });

  /**
   * fwai: on the channel, `starting` until the relay confirms `running`; only then may its model
   * start. A restart finds it `starting` and asks again. `stopped`: ended here meanwhile.
   */
  const confirmRunning = Effect.fn("ChatBotService.confirmRunning")(function* (
    row: ChatBotStore.StoredDelivery,
  ) {
    const ops = channel!;
    const deliveryId = row.deliveryId;
    const topic = yield* topics.ofDelivery(deliveryId);
    yield* ops.sendForDelivery({
      deliveryId,
      kind: "running",
      type: ChatBotDeliveryStateMessage.type,
      body: {
        deliveryId,
        state: "running",
        threadId: topic?.threadId ?? deliveryThreadIdFor(deliveryId),
      } satisfies ChatBotDeliveryStateBody,
      writes: store.update(deliveryId, { state: "starting" }),
    });
    const answer = yield* ops.awaitSend(
      deliveryId,
      "running",
      store
        .get(deliveryId)
        .pipe(Effect.map((current) => current?.state === "starting" && !cancelled.has(deliveryId))),
    );
    if (answer === undefined) return "stopped" as const;
    if (answer.state === "accepted") return "ok" as const;
    if (answer.code !== RelayMessageRefusal.unsupported) return "closed" as const;
    return yield* relay.reportDelivery(deliveryId, "running");
  });

  /** One delivery, holding its place in its bot's lane until it is answered, failed or stopped. */
  const runDelivery: (deliveryId: string) => Effect.Effect<void> = Effect.fn(
    "ChatBotService.runDelivery",
  )(
    function* (deliveryId: string) {
      const row = yield* store.get(deliveryId);
      if (
        row === undefined ||
        (row.state !== "queued" && row.state !== "starting") ||
        cancelled.has(deliveryId)
      ) {
        return;
      }
      const boundThreadId = ThreadId.make(row.threadId);
      const bot = (yield* store.bots).find((candidate) => candidate.id === row.botId);
      const viaChannel = channel !== null && (yield* channel.on);
      if (bot === undefined || bot.status !== "active" || bot.threadId !== row.threadId) {
        // fwai: on the channel it waits for its bot (`chatBot.bot`), its end or its expiry.
        if (!viaChannel) yield* store.update(deliveryId, { state: "cancelled" });
        return;
      }
      // Confirmed before the model starts: a delivery cancelled meanwhile never runs.
      const started = viaChannel
        ? yield* confirmRunning(row)
        : yield* relay.reportDelivery(deliveryId, "running");
      if (started === "stopped") return;
      if (started === "closed") {
        remember(deliveryId);
        yield* store.update(deliveryId, { state: "cancelled" });
        return;
      }
      if (started === "unreachable") {
        if (row.state === "starting" || viaChannel)
          yield* store.update(deliveryId, { state: "queued" });
        return;
      }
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
        // Ended while it was confirmed: nothing starts.
        if (cancelled.has(deliveryId) || !(yield* stillOpen(deliveryId))) return;
        const opened = yield* openRunThread(deliveryId, boundThreadId, envelope, topic);
        if (opened.type === "none") {
          // It never had a side chat: its end archives none of the others'.
          current.threadId = boundThreadId;
          yield* reportFailed(deliveryId, {
            reason: "unknown",
            detail: NO_SIDE_CHAT[opened.reason],
          });
          return yield* promptUsed;
        }
        const threadId = opened.threadId;
        current.threadId = threadId;
        // The bot's permissions now, never the policy frozen into the envelope.
        const held = yield* permissionsNow(row.botId);
        const grantMode =
          held === undefined || held.runtimeMode === null ? null : clampToManaged(held.runtimeMode);
        // The side chat's own mode and servers; the bound thread's are the owner's to keep.
        yield* setUpSideChat(deliveryId, boundThreadId, threadId, held);
        // Made before the run starts: the prompt tells it to write its reply's files there.
        const folder = Option.isNone(attachmentFiles)
          ? undefined
          : yield* attachmentFiles.value.prepare(deliveryId);
        const facts = yield* sideChatFacts(threadId, envelope);
        const sent = ChatBotSentContext.alreadySent(sentContexts.get(threadId), facts);
        const dispatched = yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId: commandIdFor(deliveryId),
            messageId: MessageId.make(`chat-bot:${deliveryId}`),
            threadId,
            text: chatBotPrompt(envelope, {
              taskPrompt,
              replyFolder: folder,
              repliesInTopic: yield* repliesInTopic(envelope, topic, threadId),
              ownerUserId: bot.ownerUserId,
              sent,
            }),
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            // Never steers a run of the topic's side chat still going.
            dispatchMode: { type: "queue_after_active" },
            actingAccountId: envelope.rootUser.userId,
            originBotDeliveryId: deliveryId,
            botDeliveryId: deliveryId,
            ...(grantMode === null || grantMode === "full-access"
              ? {}
              : { runtimeModeCeiling: grantMode }),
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
        sentContexts.set(threadId, ChatBotSentContext.afterSend(facts, sent, envelope));
        const run = (yield* deliveryRuns(threadId, deliveryId))[0];
        if (run === undefined) {
          yield* reportFailed(deliveryId, { reason: "unknown" });
          return yield* promptUsed;
        }
        yield* store.update(deliveryId, { state: "running", runId: run.id });
        yield* promptUsed;
        // A stop that arrived while the run was being created missed it.
        if (yield* Deferred.isDone(current.stop)) {
          yield* stopDeliveryRuns(
            threadId,
            deliveryId,
            stopText(yield* Deferred.await(current.stop)),
          );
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
          if (current.waiting.size > 0) {
            current.ownerWaiting = true;
            yield* park(current);
            yield* startWaitingTimer(current, remaining);
          } else yield* current.stateLock.withPermits(1)(markRunning(current));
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

  const isLive = (current: ActiveDelivery) =>
    !current.stopped && active.get(current.deliveryId) === current;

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
    if (!isLive(current)) return;
    // The relay forgot its background phase while it waited: it is told it again.
    const reported = yield* reportState(
      current.deliveryId,
      "running",
      undefined,
      undefined,
      current.progressSupported ? current.background : undefined,
    );
    if (!isLive(current)) return;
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
      if (requestId.startsWith(CARD_REQUEST_PREFIX)) {
        if (Option.isSome(confirmCards)) {
          yield* confirmCards.value.withdraw(
            FwaiConfirmCardId.make(requestId.slice(CARD_REQUEST_PREFIX.length)),
          );
        }
        continue;
      }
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

  /** Waiting for its owner frees its slot but keeps its serial keys; resuming takes it back. */
  const park = (current: ActiveDelivery) =>
    Effect.suspend(() => {
      const lane = lanes.get(current.botId);
      if (lane === undefined) return Effect.void;
      if (current.waiting.size === 0) {
        lane.parked.delete(current.deliveryId);
        return Effect.void;
      }
      if (!lane.running.has(current.deliveryId) || lane.parked.has(current.deliveryId)) {
        return Effect.void;
      }
      lane.parked.add(current.deliveryId);
      return pump(current.botId);
    });

  /**
   * Tells the relay and the store whether the delivery waits on its owner, until what they were
   * told matches `waiting`: a request that opens or closes during a report is caught up after it.
   */
  const reportWaiting = Effect.fn("ChatBotService.reportWaiting")(function* (
    current: ActiveDelivery,
  ) {
    while (isLive(current)) {
      const first = current.waiting.entries().next().value;
      if ((first !== undefined) === current.ownerWaiting) return;
      if (first !== undefined) {
        if (current.timedOut) return yield* stopDelivery(current.deliveryId, "timeout");
        // The owner's push opens the thread the approval waits in: the side chat, or a task's.
        const reported = yield* reportState(
          current.deliveryId,
          "waiting_for_owner",
          undefined,
          first[1],
        );
        if (!isLive(current)) return;
        if (reported === "closed") return yield* stopDelivery(current.deliveryId, "cancelled");
        yield* store.update(current.deliveryId, { state: "waiting" });
        current.ownerWaiting = true;
        if (!isLive(current)) return;
        if (current.timer === undefined) yield* startWaitingTimer(current, WAITING_FOR_OWNER_MS);
      } else {
        current.ownerWaiting = false;
        yield* markRunning(current);
      }
    }
  });

  /** Whether the delivery waits on its owner: any of its runs, its children's included. */
  const markWaiting = Effect.fn("ChatBotService.markWaiting")(function* (
    current: ActiveDelivery,
    requestId: string,
    threadId: ThreadId,
    pending: boolean,
  ) {
    if (!isLive(current)) return;
    if (pending) current.waiting.set(requestId, threadId);
    else current.waiting.delete(requestId);
    yield* park(current);
    yield* current.stateLock.withPermits(1)(reportWaiting(current));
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
      yield* reportBotStatus(bot, "invalid");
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

  /** A held delivery goes to its bot's lane once its bot is active here. */
  const placeHeld = Effect.fn("ChatBotService.placeHeld")(function* (
    row: ChatBotStore.StoredDelivery,
  ) {
    if (isPlaced(row.botId, row.deliveryId)) return;
    const expires = DateTime.make(row.envelope.expiresAt);
    if (expires._tag === "Some" && DateTime.isLessThan(expires.value, yield* DateTime.now)) {
      return yield* cancelIfOpen(row.deliveryId);
    }
    const bot = yield* bindingFor(row.envelope);
    if (bot === undefined || bot.status !== "active") return;
    yield* place(row.botId, row.deliveryId, row.envelope);
  });

  /** A delivery the relay ended: its runs stop, then it is `cancelled`; once at a time. */
  const settling = new Set<string>();
  const settleStopping: (deliveryId: string) => Effect.Effect<void> = Effect.fn(
    "ChatBotService.settleStopping",
  )(function* (deliveryId: string) {
    if (settling.has(deliveryId)) return;
    settling.add(deliveryId);
    yield* stopDelivery(deliveryId, "cancelled", true).pipe(
      Effect.ensuring(Effect.sync(() => settling.delete(deliveryId))),
    );
  });

  /** What a sync owes besides new deliveries: held ones, unposted answers, unheard failures. */
  const resumeUnfinished = Effect.gen(function* () {
    const rows = (yield* store.open).filter((row) => !cancelled.has(row.deliveryId));
    // Those already running take their places before any queued one starts.
    for (const row of rows) {
      if (row.state === "failing") {
        yield* reportFailed(row.deliveryId, failures.get(row.deliveryId) ?? { reason: "unknown" });
      } else if (row.state === "stopping") {
        yield* fork(settleStopping(row.deliveryId));
      } else if (row.state !== "queued" && row.state !== "starting") yield* resume(row);
    }
    for (const row of rows) {
      if (row.state === "queued" || row.state === "starting") {
        yield* placeHeld(row);
      }
    }
    // A limit the owner raised since lets requests already waiting start now.
    for (const botId of lanes.keys()) yield* pump(botId);
  });

  const syncOnce = Effect.gen(function* () {
    let sessionsBefore: Effect.Success<typeof liveSessions> | undefined;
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
      // Taken once the relay answered, so a delivery that started during the round trip counts.
      if (sessionsBefore === undefined) sessionsBefore = yield* liveSessions;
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
      for (const envelope of synced.deliveries) yield* accept(envelope);
      if (!synced.hasMore) break;
      // The same page again: confirming did not move the relay on; stop rather than spin.
      const thisPage = synced.deliveries.map((envelope) => envelope.deliveryId).join(",");
      if (thisPage === previousPage) break;
      previousPage = thisPage;
    }
    // Each page lists every bot: the last one says what they hold now, within the same ceiling.
    for (const bot of lastPage?.bots ?? []) {
      const before = sessionsBefore?.get(bot.id);
      if (before === undefined || bot.status === "removed" || bot.status === "invalid") continue;
      const held = ChatBotGrants.effectiveOf(bot, before.ceiling);
      yield* stopIfNarrowed(bot.id, before.session, {
        runtimeMode: held.runtimeMode,
        mcpServers: held.mcpServers,
      });
    }
    // Group scheduled tasks follow the relay's full mirror.
    const runner = yield* scheduleRunner;
    if (runner !== undefined && lastPage !== undefined) {
      yield* runner.synced({ bots: lastPage.bots, schedules: lastPage.schedules, fetchedSeq });
    }
    yield* resumeUnfinished;
  });

  // fwai: on the message channel nothing is read from the relay's sync; it pushes instead.
  const syncNow: Effect.Effect<void> = Effect.gen(function* () {
    if (yield* onChannel) return;
    yield* syncLock.withPermits(1)(syncOnce);
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Chat bot sync failed", { cause })),
    Effect.withSpan("ChatBotService.sync"),
  );

  const receive: ChatBotService["Service"]["receive"] = Effect.fn("ChatBotService.receive")(
    function* (delivery) {
      // fwai: a post on the message channel: the relay may have gone back to the old path.
      if (channel !== null && (yield* channel.on)) {
        // Refused, the old path takes over: a sync runs what was held and stops what was cancelled.
        const probeOrSync = Effect.flatMap(channel.on, (on) => (on ? probe : syncNow));
        if (delivery.type === "sync") return yield* probeOrSync;
        // The relay counts it delivered: held as a channel delivery is, so it runs either way.
        // One step, so an interrupt landing while it commits skips neither the wakes nor the probe.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const touched = yield* channel.sql
              .withTransaction(holdChatBotDelivery(channel, delivery.envelope))
              .pipe(
                Effect.orDie,
                // Not held, the relay keeps it queued: the probe still finds whether it fell back.
                Effect.onError(() => fork(probeOrSync)),
              );
            if (touched) yield* channel.signals.taskWake;
            yield* channel.signals.wake;
            yield* fork(probeOrSync);
          }),
        );
      }
      if (delivery.type === "sync") return yield* syncNow;
      yield* holdPosted(delivery.envelope);
    },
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
              case "not_permitted":
                return yield* new ChatBotToolError({
                  code: "not_permitted",
                  message:
                    "This AI's owner does not let it attach files in this group; no files were attached. Answer without them.",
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
    const paths: Array<string> = [];
    const bound = (yield* store.get(deliveryId).pipe(Effect.orElseSucceed(() => undefined)))
      ?.threadId;
    // Without its row the bound thread cannot be told apart: nothing is offered.
    if (bound === undefined) return paths;
    for (const child of yield* ownedThreads(threadId, deliveryId, bound)) {
      if (child === threadId) continue;
      const shell = yield* threads.getThreadShell(child).pipe(Effect.orElseSucceed(() => null));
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

  const onConfirmCard: ChatBotService["Service"]["onConfirmCard"] = Effect.fn(
    "ChatBotService.onConfirmCard",
  )(function* ({ card, pending, reason }) {
    const current = card.deliveryId === undefined ? undefined : active.get(card.deliveryId);
    if (current === undefined || !isLive(current)) return;
    const requestId = `${CARD_REQUEST_PREFIX}${card.cardId}`;
    // A card that lapsed is the owner letting an hour pass, whichever timer fired first: the
    // delivery's hour runs as if its own timer had.
    if (!pending && reason === "expired" && current.waiting.has(requestId)) {
      if (current.timer !== undefined) yield* Fiber.interrupt(current.timer);
      yield* timeOutWaiting(current);
      // The second hour fails the delivery, whose withdrawn cards land here again.
      if (!isLive(current)) return;
    }
    yield* markWaiting(current, requestId, card.threadId, pending);
  });

  const groupRead: ChatBotService["Service"]["groupRead"] = Effect.fn("ChatBotService.groupRead")(
    function* (input) {
      if (input.originBotDeliveryId === undefined) {
        return yield* new ChatBotToolError({
          code: "not_group_chat_run",
          message: "Only a run started from a group chat can read its group.",
        });
      }
      const result = yield* relay.group(input.originBotDeliveryId);
      if (result.type === "unreachable") {
        return yield* new ChatBotToolError({
          code: "relay_unavailable",
          message: "fwai Connect cannot be reached right now.",
        });
      }
      if (result.type === "refused") {
        return yield* new ChatBotToolError(
          result.code === "not_permitted"
            ? {
                code: "not_permitted",
                message:
                  "This AI may not read the group's details here (chat.groups.read); its owner can grant it.",
              }
            : { code: "delivery_closed", message: "This group chat request is no longer open." },
        );
      }
      return { group: formatGroupInfo(input.originBotDeliveryId, result.value) };
    },
  );

  const requestPermissions: ChatBotService["Service"]["requestPermissions"] = Effect.fn(
    "ChatBotService.requestPermissions",
  )(function* (input) {
    const refuse = (message: string) => Effect.succeed({ outcome: "refused" as const, message });
    if (input.subagent || input.botDeliveryId === undefined) {
      return yield* new ChatBotToolError({
        code: "not_group_chat_run",
        message:
          "Only the group chat request's own run can ask its owner. Report the permission_denied refusal to the run that delegated this task; it asks.",
      });
    }
    const deliveryId = input.botDeliveryId;
    const row = yield* store.get(deliveryId);
    if (
      row === undefined ||
      !ChatBotStore.OPEN_STATES.includes(row.state) ||
      cancelled.has(deliveryId)
    ) {
      return yield* new ChatBotToolError({
        code: "delivery_closed",
        message: "This group chat request is no longer open.",
      });
    }
    if (row.envelope.trigger.kind === "schedule") {
      return yield* refuse(
        "A request a scheduled task started cannot ask your owner. Say in one line what it needs, and end this request.",
      );
    }
    // Told of a denial, it never asks again (no request loop).
    if (row.envelope.continuation?.outcome === "denied") {
      return yield* refuse(
        "Your owner denied what this request asked for. Do not ask again: tell the group in one line that you are not allowed to do that, and end this request.",
      );
    }
    const held = yield* permissionsNow(row.botId);
    if (held === undefined || !held.requestable) {
      return yield* refuse(
        "Your owner's settings do not let you ask for more permissions here. Say in one line that you are not allowed to do that here, and end this request.",
      );
    }
    // A made-up name, or one no bot is ever granted, drops only itself: the rest reach the owner.
    const { unknown, never, grantable } = splitPermissionAsk(input.permissions);
    if (grantable.length === 0) {
      return unknown.length === 0
        ? yield* refuse(
            `No bot can be granted ${never.join(", ")}, so nothing was asked. Say in one line that you are not allowed to do that here, and end this request.`,
          )
        : {
            outcome: "not_sent" as const,
            message: `Nothing was sent to your owner: ${unknown.join(", ")} ${unknown.length === 1 ? "is not a permission" : "are not permissions"}${never.length === 0 ? "" : `, and no bot can be granted ${never.join(", ")}`}. Your owner did not refuse anything. Look up the tools you need with fwai_tool_permissions, then call fwai_permission_request again with the permission ids it gives.`,
          };
    }
    // Past the ceiling: the card says approving adds it there.
    const ceiling = Option.isSome(grants) ? (yield* grants.value.ceiling).ceiling : undefined;
    const within: ReadonlySet<string> = new Set(ceiling?.fwai ?? []);
    const items = grantable.map((item) => ({
      permission: item.permission as FwaiPermissionId,
      ...(item.resource === undefined ? {} : { resource: item.resource }),
      ...(ceiling !== undefined &&
      item.permission.startsWith("fwai.") &&
      !within.has(item.permission)
        ? { aboveCap: true }
        : {}),
    }));
    const asked = yield* relay.askPermissions(deliveryId, { items, reason: input.reason });
    if (asked.type === "unreachable") {
      return yield* new ChatBotToolError(
        asked.unsupported
          ? {
              code: "relay_unsupported",
              message:
                "fwai Connect here does not support asking your owner for permissions yet; your owner was not asked.",
            }
          : {
              code: "relay_unavailable",
              message: "fwai Connect cannot be reached right now; your owner was not asked.",
            },
      );
    }
    if (asked.type === "refused") {
      return yield* new ChatBotToolError({
        code: "delivery_closed",
        message: "This group chat request is no longer open.",
      });
    }
    const answer = asked.value;
    if (answer.outcome === "refused") {
      switch (answer.refusal) {
        case "already_requested":
          return yield* refuse(
            "You already asked your owner in this request. Do not ask again: tell the group in one line that you are waiting for your owner, and end this request.",
          );
        case "limit":
        case "paused":
        case "snoozed":
          return yield* refuse(
            "Your owner is not taking this request now. Say in one line that you cannot do that here for now, and end this request. Do not try another way.",
          );
        case "unattended":
        case "not_requestable":
        case "closed":
        case undefined:
          return yield* refuse(
            "This cannot be asked for here. Say in one line that you are not allowed to do that here, and end this request.",
          );
      }
    }
    const topic = yield* topics.ofDelivery(deliveryId);
    if (topic !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      for (const [topicId, until] of pendingAsks) {
        if (until <= now) pendingAsks.delete(topicId);
      }
      pendingAsks.set(topic.topicId, now + PENDING_ASK_MS);
    }
    const dropped = [
      ...(unknown.length === 0
        ? []
        : [
            ` Left out, as not permissions: ${unknown.join(", ")}; if this request needs more, look the tools up with fwai_tool_permissions and ask for those once your owner answers.`,
          ]),
      ...(never.length === 0
        ? []
        : [` Left out, as no bot can be granted them: ${never.join(", ")}.`]),
    ].join("");
    return {
      outcome: answer.outcome,
      message: `Your owner was asked. Now tell the group in one line that you asked your owner for permission, and end this request without retrying the refused calls. If your owner approves, this request continues later in this conversation.${dropped}`,
    };
  });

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
            : result.code === "not_permitted"
              ? {
                  code: "not_permitted",
                  message:
                    "This AI may not post in this group now (chat.messages.send), so it cannot mark its replies handled.",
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
        if (event.payload.status === "pending" && current.allowedForRun.has(event.payload.kind)) {
          const accepted = yield* threads
            .dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make(
                `chat-bot:allow-for-run:${current.deliveryId}:${event.payload.id}`,
              ),
              threadId: event.threadId,
              requestId: RuntimeRequestId.make(event.payload.id),
              decision: "accept",
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(Effect.result);
          if (accepted._tag === "Success") return;
        }
        yield* markWaiting(
          current,
          event.payload.id,
          event.threadId,
          event.payload.status === "pending",
        );
        return;
      }
      if (event.type === "thread.archived" || event.type === "thread.deleted") {
        // A card in a thread that is gone has nobody to show it to or retry it.
        if (Option.isSome(confirmCards)) {
          yield* confirmCards.value.withdrawByThread(event.threadId);
        }
        // A thread may be an AI in several groups: each of its bots goes.
        const bots = (yield* store.bots).filter(
          (candidate) => candidate.threadId === event.threadId && candidate.status !== "removed",
        );
        for (const bot of bots) {
          yield* reportBotStatus(bot, "invalid");
          yield* store.markInvalid(bot.id);
          yield* unbind(bot.id);
        }
      }
    },
    Effect.catchCause((cause) => Effect.logWarning("Chat bot event not handled", { cause })),
  );

  const recover = Effect.gen(function* () {
    if (!(yield* onChannel) && (yield* store.bots).length > 0) yield* fork(syncNow);
    yield* resumeUnfinished;
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Chat bot recovery failed", { cause })),
    Effect.withSpan("ChatBotService.recover"),
  );

  const idle: Effect.Effect<void> = Effect.suspend(() =>
    running.size === 0 ? Effect.void : Fiber.awaitAll([...running]).pipe(Effect.andThen(idle)),
  );

  const acceptFired: ChatBotService["Service"]["acceptFired"] = (envelope) =>
    accept(envelope).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Scheduled chat delivery not taken", { cause }),
      ),
    );

  /** fwai: on the channel, what its callbacks left: held deliveries to run, ended ones to stop. */
  const channelWorkLock = yield* Semaphore.make(1);
  const channelWork: Effect.Effect<void> = channelWorkLock
    .withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* onChannel)) return;
        yield* resumeUnfinished;
      }),
    )
    .pipe(
      Effect.catchCause((cause) => Effect.logWarning("Chat bot channel work failed", { cause })),
      Effect.withSpan("ChatBotService.channelWork"),
    );

  /**
   * Fallen back before it is written, the old sync runs as the report's refusal would have it:
   * a refused channel message other than the report falls back without queuing one.
   */
  const channelReport: Effect.Effect<void> = Effect.gen(function* () {
    if (channel === null) return;
    if (!(yield* channel.on)) return yield* syncNow;
    const tasks = Option.isNone(scheduleHook) ? [] : yield* scheduleHook.value.bindings;
    const botIds = (yield* store.bots).map((bot) => bot.id).slice(0, CHAT_BOT_REPORT_LIST_MAX);
    const openDeliveryIds = (yield* store.open)
      .map((row) => ChatBotDeliveryId.make(row.deliveryId))
      .slice(0, CHAT_BOT_REPORT_LIST_MAX);
    if (!(yield* channel.on)) return yield* syncNow;
    yield* channel.sendPlain({
      type: ChatBotReportMessage.type,
      key: CHAT_BOT_REPORT_KEY,
      body: {
        botIds,
        openDeliveryIds,
        scheduleKeys: tasks
          .map((task) => ({
            botId: ChatBotId.make(task.botId),
            scheduleId: ChatBotScheduleId.make(task.taskId),
          }))
          .slice(0, CHAT_BOT_REPORT_LIST_MAX),
      },
      // The group's versions come again with the answer.
      writes: channel.rows.schedules.clearAwaitingState,
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Group AIs could not report to the relay", { cause }),
    ),
    Effect.withSpan("ChatBotService.channelReport"),
  );

  /** Asks the relay whether it still has the channel; once, until that report is answered. */
  const probeLock = yield* Semaphore.make(1);
  const probe: Effect.Effect<void> = probeLock.withPermits(1)(
    Effect.gen(function* () {
      if (channel === null) return;
      if (!(yield* chatBotReportUnanswered(channel.sql))) return yield* channelReport;
      // The report out answers for this one; fallen back meanwhile, the old sync is due now.
      if (!(yield* channel.on)) yield* syncNow;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Group AIs could not probe the relay", { cause }),
      ),
    ),
  );

  /** A message the relay has no channel for, done the old way. */
  const unsupported = Effect.fn("ChatBotService.unsupported")(function* (
    type: string,
    body: unknown,
  ) {
    if (type === ChatBotReportMessage.type) return yield* syncNow;
    if (type === ChatBotBotStatusMessage.type) {
      const status = body as { readonly botId: string; readonly status: "invalid" | "removed" };
      yield* relay.reportBotStatus(status.botId, status.status);
      return;
    }
    if (type !== ChatBotDeliveryStateMessage.type) return;
    const state = body as ChatBotDeliveryStateBody;
    const outcome = yield* relay.reportDelivery(
      state.deliveryId,
      state.state,
      state.failure,
      state.threadId,
      state.background,
    );
    if (state.state === "failed") {
      if (outcome === "unreachable") {
        failures.set(state.deliveryId, state.failure ?? { reason: "unknown" });
        yield* store.update(state.deliveryId, { state: "failing" });
      }
      return;
    }
    if (outcome === "closed") yield* stopDelivery(state.deliveryId, "cancelled");
  });

  const channelJob: ChatBotService["Service"]["channelJob"] = Effect.fn(
    "ChatBotService.channelJob",
  )(
    function* (job) {
      if (job._tag === "Unsupported") return yield* unsupported(job.type, job.body);
      if (job._tag === "Probe") return yield* probe;
      yield* store.botsChanged;
      const { botId, before, after } = job;
      if (after === null || after.status === "removed") return yield* unbind(botId);
      if (after.status === "active") yield* checkBoundThread(after);
      if (
        before !== undefined &&
        before.status !== "removed" &&
        before.status !== "invalid" &&
        after.status !== "invalid"
      ) {
        const ceiling = Option.isSome(grants)
          ? (yield* grants.value.ceiling).ceiling
          : DEFAULT_CHAT_BOT_MACHINE_CEILING;
        const held = (bot: ChatBot) => {
          const effective = ChatBotGrants.effectiveOf(bot, ceiling);
          return { runtimeMode: effective.runtimeMode, mcpServers: effective.mcpServers };
        };
        yield* stopIfNarrowed(botId, held(before), held(after));
      }
      // Requests held for it start now.
      yield* channelWork;
    },
    Effect.catchCause((cause) => Effect.logWarning("Chat bot channel job failed", { cause })),
  );

  return ChatBotService.of({
    receive,
    sync: syncNow,
    acceptFired,
    mention,
    attach,
    deliveryWorktrees,
    history,
    groupRead,
    resolve,
    attachmentLink: relay.attachment,
    isDeliveryActive: Effect.fn("ChatBotService.isDeliveryActive")(function* (deliveryId) {
      return yield* Effect.sync(() => active.has(deliveryId) && !cancelled.has(deliveryId));
    }),
    allowForRun: Effect.fn("ChatBotService.allowForRun")(function* (deliveryId, requestKind) {
      return yield* Effect.sync(() => {
        const current = active.get(deliveryId);
        if (current === undefined || !isLive(current)) return false;
        current.allowedForRun.add(requestKind);
        return true;
      });
    }),
    waitingRequests: Effect.fn("ChatBotService.waitingRequests")(function* (deliveryId) {
      return yield* Effect.sync(() =>
        [...(active.get(deliveryId)?.waiting ?? new Map<string, ThreadId>())].map(
          ([requestId, threadId]) => ({ requestId, threadId }),
        ),
      );
    }),
    download: relay.download,
    requestPermissions,
    onConfirmCard,
    onEvent,
    recover,
    idle,
    sessionPermissions,
    permissionsChanged,
    channelWork,
    channelReport,
    channelJob,
  });
});

export const layer = Layer.effect(ChatBotService, make);

/**
 * fwai: the message channel: the relay is probed again (fallback cleared, `chatBot.report`) at
 * start, on each tunnel reconnect and each new binding; callbacks' work runs as they wake.
 */
const watchChannel = Effect.fn("ChatBotService.watchChannel")(function* (
  service: ChatBotService["Service"],
) {
  const ops = yield* makeChatBotChannelOps();
  if (ops === null) return;
  const probe = ops.clearFallback.pipe(
    Effect.andThen(service.channelReport),
    Effect.catchCause((cause) =>
      Effect.logWarning("Group AIs could not probe the relay", { cause }),
    ),
  );
  yield* Stream.merge(
    ops.channel.reconnected,
    Stream.map(ops.channel.bindings, () => undefined),
  ).pipe(
    Stream.runForEach(() => probe),
    Effect.forkScoped,
  );
  yield* ops.signals.wakes.pipe(
    Stream.runForEach(() => service.channelWork),
    Effect.forkScoped,
  );
  yield* Queue.take(ops.signals.serviceJobs).pipe(
    Effect.flatMap(service.channelJob),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* probe;
  yield* service.channelWork;
});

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
    const confirmCards = yield* Effect.serviceOption(FwaiConfirmCards.FwaiConfirmCards);
    if (Option.isSome(confirmCards)) {
      yield* confirmCards.value.waits.pipe(
        Stream.runForEach(service.onConfirmCard),
        Effect.catchCause((cause) => Effect.logWarning("Confirm card stream ended", { cause })),
        Effect.forkScoped,
      );
    }
    yield* (endpoints.tunnelConnectedBroadcast ?? Stream.empty).pipe(
      // cloudflared opens several connections per reconnect; one sync covers them.
      Stream.debounce("3 seconds"),
      Stream.runForEach(() => service.sync),
      Effect.forkScoped,
    );
    yield* watchChannel(service);
    yield* service.recover;
  }),
);
