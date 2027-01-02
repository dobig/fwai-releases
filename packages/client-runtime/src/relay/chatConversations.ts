import type {
  ChatBotGrant,
  FwaiPermissionId,
  ChatAttachmentLink,
  ChatBlock,
  ChatBot,
  ChatBotDeliverySummary,
  ChatBotPermissionRequest,
  RelayChatBotPermissionDecisionRequest,
  RelayChatBotPermissionRequestsResponse,
  ChatBotMentionOutcome,
  ChatBotGroupCap,
  ChatBotPolicy,
  ChatBotSchedule,
  RelayChatBotRefusedCode,
  RelayChatBotsResponse,
  ChatContact,
  ChatContactRequest,
  ChatConversationSummary,
  ChatGroupLink,
  ChatGroupPermission,
  ChatInvitation,
  ChatInvitationOutcome,
  ChatMention,
  ChatMessage,
  ChatMessageAttachment,
  RelayChatInvitationPreview,
  RelayChatInviteCreated,
  RelayChatInvitePreview,
  RelayChatAddContactResponse,
  RelayChatContactRequestsResponse,
  RelayChatRefusedCode as FwaiChatRefusalCode,
  RelayChatSearchResponse,
  RelayChatSendResponse,
  RelayChatEvent,
  RelayChatConversationResponse,
  RelayChatDeliveredResponse,
  RelayChatMessageResponse,
  RelayChatMessagesResponse,
} from "@t3tools/contracts";
import {
  CHAT_MESSAGE_PREVIEW_MAX_LENGTH,
  RelayChatBotRefusedCode as RelayChatBotRefusedCodeSchema,
  chatAttachmentIsVideo,
  chatSearchQueryReady,
} from "@t3tools/contracts";
import {
  CHAT_DELIVERED_PER_OPERATION,
  CHAT_SEND_TTL_SECONDS,
  CHAT_SYNC_ACCOUNT_KEY,
  RELAY_CLIENT_CHAT_BOT_NOT_FOUND,
  ChatBlockSet,
  ChatContactRemove,
  ChatContactRequestAccept,
  ChatContactRequestAccepted,
  ChatContactRequestBlock,
  ChatContactRequestIgnore,
  ChatContactRequestWithdraw,
  ChatGroupDissolve,
  ChatGroupInvite,
  ChatGroupInvited,
  ChatGroupLeave,
  ChatGroupRemoveMember,
  ChatGroupRename,
  ChatGroupRevokeLink,
  ChatGroupSetRole,
  ChatGroupTransfer,
  ChatInvitationAccept,
  ChatInvitationAccepted,
  ChatInvitationDecline,
  ChatInvitationRevoke,
  ChatBotPermissionsTopic,
  ChatClearOperation,
  ChatDeliveredOperation,
  ChatDeliveredResult,
  ChatEditOperation,
  ChatHideOperation,
  ChatMuteOperation,
  ChatReadOperation,
  ChatRecallOperation,
  chatOperationKeys,
  ChatContactsTopic,
  ChatConversationsTopic,
  ChatGroupTopic,
  ChatInvitationsTopic,
  ChatMessagesTopic,
  ChatSendOperation,
  type ChatSendBody,
  type ChatSyncGroupBody,
  type ChatSyncMessagesBody,
  type RelayClientIncrementalPos,
  type RelayMessageTypeDefinition,
} from "@t3tools/contracts/fwai/relayApi";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RelayChat from "./chat.ts";
import { chatGroupAccess, chatGroupAllows } from "../state/chatGroups.ts";
import { chatUnreadCount, mergeChatSummary } from "./fwaiChatSummary.ts";
import {
  type ChatLocalMetaView,
  type ChatSearchCursor,
  type ChatStoreHandle,
  chatLocalSearchTerms,
  FwaiChatStore,
} from "./fwaiChatStore.ts";
import * as FwaiChatBotOps from "./fwaiChatBotOps.ts";
import { type ChatOutboxHandle, type ChatOutboxRow, FwaiChatOutbox } from "./fwaiChatOutbox.ts";
import * as FwaiChatRelay from "./fwaiChatRelay.ts";
import {
  chatOutboxPending,
  chatSendBody,
  chatSendDeadline,
  chatSendFailure,
  chatSendLanded,
  type ChatSendLanded,
} from "./fwaiChatSendQueue.ts";
import {
  awaitChatOperation,
  checkChatOperationBody,
  legacyChatOutcome,
  withinTtl,
  type ChatOperationAnswer,
  type ChatOperationError,
} from "./fwaiSync/chatOperationsSync.ts";
import {
  ClientOperationOffline,
  ClientOperationRefused,
  ClientOperationUnknown,
} from "./fwaiSync/clientOperationErrors.ts";
import {
  operationHandler,
  topicHandler,
  type OperationOutcome,
  type TopicRef,
} from "./fwaiSync/clientSyncEngine.ts";
import * as FwaiClientSync from "./fwaiSync/clientSyncService.ts";
import * as ManagedRelay from "./managedRelay.ts";
import * as RelaySharedThreads from "./sharedThreads.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { mapManagedRelayError } from "../connection/errors.ts";
import type { ConnectionAttemptError } from "../connection/model.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";

/** A page of messages as the relay answers it, with the conversation's summary. */
type ChatPage = Pick<RelayChatMessagesResponse, "messages" | "hasMore" | "conversation">;

/** A page when a conversation opens or pages back. */
const PAGE_SIZE = 50;
/** A forward pull reads this many at a time until it has caught up. */
const PULL_PAGE_SIZE = 200;
/** A catch-up that adds more than this to an open timeline keeps only the newest this many. */
const TIMELINE_CATCH_UP_MAX = 200;
/** Conversations caught up side by side, the open ones first. */
const PULL_CONCURRENCY = 2;
/** Delivery cursors per request. */
const DELIVERED_PER_REQUEST = 100;
/** Download placeholders dropped per store query. */
const IMAGE_BATCH = 50;
/** Signing out after deleting this device's history gives up after this long. */
const SIGN_OUT_TIMEOUT = Duration.seconds(15);
/** How long pull-to-refresh waits for the message channel's reads before it lets go. */
const REFRESH_WAIT = Duration.seconds(20);
/** How long a one-off read waits for the message channel before it reads the old way. */
const SYNC_READ_WAIT = Duration.seconds(15);
/** A send already out when its caller stopped waiting: how much longer, per round. */
const SEND_ANSWER_WAIT = Duration.seconds(5);
/** An attachment link is asked for again this long before it expires. */
const LINK_REUSE_MARGIN_MS = 60_000;
/** A jump to a message shows this many after it, and a page before it. */
const AROUND_AFTER = 20;
/** Search hits per page. */
const SEARCH_PAGE = 20;

/**
 * The epoch an operation (a call, a pushed event, a sync pass) started in. Its writes to memory
 * and to the store land only while that epoch is current, so nothing read for one account ever
 * reaches another's state (plan §11 A6).
 */
class ChatOperationEpoch extends Context.Reference<number | undefined>(
  "@t3tools/client-runtime/relay/chatConversations/ChatOperationEpoch",
  { defaultValue: () => undefined },
) {}

/** A chat answer that arrived after the account or the switch changed; it is dropped. */
export class ChatStaleError extends Schema.TaggedError<ChatStaleError>()("ChatStaleError", {}) {}

/** This device's store refused a read or write; chat goes on from the relay, in memory. */
export class ChatStoreError extends Schema.TaggedError<ChatStoreError>()("ChatStoreError", {
  cause: Schema.Defect(),
}) {}

/** Deleting this device's history did not finish; nothing after the failed step ran. */
export class ChatLocalHistoryError extends Schema.TaggedError<ChatLocalHistoryError>()(
  "ChatLocalHistoryError",
  {
    step: Schema.Literals(["signed_out", "close", "destroy", "sign_out"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** The platform's sign-out failed or gave up. */
export class ChatSignOutError extends Schema.TaggedError<ChatSignOutError>()("ChatSignOutError", {
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Whether this device may hold the signed-in account's chat history (Settings, sign-out). */
export interface ChatLocalHistoryState {
  readonly accountId: string | undefined;
  readonly present: boolean;
  /** The store is in use; false while chat runs from memory (refused, or another tab took it). */
  readonly persistent: boolean;
  /** Another tab or window deleted or upgraded it: reload to use it here again. */
  readonly closedElsewhere: boolean;
  /** Bumped with every change of account or store, and by a delete: drop what was cached. */
  readonly generation: number;
}

/** An attachment as this device has it: the platform's data (a Blob on web, a file URI). */
export type ChatLocalAttachment =
  | {
      readonly status: "saved";
      /** Stored data (a Blob on web, a file URI on mobile), or the bytes when not kept. */
      readonly data: unknown;
      /** The store handle's scope: caches made from it go when the handle closes. */
      readonly scope: object | undefined;
    }
  /** Recalled or deleted on this side meanwhile: show and save nothing. */
  | { readonly status: "gone" }
  | { readonly status: "expired" }
  /** Not on this device, and not fetched: it was never opened here. */
  | { readonly status: "remote" };

export type ChatError =
  | ManagedRelay.ManagedRelayClientError
  | ConnectionAttemptError
  | ChatStaleError;

/** fwai: a person's own operation can also find no network, or get no answer, on the channel. */
export type ChatOperationFailure = ChatError | ChatOperationError;

const isOperationOffline = Schema.is(ClientOperationOffline);
const decodeDelivered = Schema.decodeUnknownOption(ChatDeliveredResult);
const isOperationUnknown = Schema.is(ClientOperationUnknown);

/** What a failed chat request means for the person, read from the relay's typed refusal. */
export type ChatFailure =
  | FwaiChatRefusalCode
  | RelayChatBotRefusedCode
  | "bot_not_found"
  | "not_found"
  | "invite_unavailable"
  | "rate_limited"
  | "offline"
  /** Not sent on the message channel: there was no network. */
  | "no_network"
  /** Sent on the message channel without an answer: the next sync shows whether it happened. */
  | "unknown"
  | "failed";

const isOperationRefused = Schema.is(ClientOperationRefused);
const isBotRefusedCode = Schema.is(RelayChatBotRefusedCodeSchema);

export function chatFailure(error: unknown): ChatFailure {
  // fwai: a group AI operation's refusal on the message channel (fwaiChatBotOps.ts).
  if (isOperationRefused(error)) {
    if (error.code === RELAY_CLIENT_CHAT_BOT_NOT_FOUND) return "bot_not_found";
    return isBotRefusedCode(error.code) ? error.code : "failed";
  }
  const tagged = error as { readonly _tag?: unknown; readonly cause?: unknown } | null;
  if (isOperationOffline(error)) return "no_network";
  if (isOperationUnknown(error)) return "unknown";
  const cause = (tagged?._tag === "ManagedRelayRequestFailedError" ? tagged.cause : error) as {
    readonly _tag?: unknown;
    readonly code?: unknown;
  } | null;
  switch (cause?._tag) {
    case "RelayChatRefusedError":
      return cause.code as FwaiChatRefusalCode;
    case "RelayChatNotFoundError":
      return "not_found";
    case "RelayChatInviteUnavailableError":
      return "invite_unavailable";
    case "RelayChatRateLimitedError":
      return "rate_limited";
    case "RelayChatBotRefusedError":
      return cause.code as RelayChatBotRefusedCode;
    case "RelayChatBotNotFoundError":
      return "bot_not_found";
  }
  if (tagged?._tag === "ManagedRelayRequestTimeoutError") return "offline";
  if (
    tagged?._tag === "ManagedRelayRequestFailedError" &&
    (tagged as { readonly transportFailed?: boolean }).transportFailed === true
  ) {
    return "offline";
  }
  return "failed";
}

export interface ChatConversationsState {
  /** Newest first, as `updatedAt` orders them. */
  readonly conversations: ReadonlyArray<ChatConversationSummary>;
  readonly loaded: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
  /** Conversations with sends the relay refused or never got, by count; the list says so. */
  readonly unsent: ReadonlyMap<string, number>;
}

export const EMPTY_CHAT_CONVERSATIONS_STATE: ChatConversationsState = {
  conversations: [],
  loaded: false,
  error: Option.none(),
  unsent: new Map(),
};

/** Conversations the person hid, read when they open "Hidden conversations". */
export interface ChatHiddenConversationsState {
  /** Newest first. */
  readonly conversations: ReadonlyArray<ChatConversationSummary>;
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export const EMPTY_CHAT_HIDDEN_CONVERSATIONS_STATE: ChatHiddenConversationsState = {
  conversations: [],
  loaded: false,
  loading: false,
  error: Option.none(),
};

export interface ChatContactsState {
  /** External contacts; colleagues come from the organization directory. */
  readonly contacts: ReadonlyArray<ChatContact>;
  readonly blocks: ReadonlyArray<ChatBlock>;
  /**
   * People the relay could not place because they have not used fwai yet, learned from its
   * refusals; pickers grey them out. Nothing lists them up front.
   */
  readonly unknownAccounts: ReadonlySet<string>;
  readonly loaded: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export const EMPTY_CHAT_CONTACTS_STATE: ChatContactsState = {
  contacts: [],
  blocks: [],
  unknownAccounts: new Set(),
  loaded: false,
  error: Option.none(),
};

/** Contact requests waiting for the signed-in person, and theirs waiting for others. */
export interface ChatContactRequestsState {
  readonly incoming: ReadonlyArray<ChatContactRequest>;
  readonly outgoing: ReadonlyArray<ChatContactRequest>;
  readonly loaded: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export const EMPTY_CHAT_CONTACT_REQUESTS_STATE: ChatContactRequestsState = {
  incoming: [],
  outgoing: [],
  loaded: false,
  error: Option.none(),
};

/** Group invitations waiting for the signed-in person. */
export interface ChatInvitationsState {
  readonly invitations: ReadonlyArray<ChatInvitation>;
  readonly loaded: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export const EMPTY_CHAT_INVITATIONS_STATE: ChatInvitationsState = {
  invitations: [],
  loaded: false,
  error: Option.none(),
};

/** What a group's details show beyond its summary, kept current while a screen shows it. */
export interface ChatGroupState {
  /** Live group links; only owners and admins see them. */
  readonly links: ReadonlyArray<ChatGroupLink>;
  /** Invitations still waiting: the caller's own, or every one for owners and admins. */
  readonly invitations: ReadonlyArray<ChatInvitation>;
  /** The group's AIs, removed ones too so their old replies keep a name. */
  readonly bots: ReadonlyArray<ChatBot>;
  /** AI deliveries not finished yet: queued, working, or waiting for their owner. */
  readonly deliveries: ReadonlyArray<ChatBotDeliverySummary>;
  /** Failed and not retried yet, until they expire; shown under their trigger. */
  readonly failedDeliveries: ReadonlyArray<ChatBotDeliverySummary>;
  readonly schedules: ReadonlyArray<ChatBotSchedule>;
  /** fwai: the group's cap on its bots' group side (`chat.bots.cap`); null holds nothing back. */
  readonly botCap: ChatBotGroupCap;
  /** Permission cards of the group's AIs: whole for their owners, only that they wait for others. */
  readonly permissionRequests: ReadonlyArray<ChatBotPermissionRequest>;
  /** The newest `chat-group-part` applied; older ones are dropped. */
  readonly metaRevision: number;
  readonly loaded: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export const EMPTY_CHAT_GROUP_STATE: ChatGroupState = {
  links: [],
  invitations: [],
  bots: [],
  deliveries: [],
  failedDeliveries: [],
  schedules: [],
  botCap: null,
  permissionRequests: [],
  metaRevision: 0,
  loaded: false,
  error: Option.none(),
};

/** What the relay said about an AI a sent message named, for the sender only. */
export interface ChatBotMentionNotice extends ChatBotMentionOutcome {
  /** The sent message. */
  readonly seq: number;
}

/**
 * Whether the caller may do one of the group's management actions (renaming, links, every
 * waiting invitation), as the relay reports it, else by role.
 */
export function chatCanManage(
  summary: Pick<
    ChatConversationSummary,
    "kind" | "state" | "readonlyReason" | "members" | "permissions"
  >,
  selfUserId: string | null,
  permission: ChatGroupPermission,
): boolean {
  if (summary.kind !== "group" || summary.state !== "active") return false;
  if (summary.readonlyReason === "dissolved") return false;
  return chatGroupAllows(chatGroupAccess(summary, selfUserId), permission);
}

/** How one send ended, by its client message id; `stale`: the account or switch changed meanwhile. */
export type ChatSendOutcome =
  | { readonly status: "sent"; readonly clientMessageId: string; readonly seq: number }
  | { readonly status: "failed"; readonly clientMessageId: string; readonly failure: ChatFailure }
  | { readonly status: "stale"; readonly clientMessageId: string };

/** A message this device sent that the relay has not confirmed. */
export interface ChatPendingMessage {
  readonly clientMessageId: string;
  readonly body: string;
  readonly mentions: ReadonlyArray<ChatMention>;
  /** Uploaded already; the send names them. */
  readonly attachments?: ReadonlyArray<ChatMessageAttachment>;
  /** The message it answers. */
  readonly replyToSeq?: number;
  readonly createdAt: string;
  /**
   * `waiting`: kept on this device and sent once the network is back (or after an attempt went
   * unanswered); `sent`: stored by the relay, shown until the message itself is read.
   */
  readonly status: "sending" | "waiting" | "failed" | "sent";
  readonly failure: ChatFailure | null;
  /** Kept on this device until it is in the conversation (the message channel's send queue). */
  readonly queued?: true;
  /** An attempt went out without an answer: it may already be in the conversation. */
  readonly maybeSent?: true;
  /** Sent: the seq the relay gave it. */
  readonly seq?: number;
}

export interface ChatTimelineState {
  /** Confirmed messages, oldest first. */
  readonly messages: ReadonlyArray<ChatMessage>;
  /** This device's unconfirmed sends, oldest first; shown after `messages`. */
  readonly pending: ReadonlyArray<ChatPendingMessage>;
  /**
   * The seq up to which this device holds every readable message; the next pull reads after it.
   * Separate from the relay's `lastReadSeq`, which counts unread messages.
   */
  readonly syncedSeq: number;
  /** The conversation revision whose edits and recalls this device has applied. */
  readonly syncedRevision: number;
  /**
   * The newest seq a pushed message named; past `syncedSeq` it is read once the timeline loads
   * or a gap shows. Never goes back.
   */
  readonly hintedSeq: number;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly loaded: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
  /**
   * AIs this device's sends named that were not woken (paused, unavailable, limited), shown to
   * the sender under the message; kept on this device only, never saying why.
   */
  readonly botMentionNotices: ReadonlyArray<ChatBotMentionNotice>;
  /** Older messages a search jumped to, shown instead of `messages` while set. */
  readonly around: ChatAroundWindow | null;
  /** Seqs where the relay had dropped messages this device missed: a banner shows before each. */
  readonly gapAt: ReadonlyArray<number>;
  /**
   * Set once paging back reaches the oldest message this device has while readable ones came
   * before it: the relay no longer keeps them, so a banner says they expired.
   */
  readonly expiredBefore: number | null;
}

/**
 * A page around a message found by search, older than what the timeline holds and held apart
 * from it, so `messages` stays one unbroken run up to `syncedSeq`. Paging newer joins the two.
 */
export interface ChatAroundWindow {
  /** The message jumped to. */
  readonly anchorSeq: number;
  /** Oldest first. */
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly hasOlder: boolean;
  readonly loading: boolean;
}

export const EMPTY_CHAT_TIMELINE_STATE: ChatTimelineState = {
  messages: [],
  pending: [],
  botMentionNotices: [],
  around: null,
  gapAt: [],
  expiredBefore: null,
  syncedSeq: 0,
  syncedRevision: 0,
  hintedSeq: 0,
  hasOlder: false,
  loadingOlder: false,
  loaded: false,
  error: Option.none(),
};

export { mergeChatSummary };

/** New messages pushed to a conversation, as its list row shows them. */
function applyChatMessageEvent(
  existing: ChatConversationSummary,
  event: Extract<RelayChatEvent, { readonly type: "chat-message" }>,
  selfUserId: string | undefined,
): ChatConversationSummary {
  const last = event.messages.at(-1)!;
  const seq = Math.max(existing.seq, last.seq);
  const ownLast =
    last.authorKind === "user" && selfUserId !== undefined && last.authorId === selfUserId;
  const lastReadSeq = ownLast ? Math.max(existing.lastReadSeq, last.seq) : existing.lastReadSeq;
  const newer =
    event.lastMessage !== null && event.lastMessage.seq >= (existing.lastMessage?.seq ?? 0);
  const next = {
    ...existing,
    seq,
    lastReadSeq,
    revision: Math.max(existing.revision ?? 0, event.revision),
    lastMessage: newer ? event.lastMessage : existing.lastMessage,
    updatedAt: event.updatedAt > existing.updatedAt ? event.updatedAt : existing.updatedAt,
    // The relay brings a hidden conversation back with every message its members can read.
    hidden: false,
  };
  return { ...next, unreadCount: ownLast && seq === last.seq ? 0 : chatUnreadCount(next) };
}

function sortConversations(list: ReadonlyArray<ChatConversationSummary>) {
  return [...list].sort((a, b) =>
    a.updatedAt === b.updatedAt ? a.id.localeCompare(b.id) : a.updatedAt < b.updatedAt ? 1 : -1,
  );
}

/**
 * Messages by seq, later copies winning unless they carry an older revision; pending sends the
 * relay has confirmed drop out. `onlyHeld` patches messages already held and adds none, for
 * changes to messages that may lie outside what was loaded.
 */
function mergeChatMessages(
  timeline: ChatTimelineState,
  incoming: ReadonlyArray<ChatMessage>,
  options: { readonly onlyHeld?: boolean } = {},
): Pick<ChatTimelineState, "messages" | "pending"> {
  if (incoming.length === 0) return timeline;
  const bySeq = new Map(timeline.messages.map((message) => [message.seq, message]));
  for (const message of incoming) {
    const held = bySeq.get(message.seq);
    if (
      held === undefined
        ? options.onlyHeld === true
        : (held.revision ?? 0) > (message.revision ?? 0)
    ) {
      continue;
    }
    bySeq.set(message.seq, message);
  }
  const messages = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const confirmed = new Set(
    incoming.flatMap((message) =>
      message.clientMessageId === null ? [] : [message.clientMessageId],
    ),
  );
  const pending =
    confirmed.size === 0
      ? timeline.pending
      : timeline.pending.filter((item) => !confirmed.has(item.clientMessageId));
  return { messages, pending };
}

function mergeMessageList(
  held: ReadonlyArray<ChatMessage>,
  incoming: ReadonlyArray<ChatMessage>,
  onlyHeld: boolean,
): ReadonlyArray<ChatMessage> {
  return mergeChatMessages({ ...EMPTY_CHAT_TIMELINE_STATE, messages: held }, incoming, { onlyHeld })
    .messages;
}

/**
 * Puts a page of messages read around a search hit, or newer than a window, into the timeline:
 * once it reaches the timeline's own messages the two become one run and the window closes.
 * `hasOlder` is the page's when it was read backwards (a jump, or paging back), else the window's.
 */
function placeAroundPage(
  timeline: ChatTimelineState,
  anchorSeq: number,
  page: ReadonlyArray<ChatMessage>,
  hasOlder: boolean,
): ChatTimelineState {
  const window = mergeMessageList(timeline.around?.messages ?? [], page, false);
  const first = timeline.messages[0]?.seq;
  const last = window.at(-1)?.seq;
  if (first === undefined || last === undefined || last + 1 >= first) {
    return {
      ...timeline,
      ...mergeChatMessages(timeline, window),
      hasOlder: window.length === 0 ? timeline.hasOlder : hasOlder,
      around: null,
    };
  }
  return { ...timeline, around: { anchorSeq, messages: window, hasOlder, loading: false } };
}

/** Edits and recalls reach a window too; it never gains messages this way. */
function patchAround(
  around: ChatAroundWindow | null,
  incoming: ReadonlyArray<ChatMessage>,
): ChatAroundWindow | null {
  if (around === null || incoming.length === 0) return around;
  return { ...around, messages: mergeMessageList(around.messages, incoming, true) };
}

/**
 * Conversations, messages and contacts for the signed-in account, while messages and group
 * chats are on. Every read follows a `chat-changed` hint, or a catch-up when the push channel
 * opens or the app comes back; nothing polls. Works without any environment.
 */
export class RelayChatConversations extends Context.Service<
  RelayChatConversations,
  {
    readonly conversations: SubscriptionRef.SubscriptionRef<ChatConversationsState>;
    readonly contacts: SubscriptionRef.SubscriptionRef<ChatContactsState>;
    /**
     * Moves when a group's AIs may have changed: a pushed group part with AIs, an AI added or
     * removed in a pushed message, an AI action here, or a catch-up. The cue to read the owner's
     * environments' group AIs again.
     */
    readonly botsRevision: SubscriptionRef.SubscriptionRef<number>;
    /** Loads the conversation while the stream runs and keeps it current. */
    readonly timeline: (conversationId: string) => Stream.Stream<ChatTimelineState>;
    /**
     * The conversation as this device has it now: its stored messages, then a pull from the relay
     * when online. Hold `timeline` open meanwhile, as a screen showing it does.
     */
    readonly readTimelineNow: (
      conversationId: string,
    ) => Effect.Effect<ChatTimelineState, ConnectionAttemptError>;
    /** Pages the timeline back, leaving a search's window alone; answers the timeline after. */
    readonly loadOlderMessages: (
      conversationId: string,
    ) => Effect.Effect<ChatTimelineState, ConnectionAttemptError>;
    /** Pages back: in the window a search opened while there is one, else the timeline. */
    readonly loadOlder: (conversationId: string) => Effect.Effect<void>;
    /**
     * Shows the message at `seq` with its neighbours: nothing to read when the timeline holds it,
     * otherwise a window around it (`ChatTimelineState.around`).
     */
    readonly jumpTo: (conversationId: string, seq: number) => Effect.Effect<void, ChatError>;
    /** Pages the window forward; it joins the timeline once it reaches it. */
    readonly loadNewer: (conversationId: string) => Effect.Effect<void, ChatError>;
    /** Closes the window: back to the newest messages. */
    readonly leaveAround: (conversationId: string) => Effect.Effect<void>;
    /** Keyword search over what the person may read: one conversation, or all of them. */
    readonly search: (query: {
      readonly q: string;
      readonly conversationId?: string;
      readonly cursor?: string;
    }) => Effect.Effect<RelayChatSearchResponse, ChatError>;
    /** As `send`, answering how this one send ended. */
    readonly sendForOutcome: (
      conversationId: string,
      body: string,
      mentions?: ReadonlyArray<ChatMention>,
      attachments?: ReadonlyArray<ChatMessageAttachment>,
      replyToSeq?: number,
    ) => Effect.Effect<ChatSendOutcome>;
    /** Shows the message at once; a failed send stays, marked, until retried or discarded. */
    readonly send: (
      conversationId: string,
      body: string,
      mentions?: ReadonlyArray<ChatMention>,
      attachments?: ReadonlyArray<ChatMessageAttachment>,
      replyToSeq?: number,
    ) => Effect.Effect<void>;
    /**
     * Uploads an image, video or file for a message about to be sent here; the relay checks its
     * type and size. Unsent uploads are deleted after a day. A Blob is a body the platform holds
     * (mobile's videos), sent without reading it into JS.
     */
    readonly uploadAttachment: (
      conversationId: string,
      name: string,
      body: Uint8Array | Blob,
    ) => Effect.Effect<ChatMessageAttachment, ChatError>;
    /**
     * Download links for attachments the person may read, by id; reused until shortly before
     * they expire, or until `minRemainingMs` before (a player that seeks for a while). Ids the
     * relay leaves out are not readable (any more).
     */
    readonly attachmentLinks: (
      conversationId: string,
      ids: ReadonlyArray<string>,
      options?: { readonly minRemainingMs?: number },
    ) => Effect.Effect<ReadonlyMap<string, ChatAttachmentLink>, ChatError>;
    readonly retry: (conversationId: string, clientMessageId: string) => Effect.Effect<void>;
    /** An upload removed from the composer before sending: this device's copy goes (plan §5). */
    readonly dropUpload: (conversationId: string, attachmentId: string) => Effect.Effect<void>;
    readonly discard: (conversationId: string, clientMessageId: string) => Effect.Effect<void>;
    /** The author's new body for their own message, within the edit window. */
    readonly editMessage: (
      conversationId: string,
      seq: number,
      body: string,
      mentions?: ReadonlyArray<ChatMention>,
    ) => Effect.Effect<void, ChatOperationFailure>;
    /**
     * Takes back the author's own message within the recall window, or deletes one as a group's
     * owner or admin; the relay decides which.
     */
    readonly deleteMessage: (
      conversationId: string,
      seq: number,
    ) => Effect.Effect<void, ChatOperationFailure>;
    /** Records that the person has read up to `seq`; earlier or equal seqs are no-ops. */
    readonly markRead: (
      conversationId: string,
      seq: number,
    ) => Effect.Effect<void, ChatOperationFailure>;
    readonly openDm: (userId: string) => Effect.Effect<ChatConversationSummary, ChatError>;
    readonly removeContact: (userId: string) => Effect.Effect<void, ChatOperationFailure>;
    readonly block: (userId: string) => Effect.Effect<void, ChatOperationFailure>;
    readonly unblock: (userId: string) => Effect.Effect<void, ChatOperationFailure>;
    readonly createContactInvite: Effect.Effect<RelayChatInviteCreated, ChatError>;
    readonly previewInvite: (token: string) => Effect.Effect<RelayChatInvitePreview, ChatError>;
    readonly acceptInvite: (token: string) => Effect.Effect<ChatContact, ChatError>;
    /** Reads everything again; for pull-to-refresh. */
    readonly refresh: Effect.Effect<void>;
    /** Conversations the person hid; read by `loadHidden`, then kept current. */
    readonly hiddenConversations: SubscriptionRef.SubscriptionRef<ChatHiddenConversationsState>;
    readonly loadHidden: Effect.Effect<void>;
    /** Hides a conversation from the list (it comes back with the next message), or shows it. */
    readonly setHidden: (
      conversationId: string,
      hidden: boolean,
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    /**
     * Deletes the conversation on this person's side: what was said so far is gone for them and
     * it is hidden. Nobody else is affected; the group is not left.
     */
    readonly clearConversation: (
      conversationId: string,
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    /** Brings a hidden conversation back to the list, e.g. when a search opens it. */
    readonly reveal: (conversationId: string) => Effect.Effect<void>;
    /** Group invitations waiting for the signed-in person. */
    readonly invitations: SubscriptionRef.SubscriptionRef<ChatInvitationsState>;
    /** Reads a group's links and waiting invitations from the relay now, shown or not. */
    readonly readGroupNow: (conversationId: string) => Effect.Effect<ChatGroupState, ChatError>;
    /** Loads a group's links and waiting invitations while the stream runs. */
    readonly group: (conversationId: string) => Stream.Stream<ChatGroupState>;
    readonly createGroup: (title: string) => Effect.Effect<ChatConversationSummary, ChatError>;
    readonly renameGroup: (
      conversationId: string,
      title: string,
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    /** Turns the signed-in person's push notifications for one conversation off or on. */
    readonly setMuted: (
      conversationId: string,
      muted: boolean,
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    readonly setMemberRole: (
      conversationId: string,
      userId: string,
      role: "admin" | "member",
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    readonly removeMember: (
      conversationId: string,
      userId: string,
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    readonly leaveGroup: (
      conversationId: string,
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    /** Hands the group to another member; the owner becomes an admin. */
    readonly transferGroup: (
      conversationId: string,
      userId: string,
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    readonly dissolveGroup: (
      conversationId: string,
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    readonly createGroupLink: (
      conversationId: string,
      options: { readonly expiresInSeconds: number; readonly maxUses: number },
    ) => Effect.Effect<RelayChatInviteCreated, ChatError>;
    readonly revokeGroupLink: (
      conversationId: string,
      inviteId: string,
    ) => Effect.Effect<void, ChatOperationFailure>;
    readonly joinGroup: (token: string) => Effect.Effect<ChatConversationSummary, ChatError>;
    /** Invites people into a group; each says yes or no. Returns what happened per person. */
    readonly inviteContacts: (
      conversationId: string,
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ChatInvitationOutcome>, ChatOperationFailure>;
    /** Takes back a waiting invitation (its inviter, or the group's owner and admins). */
    readonly revokeInvitation: (
      conversationId: string,
      invitationId: string,
    ) => Effect.Effect<void, ChatOperationFailure>;
    readonly previewInvitation: (
      invitationId: string,
    ) => Effect.Effect<RelayChatInvitationPreview, ChatError>;
    readonly acceptInvitation: (
      invitationId: string,
    ) => Effect.Effect<ChatConversationSummary, ChatOperationFailure>;
    /** Ignores an invitation; its inviter is not told. */
    readonly declineInvitation: (invitationId: string) => Effect.Effect<void, ChatOperationFailure>;
    /** Contact requests both ways, re-read with received invitations. */
    readonly contactRequests: SubscriptionRef.SubscriptionRef<ChatContactRequestsState>;
    /** Asks whoever an exact username or email finds to be a contact. */
    readonly addContact: (query: string) => Effect.Effect<RelayChatAddContactResponse, ChatError>;
    readonly acceptContactRequest: (
      requestId: string,
    ) => Effect.Effect<ChatContact, ChatOperationFailure>;
    /** Ignores a request; its sender is not told. */
    readonly ignoreContactRequest: (requestId: string) => Effect.Effect<void, ChatOperationFailure>;
    /** Ignores a request and blocks its sender. */
    readonly blockContactRequest: (requestId: string) => Effect.Effect<void, ChatOperationFailure>;
    readonly withdrawContactRequest: (
      requestId: string,
    ) => Effect.Effect<void, ChatOperationFailure>;
    /** Its owner pauses, resumes, renames or re-tunes an AI. */
    readonly updateBot: (
      conversationId: string,
      botId: string,
      change: {
        readonly paused?: boolean;
        readonly name?: string;
        readonly policy?: ChatBotPolicy;
        readonly instructions?: string;
        readonly instructionsPublic?: boolean;
        /** Its permissions, with each ★ one the owner confirmed. */
        readonly grant?: ChatBotGrant;
        readonly confirmHighRisk?: ReadonlyArray<FwaiPermissionId>;
      },
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    /**
     * Reads a group's AIs, deliveries and schedules from the relay now and shows them; the bot
     * changes above answer with the same, so a change needs no second read.
     */
    readonly readBots: (conversationId: string) => Effect.Effect<RelayChatBotsResponse, ChatError>;
    /** fwai: whoever holds `chat.bots.cap` sets or lifts (null) the group's cap on its AIs. */
    readonly setBotCap: (
      conversationId: string,
      cap: ChatBotGroupCap,
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    /** Its owner, or the group's owner or admins, take an AI out of the group. */
    readonly removeBot: (
      conversationId: string,
      botId: string,
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    readonly cancelBotDelivery: (
      conversationId: string,
      deliveryId: string,
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    /** Whoever started a failed AI delivery, or the AI's owner, runs it again as a new one. */
    readonly retryBotDelivery: (
      conversationId: string,
      deliveryId: string,
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    /** fwai: every permission card of the caller's own AIs, across groups. */
    readonly botPermissionRequests: Effect.Effect<
      RelayChatBotPermissionRequestsResponse,
      ChatError
    >;
    /** fwai: the AI's owner answers its card; the group's AIs are read again after. */
    readonly decideBotPermission: (
      conversationId: string,
      requestId: string,
      decision: RelayChatBotPermissionDecisionRequest,
    ) => Effect.Effect<
      RelayChatBotPermissionRequestsResponse,
      FwaiChatBotOps.ChatBotOperationError
    >;
    /** fwai: whoever asked, the AI's owner or an admin withdraws a card. */
    readonly cancelBotPermission: (
      conversationId: string,
      requestId: string,
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    readonly pauseBotPermissions: (
      conversationId: string,
      botId: string,
      paused: boolean,
    ) => Effect.Effect<
      RelayChatBotPermissionRequestsResponse,
      FwaiChatBotOps.ChatBotOperationError
    >;
    /** Cancels every unfinished AI delivery the chain started. */
    readonly stopBotChain: (
      conversationId: string,
      chainId: string,
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    readonly setBotScheduleEnabled: (
      conversationId: string,
      botId: string,
      scheduleId: string,
      enabled: boolean,
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    readonly deleteBotSchedule: (
      conversationId: string,
      botId: string,
      scheduleId: string,
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    readonly confirmBotSchedule: (
      conversationId: string,
      botId: string,
      scheduleId: string,
      updatedAt: string,
    ) => Effect.Effect<RelayChatBotsResponse, FwaiChatBotOps.ChatBotOperationError>;
    /** Whether this device holds history for the signed-in account. */
    readonly localHistory: SubscriptionRef.SubscriptionRef<ChatLocalHistoryState>;
    /**
     * Deletes the signed-in account's history on this device: closes it, deletes it, then runs
     * `signOut` when given (sign-out with "also delete"). A failed step stops the rest.
     */
    readonly deleteLocalHistory: (options?: {
      readonly signOut?: Effect.Effect<void, ChatSignOutError>;
    }) => Effect.Effect<void, ChatLocalHistoryError>;
    /**
     * The attachment from this device; with `download`, read from the relay and kept when it is
     * not here yet. Only what a person opens is kept: nothing downloads on its own.
     */
    readonly localAttachment: (
      conversationId: string,
      seq: number,
      attachment: ChatMessageAttachment,
      options?: { readonly download?: boolean },
    ) => Effect.Effect<ChatLocalAttachment, ChatError>;
  }
>()("@t3tools/client-runtime/relay/chatConversations/RelayChatConversations") {}

interface Dirty {
  list: boolean;
  contacts: boolean;
  invitations: boolean;
  readonly conversations: Set<string>;
  readonly groups: Set<string>;
}

/** @public */
export const make = Effect.fn("RelayChatConversations.make")(function* () {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const shared = yield* RelaySharedThreads.RelaySharedThreads;
  const chat = yield* RelayChat.RelayChat;
  const store = yield* FwaiChatStore;
  const outboxes = yield* FwaiChatOutbox;
  const sync = yield* FwaiClientSync.FwaiClientSync;
  /**
   * Reads go through the message channel's engine (`clientSync` open): the dirty flags below
   * become its hints, and what it reads the old way (`legacy`) goes through the loop as before.
   */
  const syncing = sync.open;
  const conversations = yield* SubscriptionRef.make(EMPTY_CHAT_CONVERSATIONS_STATE);
  const contacts = yield* SubscriptionRef.make(EMPTY_CHAT_CONTACTS_STATE);
  const timelines = yield* SubscriptionRef.make<ReadonlyMap<string, ChatTimelineState>>(new Map());
  const invitations = yield* SubscriptionRef.make(EMPTY_CHAT_INVITATIONS_STATE);
  const contactRequests = yield* SubscriptionRef.make(EMPTY_CHAT_CONTACT_REQUESTS_STATE);
  const groups = yield* SubscriptionRef.make<ReadonlyMap<string, ChatGroupState>>(new Map());
  const hiddenConversations = yield* SubscriptionRef.make(EMPTY_CHAT_HIDDEN_CONVERSATIONS_STATE);
  const botsRevision = yield* SubscriptionRef.make(0);
  const bumpBots = SubscriptionRef.update(botsRevision, (value) => value + 1);
  /**
   * The latest summary of every conversation known to be hidden, read or pushed, whether or not
   * the hidden list was opened: a slower list read must not bring one back.
   */
  const hiddenKnown = new Map<string, ChatConversationSummary>();
  /** When each summary was last placed, against a running count; list reads compare to it. */
  const touched = new Map<string, number>();
  let touches = 0;
  /** The newest `chat-contacts` event applied; older ones are dropped. */
  let contactsEventSeq = 0;
  /** Screens showing each conversation; only those are kept current. */
  const watchers = new Map<string, number>();
  /** Screens showing each group's details. */
  const groupWatchers = new Map<string, number>();
  const conversationLocks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (id: string) => {
    let lock = conversationLocks.get(id);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      conversationLocks.set(id, lock);
    }
    return lock;
  };
  const groupLocks = new Map<string, Semaphore.Semaphore>();
  /** One group read at a time: an older answer must not bring back a finished AI delivery. */
  const groupLockOf = (id: string) => {
    let lock = groupLocks.get(id);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      groupLocks.set(id, lock);
    }
    return lock;
  };
  const sendLocks = new Map<string, Semaphore.Semaphore>();
  const sendLockOf = (id: string) => {
    let lock = sendLocks.get(id);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      sendLocks.set(id, lock);
    }
    return lock;
  };
  /** Bumped whenever the account or store state changes, so older answers are dropped. */
  let epoch = 0;
  /** The epoch the running operation started in, or the current one outside any. */
  const opEpoch = Effect.flatMap(ChatOperationEpoch, (op) => Effect.sync(() => op ?? epoch));
  /** Runs `effect` as an operation of the epoch current now (an outer one's, when nested). */
  const stamped = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(ChatOperationEpoch, (op) =>
      op !== undefined
        ? effect
        : Effect.suspend(() => Effect.provideService(effect, ChatOperationEpoch, epoch)),
    );
  /**
   * A call from outside: the account is brought in line first, so a call right after signing in
   * or turning messages on runs in the new epoch instead of going stale on its first store use.
   */
  const entry = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(ChatOperationEpoch, (op) =>
      op !== undefined
        ? effect
        : accountLock
            .withPermits(1)(syncAccountLocked)
            .pipe(Effect.andThen(stamped(effect))),
    );
  /** A state write that is dropped once the operation's epoch has passed. */
  const write = <A>(ref: SubscriptionRef.SubscriptionRef<A>, f: (current: A) => A) =>
    Effect.flatMap(opEpoch, (started) =>
      SubscriptionRef.update(ref, (current) => (started === epoch ? f(current) : current)),
    );
  // Attachment links by id; a link is the signed-in person's, so the cache clears with them.
  const links = new Map<string, ChatAttachmentLink>();
  const dirty: Dirty = {
    list: false,
    contacts: false,
    invitations: false,
    conversations: new Set(),
    groups: new Set(),
  };
  /** Syncing: what the engine hands back to read the old way (an older relay, or a closed topic). */
  const legacy: Dirty = {
    list: false,
    contacts: false,
    invitations: false,
    conversations: new Set(),
    groups: new Set(),
  };
  /** Syncing: conversations whose older history is still to be read the old way. */
  const backfills = new Set<string>();
  /** Syncing: each conversation's position as the store last answered it, for the engine. */
  const positions = new Map<string, RelayClientIncrementalPos>();
  /** Syncing: the send queue's rows of this epoch as last read or written, by client message id. */
  const rowsHeld = new Map<string, ChatOutboxRow>();
  /** Syncing: the send queue's operations out on the engine, message id → client message id. */
  const inEngine = new Map<string, string>();
  /** Syncing: queued rows an attempt left unanswered; they show as waiting. */
  const stalled = new Set<string>();
  /** Syncing: rows to delete, as their message is in the history now (or was deleted). */
  const outboxDrops = yield* Queue.unbounded<{
    readonly epoch: number;
    readonly ids: ReadonlyArray<string>;
  }>();
  /** Syncing: each conversation's first readable seq as the store last answered it. */
  const readableAt = new Map<string, number>();
  /** Sent rows the history holds now, or that a clear left below what may be read, go. */
  const settleSentRows = (meta: ChatLocalMetaView) => {
    const readable = meta.summary?.readableFrom ?? 1;
    readableAt.set(meta.id, readable);
    if (rowsHeld.size === 0) return;
    const ids = [...rowsHeld.values()]
      .filter(
        (row) =>
          row.conversationId === meta.id &&
          row.state === "sent" &&
          row.seq !== undefined &&
          ((meta.tailFrom > 0 && row.seq <= meta.syncedSeq) || row.seq < readable),
      )
      .map((row) => row.clientMessageId);
    if (ids.length > 0) Queue.offerUnsafe(outboxDrops, { epoch, ids });
  };
  /**
   * Rows whose message the relay has go, whatever their state and whether or not the
   * conversation is open: read or pushed here, sent from another tab or by an earlier attempt.
   */
  const settleLandedRows = (id: string, messages: ReadonlyArray<ChatMessage>) => {
    if (rowsHeld.size === 0 || messages.length === 0) return;
    const landed = new Set(messages.map((message) => message.clientMessageId));
    const ids = [...rowsHeld.values()]
      .filter((row) => row.conversationId === id && landed.has(row.clientMessageId))
      .map((row) => row.clientMessageId);
    if (ids.length > 0) Queue.offerUnsafe(outboxDrops, { epoch, ids });
  };
  const notePosition = (meta: ChatLocalMetaView) => {
    if (meta.tailFrom > 0) {
      positions.set(meta.id, { after: meta.syncedSeq, changedAfter: meta.syncedRevision });
    }
    settleSentRows(meta);
  };
  /** The version of each part of the person's own lists last applied (push or read). */
  const contactVersions = { contacts: 0, blocks: 0, contactRequests: 0, invitations: 0 };
  /** Syncing: each group part's meta revision last applied. */
  const groupVersions = new Map<string, { links: number; invitations: number; bots: number }>();
  /** Syncing: the touch count when the list last applied; what was placed since stays. */
  let listAppliedAt = 0;
  const kicks = yield* Queue.sliding<void>(1);
  const kick = Queue.offer(kicks, undefined).pipe(Effect.asVoid);

  const accountId = session.identity.pipe(
    Effect.map((identity) => Option.getOrUndefined(Option.map(identity, (it) => it.accountId))),
  );

  const request = <A, E extends FwaiChatRelay.FwaiChatCallError>(
    req: FwaiChatRelay.FwaiChatRequest<A, E>,
  ): Effect.Effect<A, ChatError> =>
    Effect.flatMap(opEpoch, (started) =>
      session.clerkToken.pipe(
        Effect.flatMap((clerkToken) => relay.chatCall({ clerkToken, request: req })),
        Effect.filterOrFail(
          () => epoch === started,
          () => new ChatStaleError(),
        ),
      ),
    );

  const updateTimeline = Effect.fn("RelayChatConversations.updateTimeline")(function* (
    id: string,
    f: (timeline: ChatTimelineState) => ChatTimelineState,
  ) {
    let failed = 0;
    let gone: ReadonlyArray<string> = [];
    yield* write(timelines, (map) => {
      const next = new Map(map);
      const before = map.get(id) ?? EMPTY_CHAT_TIMELINE_STATE;
      const updated = f(before);
      failed = updated.pending.filter((item) => item.status === "failed").length;
      // A queued bubble that left (its message read, here or from another tab) takes its row.
      if (before.pending !== updated.pending && rowsHeld.size > 0) {
        const kept = new Set(updated.pending.map((item) => item.clientMessageId));
        gone = before.pending
          .filter((item) => item.queued === true && !kept.has(item.clientMessageId))
          .map((item) => item.clientMessageId)
          .filter((clientMessageId) => rowsHeld.has(clientMessageId));
      }
      next.set(id, updated);
      return next;
    });
    if (gone.length > 0) {
      const at = yield* opEpoch;
      yield* Queue.offer(outboxDrops, { epoch: at, ids: gone });
    }
    yield* write(conversations, (state) => {
      if ((state.unsent.get(id) ?? 0) === failed) return state;
      const unsent = new Map(state.unsent);
      if (failed === 0) unsent.delete(id);
      else unsent.set(id, failed);
      return { ...state, unsent };
    });
  });
  const timelineOf = (id: string) =>
    SubscriptionRef.get(timelines).pipe(
      Effect.map((map) => map.get(id) ?? EMPTY_CHAT_TIMELINE_STATE),
    );
  const upsertSummary = (summary: ChatConversationSummary) =>
    placeSummary(summary.id, (existing) => mergeChatSummary(existing, summary));

  /**
   * Puts the summary `f` makes in the list it belongs to: the conversation list, or the hidden
   * ones when it is hidden (and those were read).
   */
  const placeSummary = Effect.fn("RelayChatConversations.placeSummary")(function* (
    id: string,
    f: (existing: ChatConversationSummary | undefined) => ChatConversationSummary,
  ) {
    const started = yield* opEpoch;
    if (started !== epoch) return;
    const visible = (yield* SubscriptionRef.get(conversations)).conversations.find(
      (item) => item.id === id,
    );
    const tucked = (yield* SubscriptionRef.get(hiddenConversations)).conversations.find(
      (item) => item.id === id,
    );
    const existing = visible ?? tucked ?? hiddenKnown.get(id);
    const next = f(existing);
    // Reads above may have yielded: a switch since then leaves this account's state alone.
    if (started !== epoch) return;
    touched.set(id, ++touches);
    const hidden = next.hidden === true;
    if (hidden) hiddenKnown.set(id, next);
    else hiddenKnown.delete(id);
    if (next === existing && hidden === (visible === undefined)) return;
    yield* write(conversations, (state) => {
      const rest = state.conversations.filter((item) => item.id !== id);
      if (hidden && visible === undefined) return state;
      return { ...state, conversations: hidden ? rest : sortConversations([...rest, next]) };
    });
    yield* write(hiddenConversations, (state) => {
      const rest = state.conversations.filter((item) => item.id !== id);
      if (!hidden) return tucked === undefined ? state : { ...state, conversations: rest };
      if (!state.loaded) return state;
      return { ...state, conversations: sortConversations([...rest, next]) };
    });
    // Stored after it is shown: reading and placing it stay one step for other placements.
    yield* commit(started, (opened) =>
      promise(() => opened.write(id, { type: "summary", summary: next })),
    ).pipe(
      // A clear moves what may be read: a sent bubble below it goes (this account's only).
      Effect.tap((written) =>
        Effect.sync(() => {
          if (started === epoch) settleSentRows(written.meta);
        }),
      ),
      Effect.ignore,
    );
  });

  const markAll = Effect.sync(() => {
    dirty.list = true;
    dirty.contacts = true;
    dirty.invitations = true;
    for (const [id, count] of watchers) if (count > 0) dirty.conversations.add(id);
    for (const [id, count] of groupWatchers) if (count > 0) dirty.groups.add(id);
  }).pipe(Effect.andThen(bumpBots));

  const refs = {
    conversations: { topic: ChatConversationsTopic.topic, key: CHAT_SYNC_ACCOUNT_KEY },
    contacts: { topic: ChatContactsTopic.topic, key: CHAT_SYNC_ACCOUNT_KEY },
    invitations: { topic: ChatInvitationsTopic.topic, key: CHAT_SYNC_ACCOUNT_KEY },
    botPermissions: { topic: ChatBotPermissionsTopic.topic, key: CHAT_SYNC_ACCOUNT_KEY },
    messages: (id: string): TopicRef => ({ topic: ChatMessagesTopic.topic, key: id }),
    group: (id: string): TopicRef => ({ topic: ChatGroupTopic.topic, key: id }),
  };
  /** Syncing: what this account's chat follows on the engine. */
  const followed = new Map<string, TopicRef>();
  const refKey = (ref: TopicRef) => `${ref.topic}/${ref.key}`;
  const followRef = (ref: TopicRef) =>
    Effect.suspend(() => {
      followed.set(refKey(ref), ref);
      return sync.follow(ref);
    });
  const unfollowRef = (ref: TopicRef) =>
    Effect.suspend(() => {
      followed.delete(refKey(ref));
      return sync.unfollow(ref);
    });
  const unfollowAll = Effect.suspend(() => {
    const all = [...followed.values()];
    followed.clear();
    return Effect.forEach(all, sync.unfollow, { discard: true });
  });
  /** An open group's details: followed now (which reads them), or read again. */
  const readGroupOf = (id: string) =>
    (groupWatchers.get(id) ?? 0) === 0
      ? Effect.void
      : followed.has(refKey(refs.group(id)))
        ? sync.hint(refs.group(id))
        : followRef(refs.group(id));
  /** A conversation's messages: followed now (which reads it), or read again. */
  const readMessagesOf = (id: string) =>
    followed.has(refKey(refs.messages(id)))
      ? sync.hint(refs.messages(id))
      : followRef(refs.messages(id));
  /**
   * Syncing: the lists, then every conversation held or shown and every open group. The list
   * goes first, so the relay reads a conversation's messages after the summary it lists.
   */
  const followAll = Effect.gen(function* () {
    yield* followRef(refs.conversations);
    yield* followRef(refs.contacts);
    yield* followRef(refs.invitations);
    const ids = new Set([
      ...(yield* SubscriptionRef.get(conversations)).conversations.map((item) => item.id),
      ...(yield* SubscriptionRef.get(hiddenConversations)).conversations.map((item) => item.id),
      ...hiddenKnown.keys(),
      ...[...watchers].filter(([, count]) => count > 0).map(([id]) => id),
    ]);
    for (const id of ids) yield* followRef(refs.messages(id));
    for (const [id, count] of groupWatchers) if (count > 0) yield* followRef(refs.group(id));
  });
  /** A catch-up: the engine drops what it followed when the account changes. */
  const refollow = Effect.suspend(() =>
    Effect.forEach([...followed.values()], sync.follow, { discard: true }),
  );

  /**
   * The account and store state (plan §2.9 point 8, §11 A). Every open, close and destroy of the
   * store, and every use of the handle, happens under `accountLock`; `applied` is what the last
   * pass actually applied, so any change in the inputs is applied by the next one to take it.
   */
  const accountLock = yield* Semaphore.make(1);
  interface Want {
    readonly account: string | undefined;
    readonly active: string | undefined;
    readonly degraded: boolean;
  }
  let applied: Want | undefined;
  let handle: ChatStoreHandle | undefined;
  /** Accounts whose store failed to open or to work this session: chat runs from memory. */
  const openFailed = new Set<string>();
  /** Accounts whose store another tab deleted or upgraded: not reopened until a reload. */
  const closedByOtherTab = new Set<string>();
  const localHistory = yield* SubscriptionRef.make<ChatLocalHistoryState>({
    accountId: undefined,
    present: false,
    persistent: false,
    closedElsewhere: false,
    generation: 0,
  });
  /** Conversations whose delivery cursor may move; sent after each catch-up. */
  const ackDirty = new Set<string>();
  /** Syncing: where delivered reports wait for their answers, beside the loop. */
  const ackScope = yield* Effect.scope;
  const imageKicks = yield* Queue.sliding<void>(1);
  /** Asked by an open, a reconnect or opening a conversation; kept until a pass takes it. */
  let retryFailedImages = false;
  /** `retryFailed`: also images that failed before (open, reconnect, opening a conversation). */
  const kickImages = (retryFailed = false) =>
    Effect.suspend(() => {
      if (retryFailed) retryFailedImages = true;
      return Queue.offer(imageKicks, undefined);
    }).pipe(Effect.asVoid);

  const promise = <A>(f: () => Promise<A>) =>
    Effect.tryPromise({ try: f, catch: (cause) => new ChatStoreError({ cause }) });

  /** Syncing: the account's unsent messages, opened and closed with `handle`. */
  let outbox: ChatOutboxHandle | undefined;
  /** Syncing: asks the send queue to read its rows and send what waits, for this epoch. */
  const outboxResumes = yield* Queue.sliding<number>(1);
  /** The timer for the earliest day to end; interrupted when an earlier one or a switch replaces it. */
  let deadlineTimer: Fiber.Fiber<void> | undefined;
  let deadlineArmedAt = Number.POSITIVE_INFINITY;
  /**
   * Syncing: what this epoch's queue held. Its operations not out now are taken back from the
   * engine; one out now still answers, and is dropped as stale.
   */
  const dropQueue = Effect.gen(function* () {
    for (const messageId of inEngine.keys()) yield* sync.withdraw(messageId);
    inEngine.clear();
    stalled.clear();
    rowsHeld.clear();
    if (deadlineTimer !== undefined) yield* Fiber.interrupt(deadlineTimer);
    deadlineTimer = undefined;
    deadlineArmedAt = Number.POSITIVE_INFINITY;
  });
  /**
   * Syncing: the outbox goes where the history goes: memory with a memory store. One whose
   * history is not on this device (a rollback's older code deleted it) is deleted first.
   */
  const openOutbox = Effect.fn("RelayChatConversations.openOutbox")(function* (
    account: string,
    persistent: boolean,
    historyPresent: boolean,
  ) {
    if (!persistent) return outboxes.memory(account);
    if (!historyPresent) yield* promise(() => outboxes.destroy(account)).pipe(Effect.ignore);
    const opened = yield* Effect.result(promise(() => outboxes.open(account)));
    if (opened._tag === "Success") return opened.success;
    yield* Effect.logWarning("Chat outbox unavailable", { cause: opened.failure });
    return outboxes.memory(account);
  });

  const wantNow = Effect.gen(function* () {
    const account = yield* accountId;
    const preferences = yield* SubscriptionRef.get(chat.preferences);
    const active =
      account !== undefined && preferences.accountId === account && preferences.enabled
        ? account
        : undefined;
    const degraded =
      active !== undefined && (closedByOtherTab.has(active) || openFailed.has(active));
    return { account, active, degraded } satisfies Want;
  });

  const clearMemory = Effect.gen(function* () {
    links.clear();
    ackDirty.clear();
    dirty.list = false;
    dirty.contacts = false;
    dirty.invitations = false;
    dirty.conversations.clear();
    dirty.groups.clear();
    legacy.list = false;
    legacy.contacts = false;
    legacy.invitations = false;
    legacy.conversations.clear();
    legacy.groups.clear();
    backfills.clear();
    positions.clear();
    readableAt.clear();
    contactVersions.contacts = 0;
    contactVersions.blocks = 0;
    contactVersions.contactRequests = 0;
    contactVersions.invitations = 0;
    groupVersions.clear();
    listAppliedAt = 0;
    yield* SubscriptionRef.set(contacts, EMPTY_CHAT_CONTACTS_STATE);
    yield* SubscriptionRef.set(timelines, new Map());
    yield* SubscriptionRef.set(invitations, EMPTY_CHAT_INVITATIONS_STATE);
    yield* SubscriptionRef.set(contactRequests, EMPTY_CHAT_CONTACT_REQUESTS_STATE);
    yield* SubscriptionRef.set(groups, new Map());
    yield* SubscriptionRef.set(hiddenConversations, EMPTY_CHAT_HIDDEN_CONVERSATIONS_STATE);
    yield* SubscriptionRef.set(conversations, EMPTY_CHAT_CONVERSATIONS_STATE);
    contactsEventSeq = 0;
    hiddenKnown.clear();
    touched.clear();
  });

  /**
   * Same contents, new maps: open conversations read `memoryIsCurrent` again at once, without
   * waiting for the lock. Opening needs none: a sync that changes anything clears memory first.
   */
  const regate = Effect.all(
    [
      SubscriptionRef.update(timelines, (map) => new Map(map)),
      SubscriptionRef.update(groups, (map) => new Map(map)),
    ],
    { discard: true },
  );

  /**
   * Plan §2.6: the relay has no preview (it dropped the row) or an older one than this device's
   * last readable message: the list shows that one and sorts by its time.
   */
  const localPreview = (opened: ChatStoreHandle, summary: ChatConversationSummary) =>
    summary.lastMessage !== null && summary.lastMessage.seq >= summary.seq
      ? Effect.succeed(summary)
      : promise(() => opened.range(summary.id, { before: summary.seq + 1, limit: 1 })).pipe(
          Effect.map(({ messages: [last] }) =>
            last === undefined ||
            last.seq < (summary.readableFrom ?? 1) ||
            last.seq <= (summary.lastMessage?.seq ?? 0)
              ? summary
              : {
                  ...summary,
                  lastMessage: chatPreviewOf(last),
                  updatedAt:
                    last.createdAt > summary.updatedAt ? last.createdAt : summary.updatedAt,
                },
          ),
        );

  /** The stored summaries, shown before the relay answers (offline too). */
  const prefill = Effect.fn("RelayChatConversations.prefill")(function* (opened: ChatStoreHandle) {
    const metas = yield* promise(() => opened.metas());
    const shown: Array<ChatConversationSummary> = [];
    const tucked: Array<ChatConversationSummary> = [];
    for (const meta of metas) {
      notePosition(meta);
      if (meta.syncedSeq > meta.ackedSeq) ackDirty.add(meta.id);
      if (meta.summary === undefined) continue;
      const summary = yield* localPreview(opened, meta.summary);
      if (summary.hidden === true) {
        hiddenKnown.set(meta.id, summary);
        tucked.push(summary);
      } else shown.push(summary);
    }
    if (metas.length === 0) return;
    yield* SubscriptionRef.update(conversations, (state) => ({
      ...state,
      conversations: sortConversations(shown),
    }));
    yield* SubscriptionRef.set(hiddenConversations, {
      ...EMPTY_CHAT_HIDDEN_CONVERSATIONS_STATE,
      conversations: sortConversations(tucked),
      loaded: true,
    });
  });

  /** Only under `accountLock`: brings the state and the store in line with the inputs. */
  const syncAccountLocked: Effect.Effect<void> = Effect.gen(function* () {
    const want = yield* wantNow;
    if (
      applied !== undefined &&
      applied.account === want.account &&
      applied.active === want.active &&
      applied.degraded === want.degraded
    ) {
      return;
    }
    // Any change: answers in flight are dropped and nothing of the old state stays shown.
    epoch++;
    applied = undefined;
    yield* unfollowAll;
    yield* dropQueue;
    yield* clearMemory;
    const closing = handle;
    handle = undefined;
    if (closing !== undefined) yield* promise(() => closing.close()).pipe(Effect.ignore);
    const closingOutbox = outbox;
    outbox = undefined;
    if (closingOutbox !== undefined) {
      yield* promise(() => closingOutbox.close()).pipe(Effect.ignore);
    }
    const present =
      want.account === undefined
        ? false
        : yield* promise(() => store.exists(want.account!)).pipe(Effect.orElseSucceed(() => true));
    let degraded = want.degraded;
    if (want.active !== undefined) {
      const active = want.active;
      if (!degraded) {
        const opened = yield* Effect.result(promise(() => store.open(active)));
        if (opened._tag === "Success") handle = opened.success;
        else {
          yield* Effect.logWarning("Chat history store unavailable", { cause: opened.failure });
          openFailed.add(active);
          degraded = true;
        }
      }
      if (handle === undefined) handle = store.memory(active);
      const filled = yield* Effect.result(prefill(handle));
      if (filled._tag === "Failure" && !degraded) {
        // Closed by another tab, or broken, while it was being read: memory from here.
        yield* Effect.logWarning("Chat history store failed", { cause: filled.failure });
        openFailed.add(active);
        degraded = true;
        const broken = handle;
        yield* promise(() => broken.close()).pipe(Effect.ignore);
        yield* clearMemory;
        handle = store.memory(active);
      }
      if (syncing) outbox = yield* openOutbox(active, handle.persistent, present);
      yield* syncing ? followAll : markAll;
      yield* kick;
      yield* kickImages(true);
    }
    // Before `localHistory`, so whoever it wakes sees the state as applied.
    applied = { ...want, degraded };
    if (syncing && want.active !== undefined) yield* Queue.offer(outboxResumes, epoch);
    yield* SubscriptionRef.set(localHistory, {
      accountId: want.account,
      present: present || handle?.persistent === true,
      persistent: handle?.persistent === true,
      closedElsewhere: want.active !== undefined && closedByOtherTab.has(want.active),
      generation: epoch,
    });
  });

  /** Whose chat the state may hold: the signed-in account while messages are on. */
  const checkAccount = accountLock
    .withPermits(1)(syncAccountLocked)
    .pipe(Effect.map(() => applied?.active));
  /**
   * Asks for a `checkAccount` without waiting for the lock, so whoever asks (a switch, another
   * tab) stays free to close the gate again at the next change.
   */
  const accountChecks = yield* Queue.sliding<void>(1);
  const askAccountCheck = Queue.offer(accountChecks, undefined).pipe(Effect.asVoid);
  yield* Queue.take(accountChecks).pipe(
    Effect.andThen(checkAccount),
    Effect.forever,
    Effect.forkScoped,
  );

  /**
   * The only way to the handle: under the lock, after the account is in line, and never while
   * messages are off. A store failure moves the account to memory for the session.
   */
  const withStore = <A, E>(
    f: (opened: ChatStoreHandle, current: number) => Effect.Effect<A, E | ChatStoreError>,
  ): Effect.Effect<Option.Option<A>, Exclude<E, ChatStoreError>> =>
    accountLock.withPermits(1)(
      Effect.gen(function* () {
        yield* syncAccountLocked;
        const opened = handle;
        if (applied?.active === undefined || opened === undefined) return Option.none<A>();
        // Runs to its end once started: an interrupted caller must not release the lock while
        // the store still works on its behalf.
        const result = yield* Effect.result(Effect.uninterruptible(f(opened, epoch)));
        if (result._tag === "Success") return Option.some(result.success);
        const failure = result.failure;
        if (isChatStoreError(failure)) {
          if (opened.persistent) {
            yield* Effect.logWarning("Chat history store failed", { cause: failure.cause });
            openFailed.add(opened.accountId);
            yield* syncAccountLocked;
          }
          return Option.none<A>();
        }
        return yield* Effect.fail(failure as Exclude<E, ChatStoreError>);
      }),
    );

  /** A write of a relay answer: dropped (stale) when the account or switch changed since. */
  const commit = <A, E>(
    started: number,
    f: (opened: ChatStoreHandle) => Effect.Effect<A, E | ChatStoreError>,
  ): Effect.Effect<A, Exclude<E, ChatStoreError> | ChatStaleError> =>
    withStore<A, E | ChatStaleError>((opened, current) =>
      current === started ? f(opened) : Effect.fail(new ChatStaleError()),
    ).pipe(
      Effect.flatMap((result) =>
        // oxlint-disable-next-line t3code/require-error-cause -- an empty Option carries no failure to keep
        Effect.fromOption(result).pipe(Effect.mapError(() => new ChatStaleError())),
      ),
    );

  /** A write-back that does not touch the store, guarded the same way (plan §11 A9). */
  const guarded = <A, E>(started: number, effect: Effect.Effect<A, E>) =>
    accountLock.withPermits(1)(
      Effect.gen(function* () {
        yield* syncAccountLocked;
        if (epoch !== started || applied?.active === undefined) {
          return yield* new ChatStaleError();
        }
        return yield* effect;
      }),
    );

  if (store.onClosedElsewhere !== undefined) {
    const closedQueue = yield* Queue.unbounded<string>();
    store.onClosedElsewhere((account) => {
      closedByOtherTab.add(account);
      Queue.offerUnsafe(closedQueue, account);
    });
    // At once, without waiting for a push: memory takes over and the list reloads from the relay.
    yield* Queue.take(closedQueue).pipe(
      // Shown closed before the lock is free; a notice a delete already handled changes nothing.
      Effect.tap((account) =>
        SubscriptionRef.update(localHistory, (state) =>
          closedByOtherTab.has(account) && state.accountId === account && state.persistent
            ? { ...state, closedElsewhere: true }
            : state,
        ).pipe(Effect.andThen(regate)),
      ),
      Effect.andThen(askAccountCheck),
      Effect.forever,
      Effect.forkScoped,
    );
  }

  /** Records a failed read where the UI shows it; false when the read should be tried again. */
  const failed = (
    error: ChatError,
    record: (error: ConnectionAttemptError) => Effect.Effect<void>,
  ): Effect.Effect<boolean> =>
    error._tag === "ChatStaleError"
      ? Effect.succeed(true)
      : record(mapError(error)).pipe(Effect.as(false));

  /** Shown and hidden in one read; a relay without `hidden=all` answers 400, then two reads. */
  const readAllConversations = Effect.gen(function* () {
    const all = yield* Effect.result(request(FwaiChatRelay.listAllConversations));
    if (all._tag === "Success") return all.success.conversations;
    const failure = all.failure as { readonly _tag: string; readonly status?: number };
    if (failure._tag !== "ManagedRelayRequestFailedError" || failure.status !== 400) {
      return yield* all.failure;
    }
    const [shown, tucked] = yield* Effect.all(
      [request(FwaiChatRelay.listConversations), request(FwaiChatRelay.listHiddenConversations)],
      { concurrency: 2 },
    );
    return [
      ...shown.conversations,
      ...tucked.conversations.map((summary) => ({ ...summary, hidden: true })),
    ];
  });

  /**
   * A list (shown and hidden) placed over what is held; one placed after `startedAt` that it
   * leaves out stays. Every conversation further along than this device catches up.
   */
  const applyList = (
    started: number,
    startedAt: number,
    listedSummaries: ReadonlyArray<ChatConversationSummary>,
  ) =>
    commit(started, (opened) =>
      Effect.gen(function* () {
        const before = yield* SubscriptionRef.get(conversations);
        const beforeHidden = yield* SubscriptionRef.get(hiddenConversations);
        const known = new Map(
          [...beforeHidden.conversations, ...before.conversations].map((item) => [item.id, item]),
        );
        const listed = new Set(listedSummaries.map((summary) => summary.id));
        const shown: Array<ChatConversationSummary> = [];
        const tucked: Array<ChatConversationSummary> = [];
        for (const summary of listedSummaries) {
          // A summary this device holds with a newer meta revision keeps its hidden state.
          const merged = mergeChatSummary(
            known.get(summary.id) ?? hiddenKnown.get(summary.id),
            summary,
          );
          if (merged.hidden === true) {
            hiddenKnown.set(summary.id, merged);
            tucked.push(merged);
          } else {
            hiddenKnown.delete(summary.id);
            shown.push(merged);
          }
        }
        // One an event placed after the read started (it came back meanwhile) stays.
        for (const summary of before.conversations) {
          if (!listed.has(summary.id) && (touched.get(summary.id) ?? 0) > startedAt) {
            shown.push(summary);
          }
        }
        for (const summary of beforeHidden.conversations) {
          if (!listed.has(summary.id) && (touched.get(summary.id) ?? 0) > startedAt) {
            tucked.push(summary);
          }
        }
        yield* promise(() =>
          opened.writeMany(
            [...shown, ...tucked].map((summary) => ({
              id: summary.id,
              op: { type: "summary", summary } as const,
            })),
          ),
        );
        const previewed = yield* Effect.forEach(shown, (summary) => localPreview(opened, summary));
        yield* write(conversations, () => ({
          conversations: sortConversations(previewed),
          loaded: true,
          error: Option.none(),
          unsent: before.unsent,
        }));
        yield* write(hiddenConversations, () => ({
          conversations: sortConversations(tucked),
          loaded: true,
          loading: false,
          error: Option.none(),
        }));
        // Every conversation further along than this device catches up, open or not.
        const metas = new Map(
          (yield* promise(() => opened.metas())).map((meta) => [meta.id, meta]),
        );
        // A clear the list brought moves what may be read: a sent bubble below it goes.
        for (const meta of metas.values()) settleSentRows(meta);
        for (const summary of listedSummaries) {
          const meta = metas.get(summary.id);
          if (syncing) {
            // The engine reads what it follows; one listed for the first time is followed,
            // what it read before this list is read again, older history goes the old way.
            if (!followed.has(refKey(refs.messages(summary.id)))) {
              dirty.conversations.add(summary.id);
              continue;
            }
            if (meta !== undefined && meta.tailFrom > lowerOf(meta.summary)) {
              backfills.add(summary.id);
            }
            if (
              meta !== undefined &&
              meta.tailFrom > 0 &&
              (summary.seq > meta.syncedSeq || (summary.revision ?? 0) > meta.syncedRevision)
            ) {
              dirty.conversations.add(summary.id);
            }
            continue;
          }
          if (
            summary.seq > (meta?.syncedSeq ?? 0) ||
            (summary.revision ?? 0) > (meta?.syncedRevision ?? 0) ||
            (meta !== undefined && meta.tailFrom > lowerOf(meta.summary))
          ) {
            dirty.conversations.add(summary.id);
          }
        }
      }),
    );

  const refreshList = Effect.gen(function* () {
    const startedAt = touches;
    const started = yield* opEpoch;
    const result = yield* Effect.result(readAllConversations);
    if (result._tag === "Failure") {
      return yield* failed(result.failure, (error) =>
        write(conversations, (state) => ({ ...state, error: Option.some(error) })),
      );
    }
    const written = yield* Effect.result(applyList(started, startedAt, result.success));
    return written._tag === "Success" || written.failure._tag === "ChatStaleError";
  });

  const refreshContacts = Effect.gen(function* () {
    const started = yield* opEpoch;
    const result = yield* Effect.result(
      Effect.all([request(FwaiChatRelay.listContacts), request(FwaiChatRelay.listBlocks)], {
        concurrency: 2,
      }),
    );
    if (result._tag === "Failure") {
      return yield* failed(result.failure, (error) =>
        write(contacts, (state) => ({ ...state, error: Option.some(error) })),
      );
    }
    const [contactList, blockList] = result.success;
    yield* guarded(
      started,
      write(contacts, (state) => ({
        contacts: contactList.contacts,
        blocks: blockList.blocks,
        unknownAccounts: state.unknownAccounts,
        loaded: true,
        error: Option.none(),
      })),
    ).pipe(Effect.ignore);
    return true;
  });

  const setContactRequests = (response: RelayChatContactRequestsResponse) =>
    write(contactRequests, () => ({
      incoming: response.incoming,
      outgoing: response.outgoing,
      loaded: true,
      error: Option.none(),
    }));

  // Contact requests ride the invitations' reads: the same hints and catch-ups change both.
  const refreshContactRequests = Effect.gen(function* () {
    const started = yield* opEpoch;
    const result = yield* Effect.result(request(FwaiChatRelay.listContactRequests));
    if (result._tag === "Failure") {
      return yield* failed(result.failure, (error) =>
        write(contactRequests, (state) => ({
          ...state,
          error: Option.some(error),
        })),
      );
    }
    yield* guarded(started, setContactRequests(result.success)).pipe(Effect.ignore);
    return true;
  });

  const refreshInvitations = Effect.gen(function* () {
    const started = yield* opEpoch;
    const [result, requests] = yield* Effect.all(
      [Effect.result(request(FwaiChatRelay.listInvitations)), refreshContactRequests],
      { concurrency: 2 },
    );
    if (result._tag === "Failure") {
      return yield* failed(result.failure, (error) =>
        write(invitations, (state) => ({ ...state, error: Option.some(error) })),
      );
    }
    yield* guarded(
      started,
      write(invitations, () => ({
        invitations: result.success.invitations,
        loaded: true,
        error: Option.none(),
      })),
    ).pipe(Effect.ignore);
    return requests;
  });

  const updateGroup = (id: string, f: (group: ChatGroupState) => ChatGroupState) =>
    write(groups, (map) => {
      const next = new Map(map);
      next.set(id, f(map.get(id) ?? EMPTY_CHAT_GROUP_STATE));
      return next;
    });

  /** Links only for owners and admins; someone who left or was removed sees neither. */
  const readGroup = Effect.fn("RelayChatConversations.refreshGroup")(function* (id: string) {
    const started = yield* opEpoch;
    const summary = yield* summaryOf(id);
    if (summary !== undefined && summary.kind !== "group") {
      yield* updateGroup(id, () => ({ ...EMPTY_CHAT_GROUP_STATE, loaded: true }));
      return true;
    }
    // Someone who left still reads the AIs, so the replies they can read keep their names.
    if (summary !== undefined && summary.state !== "active") {
      const bots = yield* Effect.result(request(FwaiChatRelay.listBots(id)));
      if (bots._tag === "Failure" && bots.failure._tag === "ChatStaleError") return true;
      yield* updateGroup(id, () => ({
        ...EMPTY_CHAT_GROUP_STATE,
        ...(bots._tag === "Success" ? { bots: bots.success.bots } : {}),
        loaded: true,
      }));
      return true;
    }
    const selfId = yield* accountId;
    const manager =
      summary !== undefined && chatCanManage(summary, selfId ?? null, "chat.links.manage");
    // Group AIs are read beside the rest: a relay without them, or one failed read, keeps what
    // was shown instead of failing the whole panel.
    const [result, botList] = yield* Effect.all(
      [
        Effect.result(
          Effect.all(
            [
              request(FwaiChatRelay.listGroupInvitations(id)),
              manager
                ? request(FwaiChatRelay.listGroupLinks(id))
                : Effect.succeed({ links: [] as ReadonlyArray<ChatGroupLink> }),
            ],
            { concurrency: 2 },
          ),
        ),
        Effect.result(request(FwaiChatRelay.listBots(id))),
      ],
      { concurrency: 2 },
    );
    if (result._tag === "Failure") {
      const failure = result.failure;
      if (failure._tag !== "ChatStaleError") {
        const reason = chatFailure(failure);
        // Refused: the caller's role or membership changed; the list re-read shows how.
        if (reason !== "offline" && reason !== "failed") {
          yield* updateGroup(id, () => ({ ...EMPTY_CHAT_GROUP_STATE, loaded: true }));
          dirty.list = true;
          return true;
        }
      }
      return yield* failed(failure, (error) =>
        updateGroup(id, (group) => ({ ...group, error: Option.some(error) })),
      );
    }
    const [invitationList, linkList] = result.success;
    const names = botList._tag === "Success" ? botNamesOf(botList.success.bots) : undefined;
    if (names !== undefined) {
      yield* commit(started, (opened) =>
        promise(() => opened.write(id, { type: "botNames", names })),
      ).pipe(Effect.ignore);
    }
    const shown = updateGroup(id, (state) => ({
      metaRevision: state.metaRevision,
      links: linkList.links,
      invitations: invitationList.invitations,
      ...(botList._tag === "Success"
        ? {
            bots: botList.success.bots,
            deliveries: botList.success.deliveries,
            failedDeliveries: botList.success.failedDeliveries ?? [],
            schedules: botList.success.schedules,
            botCap: botList.success.botCap ?? null,
            permissionRequests: botList.success.permissionRequests ?? [],
          }
        : {
            bots: state.bots,
            deliveries: state.deliveries,
            failedDeliveries: state.failedDeliveries,
            schedules: state.schedules,
            botCap: state.botCap,
            permissionRequests: state.permissionRequests,
          }),
      loaded: true,
      error: Option.none(),
    }));
    yield* guarded(started, shown).pipe(Effect.ignore);
    return true;
  });
  const refreshGroup = (id: string) => groupLockOf(id).withPermits(1)(readGroup(id));
  const readGroupNow = (id: string) =>
    entry(
      Effect.gen(function* () {
        const started = yield* opEpoch;
        const ok = yield* refreshGroup(id);
        const state = (yield* SubscriptionRef.get(groups)).get(id) ?? EMPTY_CHAT_GROUP_STATE;
        if (!ok && Option.isSome(state.error)) return yield* state.error.value;
        // A read dropped because the account or the switch changed answers nothing.
        if (started !== epoch || !state.loaded) return yield* new ChatStaleError();
        return state;
      }),
    );

  /**
   * Shows what a store write left: its rows (the highest revision seen) and sync state. Under the
   * lock, right after the write, so another account's state never sees it (plan §11 R7).
   */
  const showStored = (
    id: string,
    meta: ChatLocalMetaView,
    rows: ReadonlyArray<ChatMessage>,
    options: { readonly patchOnly?: boolean } = {},
  ) =>
    updateTimeline(id, (timeline) => {
      if (!timeline.loaded)
        return { ...timeline, hintedSeq: Math.max(timeline.hintedSeq, meta.hintedSeq) };
      const merged = mergeChatMessages(timeline, rows, { onlyHeld: options.patchOnly === true });
      const readable = meta.summary?.readableFrom ?? 0;
      return {
        ...timeline,
        ...merged,
        messages: readable > 1 ? merged.messages.filter((m) => m.seq >= readable) : merged.messages,
        around: patchAround(timeline.around, rows),
        syncedSeq: meta.syncedSeq,
        syncedRevision: meta.syncedRevision,
        hintedSeq: Math.max(timeline.hintedSeq, meta.hintedSeq),
        gapAt: meta.gapAt,
        error: Option.none(),
      };
    });

  /** What is older than the oldest shown message: more here, more on the relay, or expired. */
  const olderState = (
    meta: ChatLocalMetaView | undefined,
    first: number | undefined,
    localHasMore: boolean,
  ): Pick<ChatTimelineState, "hasOlder" | "expiredBefore"> => {
    if (localHasMore) return { hasOlder: true, expiredBefore: null };
    if (meta === undefined) return { hasOlder: false, expiredBefore: null };
    if (meta.tailFrom > lowerOf(meta.summary)) return { hasOlder: true, expiredBefore: null };
    const oldest = first ?? meta.syncedSeq + 1;
    // Seqs start at 1; an empty conversation's summary may say 0.
    const readable = Math.max(1, meta.summary?.readableFrom ?? 1);
    return { hasOlder: false, expiredBefore: oldest > readable ? oldest : null };
  };

  /** The first page of a conversation never synced here, stored and shown when `show`. */
  const storeNewest = (id: string, page: ChatPage, show: boolean) => (opened: ChatStoreHandle) =>
    Effect.gen(function* () {
      const stored = yield* promise(() => opened.write(id, { type: "newest", page }));
      notePosition(stored.meta);
      settleLandedRows(id, page.messages);
      if (!show) return stored.meta;
      // Already synced by another tab: this page only adds to what it holds.
      const shown = yield* promise(() => opened.range(id, { limit: PAGE_SIZE }));
      yield* updateTimeline(id, (timeline) => ({
        ...timeline,
        ...mergeChatMessages(
          {
            ...timeline,
            messages: timeline.messages.filter((m) => m.seq > stored.meta.syncedSeq),
          },
          shown.messages,
        ),
        ...olderState(stored.meta, shown.messages[0]?.seq, shown.hasMore),
        syncedSeq: stored.meta.syncedSeq,
        syncedRevision: stored.meta.syncedRevision,
        hintedSeq: Math.max(timeline.hintedSeq, stored.meta.hintedSeq),
        gapAt: stored.meta.gapAt,
        loaded: true,
        error: Option.none(),
      }));
      return stored.meta;
    });
  /** A page read past `after`, stored and shown. */
  const storeForward = (id: string, after: number, page: ChatPage) => (opened: ChatStoreHandle) =>
    Effect.gen(function* () {
      const stored = yield* promise(() => opened.write(id, { type: "forward", after, page }));
      notePosition(stored.meta);
      settleLandedRows(id, page.messages);
      yield* showStored(id, stored.meta, stored.rows);
      return stored;
    });
  /** Edits and recalls past the stored revision, read or pushed, stored and patched in. */
  const storeChanges =
    (
      id: string,
      messages: ReadonlyArray<ChatMessage>,
      progress: { readonly after: number; readonly reached: number },
    ) =>
    (opened: ChatStoreHandle) =>
      Effect.gen(function* () {
        const stored = yield* promise(() => opened.applyChanges(id, messages, progress));
        notePosition(stored.meta);
        settleLandedRows(id, messages);
        yield* showStored(id, stored.meta, stored.rows, { patchOnly: true });
        return stored;
      });

  /**
   * Opens a conversation: the newest messages this device holds at once, then the relay. A
   * conversation never synced here reads its newest page; the rest is filled in behind.
   */
  const loadNewest = Effect.fn("RelayChatConversations.loadNewest")(function* (
    id: string,
    show: boolean,
  ) {
    const local = yield* withStore((opened) =>
      Effect.all([
        promise(() => opened.meta(id)),
        promise(() => opened.range(id, { limit: PAGE_SIZE })),
      ]),
    );
    if (Option.isNone(local)) return true;
    const [meta, page] = local.value;
    if (meta !== undefined && meta.tailFrom > 0) {
      if (!show || (yield* timelineOf(id)).loaded) return true;
      yield* updateTimeline(id, (timeline) => ({
        ...timeline,
        ...mergeChatMessages({ ...timeline, messages: [] }, page.messages),
        ...olderState(meta, page.messages[0]?.seq, page.hasMore),
        syncedSeq: meta.syncedSeq,
        syncedRevision: meta.syncedRevision,
        hintedSeq: Math.max(timeline.hintedSeq, meta.hintedSeq),
        gapAt: meta.gapAt,
        loaded: true,
      }));
      return true;
    }
    const started = yield* opEpoch;
    const result = yield* Effect.result(
      request(FwaiChatRelay.listMessages(id, { limit: PAGE_SIZE })),
    );
    if (result._tag === "Failure") {
      return yield* failed(result.failure, (error) =>
        updateTimeline(id, (timeline) => ({ ...timeline, error: Option.some(error) })),
      );
    }
    const relayPage = result.success;
    yield* upsertSummary(relayPage.conversation);
    const written = yield* Effect.result(commit(started, storeNewest(id, relayPage, show)));
    if (written._tag === "Failure") return true;
    ackDirty.add(id);
    yield* kickImages();
    return true;
  });

  /** Stamped inside the lock: a switch while it waited must not drop the new account's rows. */
  const showLocal = (id: string) =>
    lockOf(id).withPermits(1)(
      withStore((opened, current) =>
        Effect.all([
          promise(() => opened.meta(id)),
          promise(() => opened.range(id, { limit: PAGE_SIZE })),
        ]).pipe(
          Effect.flatMap(([meta, held]) =>
            meta === undefined || meta.tailFrom === 0
              ? Effect.void
              : updateTimeline(id, (timeline) =>
                  timeline.loaded
                    ? timeline
                    : {
                        ...timeline,
                        ...mergeChatMessages({ ...timeline, messages: [] }, held.messages),
                        ...olderState(meta, held.messages[0]?.seq, held.hasMore),
                        syncedSeq: meta.syncedSeq,
                        syncedRevision: meta.syncedRevision,
                        hintedSeq: Math.max(timeline.hintedSeq, meta.hintedSeq),
                        gapAt: meta.gapAt,
                        loaded: true,
                      },
                ),
          ),
          Effect.provideService(ChatOperationEpoch, current),
        ),
      ),
    );

  /** Edits and recalls past the stored revision, page by page; none skipped (plan §11 R3–R5). */
  const pullChanges = Effect.fn("RelayChatConversations.pullChanges")(function* (id: string) {
    for (;;) {
      const meta = yield* withStore((opened) => promise(() => opened.meta(id)));
      if (Option.isNone(meta) || meta.value === undefined) return true;
      const summary = (yield* summaryOf(id)) ?? meta.value.summary;
      const after = meta.value.syncedRevision;
      if ((summary?.revision ?? 0) <= after) return true;
      const started = yield* opEpoch;
      const result = yield* Effect.result(
        request(FwaiChatRelay.listMessages(id, { changedAfter: after, limit: PULL_PAGE_SIZE })),
      );
      if (result._tag === "Failure") {
        return yield* failed(result.failure, (error) =>
          updateTimeline(id, (current) => ({ ...current, error: Option.some(error) })),
        );
      }
      const page = result.success;
      yield* upsertSummary(page.conversation);
      const reached = page.hasMore
        ? Math.max(after, ...page.messages.map((message) => message.revision ?? 0))
        : Math.max(after, page.conversation.revision ?? 0);
      const written = yield* Effect.result(
        commit(started, storeChanges(id, page.messages, { after, reached })),
      );
      if (written._tag === "Failure") return true;
      if (!page.hasMore || !written.success.advanced) return true;
    }
  });

  /** Reads forward from the stored seq until caught up, then applies edits and recalls. */
  /** `show`: put the page on screen even before a watcher of the timeline has counted itself. */
  const pull = (id: string, show?: boolean) =>
    lockOf(id).withPermits(1)(
      loadNewest(id, show ?? (watchers.get(id) ?? 0) > 0).pipe(
        Effect.flatMap((ok) => (ok ? pullForward(id) : Effect.succeed(false))),
        Effect.flatMap((ok) => (ok ? pullChanges(id) : Effect.succeed(false))),
        Effect.flatMap((ok) => (ok ? backfill(id) : Effect.succeed(false))),
      ),
    );

  const pullForward = Effect.fn("RelayChatConversations.pullForward")(function* (id: string) {
    const shownBefore = (yield* timelineOf(id)).messages.length;
    for (;;) {
      const meta = yield* withStore((opened) => promise(() => opened.meta(id)));
      if (Option.isNone(meta)) return true;
      const after = meta.value?.syncedSeq ?? 0;
      // Never synced: `loadNewest` reads it first.
      if ((meta.value?.tailFrom ?? 0) === 0) return true;
      const started = yield* opEpoch;
      const result = yield* Effect.result(
        request(FwaiChatRelay.listMessages(id, { after, limit: PULL_PAGE_SIZE })),
      );
      if (result._tag === "Failure") {
        return yield* failed(result.failure, (error) =>
          updateTimeline(id, (current) => ({ ...current, error: Option.some(error) })),
        );
      }
      const page = result.success;
      yield* upsertSummary(page.conversation);
      const written = yield* Effect.result(commit(started, storeForward(id, after, page)));
      if (written._tag === "Failure") return true;
      ackDirty.add(id);
      if (page.messages.some((m) => (m.attachments ?? []).length > 0)) yield* kickImages();
      if (!page.hasMore || written.success.meta.syncedSeq <= after) break;
    }
    // A long catch-up keeps only the newest messages shown; paging back reads the rest here.
    yield* updateTimeline(id, (timeline) =>
      timeline.messages.length - shownBefore <= TIMELINE_CATCH_UP_MAX
        ? timeline
        : {
            ...timeline,
            messages: timeline.messages.slice(-TIMELINE_CATCH_UP_MAX),
            hasOlder: true,
            expiredBefore: null,
          },
    );
    return true;
  });

  /**
   * Fills this device back to where the relay's history starts, into the store only: an open
   * timeline reads it when paged back. Delivery is acknowledged only once it joins up.
   */
  const backfill = Effect.fn("RelayChatConversations.backfill")(function* (id: string) {
    for (;;) {
      const meta = yield* withStore((opened) => promise(() => opened.meta(id)));
      if (Option.isNone(meta) || meta.value === undefined) return true;
      const { tailFrom, summary } = meta.value;
      if (tailFrom === 0 || tailFrom <= lowerOf(summary)) return true;
      const started = yield* opEpoch;
      const result = yield* Effect.result(
        request(FwaiChatRelay.listMessages(id, { before: tailFrom, limit: PULL_PAGE_SIZE })),
      );
      if (result._tag === "Failure") {
        return yield* failed(result.failure, () => Effect.void);
      }
      const page = result.success;
      yield* upsertSummary(page.conversation);
      const written = yield* Effect.result(
        commit(started, (opened) =>
          promise(() => opened.write(id, { type: "backfill", before: tailFrom, page })).pipe(
            Effect.tap(() => Effect.sync(() => settleLandedRows(id, page.messages))),
          ),
        ),
      );
      if (written._tag === "Failure") return true;
      ackDirty.add(id);
      if (page.messages.some((m) => (m.attachments ?? []).length > 0)) yield* kickImages();
      if (written.success.meta.tailFrom >= tailFrom) return true;
    }
  });

  const writeAcked = (started: number, answered: RelayChatDeliveredResponse["cursors"]) =>
    commit(started, (opened) =>
      promise(() =>
        opened.writeMany(
          answered.map((cursor) => ({
            id: cursor.conversationId,
            op: { type: "acked", deliveredThrough: cursor.deliveredThrough } as const,
          })),
        ),
      ),
    ).pipe(Effect.ignore);
  /**
   * Syncing: the same cursors as operations on the message channel. Their answers are awaited
   * beside the loop, which an answer lost until its ttl closes must not hold up.
   */
  const flushAcksOnChannel = Effect.fn("RelayChatConversations.flushAcksOnChannel")(function* (
    cursors: ReadonlyArray<{ conversationId: string; from: number; seq: number }>,
    started: number,
  ) {
    const chunks: Array<typeof cursors> = [];
    for (let at = 0; at < cursors.length; at += CHAT_DELIVERED_PER_OPERATION) {
      chunks.push(cursors.slice(at, at + CHAT_DELIVERED_PER_OPERATION));
    }
    yield* Effect.forEach(
      chunks,
      (chunk) =>
        withinTtl(
          sync.send({
            type: ChatDeliveredOperation.type,
            key: chatOperationKeys.delivered,
            body: { cursors: chunk },
          }),
        ).pipe(Effect.flatMap((outcome) => afterDelivered(chunk, outcome, started))),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.forkIn(ackScope));
  });
  const afterDelivered = Effect.fn("RelayChatConversations.afterDelivered")(function* (
    chunk: ReadonlyArray<{ readonly conversationId: string }>,
    outcome: OperationOutcome,
    started: number,
  ) {
    const answer = yield* awaitChatOperation<ChatError, ChatStaleError>(
      Effect.succeed(outcome),
      () => new ChatStaleError(),
    ).pipe(Effect.result);
    if (answer._tag === "Success") {
      const delivered = decodeDelivered(
        answer.success._tag === "Channel" ? answer.success.data : answer.success.value,
      );
      if (Option.isSome(delivered)) return yield* writeAcked(started, delivered.value.cursors);
      if (epoch === started) for (const cursor of chunk) ackDirty.add(cursor.conversationId);
      return;
    }
    const failure = answer.failure as { readonly _tag: string; readonly status?: number };
    if (failure._tag === "ChatStaleError") return;
    // A relay without delivery cursors keeps everything: nothing to tell it.
    if (failure.status === 404) return;
    if (epoch === started) for (const cursor of chunk) ackDirty.add(cursor.conversationId);
  });

  /**
   * Tells the relay what this device now holds (plan §1.1): only a persistent store, only from
   * where it holds everything the relay keeps, and not past an image still to download.
   */
  const flushAcks = Effect.gen(function* () {
    if (ackDirty.size === 0) return;
    const ids = [...ackDirty];
    ackDirty.clear();
    const started = yield* opEpoch;
    const found = yield* withStore((opened) =>
      Effect.gen(function* () {
        if (!opened.persistent) return [];
        const cursors: Array<{ conversationId: string; from: number; seq: number }> = [];
        for (const id of ids) {
          const meta = yield* promise(() => opened.meta(id));
          if (meta === undefined || meta.syncedSeq === 0 || meta.tailFrom === 0) continue;
          if (meta.tailFrom > lowerOf(meta.summary)) continue;
          const blocking = yield* promise(() => opened.blockingSeq(id));
          const seq = Math.min(
            meta.syncedSeq,
            blocking === undefined ? meta.syncedSeq : blocking - 1,
          );
          if (seq <= meta.ackedSeq || seq < meta.tailFrom) continue;
          cursors.push({ conversationId: id, from: meta.tailFrom, seq });
        }
        return cursors;
      }),
    );
    if (Option.isNone(found) || found.value.length === 0) return;
    if (syncing) return yield* flushAcksOnChannel(found.value, started);
    for (let at = 0; at < found.value.length; at += DELIVERED_PER_REQUEST) {
      const chunk = found.value.slice(at, at + DELIVERED_PER_REQUEST);
      const result = yield* Effect.result(request(FwaiChatRelay.markDelivered(chunk)));
      if (result._tag === "Failure") {
        const failure = result.failure as { readonly _tag: string; readonly status?: number };
        if (failure._tag === "ChatStaleError") return;
        // A relay without delivery cursors keeps everything: nothing to tell it.
        if (failure.status === 404) return;
        if (epoch === started) for (const cursor of chunk) ackDirty.add(cursor.conversationId);
        continue;
      }
      const answered = result.success.cursors;
      yield* commit(started, (opened) =>
        promise(() =>
          opened.writeMany(
            answered.map((cursor) => ({
              id: cursor.conversationId,
              op: { type: "acked", deliveredThrough: cursor.deliveredThrough } as const,
            })),
          ),
        ),
      ).pipe(Effect.ignore);
    }
  });

  /**
   * Images are kept only once someone opens them (`localAttachment`). Placeholders an earlier
   * version queued for download go, so they neither download nor hold back delivery.
   */
  const downloadImages = Effect.fn("RelayChatConversations.downloadImages")(function* (
    retryFailed: boolean,
  ) {
    const started = yield* opEpoch;
    for (;;) {
      const queued = yield* withStore((opened) =>
        Effect.all([
          promise(() => opened.files({ status: "pending", limit: IMAGE_BATCH })),
          retryFailed
            ? promise(() => opened.files({ status: "failed", limit: IMAGE_BATCH }))
            : Effect.succeed([]),
        ]),
      );
      if (Option.isNone(queued)) return;
      const files = [...queued.value[0], ...queued.value[1]];
      if (files.length === 0) break;
      const dropped = yield* commit(started, (opened) =>
        promise(async () => {
          for (const file of files) await opened.deleteFile(file.fileId);
        }),
      ).pipe(Effect.result);
      if (dropped._tag === "Failure") return;
      for (const file of files) ackDirty.add(file.conversationId);
    }
    if (ackDirty.size > 0) yield* kick;
  });

  /**
   * Reads what `flags` mark, the old way. Flags clear as a read starts and come back when it
   * fails, so it is tried again. The list, contacts, invitations, open groups and open
   * conversations are read side by side.
   */
  const readDirty = Effect.fn("RelayChatConversations.readDirty")(function* (flags: Dirty) {
    const started = yield* opEpoch;
    const retryUnlessReset = (mark: () => void) => {
      if (epoch === started) mark();
    };
    // Every conversation that fell behind, not only open ones: the open ones first.
    const pullAll = (ids: ReadonlyArray<string>) =>
      Effect.forEach(
        [...ids].sort(
          (a, b) => Number((watchers.get(b) ?? 0) > 0) - Number((watchers.get(a) ?? 0) > 0),
        ),
        (id) =>
          pull(id).pipe(
            Effect.tap((ok) =>
              ok
                ? Effect.void
                : Effect.sync(() => retryUnlessReset(() => flags.conversations.add(id))),
            ),
          ),
        { concurrency: PULL_CONCURRENCY, discard: true },
      );
    const list = flags.list;
    const contactsDirty = flags.contacts;
    const invitationsDirty = flags.invitations;
    flags.list = false;
    flags.contacts = false;
    flags.invitations = false;
    const groupIds = [...flags.groups];
    flags.groups.clear();
    const ids = [...flags.conversations];
    flags.conversations.clear();
    yield* Effect.all(
      [
        list
          ? refreshList.pipe(
              Effect.tap((ok) =>
                ok ? Effect.void : Effect.sync(() => retryUnlessReset(() => (flags.list = true))),
              ),
            )
          : Effect.void,
        contactsDirty
          ? refreshContacts.pipe(
              Effect.tap((ok) =>
                ok
                  ? Effect.void
                  : Effect.sync(() => retryUnlessReset(() => (flags.contacts = true))),
              ),
            )
          : Effect.void,
        invitationsDirty
          ? refreshInvitations.pipe(
              Effect.tap((ok) =>
                ok
                  ? Effect.void
                  : Effect.sync(() => retryUnlessReset(() => (flags.invitations = true))),
              ),
            )
          : Effect.void,
        Effect.forEach(
          groupIds.filter((id) => (groupWatchers.get(id) ?? 0) > 0),
          (id) =>
            refreshGroup(id).pipe(
              Effect.tap((ok) =>
                ok ? Effect.void : Effect.sync(() => retryUnlessReset(() => flags.groups.add(id))),
              ),
            ),
          { concurrency: 4, discard: true },
        ),
        pullAll(ids),
      ],
      { concurrency: "unbounded", discard: true },
    );
    // Conversations the list just showed further along catch up in the same pass.
    if (list) {
      const more = [...flags.conversations].filter((id) => !ids.includes(id));
      for (const id of more) flags.conversations.delete(id);
      yield* pullAll(more);
    }
  });

  /**
   * Syncing: the dirty flags become the engine's hints, which reads them in one request (or
   * hands them back as `legacy`); older history is read the old way. Nothing is read twice.
   */
  const hintDirty = Effect.gen(function* () {
    if (dirty.list) yield* sync.hint(refs.conversations);
    if (dirty.contacts) yield* sync.hint(refs.contacts);
    if (dirty.invitations) yield* sync.hint(refs.invitations);
    dirty.list = false;
    dirty.contacts = false;
    dirty.invitations = false;
    const groupIds = [...dirty.groups];
    dirty.groups.clear();
    for (const id of groupIds) yield* readGroupOf(id);
    const ids = [...dirty.conversations];
    dirty.conversations.clear();
    for (const id of ids) yield* readMessagesOf(id);
  });

  const syncOnce = Effect.gen(function* () {
    if ((yield* checkAccount) === undefined) return;
    // The account changed since this pass began: the next pass (already kicked) does the work.
    if ((yield* opEpoch) !== epoch) return;
    if (syncing) yield* hintDirty;
    if ((yield* connectivity.status) === "offline") return;
    if (!syncing) {
      yield* readDirty(dirty);
    } else {
      yield* readDirty(legacy);
      const ids = [...backfills];
      backfills.clear();
      const started = yield* opEpoch;
      yield* Effect.forEach(
        ids,
        (id) =>
          lockOf(id)
            .withPermits(1)(backfill(id))
            .pipe(
              // Failed: tried again on the next pass, as the old loop kept it dirty.
              Effect.tap((ok) =>
                Effect.sync(() => {
                  if (!ok && epoch === started) backfills.add(id);
                }),
              ),
            ),
        { concurrency: PULL_CONCURRENCY, discard: true },
      );
    }
    yield* flushAcks;
  }).pipe(Effect.withSpan("RelayChatConversations.sync"));

  /** Syncing: everything followed is read again, then what follows a read (backfills, acks). */
  const refreshSynced = Effect.gen(function* () {
    if ((yield* checkAccount) === undefined) return;
    yield* refollow;
    yield* bumpBots;
    yield* sync.wake("foreground");
    yield* sync.idle.pipe(Effect.timeoutOption(REFRESH_WAIT));
    yield* syncOnce;
  });
  const refresh = syncing ? refreshSynced : markAll.pipe(Effect.andThen(syncOnce));

  const serviceScope = yield* Effect.scope;
  /**
   * Reads open conversations and groups beside the running pass, so a pass stuck on a dead
   * connection does not hold what a screen waits for. The ids leave `dirty` at once, so the loop
   * does not read them too; what is not read (signed out, offline, failed, cut short) goes back.
   */
  const syncOpen = (input: {
    readonly conversations: ReadonlyArray<string>;
    readonly groups: ReadonlyArray<string>;
    /** Runs first, in the same fiber: what this device holds, before the relay. */
    readonly before?: Effect.Effect<void>;
  }) =>
    Effect.suspend(() => {
      const called = epoch;
      const conversationsLeft = new Set(input.conversations);
      const groupsLeft = new Set(input.groups);
      for (const id of conversationsLeft) dirty.conversations.delete(id);
      for (const id of groupsLeft) dirty.groups.delete(id);
      const read = Effect.gen(function* () {
        if ((yield* checkAccount) === undefined || epoch !== called) return;
        // A group whose screen closed meanwhile is left to the loop's own rule (only open ones).
        for (const id of groupsLeft) if ((groupWatchers.get(id) ?? 0) === 0) groupsLeft.delete(id);
        yield* stamped(
          Effect.gen(function* () {
            if ((yield* connectivity.status) === "offline") return;
            yield* Effect.all(
              [
                Effect.forEach(
                  conversationsLeft,
                  (id) =>
                    pull(id).pipe(
                      Effect.tap((ok) => Effect.sync(() => ok && conversationsLeft.delete(id))),
                    ),
                  { concurrency: 4, discard: true },
                ),
                Effect.forEach(
                  groupsLeft,
                  (id) =>
                    refreshGroup(id).pipe(
                      Effect.tap((ok) => Effect.sync(() => ok && groupsLeft.delete(id))),
                    ),
                  { concurrency: 4, discard: true },
                ),
              ],
              { concurrency: "unbounded", discard: true },
            );
          }),
        );
      });
      const handBack = Effect.suspend(() => {
        if (epoch !== called) return Effect.void;
        for (const id of conversationsLeft) dirty.conversations.add(id);
        for (const id of groupsLeft) dirty.groups.add(id);
        // Only the loop sends delivery cursors: what was read here is acknowledged by its pass.
        const left = conversationsLeft.size + groupsLeft.size + ackDirty.size;
        return left > 0 ? kick : Effect.void;
      });
      return (input.before ?? Effect.void).pipe(
        Effect.andThen(read),
        Effect.catchCause((cause) => Effect.logWarning("Chat open sync failed", { cause })),
        Effect.ensuring(handBack),
        Effect.forkIn(serviceScope),
        Effect.asVoid,
      );
    });
  /**
   * Syncing: a screen opened on a conversation or a group: what this device holds first, then
   * the engine reads it (one it follows already is read again, as opening always did).
   */
  const openSynced = (input: {
    readonly conversations: ReadonlyArray<string>;
    readonly groups: ReadonlyArray<string>;
    readonly before?: Effect.Effect<void>;
  }) =>
    Effect.suspend(() => {
      const called = epoch;
      const read = Effect.gen(function* () {
        if ((yield* checkAccount) === undefined || epoch !== called) return;
        for (const id of input.conversations) yield* readMessagesOf(id);
        for (const id of input.groups) yield* readGroupOf(id);
      });
      return (input.before ?? Effect.void).pipe(
        Effect.andThen(read),
        Effect.catchCause((cause) => Effect.logWarning("Chat open sync failed", { cause })),
        Effect.forkIn(serviceScope),
        Effect.asVoid,
      );
    });
  const openShown = syncing ? openSynced : syncOpen;

  /** Every conversation and group a screen shows. */
  const syncShown = Effect.suspend(() =>
    syncOpen({
      conversations: [...watchers].filter(([, count]) => count > 0).map(([id]) => id),
      groups: [...groupWatchers].filter(([, count]) => count > 0).map(([id]) => id),
    }),
  );

  /** Only while the state in memory is the current account's, and messages are on. */
  const memoryIsCurrent = Effect.map(
    wantNow,
    (want) =>
      want.active !== undefined &&
      applied !== undefined &&
      applied.account === want.account &&
      applied.active === want.active &&
      applied.degraded === want.degraded,
  );
  /**
   * A conversation's state in memory, gated by `memoryIsCurrent`. The first value is read in line,
   * so a screen opened again shows it on its first frame; `regate` wakes it when the gate closes.
   */
  const shown = <A>(
    ref: SubscriptionRef.SubscriptionRef<ReadonlyMap<string, A>>,
    id: string,
    empty: A,
  ) => {
    const readCurrent = Effect.gen(function* () {
      const map = yield* SubscriptionRef.get(ref);
      return (yield* memoryIsCurrent) ? (map.get(id) ?? empty) : empty;
    });
    return Stream.fromEffect(readCurrent).pipe(
      Stream.concat(SubscriptionRef.changes(ref).pipe(Stream.mapEffect(() => readCurrent))),
      Stream.changes,
    );
  };

  const timeline = (conversationId: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => watchers.set(conversationId, (watchers.get(conversationId) ?? 0) + 1)),
          () =>
            Effect.suspend(() => {
              const count = (watchers.get(conversationId) ?? 1) - 1;
              if (count > 0) {
                watchers.set(conversationId, count);
                return Effect.void;
              }
              watchers.delete(conversationId);
              // Opened again, a conversation starts at its newest messages.
              return leaveAround(conversationId);
            }),
        );
        // Memory shows at once; what this device holds fills in behind it, then the relay.
        yield* openShown({
          conversations: [conversationId],
          groups: [],
          before: showLocal(conversationId).pipe(Effect.ignore, Effect.andThen(kickImages(true))),
        });
        return shown(timelines, conversationId, EMPTY_CHAT_TIMELINE_STATE);
      }),
    );

  const group = (conversationId: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            groupWatchers.set(conversationId, (groupWatchers.get(conversationId) ?? 0) + 1),
          ),
          () =>
            Effect.suspend(() => {
              const count = (groupWatchers.get(conversationId) ?? 1) - 1;
              if (count > 0) {
                groupWatchers.set(conversationId, count);
                return Effect.void;
              }
              groupWatchers.delete(conversationId);
              // Syncing: a group's details are read only while they are open.
              return syncing ? unfollowRef(refs.group(conversationId)) : Effect.void;
            }),
        );
        yield* openShown({ conversations: [], groups: [conversationId] });
        return shown(groups, conversationId, EMPTY_CHAT_GROUP_STATE);
      }),
    );

  /**
   * Places a page in the search window under the lock, as this device knows its rows now: a
   * recall or a clear that landed while the page was read is not undone (plan §11 R7).
   */
  const placeAround = (
    id: string,
    started: number,
    messages: ReadonlyArray<ChatMessage>,
    place: (timeline: ChatTimelineState, shown: ReadonlyArray<ChatMessage>) => ChatTimelineState,
  ) =>
    commit(started, (opened) =>
      promise(() => opened.overlay(id, messages)).pipe(
        Effect.flatMap((shown) => updateTimeline(id, (timeline) => place(timeline, shown))),
      ),
    );

  const loadOlderAround = Effect.fn("RelayChatConversations.loadOlderAround")(function* (
    id: string,
    around: ChatAroundWindow,
  ) {
    const first = around.messages[0];
    if (!around.hasOlder || around.loading || first === undefined) return;
    const setLoading = (loading: boolean) =>
      updateTimeline(id, (timeline) =>
        timeline.around === null
          ? timeline
          : { ...timeline, around: { ...timeline.around, loading } },
      );
    yield* setLoading(true);
    const started = yield* opEpoch;
    const local = yield* withStore((opened) =>
      promise(() => opened.range(id, { before: first.seq, limit: PAGE_SIZE })),
    );
    const result =
      Option.isSome(local) && local.value.messages.length > 0
        ? { _tag: "Success" as const, success: local.value }
        : yield* Effect.result(
            request(FwaiChatRelay.listMessages(id, { before: first.seq, limit: PAGE_SIZE })),
          );
    if (result._tag === "Failure") {
      yield* setLoading(false);
      const failure = result.failure;
      if (failure._tag === "ChatStaleError") return;
      yield* updateTimeline(id, (timeline) => ({
        ...timeline,
        error: Option.some(mapError(failure)),
      }));
      return;
    }
    const olderPage = result.success;
    yield* placeAround(id, started, olderPage.messages, (timeline, shown) =>
      timeline.around === null
        ? timeline
        : {
            ...timeline,
            around: {
              ...timeline.around,
              messages: mergeMessageList(timeline.around.messages, shown, false),
              hasOlder: olderPage.hasMore,
              loading: false,
            },
          },
    ).pipe(Effect.ignore);
  });

  /** Pages the timeline's own messages back, under the lock; a failed relay read is answered. */
  const loadOlderInTimeline = Effect.fn("RelayChatConversations.loadOlderInTimeline")(function* (
    id: string,
    current: ChatTimelineState,
  ) {
    const none = Option.none<ConnectionAttemptError>();
    const first = current.messages[0];
    if (!current.loaded || !current.hasOlder || current.loadingOlder || first === undefined) {
      return none;
    }
    yield* updateTimeline(id, (timeline) => ({ ...timeline, loadingOlder: true }));
    const local = yield* withStore((opened) =>
      Effect.all([
        promise(() => opened.range(id, { before: first.seq, limit: PAGE_SIZE })),
        promise(() => opened.meta(id)),
      ]),
    );
    if (Option.isNone(local)) {
      yield* updateTimeline(id, (timeline) => ({ ...timeline, loadingOlder: false }));
      return none;
    }
    const [page, meta] = local.value;
    if (page.messages.length > 0) {
      yield* updateTimeline(id, (timeline) => ({
        ...timeline,
        ...mergeChatMessages(timeline, page.messages),
        ...olderState(meta, page.messages[0]?.seq, page.hasMore),
        loadingOlder: false,
      }));
      return none;
    }
    // Nothing older here: the relay still has some (a new device, or a fill cut short).
    if (meta !== undefined && meta.tailFrom > lowerOf(meta.summary)) {
      const before = meta.tailFrom;
      const started = yield* opEpoch;
      const result = yield* Effect.result(
        request(FwaiChatRelay.listMessages(id, { before, limit: PAGE_SIZE })),
      );
      if (result._tag === "Failure") {
        const failure = result.failure;
        if (failure._tag === "ChatStaleError") return none;
        const error = mapError(failure);
        yield* updateTimeline(id, (timeline) => ({
          ...timeline,
          loadingOlder: false,
          error: Option.some(error),
        }));
        return Option.some(error);
      }
      const relayPage = result.success;
      yield* commit(started, (opened) =>
        Effect.gen(function* () {
          const stored = yield* promise(() =>
            opened.write(id, { type: "backfill", before, page: relayPage }),
          );
          settleLandedRows(id, relayPage.messages);
          const older = stored.rows.filter((m) => m.seq < first.seq);
          yield* updateTimeline(id, (timeline) => ({
            ...timeline,
            ...mergeChatMessages(timeline, older),
            ...(stored.meta.tailFrom < before
              ? { hasOlder: true, expiredBefore: null }
              : olderState(stored.meta, older[0]?.seq ?? first.seq, false)),
            loadingOlder: false,
          }));
        }),
      ).pipe(Effect.ignore);
      ackDirty.add(id);
      yield* kick;
      return none;
    }
    yield* updateTimeline(id, (timeline) => ({
      ...timeline,
      ...olderState(meta, first.seq, false),
      loadingOlder: false,
    }));
    return none;
  });

  const loadOlder = (id: string) =>
    lockOf(id).withPermits(1)(
      Effect.gen(function* () {
        const current = yield* timelineOf(id);
        if (current.around !== null) return yield* loadOlderAround(id, current.around);
        yield* loadOlderInTimeline(id, current);
      }),
    );

  const readTimelineNow = (id: string) =>
    entry(
      Effect.gen(function* () {
        yield* showLocal(id).pipe(Effect.ignore);
        if ((yield* connectivity.status) !== "offline") {
          const ok = yield* pull(id, true);
          const state = yield* timelineOf(id);
          if (!ok && !state.loaded && Option.isSome(state.error)) return yield* state.error.value;
        }
        return yield* timelineOf(id);
      }),
    );

  const loadOlderMessages = (id: string) =>
    lockOf(id).withPermits(1)(
      Effect.gen(function* () {
        const failure = yield* loadOlderInTimeline(id, yield* timelineOf(id));
        if (Option.isSome(failure)) return yield* failure.value;
        return yield* timelineOf(id);
      }),
    );

  const leaveAround = (id: string) =>
    updateTimeline(id, (timeline) =>
      timeline.around === null ? timeline : { ...timeline, around: null },
    );

  const jumpTo = (id: string, seq: number) =>
    lockOf(id).withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* timelineOf(id)).loaded) yield* loadNewest(id, true);
        const current = yield* timelineOf(id);
        const first = current.messages[0]?.seq;
        if (first !== undefined && seq >= first) return yield* leaveAround(id);
        if (current.around !== null && current.around.messages.some((m) => m.seq === seq)) {
          yield* updateTimeline(id, (timeline) =>
            timeline.around === null
              ? timeline
              : { ...timeline, around: { ...timeline.around, anchorSeq: seq } },
          );
          return;
        }
        const local = yield* withStore((opened) =>
          promise(() => opened.range(id, { before: seq + AROUND_AFTER + 1, limit: PAGE_SIZE })),
        );
        if (Option.isSome(local) && local.value.messages.some((m) => m.seq === seq)) {
          const held = local.value;
          return yield* updateTimeline(id, (timeline) =>
            placeAroundPage({ ...timeline, around: null }, seq, held.messages, held.hasMore),
          );
        }
        // Not here: a page from the relay, held in memory only, apart from the stored run.
        const started = yield* opEpoch;
        const page = yield* request(
          FwaiChatRelay.listMessages(id, { before: seq + AROUND_AFTER + 1, limit: PAGE_SIZE }),
        );
        yield* upsertSummary(page.conversation);
        yield* placeAround(id, started, page.messages, (timeline, shown) =>
          placeAroundPage({ ...timeline, around: null }, seq, shown, page.hasMore),
        );
      }),
    );

  const loadNewer = (id: string) =>
    lockOf(id).withPermits(1)(
      Effect.gen(function* () {
        const around = (yield* timelineOf(id)).around;
        const last = around?.messages.at(-1);
        if (around === null || around.loading || last === undefined) return;
        const setLoading = (loading: boolean) =>
          updateTimeline(id, (timeline) =>
            timeline.around === null
              ? timeline
              : { ...timeline, around: { ...timeline.around, loading } },
          );
        yield* setLoading(true);
        const local = yield* withStore((opened) =>
          promise(() => opened.range(id, { after: last.seq, limit: PAGE_SIZE })),
        );
        const started = yield* opEpoch;
        const page =
          Option.isSome(local) && local.value.messages[0]?.seq === last.seq + 1
            ? local.value
            : yield* request(
                FwaiChatRelay.listMessages(id, { after: last.seq, limit: PAGE_SIZE }),
              ).pipe(Effect.onError(() => setLoading(false)));
        // The page lands with `loading` off: a window kept is rebuilt, one joined is gone.
        yield* placeAround(id, started, page.messages, (timeline, shown) =>
          timeline.around === null
            ? timeline
            : placeAroundPage(timeline, timeline.around.anchorSeq, shown, timeline.around.hasOlder),
        );
      }),
    );

  /** Searches this device's history (plan §2.7): every term a substring, newest first. */
  const search = Effect.fn("RelayChatConversations.search")(function* (query: {
    readonly q: string;
    readonly conversationId?: string;
    readonly cursor?: string;
  }) {
    const none: RelayChatSearchResponse = { hits: [], nextCursor: null };
    const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor);
    if (!chatSearchQueryReady(query.q) || (query.cursor !== undefined && cursor === null)) {
      return none;
    }
    const terms = chatLocalSearchTerms(query.q);
    const limit = SEARCH_PAGE;
    const found = yield* withStore((opened) =>
      Effect.all([
        promise(() =>
          opened.search({
            terms,
            ...(query.conversationId === undefined ? {} : { conversationId: query.conversationId }),
            cursor,
            limit: limit + 1,
          }),
        ),
        promise(() => opened.metas()),
      ]),
    );
    if (Option.isNone(found)) return none;
    const [rows, metas] = found.value;
    const botNames = new Map(metas.map((meta) => [meta.id, meta.botNames]));
    const page = rows.slice(0, limit);
    const hits = page.map(({ message }) => ({
      conversationId: message.conversationId,
      seq: message.seq,
      authorKind: message.authorKind,
      authorId: message.authorId,
      authorName:
        message.authorKind === "bot"
          ? (botNames.get(message.conversationId)?.[message.authorId] ?? message.authorUsername)
          : message.authorUsername,
      createdAt: message.createdAt,
      ...(message.editedAt === undefined ? {} : { editedAt: message.editedAt }),
      snippet: localSnippet(
        [message.body, ...(message.attachments ?? []).map((file) => file.name)].join("\n"),
        terms,
      ),
    }));
    const last = page.at(-1)?.message;
    return {
      hits,
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodeCursor({
              createdAt: last.createdAt,
              conversationId: last.conversationId,
              seq: last.seq,
            })
          : null,
    } satisfies RelayChatSearchResponse;
  });

  /** What the relay answered a send with: stored, shown in place of its bubble, and listed. */
  const landMessage = Effect.fn("RelayChatConversations.landMessage")(function* (
    id: string,
    clientMessageId: string,
    response: Pick<RelayChatSendResponse, "message" | "botMentions">,
    started: number,
  ) {
    const message = response.message;
    const notices = (response.botMentions ?? []).filter((mention) => mention.outcome !== "queued");
    // Stored when it joins what is synced; otherwise shown from memory until the pull reads it.
    // An unjoined send past syncedSeq shows as this device knows it (overlay); an unheld one at
    // or below it shows when the fill reaches it. The pending bubble goes either way.
    const stored = yield* commit(started, (opened) =>
      promise(async () => {
        const written = await opened.write(id, { type: "send", message });
        const kept = written.stale ? await opened.overlay(id, [message]) : written.rows;
        return { ...written, kept };
      }),
    ).pipe(Effect.option);
    if (Option.isNone(stored)) return;
    notePosition(stored.value.meta);
    settleLandedRows(id, [message]);
    const kept = stored.value.kept;
    yield* updateTimeline(id, (timeline) => ({
      ...timeline,
      ...mergeChatMessages(timeline, kept),
      pending: timeline.pending.filter((item) => item.clientMessageId !== clientMessageId),
      syncedSeq: Math.max(timeline.syncedSeq, stored.value.meta.syncedSeq),
      botMentionNotices:
        notices.length === 0 || timeline.botMentionNotices.some((n) => n.seq === message.seq)
          ? timeline.botMentionNotices
          : [
              ...timeline.botMentionNotices,
              ...notices.map((notice) => ({ ...notice, seq: message.seq })),
            ],
    }));
    // A woken AI shows as working at once: its delivery is in the group's list.
    if ((response.botMentions ?? []).some((mention) => mention.outcome === "queued")) {
      dirty.groups.add(id);
      yield* kick;
    }
    ackDirty.add(id);
    if (stored.value.stale) dirty.conversations.add(id);
    yield* kick;
    // Sending reads everything before it, as the relay records, and makes it the latest message;
    // in a hidden conversation it brings it back, as the relay does.
    const held = yield* summaryOf(id);
    if (held !== undefined) {
      yield* placeSummary(id, (summary = held) =>
        summary.seq > message.seq
          ? { ...summary, hidden: false }
          : {
              ...summary,
              hidden: false,
              seq: message.seq,
              lastReadSeq: message.seq,
              unreadCount: 0,
              updatedAt: message.createdAt,
              lastMessage: chatPreviewOf(message),
            },
      );
    }
  });

  const attempt = Effect.fn("RelayChatConversations.attempt")(function* (
    id: string,
    clientMessageId: string,
  ) {
    const stale = { status: "stale", clientMessageId } satisfies ChatSendOutcome;
    const item = (yield* timelineOf(id)).pending.find(
      (pending) => pending.clientMessageId === clientMessageId,
    );
    if (item === undefined) return stale;
    const started = yield* opEpoch;
    const result = yield* Effect.result(
      request(
        FwaiChatRelay.sendMessage(id, {
          clientMessageId,
          body: item.body,
          ...(item.mentions.length > 0 ? { mentions: item.mentions } : {}),
          ...(item.replyToSeq === undefined ? {} : { replyToSeq: item.replyToSeq }),
          ...((item.attachments?.length ?? 0) > 0
            ? { attachmentIds: item.attachments!.map((attachment) => attachment.id) }
            : {}),
        }),
      ),
    );
    if (result._tag === "Failure") {
      if (result.failure._tag === "ChatStaleError") return stale;
      const failure = chatFailure(result.failure);
      yield* updateTimeline(id, (timeline) => ({
        ...timeline,
        pending: timeline.pending.map((pending) =>
          pending.clientMessageId === clientMessageId
            ? { ...pending, status: "failed" as const, failure }
            : pending,
        ),
      }));
      // A refusal usually means the conversation turned read-only; show why.
      if (failure !== "offline" && failure !== "failed") {
        dirty.list = true;
        yield* kick;
      }
      return { status: "failed", clientMessageId, failure } satisfies ChatSendOutcome;
    }
    const message = result.success.message;
    const sent = {
      status: "sent",
      clientMessageId,
      seq: message.seq,
    } satisfies ChatSendOutcome;
    yield* landMessage(id, clientMessageId, result.success, started);
    return sent;
  });

  /** One send at a time per conversation, so messages typed in a row arrive in that order. */
  const attemptInOrder = (id: string, clientMessageId: string) =>
    sendLockOf(id).withPermits(1)(attempt(id, clientMessageId));

  const sendNow = Effect.fn("RelayChatConversations.sendNow")(function* (
    id: string,
    body: string,
    mentions: ReadonlyArray<ChatMention> = [],
    attachments: ReadonlyArray<ChatMessageAttachment> = [],
    replyToSeq?: number,
  ) {
    const clientMessageId = yield* newClientMessageId;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* updateTimeline(id, (timeline) => ({
      ...timeline,
      // A send goes to the newest messages, out of any window a search opened.
      around: null,
      pending: [
        ...timeline.pending,
        {
          clientMessageId,
          body,
          mentions,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(replyToSeq === undefined ? {} : { replyToSeq }),
          createdAt,
          status: "sending",
          failure: null,
        },
      ],
    }));
    return yield* attemptInOrder(id, clientMessageId);
  });

  const retryNow = (id: string, clientMessageId: string) =>
    updateTimeline(id, (timeline) => ({
      ...timeline,
      pending: timeline.pending.map((pending) =>
        pending.clientMessageId === clientMessageId
          ? { ...pending, status: "sending" as const, failure: null }
          : pending,
      ),
    })).pipe(Effect.andThen(attemptInOrder(id, clientMessageId)), Effect.asVoid);

  const discardNow = Effect.fn("RelayChatConversations.discardNow")(function* (
    id: string,
    clientMessageId: string,
  ) {
    const item = (yield* timelineOf(id)).pending.find(
      (pending) => pending.clientMessageId === clientMessageId,
    );
    yield* updateTimeline(id, (timeline) => ({
      ...timeline,
      pending: timeline.pending.filter((pending) => pending.clientMessageId !== clientMessageId),
    }));
    // The sender's own copies of what was never sent.
    const fileIds = (item?.attachments ?? []).map((attachment) => attachment.id);
    if (fileIds.length > 0) {
      yield* withStore((opened) =>
        Effect.forEach(fileIds, (fileId) => promise(() => opened.deleteFile(fileId)), {
          discard: true,
        }),
      );
    }
  });

  // The send queue, on the message channel only: a message is written to this device's
  // outbox first, goes out by itself (offline too, for a day), and its bubble stays until the
  // message is in the history. Off the channel, sends run as above.

  /** Whether the device is offline now: queued bubbles then wait instead of sending. */
  let offline = (yield* connectivity.status) === "offline";
  /** Orders this device's new rows after every row it read. */
  let lastOrder = 0;

  const randomUuid = Effect.gen(function* () {
    const bytes: Array<number> = [];
    for (let i = 0; i < 16; i++) bytes.push(yield* Random.nextIntBetween(0, 255));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  });

  /** The current account's outbox, under the lock; none once the account or switch changed. */
  const withOutbox = <A>(f: (opened: ChatOutboxHandle) => Promise<A>) =>
    accountLock.withPermits(1)(
      Effect.gen(function* () {
        const started = yield* opEpoch;
        yield* syncAccountLocked;
        const opened = outbox;
        if (started !== epoch || applied?.active === undefined || opened === undefined) {
          return Option.none<A>();
        }
        const result = yield* Effect.result(Effect.uninterruptible(promise(() => f(opened))));
        if (result._tag === "Success") return Option.some(result.success);
        yield* Effect.logWarning("Chat outbox failed", { cause: result.failure });
        if (!opened.persistent) return Option.none<A>();
        // Closed by another tab or broken: memory from here, as the history does; what was
        // written here before stays on the device for the next start.
        const memory = outboxes.memory(opened.accountId);
        outbox = memory;
        return yield* Effect.uninterruptible(promise(() => f(memory))).pipe(Effect.option);
      }),
    );

  /** The bubble a row shows, in place of the one it had. */
  const showRow = Effect.fn("RelayChatConversations.showRow")(function* (row: ChatOutboxRow) {
    if ((yield* opEpoch) !== epoch) return;
    rowsHeld.set(row.clientMessageId, row);
    const pending = chatOutboxPending(row, offline || stalled.has(row.clientMessageId));
    let landed = false;
    yield* updateTimeline(row.conversationId, (timeline) => {
      const at = timeline.pending.findIndex((item) => item.clientMessageId === row.clientMessageId);
      // Its message is shown already (read before its row): no second bubble, and the row goes.
      if (timeline.messages.some((message) => message.clientMessageId === row.clientMessageId)) {
        landed = true;
        if (at < 0) return timeline;
        return {
          ...timeline,
          pending: timeline.pending.filter((item) => item.clientMessageId !== row.clientMessageId),
        };
      }
      if (at < 0) return { ...timeline, pending: [...timeline.pending, pending] };
      const next = [...timeline.pending];
      next[at] = pending;
      return { ...timeline, pending: next };
    });
    if (landed) yield* Queue.offer(outboxDrops, { epoch, ids: [row.clientMessageId] });
  });

  /** A row and its bubble go, and whatever of it the engine still holds. */
  const dropRows = Effect.fn("RelayChatConversations.dropRows")(function* (
    ids: ReadonlyArray<string>,
  ) {
    if ((yield* opEpoch) !== epoch) return;
    for (const clientMessageId of ids) {
      const row = rowsHeld.get(clientMessageId);
      rowsHeld.delete(clientMessageId);
      stalled.delete(clientMessageId);
      for (const [messageId, held] of inEngine) {
        if (held === clientMessageId && (yield* sync.withdraw(messageId))) {
          inEngine.delete(messageId);
        }
      }
      yield* withOutbox((opened) => opened.remove(clientMessageId));
      if (row !== undefined) {
        yield* updateTimeline(row.conversationId, (timeline) => ({
          ...timeline,
          pending: timeline.pending.filter((item) => item.clientMessageId !== clientMessageId),
        }));
      }
    }
  });

  /** Syncing: a conversation's messages are followed, so its sent bubbles can be read in. */
  const followMessages = (id: string) =>
    followed.has(refKey(refs.messages(id))) ? Effect.void : followRef(refs.messages(id));

  /** One timer for the earliest day to end; never a poll. */
  const armDeadline: Effect.Effect<void> = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const queued = [...rowsHeld.values()].filter((row) => row.state === "queued");
    if (queued.length === 0) return;
    const at = Math.min(...queued.map((row) => chatSendDeadline(row, now)));
    if (at >= deadlineArmedAt) return;
    deadlineArmedAt = at;
    const started = epoch;
    const previous = deadlineTimer;
    deadlineTimer = yield* Effect.sleep(Math.max(0, at - now)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          // Past its sleep it is no longer the timer: rearming from here must not stop it.
          deadlineTimer = undefined;
          deadlineArmedAt = Number.POSITIVE_INFINITY;
          return expireRows.pipe(
            Effect.catchCause((cause) => Effect.logWarning("Chat send deadline failed", { cause })),
          );
        }),
      ),
      Effect.provideService(ChatOperationEpoch, started),
      Effect.forkIn(serviceScope),
    );
    // Replaced before it is stopped: another arming meanwhile never loses track of a timer.
    if (previous !== undefined) yield* Fiber.interrupt(previous);
  });

  /**
   * A day without an answer: not sent, and sent again only by hand. One that left may be stored
   * all the same: it shows once read, and a resend finds it by its client message id.
   */
  const expireRows: Effect.Effect<void> = Effect.gen(function* () {
    if ((yield* opEpoch) !== epoch) return;
    const now = yield* Clock.currentTimeMillis;
    for (const row of rowsHeld.values()) {
      if (row.state !== "queued" || chatSendDeadline(row, now) > now) continue;
      yield* sync.withdraw(row.messageId);
      const failed = yield* withOutbox((opened) =>
        opened.update(row.clientMessageId, (held) =>
          held.state === "queued" && held.messageId === row.messageId
            ? { ...held, state: "failed", failure: "failed" }
            : held,
        ),
      );
      if (Option.isSome(failed) && failed.value !== undefined) yield* showRow(failed.value);
    }
    yield* armDeadline;
  });

  /** How the engine's answer for one attempt of a row ends it. */
  const settleSend = Effect.fn("RelayChatConversations.settleSend")(function* (
    row: ChatOutboxRow,
    messageId: string,
    outcome: OperationOutcome,
  ) {
    const clientMessageId = row.clientMessageId;
    const id = row.conversationId;
    const stale = { status: "stale", clientMessageId } satisfies ChatSendOutcome;
    const started = yield* opEpoch;
    if (started !== epoch) return stale;
    inEngine.delete(messageId);
    switch (outcome._tag) {
      case "Accepted": {
        const landed: ChatSendLanded | undefined = chatSendLanded(outcome.data);
        if (landed === undefined) {
          yield* Effect.logWarning("A chat send was accepted without a seq");
          return { status: "failed", clientMessageId, failure: "failed" } satisfies ChatSendOutcome;
        }
        stalled.delete(clientMessageId);
        // Read back in the same request: the history may hold it already, or a clear passed it.
        const settled = () => {
          const held = positions.get(id);
          return (
            (held !== undefined && held.after >= landed.seq) ||
            landed.seq < (readableAt.get(id) ?? 1)
          );
        };
        // Any attempt that landed sends it, a newer one too.
        const sent = yield* withOutbox((opened) =>
          opened.update(clientMessageId, (held) => ({
            ...withoutFailure(held),
            state: "sent",
            seq: landed.seq,
            maybeSent: false,
          })),
        );
        if (Option.isSome(sent) && sent.value !== undefined) {
          if (settled()) rowsHeld.set(clientMessageId, sent.value);
          else yield* showRow(sent.value);
        }
        if (landed.message !== undefined) {
          // The old endpoint answered the message itself, stored as it always was.
          yield* landMessage(
            id,
            clientMessageId,
            { message: landed.message, botMentions: landed.botMentions },
            started,
          );
        } else {
          const notices = (landed.botMentions ?? []).filter((it) => it.outcome !== "queued");
          if (notices.length > 0) {
            yield* updateTimeline(id, (timeline) =>
              timeline.botMentionNotices.some((n) => n.seq === landed.seq)
                ? timeline
                : {
                    ...timeline,
                    botMentionNotices: [
                      ...timeline.botMentionNotices,
                      ...notices.map((notice) => ({ ...notice, seq: landed.seq })),
                    ],
                  },
            );
          }
          if ((landed.botMentions ?? []).some((mention) => mention.outcome === "queued")) {
            dirty.groups.add(id);
          }
          ackDirty.add(id);
          yield* kick;
        }
        if (settled() && rowsHeld.has(clientMessageId)) {
          yield* dropRows([clientMessageId]);
        } else if (rowsHeld.has(clientMessageId)) {
          yield* followMessages(id);
        }
        return { status: "sent", clientMessageId, seq: landed.seq } satisfies ChatSendOutcome;
      }
      case "Refused": {
        const failure = chatSendFailure(outcome.code);
        // A newer attempt (sent again by hand) has its own answer coming.
        const failed = yield* withOutbox((opened) =>
          opened.update(clientMessageId, (held) =>
            held.messageId !== messageId || held.state !== "queued"
              ? held
              : { ...held, state: "failed", failure, maybeSent: false },
          ),
        );
        if (Option.isSome(failed) && failed.value !== undefined) {
          yield* showRow(failed.value);
          if (failed.value.state === "failed" && failure !== "failed") {
            // A refusal usually means the conversation turned read-only; show why.
            dirty.list = true;
            yield* kick;
          }
        }
        yield* armDeadline;
        return { status: "failed", clientMessageId, failure } satisfies ChatSendOutcome;
      }
      case "Unknown":
      case "Offline": {
        // The old endpoint failed without an answer (it may have run): sent again on the next
        // wake, the network back or a catch-up.
        stalled.add(clientMessageId);
        const held = yield* withOutbox((opened) =>
          opened.update(clientMessageId, (row) =>
            row.state === "queued" ? { ...row, maybeSent: true } : row,
          ),
        );
        if (Option.isSome(held) && held.value !== undefined) yield* showRow(held.value);
        return {
          status: "failed",
          clientMessageId,
          failure: offline ? "offline" : "failed",
        } satisfies ChatSendOutcome;
      }
      case "Withdrawn": {
        // Deleted here: it stays deleted.
        if (!rowsHeld.has(clientMessageId)) return stale;
        // Another tab may have sent, resent or deleted it: show the row as it is now.
        const now = yield* withOutbox((opened) => opened.get(clientMessageId));
        if (Option.isSome(now)) {
          if (now.value === undefined) yield* dropRows([clientMessageId]);
          else yield* showRow(now.value);
        }
        return stale;
      }
      case "Replaced":
      case "Dropped":
        return stale;
    }
  });

  /** A row written before this one, in its conversation, that waits outside the engine. */
  const heldBehind = (row: ChatOutboxRow) => {
    const out = new Set(inEngine.values());
    for (const other of rowsHeld.values()) {
      if (
        other.conversationId === row.conversationId &&
        other.state === "queued" &&
        other.clientMessageId !== row.clientMessageId &&
        (other.order < row.order ||
          (other.order === row.order && other.clientMessageId < row.clientMessageId)) &&
        !out.has(other.clientMessageId)
      ) {
        return true;
      }
    }
    return false;
  };

  /**
   * Hands a queued row to the engine once per attempt; answers how that attempt ends. One behind
   * an earlier message that waits (its old-endpoint send went unanswered) waits with it, so a
   * conversation's messages go in the order written.
   */
  const submitRow = Effect.fn("RelayChatConversations.submitRow")(function* (row: ChatOutboxRow) {
    const started = yield* opEpoch;
    if (started !== epoch || inEngine.has(row.messageId)) return Option.none();
    if (heldBehind(row)) {
      stalled.add(row.clientMessageId);
      yield* showRow(row);
      return Option.none();
    }
    yield* followMessages(row.conversationId);
    // Before the engine can send it: its hooks look the row up by the attempt's id.
    inEngine.set(row.messageId, row.clientMessageId);
    const waiting = yield* sync.submit({
      type: ChatSendOperation.type,
      key: row.conversationId,
      body: chatSendBody(row),
      resume: { id: row.messageId, createdAt: row.attemptAt },
    });
    const fiber = yield* waiting.pipe(
      Effect.flatMap((outcome) => settleSend(row, row.messageId, outcome)),
      Effect.provideService(ChatOperationEpoch, started),
      Effect.forkIn(serviceScope),
    );
    return Option.some(fiber);
  });

  /**
   * Reads the outbox (other tabs write it too) and sends what waits: at sign-in, when the
   * network is back and on every catch-up. A clock set back since a row was written never gives
   * it more than a day.
   */
  const resumeOutbox = Effect.fn("RelayChatConversations.resumeOutbox")(function* () {
    const rows = yield* withOutbox((opened) => opened.list());
    if (Option.isNone(rows)) return;
    const now = yield* Clock.currentTimeMillis;
    const listed = new Set(rows.value.map((row) => row.clientMessageId));
    for (const [clientMessageId, row] of rowsHeld) {
      // Deleted in another tab.
      if (!listed.has(clientMessageId) && row.state !== "sent") yield* dropRows([clientMessageId]);
    }
    // One not known as sent whose message the history holds (stored just before a kill, or
    // read by another tab) is neither shown nor sent again.
    const inHistory = new Set<string | null>();
    for (const id of new Set(
      rows.value.filter((row) => row.state !== "sent").map((row) => row.conversationId),
    )) {
      const newest = yield* withStore((opened) =>
        promise(() => opened.range(id, { limit: PAGE_SIZE })),
      );
      if (Option.isSome(newest)) {
        for (const message of newest.value.messages) inHistory.add(message.clientMessageId);
      }
    }
    for (const stored of rows.value) {
      lastOrder = Math.max(lastOrder, stored.order);
      let row = stored;
      if (row.attemptAt > now) {
        const moved = yield* withOutbox((opened) =>
          opened.update(row.clientMessageId, (held) => ({
            ...held,
            attemptAt: Math.min(held.attemptAt, now),
          })),
        );
        if (Option.isSome(moved) && moved.value !== undefined) row = moved.value;
      }
      if (inHistory.has(row.clientMessageId)) {
        rowsHeld.set(row.clientMessageId, row);
        yield* dropRows([row.clientMessageId]);
        continue;
      }
      if (row.state === "sent") {
        const held = positions.get(row.conversationId);
        if (
          row.seq !== undefined &&
          ((held !== undefined && held.after >= row.seq) ||
            row.seq < (readableAt.get(row.conversationId) ?? 1))
        ) {
          rowsHeld.set(row.clientMessageId, row);
          yield* dropRows([row.clientMessageId]);
          continue;
        }
        // Not read yet: only read, never sent again.
        yield* showRow(row);
        yield* followMessages(row.conversationId);
        continue;
      }
      yield* showRow(row);
      if (row.state === "queued") yield* submitRow(row);
    }
    yield* armDeadline;
  });

  /** Queues a new message: written here first, then handed to the engine. */
  const queueSend = Effect.fn("RelayChatConversations.queueSend")(function* (
    id: string,
    body: string,
    mentions: ReadonlyArray<ChatMention>,
    attachments: ReadonlyArray<ChatMessageAttachment>,
    replyToSeq: number | undefined,
  ) {
    const clientMessageId = yield* newClientMessageId;
    const now = yield* Clock.currentTimeMillis;
    lastOrder = Math.max(lastOrder + 1, now);
    const row: ChatOutboxRow = {
      clientMessageId,
      conversationId: id,
      body,
      mentions,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(replyToSeq === undefined ? {} : { replyToSeq }),
      createdAt: DateTime.formatIso(yield* DateTime.now),
      order: lastOrder,
      messageId: yield* randomUuid,
      attemptAt: now,
      state: "queued",
      maybeSent: false,
    };
    // A send goes to the newest messages, out of any window a search opened.
    yield* updateTimeline(id, (timeline) => ({ ...timeline, around: null }));
    yield* showRow(row);
    const written = yield* withOutbox((opened) => opened.put(row));
    if (Option.isNone(written)) {
      rowsHeld.delete(clientMessageId);
      yield* updateTimeline(id, (timeline) => ({
        ...timeline,
        pending: timeline.pending.filter((item) => item.clientMessageId !== clientMessageId),
      }));
      return { clientMessageId, written: false, fiber: Option.none() };
    }
    const fiber = yield* submitRow(row);
    yield* armDeadline;
    return { clientMessageId, written: true, fiber };
  });

  const sendForOutcome = (
    id: string,
    body: string,
    mentions: ReadonlyArray<ChatMention> = [],
    attachments: ReadonlyArray<ChatMessageAttachment> = [],
    replyToSeq?: number,
  ): Effect.Effect<ChatSendOutcome> =>
    !syncing
      ? sendNow(id, body, mentions, attachments, replyToSeq)
      : Effect.gen(function* () {
          const queued = yield* queueSend(id, body, mentions, attachments, replyToSeq);
          const { clientMessageId } = queued;
          if (!queued.written) {
            return { status: "stale", clientMessageId } satisfies ChatSendOutcome;
          }
          // A caller that waits (an agent's action) hears soon. Not sent by then, it is taken
          // back, so "not sent" is true; one out now is waited for until it answers.
          for (let round = 0; round < 4; round++) {
            if (Option.isSome(queued.fiber) && !offline) {
              const outcome = yield* Fiber.join(queued.fiber.value).pipe(
                Effect.timeoutOption(round === 0 ? SYNC_READ_WAIT : SEND_ANSWER_WAIT),
              );
              if (Option.isSome(outcome)) return outcome.value;
            }
            const row = rowsHeld.get(clientMessageId);
            const out = row !== undefined && inEngine.has(row.messageId);
            if (!out || (yield* sync.withdraw(row.messageId))) {
              yield* dropRows([clientMessageId]);
              return {
                status: "failed",
                clientMessageId,
                failure: offline ? "offline" : "failed",
              } satisfies ChatSendOutcome;
            }
            if (Option.isNone(queued.fiber)) break;
          }
          return { status: "failed", clientMessageId, failure: "failed" } satisfies ChatSendOutcome;
        });

  const send = (
    id: string,
    body: string,
    mentions?: ReadonlyArray<ChatMention>,
    attachments?: ReadonlyArray<ChatMessageAttachment>,
    replyToSeq?: number,
  ) =>
    syncing
      ? queueSend(id, body, mentions ?? [], attachments ?? [], replyToSeq).pipe(Effect.asVoid)
      : sendNow(id, body, mentions, attachments, replyToSeq).pipe(Effect.asVoid);

  /** Sent again by hand: the same message, a new id and a new day; judged afresh. */
  const retry = Effect.fn("RelayChatConversations.retry")(function* (
    id: string,
    clientMessageId: string,
  ) {
    const held = rowsHeld.get(clientMessageId);
    if (!syncing || held === undefined) return yield* retryNow(id, clientMessageId);
    if (held.state !== "failed") return;
    const messageId = yield* randomUuid;
    const now = yield* Clock.currentTimeMillis;
    const again = yield* withOutbox((opened) =>
      opened.update(clientMessageId, (row) =>
        row.state !== "failed"
          ? row
          : { ...withoutFailure(row), state: "queued", messageId, attemptAt: now },
      ),
    );
    if (Option.isNone(again) || again.value === undefined) return;
    stalled.delete(clientMessageId);
    yield* showRow(again.value);
    if (again.value.state === "queued") yield* submitRow(again.value);
    yield* armDeadline;
  });

  /** Deleted by the person: on this device, and never sent from here again. */
  const discard = Effect.fn("RelayChatConversations.discard")(function* (
    id: string,
    clientMessageId: string,
  ) {
    const held = rowsHeld.get(clientMessageId);
    if (!syncing || held === undefined) return yield* discardNow(id, clientMessageId);
    yield* dropRows([clientMessageId]);
    // The sender's own copies of what was never sent.
    const fileIds = (held.attachments ?? []).map((attachment) => attachment.id);
    if (held.state !== "sent" && fileIds.length > 0) {
      yield* withStore((opened) =>
        Effect.forEach(fileIds, (fileId) => promise(() => opened.deleteFile(fileId)), {
          discard: true,
        }),
      );
    }
  });

  /** The old endpoint, for a relay that does not take chat sends on the channel. */
  const legacySend = (body: ChatSendBody): Effect.Effect<OperationOutcome> => {
    const { conversationId, mentions, replyToSeq, attachmentIds, ...payload } = body;
    return request(
      FwaiChatRelay.sendMessage(conversationId, {
        ...payload,
        ...(mentions === undefined ? {} : { mentions }),
        ...(replyToSeq === undefined ? {} : { replyToSeq }),
        ...(attachmentIds === undefined ? {} : { attachmentIds }),
      }),
    ).pipe(
      Effect.map((response): OperationOutcome => ({ _tag: "Accepted", data: response })),
      Effect.catch((error) => {
        const failure = error._tag === "ChatStaleError" ? "failed" : chatFailure(error);
        return Effect.succeed<OperationOutcome>(
          failure === "offline" || failure === "failed" || failure === "rate_limited"
            ? { _tag: "Unknown" }
            : { _tag: "Refused", code: failure },
        );
      }),
    );
  };

  const rowOfAttempt = (messageId: string) => {
    const clientMessageId = inEngine.get(messageId);
    return clientMessageId === undefined ? undefined : rowsHeld.get(clientMessageId);
  };
  sync.registerOperations([
    operationHandler({
      definition: ChatSendOperation,
      ttlSeconds: CHAT_SEND_TTL_SECONDS,
      queueOffline: true,
      // Both paths find an earlier send by its client message id.
      legacyAfterUnknown: true,
      affects: (body) => [refs.messages(body.conversationId)],
      // Another tab may have sent it, sent it again by hand or deleted it.
      stillWanted: ({ id, body }) =>
        withOutbox((opened) => opened.get(body.clientMessageId)).pipe(
          Effect.map(
            (row) =>
              Option.isSome(row) &&
              row.value !== undefined &&
              row.value.state === "queued" &&
              row.value.messageId === id,
          ),
        ),
      attempted: (messageId) =>
        Effect.suspend(() => {
          const row = rowOfAttempt(messageId);
          if (row === undefined || row.maybeSent) return Effect.void;
          return withOutbox((opened) =>
            opened.update(row.clientMessageId, (held) =>
              held.messageId === messageId && held.state === "queued"
                ? { ...held, maybeSent: true }
                : held,
            ),
          ).pipe(
            // Stored before the request leaves: after a kill it still asks before a delete.
            Effect.flatMap((updated) =>
              Option.isSome(updated) && updated.value !== undefined
                ? showRow(updated.value)
                : Effect.void,
            ),
          );
        }),
      unanswered: (messageId) =>
        Effect.suspend(() => {
          const row = rowOfAttempt(messageId);
          if (row === undefined || stalled.has(row.clientMessageId)) return Effect.void;
          stalled.add(row.clientMessageId);
          return showRow(row);
        }),
      legacy: ({ body }) => legacySend(body),
    }),
  ]);

  // Rows whose message the history now holds, or that left their bubble, go.
  yield* Queue.take(outboxDrops).pipe(
    Effect.flatMap(({ epoch: at, ids }) =>
      dropRows(ids).pipe(Effect.provideService(ChatOperationEpoch, at)),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Chat outbox drop failed", { cause })),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Queue.take(outboxResumes).pipe(
    Effect.flatMap((at) =>
      at === epoch
        ? resumeOutbox().pipe(Effect.provideService(ChatOperationEpoch, at))
        : Effect.void,
    ),
    Effect.catchCause((cause) => Effect.logWarning("Chat outbox resume failed", { cause })),
    Effect.forever,
    Effect.forkScoped,
  );
  if (syncing) {
    // Offline, queued bubbles wait; back online, what waits goes (the engine sends on the wake).
    yield* connectivity.changes.pipe(
      Stream.runForEach((status) =>
        Effect.gen(function* () {
          const now = status === "offline";
          if (now === offline) return;
          offline = now;
          const at = epoch;
          yield* Effect.forEach(
            [...rowsHeld.values()].filter((row) => row.state === "queued"),
            (row) => showRow(row).pipe(Effect.provideService(ChatOperationEpoch, at)),
            { discard: true },
          );
          if (!now) yield* Queue.offer(outboxResumes, at);
        }),
      ),
      Effect.forkScoped,
    );
  }

  /** Shows the changed message at once; the list re-read brings its preview and revision. */
  const applyChangedMessage = Effect.fn("RelayChatConversations.applyChangedMessage")(function* (
    id: string,
    message: ChatMessage,
    started: number,
  ) {
    const revision = message.revision ?? 0;
    yield* commit(started, (opened) =>
      Effect.gen(function* () {
        const stored = yield* promise(() =>
          opened.applyChanges(id, [message], { after: revision - 1, reached: revision }),
        );
        yield* showStored(id, stored.meta, stored.rows, { patchOnly: true });
        if (!stored.advanced) dirty.conversations.add(id);
      }),
    ).pipe(Effect.ignore);
    dirty.list = true;
    // A recall or an edit dropping an AI may have cancelled AI work shown below the messages.
    dirty.groups.add(id);
    yield* kick;
  });
  /**
   * Syncing: the person's own operations go on the message channel (U4b), each reading back what
   * it changed in the same request. The engine hands one to its old endpoint below when the relay
   * does not serve it, and only if it was never sent without an answer.
   */
  const conversationOf = (body: { readonly conversationId: string }) => [
    refs.messages(body.conversationId),
  ];
  // Hiding, clearing and muting change only the summary, which the list carries.
  const listOf = () => [refs.conversations];
  sync.registerOperations([
    operationHandler({
      definition: ChatEditOperation,
      affects: conversationOf,
      legacy: ({ body: { conversationId, seq, body, mentions } }) =>
        legacyChatOutcome(
          request(
            FwaiChatRelay.editMessage(conversationId, seq, {
              body,
              ...(mentions === undefined ? {} : { mentions }),
            }),
          ),
        ),
    }),
    operationHandler({
      definition: ChatRecallOperation,
      affects: conversationOf,
      legacy: ({ body }) =>
        legacyChatOutcome(request(FwaiChatRelay.deleteMessage(body.conversationId, body.seq))),
    }),
    operationHandler({
      definition: ChatHideOperation,
      affects: listOf,
      legacy: ({ body }) =>
        legacyChatOutcome(request(FwaiChatRelay.setHidden(body.conversationId, body.hidden))),
    }),
    operationHandler({
      definition: ChatClearOperation,
      affects: listOf,
      legacy: ({ body }) =>
        legacyChatOutcome(request(FwaiChatRelay.clearConversation(body.conversationId))),
    }),
    operationHandler({
      definition: ChatMuteOperation,
      affects: listOf,
      legacy: ({ body }) =>
        legacyChatOutcome(request(FwaiChatRelay.setMuted(body.conversationId, body.muted))),
    }),
    operationHandler({
      definition: ChatReadOperation,
      // Only the newest unsent read of a conversation goes out.
      replaceUnsent: true,
      legacy: ({ body }) =>
        legacyChatOutcome(request(FwaiChatRelay.markRead(body.conversationId, body.seq))),
    }),
    operationHandler({
      definition: ChatDeliveredOperation,
      legacy: ({ body }) => legacyChatOutcome(request(FwaiChatRelay.markDelivered(body.cursors))),
    }),
  ]);
  const operate = (type: string, key: string, body: unknown) =>
    awaitChatOperation<ChatError, ChatStaleError>(
      sync.send({ type, key, body }),
      () => new ChatStaleError(),
    );
  /**
   * The summary after an operation on the channel: what its read-back placed, or, when that does
   * not show the change yet (not followed, or read past the request's limit), the relay's.
   */
  const summaryAfter = Effect.fn("RelayChatConversations.summaryAfter")(function* (
    id: string,
    shows: (summary: ChatConversationSummary) => boolean,
  ) {
    const placed = yield* summaryOf(id);
    if (placed !== undefined && shows(placed)) return placed;
    const read = yield* Effect.result(request(FwaiChatRelay.getConversation(id)));
    // It was done: a failed read leaves what is held for the next sync to settle.
    if (read._tag === "Failure") {
      if (placed !== undefined) return placed;
      return yield* read.failure;
    }
    const { conversation } = read.success;
    yield* placeSummary(id, (existing) => mergeChatSummary(existing, conversation));
    return conversation;
  });

  const editMessage = Effect.fn("RelayChatConversations.editMessage")(function* (
    id: string,
    seq: number,
    body: string,
    mentions: ReadonlyArray<ChatMention> = [],
  ) {
    const started = yield* opEpoch;
    const edit = { body, ...(mentions.length > 0 ? { mentions } : {}) };
    if (syncing) {
      const answer = yield* operate(ChatEditOperation.type, chatOperationKeys.message(id, seq), {
        conversationId: id,
        seq,
        ...edit,
      });
      return yield* afterMessageOperation(id, answer, started);
    }
    const { message } = yield* request(FwaiChatRelay.editMessage(id, seq, edit));
    yield* applyChangedMessage(id, message, started);
  });
  /** An old endpoint's answer is applied as before; the channel's was read back already. */
  const afterMessageOperation = Effect.fn("RelayChatConversations.afterMessageOperation")(
    function* (id: string, answer: ChatOperationAnswer, started: number) {
      if (answer._tag === "Legacy") {
        const { message } = answer.value as RelayChatMessageResponse;
        return yield* applyChangedMessage(id, message, started);
      }
      // A recall or an edit dropping an AI may have cancelled AI work shown below the messages.
      dirty.groups.add(id);
      yield* kick;
    },
  );
  const uploadAttachment = Effect.fn("RelayChatConversations.uploadAttachment")(function* (
    id: string,
    name: string,
    body: Uint8Array | Blob,
  ) {
    const started = yield* opEpoch;
    const { attachment } = yield* request(FwaiChatRelay.uploadAttachment(id, name, body));
    // A video plays from the relay and is kept only when saved, the sender's too.
    if (chatAttachmentIsVideo(attachment) || !(body instanceof Uint8Array)) return attachment;
    // The sender keeps its own bytes: nothing to download once the message is sent.
    yield* commit(started, (opened) =>
      promise(() =>
        opened.putFile({
          fileId: attachment.id,
          conversationId: id,
          seq: null,
          kind: attachment.kind,
          name: attachment.name,
          mimeType: attachment.mimeType,
          size: attachment.sizeBytes,
          status: "saved",
          attempts: 0,
          data: body,
        }),
      ),
    ).pipe(Effect.ignore);
    return attachment;
  });

  const attachmentLinks = Effect.fn("RelayChatConversations.attachmentLinks")(function* (
    id: string,
    ids: ReadonlyArray<string>,
    options?: { readonly minRemainingMs?: number },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const lastsFor = (link: ChatAttachmentLink | undefined, margin: number) =>
      link !== undefined && Date.parse(link.expiresAt) - margin > now;
    // Three checks: what is reused asks the caller's margin, what stays cached the usual one (so
    // a video opening never evicts another message's image links), and what the relay just
    // handed back is returned while it lives at all (an older relay's 10-minute video link too).
    const reuseMargin = options?.minRemainingMs ?? LINK_REUSE_MARGIN_MS;
    const found = new Map<string, ChatAttachmentLink>();
    for (const attachmentId of new Set(ids)) {
      const cached = links.get(attachmentId);
      if (lastsFor(cached, reuseMargin)) found.set(attachmentId, cached!);
    }
    const missing = [...new Set(ids)].filter((attachmentId) => !found.has(attachmentId));
    if (missing.length > 0) {
      const started = yield* opEpoch;
      const answer = yield* request(FwaiChatRelay.linkAttachments(id, missing));
      // Links are the account's: another account's state never gets them.
      if (started !== epoch) return yield* new ChatStaleError();
      // What the relay no longer links is gone; an older cached link must not outlive that.
      for (const attachmentId of missing) links.delete(attachmentId);
      for (const link of answer.links) {
        links.set(link.id, link);
        if (missing.includes(link.id) && lastsFor(link, 0)) found.set(link.id, link);
      }
      for (const [key, link] of links) if (!lastsFor(link, LINK_REUSE_MARGIN_MS)) links.delete(key);
    }
    return found as ReadonlyMap<string, ChatAttachmentLink>;
  });

  const deleteMessage = Effect.fn("RelayChatConversations.deleteMessage")(function* (
    id: string,
    seq: number,
  ) {
    const started = yield* opEpoch;
    if (syncing) {
      const answer = yield* operate(ChatRecallOperation.type, chatOperationKeys.message(id, seq), {
        conversationId: id,
        seq,
      });
      return yield* afterMessageOperation(id, answer, started);
    }
    const { message } = yield* request(FwaiChatRelay.deleteMessage(id, seq));
    yield* applyChangedMessage(id, message, started);
  });

  const markRead = Effect.fn("RelayChatConversations.markRead")(function* (
    id: string,
    seq: number,
  ) {
    const summary = yield* summaryOf(id);
    if (summary === undefined || summary.lastReadSeq >= seq) return;
    yield* placeSummary(id, (item = summary) =>
      item.lastReadSeq >= seq
        ? item
        : { ...item, lastReadSeq: seq, unreadCount: seq >= item.seq ? 0 : item.unreadCount },
    );
    if (!syncing) return yield* request(FwaiChatRelay.markRead(id, seq));
    const outcome = yield* withinTtl(
      sync.send({
        type: ChatReadOperation.type,
        key: chatOperationKeys.read(id),
        body: { conversationId: id, seq },
      }),
    );
    // A newer read of the same conversation took its place before it went out.
    if (outcome._tag === "Replaced") return;
    yield* awaitChatOperation<ChatError, ChatStaleError>(
      Effect.succeed(outcome),
      () => new ChatStaleError(),
    );
  });

  const rememberUnknown = (userIds: ReadonlyArray<string>) =>
    userIds.length === 0
      ? Effect.void
      : write(contacts, (state) =>
          userIds.every((id) => state.unknownAccounts.has(id))
            ? state
            : { ...state, unknownAccounts: new Set([...state.unknownAccounts, ...userIds]) },
        );

  const openDm = Effect.fn("RelayChatConversations.openDm")(function* (userId: string) {
    const { conversation } = yield* request(FwaiChatRelay.openDm(userId)).pipe(
      Effect.tapError((error) =>
        chatFailure(error) === "unknown_account" ? rememberUnknown([userId]) : Effect.void,
      ),
    );
    yield* upsertSummary(conversation);
    return conversation;
  });

  /** A group answer: shows it at once and re-reads what depends on it. */
  const applyGroupChange = Effect.fn("RelayChatConversations.applyGroupChange")(function* (
    summary: ChatConversationSummary,
  ) {
    yield* upsertSummary(summary);
    dirty.list = true;
    dirty.conversations.add(summary.id);
    dirty.groups.add(summary.id);
    yield* kick;
    return summary;
  });
  const groupAction = <Args extends ReadonlyArray<string>>(
    name: string,
    make: (
      ...args: Args
    ) => FwaiChatRelay.FwaiChatRequest<
      { readonly conversation: ChatConversationSummary },
      FwaiChatRelay.FwaiChatCallError
    >,
  ) =>
    Effect.fn(`RelayChatConversations.${name}`)(function* (...args: Args) {
      const { conversation } = yield* request(make(...args));
      return yield* applyGroupChange(conversation);
    });
  const setMuted = Effect.fn("RelayChatConversations.setMuted")(function* (
    id: string,
    muted: boolean,
  ) {
    if (syncing) {
      const answer = yield* operate(ChatMuteOperation.type, chatOperationKeys.muted(id), {
        conversationId: id,
        muted,
      });
      if (answer._tag === "Channel") {
        return yield* summaryAfter(id, (summary) => summary.muted === muted);
      }
      return yield* applyGroupChange((answer.value as RelayChatConversationResponse).conversation);
    }
    const { conversation } = yield* request(FwaiChatRelay.setMuted(id, muted));
    return yield* applyGroupChange(conversation);
  });
  const previewInvitation = Effect.fn("RelayChatConversations.previewInvitation")(function* (
    invitationId: string,
  ) {
    return yield* request(FwaiChatRelay.previewInvitation(invitationId));
  });

  const createGroupLink = Effect.fn("RelayChatConversations.createGroupLink")(function* (
    id: string,
    options: { readonly expiresInSeconds: number; readonly maxUses: number },
  ) {
    const created = yield* request(FwaiChatRelay.createGroupLink(id, options));
    dirty.groups.add(id);
    yield* kick;
    return created;
  });
  const revokeGroupLink = Effect.fn("RelayChatConversations.revokeGroupLink")(function* (
    id: string,
    inviteId: string,
  ) {
    const { links } = yield* request(FwaiChatRelay.revokeGroupLink(id, inviteId));
    yield* updateGroup(id, (state) => ({ ...state, links }));
  });
  const inviteContacts = Effect.fn("RelayChatConversations.inviteContacts")(function* (
    id: string,
    userIds: ReadonlyArray<string>,
  ) {
    const response = yield* request(FwaiChatRelay.inviteContacts(id, userIds));
    yield* rememberUnknown(
      response.results.flatMap((item) => (item.outcome === "unknown_account" ? [item.userId] : [])),
    );
    yield* updateGroup(id, (state) => ({ ...state, invitations: response.invitations }));
    return response.results;
  });
  const revokeInvitation = Effect.fn("RelayChatConversations.revokeInvitation")(function* (
    id: string,
    invitationId: string,
  ) {
    const response = yield* request(FwaiChatRelay.revokeInvitation(invitationId));
    yield* updateGroup(id, (state) => ({ ...state, invitations: response.invitations }));
  });
  const dropInvitation = (invitationId: string) =>
    write(invitations, (state) => ({
      ...state,
      invitations: state.invitations.filter((item) => item.id !== invitationId),
    }));
  const acceptInvitation = Effect.fn("RelayChatConversations.acceptInvitation")(function* (
    invitationId: string,
  ) {
    const result = yield* Effect.result(request(FwaiChatRelay.acceptInvitation(invitationId)));
    if (result._tag === "Failure") {
      // Gone or no longer possible: the card goes away with the next read.
      if (chatFailure(result.failure) === "invite_unavailable") {
        yield* dropInvitation(invitationId);
        dirty.invitations = true;
        yield* kick;
      }
      return yield* result.failure;
    }
    yield* dropInvitation(invitationId);
    dirty.invitations = true;
    return yield* applyGroupChange(result.success.conversation);
  });
  const addContact = Effect.fn("RelayChatConversations.addContact")(function* (query: string) {
    const response = yield* request(FwaiChatRelay.addContact(query));
    yield* setContactRequests(response.requests);
    if (response.outcome === "contact_added") {
      dirty.contacts = true;
      // Direct conversations with them may turn writable.
      yield* afterContactChange;
    }
    return response;
  });
  /** A request that is gone (answered on another device, withdrawn) drops its card. */
  const contactRequestAction = <A>(
    requestId: string,
    effect: Effect.Effect<A, ChatError>,
  ): Effect.Effect<A, ChatError> =>
    effect.pipe(
      Effect.tapError((error) =>
        chatFailure(error) === "invite_unavailable"
          ? write(contactRequests, (state) => ({
              ...state,
              incoming: state.incoming.filter((item) => item.id !== requestId),
              outgoing: state.outgoing.filter((item) => item.id !== requestId),
            })).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  dirty.invitations = true;
                }),
              ),
              Effect.andThen(kick),
            )
          : Effect.void,
      ),
    );
  const acceptContactRequest = Effect.fn("RelayChatConversations.acceptContactRequest")(function* (
    requestId: string,
  ) {
    const response = yield* contactRequestAction(
      requestId,
      request(FwaiChatRelay.acceptContactRequest(requestId)),
    );
    yield* setContactRequests(response.requests);
    dirty.contacts = true;
    yield* afterContactChange;
    return response.contact;
  });
  const answerContactRequest = (
    name: string,
    make: (
      requestId: string,
    ) => FwaiChatRelay.FwaiChatRequest<
      RelayChatContactRequestsResponse,
      FwaiChatRelay.FwaiChatCallError
    >,
  ) =>
    Effect.fn(`RelayChatConversations.${name}`)(function* (requestId: string) {
      const response = yield* contactRequestAction(requestId, request(make(requestId)));
      yield* setContactRequests(response);
    });
  const ignoreContactRequest = answerContactRequest(
    "ignoreContactRequest",
    FwaiChatRelay.ignoreContactRequest,
  );
  const blockContactRequest = Effect.fn("RelayChatConversations.blockContactRequest")(function* (
    requestId: string,
  ) {
    yield* answerContactRequest(
      "blockContactRequestCall",
      FwaiChatRelay.blockContactRequest,
    )(requestId);
    dirty.contacts = true;
    yield* afterContactChange;
  });
  const withdrawContactRequest = answerContactRequest(
    "withdrawContactRequest",
    FwaiChatRelay.withdrawContactRequest,
  );
  const declineInvitation = Effect.fn("RelayChatConversations.declineInvitation")(function* (
    invitationId: string,
  ) {
    const response = yield* request(FwaiChatRelay.declineInvitation(invitationId));
    yield* write(invitations, (state) => ({
      ...state,
      invitations: response.invitations,
    }));
  });

  /** A bot answer: the group's AIs as they are now, and the timeline catches up on what it wrote. */
  const applyBots = Effect.fn("RelayChatConversations.applyBots")(function* (
    id: string,
    response: RelayChatBotsResponse,
  ) {
    yield* updateGroup(id, (state) => ({
      ...state,
      bots: response.bots,
      deliveries: response.deliveries,
      failedDeliveries: response.failedDeliveries ?? [],
      schedules: response.schedules,
      botCap: response.botCap ?? null,
      permissionRequests: response.permissionRequests ?? [],
    }));
    dirty.conversations.add(id);
    dirty.list = true;
    yield* bumpBots;
    yield* kick;
  });
  const readBots = Effect.fn("RelayChatConversations.readBots")(function* (id: string) {
    const response = yield* request(FwaiChatRelay.listBots(id));
    // A read changes nothing, so the timeline and list are not re-read for it.
    yield* updateGroup(id, (state) => ({
      ...state,
      bots: response.bots,
      deliveries: response.deliveries,
      failedDeliveries: response.failedDeliveries ?? [],
      schedules: response.schedules,
      botCap: response.botCap ?? null,
      permissionRequests: response.permissionRequests ?? [],
    }));
    return response;
  });
  const botAction = <Args extends ReadonlyArray<unknown>>(
    name: string,
    make: (
      id: string,
      ...args: Args
    ) => FwaiChatRelay.FwaiChatRequest<RelayChatBotsResponse, FwaiChatRelay.FwaiChatCallError>,
  ) =>
    Effect.fn(`RelayChatConversations.${name}`)(function* (id: string, ...args: Args) {
      const touch = sync.push(refs.group(id), Effect.void);
      yield* touch;
      const response = yield* request(make(id, ...args)).pipe(Effect.ensuring(touch));
      yield* applyBots(id, response);
      return response;
    });

  const afterContactChange = Effect.sync(() => {
    dirty.list = true;
  }).pipe(Effect.andThen(kick));

  const removeContact = Effect.fn("RelayChatConversations.removeContact")(function* (
    userId: string,
  ) {
    const response = yield* request(FwaiChatRelay.removeContact(userId));
    yield* write(contacts, (state) => ({ ...state, contacts: response.contacts }));
    yield* afterContactChange;
  });
  const setBlocks = (blocks: ReadonlyArray<ChatBlock>) =>
    write(contacts, (state) => ({ ...state, blocks }));
  const block = Effect.fn("RelayChatConversations.block")(function* (userId: string) {
    yield* setBlocks((yield* request(FwaiChatRelay.blockUser(userId))).blocks);
    yield* afterContactChange;
  });
  const unblock = Effect.fn("RelayChatConversations.unblock")(function* (userId: string) {
    yield* setBlocks((yield* request(FwaiChatRelay.unblockUser(userId))).blocks);
    yield* afterContactChange;
  });

  const acceptInvite = Effect.fn("RelayChatConversations.acceptInvite")(function* (token: string) {
    const { contact } = yield* request(FwaiChatRelay.acceptInvite(token));
    dirty.contacts = true;
    yield* afterContactChange;
    return contact;
  });

  const previewInvite = Effect.fn("RelayChatConversations.previewInvite")(function* (
    token: string,
  ) {
    return yield* request(FwaiChatRelay.previewInvite(token));
  });

  const loadHidden = Effect.gen(function* () {
    if ((yield* checkAccount) === undefined) return;
    // The list read (hidden=all) and the stored summaries fill it already.
    if ((yield* SubscriptionRef.get(hiddenConversations)).loaded) return;
    yield* write(hiddenConversations, (state) => ({ ...state, loading: true }));
    const startedAt = touches;
    const started = yield* opEpoch;
    const result = yield* Effect.result(request(FwaiChatRelay.listHiddenConversations));
    if (result._tag === "Failure") {
      if (result.failure._tag === "ChatStaleError") return;
      const error = mapError(result.failure);
      yield* write(hiddenConversations, (state) => ({
        ...state,
        loading: false,
        error: Option.some(error),
      }));
      return;
    }
    // Like a list read: what this device holds with a newer revision wins, so one that came back
    // while the read was slow stays on the main list only.
    const visible = new Map(
      (yield* SubscriptionRef.get(conversations)).conversations.map((item) => [item.id, item]),
    );
    const listed = new Set(result.success.conversations.map((summary) => summary.id));
    const tucked: Array<ChatConversationSummary> = [];
    for (const summary of result.success.conversations) {
      const merged = mergeChatSummary(
        visible.get(summary.id) ?? hiddenKnown.get(summary.id),
        summary,
      );
      if (merged.hidden !== true) continue;
      if (started !== epoch) return;
      hiddenKnown.set(summary.id, merged);
      tucked.push(merged);
    }
    // Hidden by an event after the read started, so the answer could not list it yet.
    for (const [id, summary] of hiddenKnown) {
      if (!listed.has(id) && (touched.get(id) ?? 0) > startedAt) tucked.push(summary);
    }
    yield* write(hiddenConversations, () => ({
      conversations: sortConversations(tucked),
      loaded: true,
      loading: false,
      error: Option.none(),
    }));
  }).pipe(Effect.withSpan("RelayChatConversations.loadHidden"));

  const setHidden = Effect.fn("RelayChatConversations.setHidden")(function* (
    id: string,
    hidden: boolean,
  ) {
    if (syncing) {
      const answer = yield* operate(ChatHideOperation.type, chatOperationKeys.hidden(id), {
        conversationId: id,
        hidden,
      });
      if (answer._tag === "Channel") {
        return yield* summaryAfter(id, (summary) => (summary.hidden === true) === hidden);
      }
      const { conversation } = answer.value as RelayChatConversationResponse;
      yield* placeSummary(id, (existing) => mergeChatSummary(existing, conversation));
      return conversation;
    }
    const { conversation } = yield* request(FwaiChatRelay.setHidden(id, hidden));
    yield* placeSummary(id, (existing) => mergeChatSummary(existing, conversation));
    return conversation;
  });

  const clearConversation = Effect.fn("RelayChatConversations.clearConversation")(function* (
    id: string,
  ) {
    if (syncing) {
      const before = yield* summaryOf(id);
      const answer = yield* operate(ChatClearOperation.type, chatOperationKeys.hidden(id), {
        conversationId: id,
      });
      const conversation =
        answer._tag === "Channel"
          ? yield* summaryAfter(
              id,
              (summary) =>
                summary.hidden === true &&
                (summary.readableFrom ?? 0) > (before?.readableFrom ?? 0),
            )
          : (answer.value as RelayChatConversationResponse).conversation;
      yield* placeSummary(id, (existing) => mergeChatSummary(existing, conversation));
      yield* dropClearedMessages(id, conversation.readableFrom ?? 0);
      return conversation;
    }
    const { conversation } = yield* request(FwaiChatRelay.clearConversation(id));
    yield* placeSummary(id, (existing) => mergeChatSummary(existing, conversation));
    yield* dropClearedMessages(id, conversation.readableFrom ?? 0);
    return conversation;
  });

  /** Opening a hidden conversation (from search) brings it back; a failure leaves it hidden. */
  const reveal = Effect.fn("RelayChatConversations.reveal")(function* (id: string) {
    const listed = (yield* SubscriptionRef.get(conversations)).conversations.some(
      (item) => item.id === id,
    );
    if (listed) return;
    yield* setHidden(id, false).pipe(Effect.ignore);
  });

  /** Deleted on this side (here or on another device): what came before is gone. */
  const dropClearedMessages = (id: string, readableFrom: number) =>
    updateTimeline(id, (timeline) => {
      const messages = timeline.messages.filter((m) => m.seq >= readableFrom);
      const gapAt = timeline.gapAt.filter((g) => g > readableFrom);
      // A banner or a window below what was deleted means nothing now; above it, they stay.
      const expiredBefore =
        timeline.expiredBefore !== null && timeline.expiredBefore > readableFrom
          ? timeline.expiredBefore
          : null;
      const around =
        timeline.around !== null && timeline.around.messages.some((m) => m.seq < readableFrom)
          ? null
          : timeline.around;
      const hasOlder = timeline.hasOlder && messages.length > 0 && messages[0]!.seq > readableFrom;
      if (
        messages.length === timeline.messages.length &&
        gapAt.length === timeline.gapAt.length &&
        expiredBefore === timeline.expiredBefore &&
        around === timeline.around &&
        hasOlder === timeline.hasOlder
      ) {
        return timeline;
      }
      return { ...timeline, messages, gapAt, expiredBefore, around, hasOlder };
    });

  /** A conversation this device does not list yet: its summary is read on its own. */
  const fetchSummary = Effect.fn("RelayChatConversations.fetchSummary")(function* (id: string) {
    const result = yield* Effect.result(request(FwaiChatRelay.getConversation(id)));
    if (result._tag === "Success") {
      yield* placeSummary(id, (existing) =>
        mergeChatSummary(existing, result.success.conversation),
      );
    } else {
      dirty.list = true;
      yield* kick;
    }
  });

  const summaryOf = Effect.fn("RelayChatConversations.summaryOf")(function* (id: string) {
    return (
      (yield* SubscriptionRef.get(conversations)).conversations.find((item) => item.id === id) ??
      (yield* SubscriptionRef.get(hiddenConversations)).conversations.find(
        (item) => item.id === id,
      ) ??
      hiddenKnown.get(id)
    );
  });

  /**
   * The person's own lists, pushed (`chat-contacts`) or read (`chat.contacts`,
   * `chat.invitations`): each part only past the version applied for it.
   */
  const applyContactParts = Effect.fn("RelayChatConversations.applyContactParts")(function* (
    parts: {
      readonly eventSeq: number;
      readonly contacts?: ReadonlyArray<ChatContact> | undefined;
      readonly blocks?: ReadonlyArray<ChatBlock> | undefined;
      readonly contactRequests?: RelayChatContactRequestsResponse | undefined;
      readonly invitations?: ReadonlyArray<ChatInvitation> | undefined;
    },
    read: boolean,
  ) {
    const take = (part: keyof typeof contactVersions, present: boolean) => {
      if (!present || parts.eventSeq <= contactVersions[part]) return false;
      contactVersions[part] = parts.eventSeq;
      return true;
    };
    const contactList = take("contacts", parts.contacts !== undefined) ? parts.contacts : undefined;
    const blockList = take("blocks", parts.blocks !== undefined) ? parts.blocks : undefined;
    if (contactList !== undefined || blockList !== undefined || read) {
      yield* write(contacts, (state) => ({
        ...state,
        ...(contactList === undefined ? {} : { contacts: contactList }),
        ...(blockList === undefined ? {} : { blocks: blockList }),
        ...(read && parts.contacts !== undefined ? { loaded: true, error: Option.none() } : {}),
      }));
    }
    if (take("contactRequests", parts.contactRequests !== undefined)) {
      yield* setContactRequests(parts.contactRequests!);
    }
    if (take("invitations", parts.invitations !== undefined)) {
      const invitationList = parts.invitations!;
      yield* write(invitations, (state) => ({
        ...state,
        invitations: invitationList,
        loaded: true,
        ...(read ? { error: Option.none() } : {}),
      }));
    }
  });

  /**
   * Parts of a group's details, pushed (`chat-group-part`) or read (`chat.group`). Off the
   * message channel a push applies over what is open, as before; on it each part applies only
   * past the meta revision applied for it, and a read also fills a group not shown yet.
   */
  const applyGroupParts = Effect.fn("RelayChatConversations.applyGroupParts")(function* (
    id: string,
    parts: {
      readonly metaRevision: number;
      readonly bots?: RelayChatBotsResponse | undefined;
      readonly links?: ReadonlyArray<ChatGroupLink> | undefined;
      readonly invitations?: ReadonlyArray<ChatInvitation> | undefined;
    },
    read: boolean,
  ) {
    // fwai: one from before an account switch writes nothing, its versions included.
    if ((yield* opEpoch) !== epoch) return;
    const versions = groupVersions.get(id) ?? { links: 0, invitations: 0, bots: 0 };
    const take = (part: keyof typeof versions, present: boolean) => {
      if (!present) return false;
      if (syncing && !read && parts.metaRevision <= versions[part]) return false;
      versions[part] = Math.max(versions[part], parts.metaRevision);
      return true;
    };
    const bots = take("bots", parts.bots !== undefined) ? parts.bots : undefined;
    const links = take("links", parts.links !== undefined) ? parts.links : undefined;
    const invitationList = take("invitations", parts.invitations !== undefined)
      ? parts.invitations
      : undefined;
    if (syncing) groupVersions.set(id, versions);
    // Whether or not this group's details are open here.
    if (bots !== undefined) {
      yield* bumpBots;
      const names = botNamesOf(bots.bots);
      const started = yield* opEpoch;
      yield* commit(started, (opened) =>
        promise(() => opened.write(id, { type: "botNames", names })),
      ).pipe(Effect.ignore);
    }
    yield* write(groups, (map) => {
      const held = map.get(id);
      if (held === undefined && !read) return map;
      if (!syncing && held !== undefined && parts.metaRevision < held.metaRevision) return map;
      const base = held ?? EMPTY_CHAT_GROUP_STATE;
      const next = new Map(map);
      next.set(id, {
        ...base,
        metaRevision: Math.max(base.metaRevision, parts.metaRevision),
        ...(bots === undefined
          ? {}
          : {
              bots: bots.bots,
              deliveries: bots.deliveries,
              failedDeliveries: bots.failedDeliveries ?? [],
              schedules: bots.schedules,
              botCap: bots.botCap ?? null,
              permissionRequests: bots.permissionRequests ?? [],
            }),
        ...(links === undefined ? {} : { links }),
        ...(invitationList === undefined ? {} : { invitations: invitationList }),
        ...(read ? { loaded: true, error: Option.none() } : {}),
      });
      return next;
    });
  });

  /**
   * Applies a pushed event to what is held, reading only to fill a gap: a message past what
   * was pulled, an edit past the next revision, or a conversation not listed yet.
   */
  const applyEvent = Effect.fn("RelayChatConversations.applyEvent")(function* (
    event: RelayChatEvent,
  ) {
    switch (event.type) {
      case "chat-message": {
        if (
          event.messages.some((message) => CHAT_BOT_SYSTEM_TYPES.has(message.system?.type ?? ""))
        ) {
          yield* bumpBots;
        }
        const id = event.conversationId;
        const selfId = yield* accountId;
        const known = yield* summaryOf(id);
        const base =
          event.conversation === undefined ? known : mergeChatSummary(known, event.conversation);
        if (base === undefined) {
          yield* fetchSummary(id);
        } else {
          yield* placeSummary(id, () => applyChatMessageEvent(base, event, selfId));
        }
        // Stored when it joins what is synced; a message past a gap is read with what it missed.
        let gap = false;
        const started = yield* opEpoch;
        yield* commit(started, (opened) =>
          Effect.forEach(
            event.messages,
            (message) =>
              promise(() => opened.write(id, { type: "send", message })).pipe(
                Effect.tap((stored) => {
                  notePosition(stored.meta);
                  settleLandedRows(id, [message]);
                  if (stored.stale) gap = true;
                  return showStored(id, stored.meta, stored.rows);
                }),
              ),
            { discard: true },
          ),
        ).pipe(Effect.ignore);
        ackDirty.add(id);
        if (gap) dirty.conversations.add(id);
        if (event.messages.some((m) => (m.attachments ?? []).length > 0)) yield* kickImages();
        yield* kick;
        return;
      }
      case "chat-message-changed": {
        const id = event.conversationId;
        const known = yield* summaryOf(id);
        if (known !== undefined) {
          yield* placeSummary(id, (existing = known) => ({
            ...existing,
            revision: Math.max(existing.revision ?? 0, event.revision),
            ...(event.lastMessage !== undefined &&
            event.lastMessage.seq >= (existing.lastMessage?.seq ?? 0)
              ? { lastMessage: event.lastMessage }
              : {}),
          }));
        }
        // Joins the stored revision only when it is the next one; else the pull reads what it skipped.
        let behind = false;
        const started = yield* opEpoch;
        yield* commit(started, (opened) =>
          storeChanges(id, [event.message], {
            after: event.revision - 1,
            reached: event.revision,
          })(opened).pipe(Effect.map((stored) => void (behind = !stored.advanced))),
        ).pipe(Effect.ignore);
        if (behind) {
          dirty.conversations.add(id);
          yield* kick;
        }
        return;
      }
      case "chat-read": {
        const known = yield* summaryOf(event.conversationId);
        if (known === undefined || known.lastReadSeq >= event.lastReadSeq) return;
        yield* placeSummary(event.conversationId, (existing = known) => {
          const next = { ...existing, lastReadSeq: event.lastReadSeq };
          return { ...next, unreadCount: chatUnreadCount(next) };
        });
        return;
      }
      case "chat-conversation": {
        const id = event.conversation.id;
        const known = yield* summaryOf(id);
        if (known !== undefined && event.metaRevision < (known.metaRevision ?? 0)) return;
        const incoming = { ...event.conversation, metaRevision: event.metaRevision };
        yield* placeSummary(id, (existing) => mergeChatSummary(existing, incoming));
        // Deleted on this side, here or on a device whose list never held it: drop what came
        // before. Only messages before the first readable seq go.
        if ((incoming.readableFrom ?? 0) > (known?.readableFrom ?? 1)) {
          yield* dropClearedMessages(id, incoming.readableFrom ?? 0);
        }
        // Who may manage changed what the group's details show.
        if (incoming.kind === "group" && (groupWatchers.get(id) ?? 0) > 0) {
          const standing = (
            summary: ChatConversationSummary | undefined,
            self: string | undefined,
          ) => {
            if (summary === undefined) return "";
            const access = chatGroupAccess(summary, self ?? null);
            return [
              access.role,
              chatGroupAllows(access, "chat.links.manage"),
              chatGroupAllows(access, "chat.invitations.manage"),
            ].join();
          };
          const selfId = yield* accountId;
          if (
            standing(known, selfId) !== standing(incoming, selfId) ||
            known?.state !== incoming.state
          ) {
            dirty.groups.add(id);
            yield* kick;
          }
        }
        return;
      }
      case "chat-group-part":
        return yield* applyGroupParts(event.conversationId, event, false);
      case "chat-bot-delivery": {
        const delivery = event.delivery;
        const finished = CHAT_BOT_DELIVERY_FINISHED.has(delivery.state);
        yield* write(groups, (map) => {
          const held = map.get(event.conversationId);
          if (held === undefined) return map;
          const current = held.deliveries.find((item) => item.id === delivery.id);
          if (!finished && current !== undefined && current.updatedAt > delivery.updatedAt) {
            return map;
          }
          const rest = held.deliveries.filter((item) => item.id !== delivery.id);
          const failedRest = held.failedDeliveries.filter((item) => item.id !== delivery.id);
          const next = new Map(map);
          next.set(event.conversationId, {
            ...held,
            deliveries: finished ? rest : [...rest, delivery],
            failedDeliveries: delivery.state === "failed" ? [...failedRest, delivery] : failedRest,
          });
          return next;
        });
        return;
      }
      case "chat-contacts": {
        // Off the message channel, one version for all parts, as before.
        if (!syncing) {
          if (event.eventSeq <= contactsEventSeq) return;
          contactsEventSeq = event.eventSeq;
        }
        return yield* applyContactParts(event, false);
      }
      case "chat-preferences":
        // RelayChat applies the switch; turning it on or off reloads from there.
        return;
    }
  });

  /** Syncing: one conversation's messages as the engine read them, stored as a pull would. */
  const applySyncedMessages = (id: string, body: ChatSyncMessagesBody) =>
    lockOf(id)
      .withPermits(1)(
        Effect.gen(function* () {
          const started = yield* opEpoch;
          const show = (watchers.get(id) ?? 0) > 0;
          const shownBefore = (yield* timelineOf(id)).messages.length;
          const listedBefore = yield* summaryOf(id);
          yield* upsertSummary(body.conversation);
          // The list read's position stands unless this summary changed what the list holds.
          const listChanged = !sameSummary(yield* summaryOf(id), listedBefore);
          const conversation = body.conversation;
          const written = yield* Effect.result(
            commit(started, (opened) =>
              Effect.gen(function* () {
                let meta: ChatLocalMetaView | undefined;
                if (body.newest !== undefined) {
                  meta = yield* storeNewest(id, { ...body.newest, conversation }, show)(opened);
                }
                if (body.forward !== undefined) {
                  const page = { ...body.forward, conversation };
                  meta = (yield* storeForward(id, body.forward.after, page)(opened)).meta;
                }
                if (body.changes !== undefined) {
                  const progress = { after: body.changes.after, reached: body.changes.reached };
                  meta = (yield* storeChanges(id, body.changes.messages, progress)(opened)).meta;
                }
                return meta;
              }),
            ),
          );
          if (written._tag === "Failure") return listChanged;
          const meta = written.success;
          if (meta !== undefined && meta.tailFrom > lowerOf(meta.summary)) backfills.add(id);
          ackDirty.add(id);
          const pages = [body.newest, body.forward, body.changes];
          if (pages.some((page) => page?.messages.some((m) => (m.attachments ?? []).length > 0))) {
            yield* kickImages();
          }
          // A long catch-up keeps only the newest messages shown; paging back reads the rest here.
          if (body.forward !== undefined) {
            yield* updateTimeline(id, (timeline) =>
              timeline.messages.length - shownBefore <= TIMELINE_CATCH_UP_MAX
                ? timeline
                : {
                    ...timeline,
                    messages: timeline.messages.slice(-TIMELINE_CATCH_UP_MAX),
                    hasOlder: true,
                    expiredBefore: null,
                  },
            );
          }
          return listChanged;
        }),
      )
      .pipe(
        Effect.tap(() => kick),
        Effect.map((listChanged): ReadonlyArray<TopicRef> =>
          listChanged ? [refs.conversations] : [],
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Chat sync apply failed", { cause }).pipe(
            Effect.as<ReadonlyArray<TopicRef>>([refs.conversations]),
          ),
        ),
      );

  /** Syncing: the list as the engine read it; what was placed since the last one stays. */
  const applySyncedList = Effect.fn("RelayChatConversations.applySyncedList")(
    function* (listed: ReadonlyArray<ChatConversationSummary>) {
      const started = yield* opEpoch;
      const written = yield* Effect.result(applyList(started, listAppliedAt, listed));
      if (written._tag === "Success") listAppliedAt = touches;
      yield* kick;
    },
    Effect.catchCause((cause) => Effect.logWarning("Chat sync apply failed", { cause })),
  );

  /** Syncing: no longer the person's (or gone): off the list; this device keeps its history. */
  const conversationGone = Effect.fn("RelayChatConversations.conversationGone")(function* (
    id: string,
  ) {
    followed.delete(refKey(refs.messages(id)));
    hiddenKnown.delete(id);
    yield* write(conversations, (state) => ({
      ...state,
      conversations: state.conversations.filter((item) => item.id !== id),
    }));
    yield* write(hiddenConversations, (state) => ({
      ...state,
      conversations: state.conversations.filter((item) => item.id !== id),
    }));
    return [refs.conversations];
  });

  /**
   * Syncing, read the old way: a conversation is pulled only when it is open or the list shows
   * it further along than this device, so an older relay is not asked once per conversation.
   */
  const legacyMessages = Effect.fn("RelayChatConversations.legacyMessages")(function* (id: string) {
    const summary = yield* summaryOf(id);
    const pos = positions.get(id);
    if (
      (watchers.get(id) ?? 0) > 0 ||
      summary === undefined ||
      pos === undefined ||
      summary.seq > pos.after ||
      (summary.revision ?? 0) > pos.changedAfter
    ) {
      legacy.conversations.add(id);
      yield* kick;
    }
  });

  const positionOf = Effect.fn("RelayChatConversations.positionOf")(function* (id: string) {
    const held = positions.get(id);
    if (held !== undefined) return held;
    const meta = yield* withStore((opened) => promise(() => opened.meta(id))).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (meta !== undefined) notePosition(meta);
    return positions.get(id);
  });

  /** Syncing: one-off reads of the AI permission cards wait for the next read of the topic. */
  const botPermissionWaiters = new Set<
    Deferred.Deferred<RelayChatBotPermissionRequestsResponse, ChatError>
  >();
  const answerBotPermissions = (
    exit: Exit.Exit<RelayChatBotPermissionRequestsResponse, ChatError>,
  ) =>
    Effect.suspend(() => {
      const waiting = [...botPermissionWaiters];
      botPermissionWaiters.clear();
      // Followed only while someone waits, so the next read answers the whole list again.
      return Effect.forEach(waiting, (waiter) => Deferred.done(waiter, exit), {
        discard: true,
      }).pipe(Effect.andThen(unfollowRef(refs.botPermissions)));
    });
  /** The old read the engine last started for the cards, when it reads them the old way. */
  let legacyBotRead: Fiber.Fiber<void> | undefined;
  const legacyBotPermissions = request(FwaiChatRelay.listBotPermissionRequests).pipe(
    Effect.exit,
    Effect.flatMap(answerBotPermissions),
    Effect.forkIn(serviceScope),
    Effect.tap((fiber) => Effect.sync(() => void (legacyBotRead = fiber))),
    Effect.asVoid,
  );
  const botPermissionRequests = syncing
    ? Effect.gen(function* () {
        if ((yield* checkAccount) === undefined) {
          return yield* request(FwaiChatRelay.listBotPermissionRequests);
        }
        const waiter = yield* Deferred.make<RelayChatBotPermissionRequestsResponse, ChatError>();
        botPermissionWaiters.add(waiter);
        const ref = refs.botPermissions;
        // Already followed for another caller: read again, so this one sees what happened since.
        if (!followed.has(refKey(ref))) yield* followRef(ref);
        else yield* sync.hint(ref);
        // The engine settles unanswered when it is offline or its read failed and waits to
        // retry: then the old read at once, not after the wait.
        yield* Effect.raceFirst(
          Deferred.await(waiter).pipe(Effect.ignore),
          sync.awaitRead(ref),
        ).pipe(Effect.timeoutOption(SYNC_READ_WAIT));
        if (legacyBotRead !== undefined) yield* Fiber.await(legacyBotRead);
        if (yield* Deferred.isDone(waiter)) return yield* Deferred.await(waiter);
        botPermissionWaiters.delete(waiter);
        return yield* request(FwaiChatRelay.listBotPermissionRequests);
      }).pipe(Effect.withSpan("RelayChatConversations.botPermissionRequests"))
    : request(FwaiChatRelay.listBotPermissionRequests).pipe(
        Effect.withSpan("RelayChatConversations.botPermissionRequests"),
      );

  /**
   * The engine applies a read for the account it was sent for; stamped with the epoch it starts
   * in, an apply that a switch overtakes writes nothing to the new state.
   */
  const atEpoch = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => Effect.provideService(effect, ChatOperationEpoch, epoch));
  /** Off the message channel's reads: flagged for the loop, which reads them as before. */
  const toLegacy = (mark: () => void) => Effect.sync(mark).pipe(Effect.andThen(kick));
  sync.register([
    topicHandler({
      definition: ChatMessagesTopic,
      order: 0,
      position: positionOf,
      apply: ({ key, body }) => atEpoch(applySyncedMessages(key, body)),
      gone: (key) => atEpoch(conversationGone(key)),
      legacy: legacyMessages,
    }),
    topicHandler({
      definition: ChatContactsTopic,
      apply: ({ body }) => atEpoch(applyContactParts(body, true)).pipe(Effect.ignore),
      gone: () => Effect.void,
      legacy: () => toLegacy(() => (legacy.contacts = true)),
    }),
    topicHandler({
      definition: ChatInvitationsTopic,
      apply: ({ body }) => atEpoch(applyContactParts(body, true)).pipe(Effect.ignore),
      gone: () => Effect.void,
      legacy: () => toLegacy(() => (legacy.invitations = true)),
    }),
    topicHandler({
      definition: ChatGroupTopic,
      order: 1,
      apply: ({ key, body }: { readonly key: string; readonly body: ChatSyncGroupBody }) =>
        atEpoch(applyGroupParts(key, body, true)).pipe(Effect.ignore),
      // Left or removed past what the details show: the list read says how.
      gone: (key) =>
        Effect.sync(() => followed.delete(refKey(refs.group(key)))).pipe(
          Effect.andThen(updateGroup(key, () => ({ ...EMPTY_CHAT_GROUP_STATE, loaded: true }))),
          Effect.andThen(Effect.sync(() => (dirty.list = true))),
          Effect.andThen(kick),
        ),
      legacy: (key) => toLegacy(() => legacy.groups.add(key)),
    }),
    topicHandler({
      definition: ChatBotPermissionsTopic,
      apply: ({ body }) => answerBotPermissions(Exit.succeed(body)),
      gone: () => Effect.void,
      legacy: () => legacyBotPermissions,
    }),
    // Last in a response: it merges over what the other reads and pushes just placed.
    topicHandler({
      definition: ChatConversationsTopic,
      order: 2,
      mergeWhenChanged: true,
      apply: ({ body }) => atEpoch(applySyncedList(body.conversations)),
      gone: () => Effect.void,
      legacy: () => toLegacy(() => (legacy.list = true)),
    }),
  ]);

  /**
   * Syncing: a push goes through the engine, which holds a message push back while that
   * conversation is being read and reads a list again that changed while it was read. Applied
   * later, it still belongs to the epoch it came in.
   */
  const pushEvent = (event: RelayChatEvent) =>
    Effect.flatMap(opEpoch, (at) => {
      const apply = applyEvent(event).pipe(Effect.provideService(ChatOperationEpoch, at));
      const touch = (ref: TopicRef) => sync.push(ref, Effect.void);
      switch (event.type) {
        case "chat-message":
        case "chat-message-changed":
          return sync
            .push(refs.messages(event.conversationId), apply)
            .pipe(Effect.andThen(touch(refs.conversations)));
        case "chat-read":
        case "chat-conversation":
          return sync.push(refs.conversations, apply);
        case "chat-group-part":
        case "chat-bot-delivery":
          return sync.push(refs.group(event.conversationId), apply);
        case "chat-contacts": {
          const own =
            event.contacts !== undefined ||
            event.blocks !== undefined ||
            event.contactRequests !== undefined;
          return sync
            .push(own ? refs.contacts : refs.invitations, apply)
            .pipe(
              Effect.andThen(
                own && event.invitations !== undefined ? touch(refs.invitations) : Effect.void,
              ),
            );
        }
        case "chat-preferences":
          return apply;
      }
    });

  yield* Stream.fromPubSub(shared.chatChanges).pipe(
    Stream.runForEach((change) =>
      checkAccount.pipe(
        Effect.andThen(
          stamped(
            Effect.gen(function* () {
              if ((yield* checkAccount) === undefined) return;
              if (change.type !== "catch-up" && change.type !== "chat-changed") {
                return yield* syncing ? pushEvent(change) : applyEvent(change);
              }
              // The engine reads on the same wake and connection; it only needs what to follow.
              // A group AI change missed meanwhile shows when the group's AIs are read again.
              if (change.type === "catch-up" && syncing) {
                // What another tab wrote, or what waits since an attempt went unanswered, goes too.
                yield* Queue.offer(outboxResumes, epoch);
                return yield* refollow.pipe(Effect.andThen(bumpBots));
              }
              if (change.type === "catch-up") {
                const state = yield* SubscriptionRef.get(conversations);
                // The channel may have died in the background unnoticed: what is shown is read
                // anyway, and the rest waits for the reconnect a failed heartbeat brings.
                if (change.reason === "woke" && change.socketOpen && state.loaded) {
                  return yield* syncShown;
                }
                yield* markAll;
                // After `markAll`: the shown ones leave `dirty` again, so the pass skips them.
                if (change.reason === "woke") yield* syncShown;
              } else if (change.conversationId === undefined) {
                dirty.contacts = true;
                dirty.invitations = true;
                dirty.list = true;
              } else {
                dirty.list = true;
                dirty.conversations.add(change.conversationId);
                dirty.groups.add(change.conversationId);
              }
              yield* kick;
            }),
          ),
        ),
      ),
    ),
    Effect.forkScoped,
  );
  // The switch and the account it belongs to: turning on loads, turning off, signing out or
  // switching accounts clears at once.
  yield* SubscriptionRef.changes(chat.preferences).pipe(
    Stream.runForEach(() => regate.pipe(Effect.andThen(askAccountCheck))),
    Effect.forkScoped,
  );
  // Reads skipped or failed while offline run again once the network is back.
  yield* connectivity.changes.pipe(
    Stream.filter((status) => status !== "offline"),
    Stream.runForEach(() => kick.pipe(Effect.andThen(kickImages(true)))),
    Effect.forkScoped,
  );
  yield* Queue.take(imageKicks).pipe(
    Effect.flatMap(() =>
      Effect.suspend(() => {
        const retryFailed = retryFailedImages;
        retryFailedImages = false;
        return entry(downloadImages(retryFailed));
      }),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Chat image download failed", { cause })),
    Effect.forever,
    Effect.forkScoped,
  );
  // One failed pass (a defect included) must not end the loop: later hints still sync.
  yield* Queue.take(kicks).pipe(
    // In line first, so the pass is stamped with the epoch it reads and writes for.
    Effect.andThen(checkAccount),
    Effect.andThen(stamped(syncOnce)),
    Effect.catchCause((cause) => Effect.logWarning("Chat sync pass failed", { cause })),
    Effect.forever,
    Effect.forkScoped,
  );

  /**
   * Plan §2.4: one hold of the lock from closing to the end, so nothing reopens the store between
   * deleting it and signing out; a failed step stops the rest, and the state is put back in line.
   */
  const deleteLocalHistory = (options?: {
    readonly signOut?: Effect.Effect<void, ChatSignOutError>;
  }) =>
    accountLock.withPermits(1)(
      Effect.gen(function* () {
        const account = yield* accountId;
        if (account === undefined) {
          return yield* new ChatLocalHistoryError({ step: "signed_out" });
        }
        epoch++;
        yield* dropQueue;
        yield* clearMemory;
        applied = undefined;
        const closing = handle;
        handle = undefined;
        if (closing !== undefined) {
          yield* promise(() => closing.close()).pipe(
            Effect.mapError((error) => new ChatLocalHistoryError({ step: "close", cause: error })),
          );
        }
        // Unsent messages go with the history: nothing of them stays for anyone.
        const closingOutbox = outbox;
        outbox = undefined;
        if (closingOutbox !== undefined) {
          yield* promise(() => closingOutbox.close()).pipe(
            Effect.mapError((error) => new ChatLocalHistoryError({ step: "close", cause: error })),
          );
        }
        yield* promise(() => store.destroy(account)).pipe(
          Effect.mapError((error) => new ChatLocalHistoryError({ step: "destroy", cause: error })),
        );
        const destroyOutbox = promise(() => outboxes.destroy(account));
        // Off the message channel there is no outbox to keep: deleting history works as before.
        yield* syncing
          ? destroyOutbox.pipe(
              Effect.mapError(
                (error) => new ChatLocalHistoryError({ step: "destroy", cause: error }),
              ),
            )
          : destroyOutbox.pipe(Effect.ignore);
        // A new store starts clean: no failure or other tab carried over from the old one.
        openFailed.delete(account);
        closedByOtherTab.delete(account);
        if (options?.signOut !== undefined) {
          yield* options.signOut.pipe(
            Effect.timeout(SIGN_OUT_TIMEOUT),
            Effect.mapError(
              (error) => new ChatLocalHistoryError({ step: "sign_out", cause: error }),
            ),
          );
        }
      }).pipe(Effect.ensuring(syncAccountLocked)),
    );

  /**
   * Plan §5: this device's copy first; else, when asked to (it is being opened), read it from the
   * relay and keep it, only while the message is still held (a recall or a clear deletes it with
   * the message). A switch of account or store meanwhile fails it as stale, so no caller caches
   * bytes for the wrong generation.
   */
  const localAttachment = Effect.fn("RelayChatConversations.localAttachment")(function* (
    id: string,
    seq: number,
    attachment: ChatMessageAttachment,
    options?: { readonly download?: boolean },
  ) {
    const started = yield* opEpoch;
    const held = yield* commit(started, (opened) =>
      promise(async () => ({ file: await opened.getFile(attachment.id), scope: opened.scope })),
    );
    if (held.file?.status === "saved" && held.file.data !== undefined) {
      return {
        status: "saved",
        data: held.file.data,
        scope: held.scope,
      } satisfies ChatLocalAttachment;
    }
    if (options?.download === false) {
      return {
        status: held.file?.status === "expired" ? "expired" : "remote",
      } satisfies ChatLocalAttachment;
    }
    const row = {
      fileId: attachment.id,
      conversationId: id,
      seq,
      kind: attachment.kind,
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.sizeBytes,
      attempts: held.file?.attempts ?? 0,
    };
    const link = (yield* attachmentLinks(id, [attachment.id])).get(attachment.id);
    if (link === undefined) {
      yield* commit(started, (opened) =>
        promise(() => opened.keepFile({ ...row, status: "expired" })),
      );
      // A blocking image left the way: tell the relay what this device now holds.
      ackDirty.add(id);
      yield* kick;
      return { status: "expired" } satisfies ChatLocalAttachment;
    }
    const bytes = yield* fetchBytes(link.url).pipe(
      Effect.mapError(
        () =>
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "call relay chat",
            cause: null,
            status: 0,
            transportFailed: true,
          }),
      ),
    );
    const kept = yield* commit(started, (opened) =>
      promise(async () => {
        const result = await opened.keepFile({ ...row, status: "saved", data: bytes });
        const file = result === "kept" ? await opened.getFile(attachment.id) : undefined;
        return { result, file, scope: opened.scope };
      }),
    );
    ackDirty.add(id);
    yield* kick;
    // Recalled or deleted on this side while it downloaded: nothing of it is shown or saved.
    if (kept.result === "taken_back") return { status: "gone" } satisfies ChatLocalAttachment;
    return {
      status: "saved",
      data: kept.file?.data ?? bytes,
      scope: kept.scope,
    } satisfies ChatLocalAttachment;
  });

  const dropUpload = Effect.fn("RelayChatConversations.dropUpload")(function* (
    id: string,
    attachmentId: string,
  ) {
    yield* withStore((opened) =>
      promise(async () => {
        const file = await opened.getFile(attachmentId);
        // Only one no message named yet: a sent one goes with its message.
        if (file?.conversationId === id && file.seq === null) await opened.deleteFile(attachmentId);
      }),
    );
  });

  /**
   * An operation still on the old endpoints changes what a topic holds: when it is sent and when
   * it ends, a read of that topic that left before (or crossed it) is not applied over it.
   */
  const touching =
    <Args extends ReadonlyArray<unknown>, A, E>(
      refsOf: (...args: NoInfer<Args>) => ReadonlyArray<TopicRef>,
      f: (...args: Args) => Effect.Effect<A, E>,
    ) =>
    (...args: Args) => {
      const touch = Effect.forEach(refsOf(...args), (ref) => sync.push(ref, Effect.void), {
        discard: true,
      });
      return touch.pipe(Effect.andThen(f(...args)), Effect.ensuring(touch));
    };
  /**
   * Syncing: group AI management on the message channel, read back in the same request
   * (fwaiChatBotOps.ts); off it, the old endpoints below as before.
   */
  const botOps = syncing
    ? FwaiChatBotOps.make({
        sync,
        refs,
        request,
        applyBots,
        // Not read back in its own response (cut, overtaken or not served): read once more.
        // It ran either way, so a failure of that read is "unknown", never the operation's.
        botsAfter: (id) =>
          readBots(id).pipe(
            Effect.tap(() => bumpBots),
            Effect.tapError(() =>
              Effect.logInfo("A group AI operation ran; reading it back failed"),
            ),
            Effect.mapError(() => new ClientOperationUnknown()),
          ),
        cardsAfter: botPermissionRequests.pipe(
          Effect.tapError(() => Effect.logInfo("A card operation ran; reading the cards failed")),
          Effect.mapError(() => new ClientOperationUnknown()),
        ),
      })
    : undefined;

  const ownLists = () => [refs.contacts];
  const groupOf = (id: string, ..._rest: ReadonlyArray<unknown>) => [refs.group(id)];

  /**
   * A summary as the channel's read-back left it; read on its own when the read-back did not
   * replace the one held before (`before`), which would show the conversation as it was. The
   * change was done: a failed read keeps what is held.
   */
  const summaryReadBack = (id: string, before: ChatConversationSummary | undefined) =>
    summaryAfter(id, (summary) => summary !== before);

  /**
   * A contact or group change: on the message channel when it is open, with a receipt and the
   * topics it changes read back in the same request; elsewhere, and where the relay does not take
   * it, the old endpoint as before.
   */
  const chatOperation = <B, A, C = undefined>(spec: {
    readonly definition: RelayMessageTypeDefinition<B>;
    /** What the call needs from local state before it is sent: for its key and its answer. */
    readonly before?: (body: B) => Effect.Effect<C>;
    readonly key: (body: B, before: C) => string;
    readonly affects: (body: B) => ReadonlyArray<TopicRef>;
    readonly legacy: (body: B) => Effect.Effect<A, ChatError>;
    /** What the call returns once the relay ran it; `data` is its short answer. */
    readonly answer: (body: B, data: unknown, before: C) => Effect.Effect<A, ChatOperationFailure>;
  }) => {
    if (!syncing) return (body: B): Effect.Effect<A, ChatOperationFailure> => spec.legacy(body);
    const checkBody = checkChatOperationBody(spec.definition);
    sync.registerOperations([
      operationHandler({
        definition: spec.definition,
        affects: spec.affects,
        legacy: ({ body }) => legacyChatOutcome(atEpoch(spec.legacy(body))),
      }),
    ]);
    return (body: B): Effect.Effect<A, ChatOperationFailure> =>
      Effect.gen(function* () {
        yield* checkBody(body);
        const before = (spec.before === undefined ? undefined : yield* spec.before(body)) as C;
        const settled = yield* operate(spec.definition.type, spec.key(body, before), body);
        return settled._tag === "Legacy"
          ? (settled.value as A)
          : yield* spec.answer(body, settled.data, before);
      });
  };
  const decodeAccepted = Schema.decodeUnknownOption(ChatContactRequestAccepted);
  const decodeJoined = Schema.decodeUnknownOption(ChatInvitationAccepted);
  const decodeInvited = Schema.decodeUnknownOption(ChatGroupInvited);
  /** The person's own lists and the conversations their contacts change. */
  const contactRefs = () => [refs.contacts, refs.conversations];
  /** A block also hides or brings back the invitations between the two of them. */
  const blockRefs = () => [...contactRefs(), refs.invitations];
  /** A group's summary, its messages (the system message) and its details. */
  const groupRefs = (body: { readonly conversationId: string }) => [
    refs.conversations,
    refs.messages(body.conversationId),
    refs.group(body.conversationId),
  ];
  const none = () => Effect.void;
  const groupChange = <B extends { readonly conversationId: string }>(
    definition: RelayMessageTypeDefinition<B>,
    legacy: (body: B) => Effect.Effect<ChatConversationSummary, ChatError>,
    affects: (body: B) => ReadonlyArray<TopicRef> = groupRefs,
  ) =>
    chatOperation({
      definition,
      before: (body) => summaryOf(body.conversationId),
      key: (body) => chatOperationKeys.group(body.conversationId),
      affects,
      legacy,
      answer: (body, _data, before) => summaryReadBack(body.conversationId, before),
    });
  /** A contact request as this device holds it, if it does. */
  const requestCard = (requestId: string) =>
    SubscriptionRef.get(contactRequests).pipe(
      Effect.map((state) =>
        [...state.incoming, ...state.outgoing].find((item) => item.id === requestId),
      ),
    );
  /** Keyed by the other person, so an answer and a later block or removal of them keep order. */
  const contactRequestChange = <A>(
    definition: RelayMessageTypeDefinition<{ readonly requestId: string }>,
    legacy: (requestId: string) => Effect.Effect<A, ChatError>,
    answer: (
      data: unknown,
      card: ChatContactRequest | undefined,
    ) => Effect.Effect<A, ChatOperationFailure>,
    affects: () => ReadonlyArray<TopicRef> = contactRefs,
  ) =>
    chatOperation({
      definition,
      before: (body) => requestCard(body.requestId),
      key: (body, card) =>
        card === undefined
          ? chatOperationKeys.contactRequest(body.requestId)
          : chatOperationKeys.person(card.userId),
      affects,
      legacy: (body) => legacy(body.requestId),
      answer: (_body, data, card) => answer(data, card),
    });
  const operations = {
    acceptContactRequest: contactRequestChange(
      ChatContactRequestAccept,
      acceptContactRequest,
      Effect.fn("RelayChatConversations.acceptedContact")(function* (data, card) {
        const userId = Option.getOrUndefined(decodeAccepted(data))?.userId;
        const listed = (yield* SubscriptionRef.get(contacts)).contacts.find(
          (item) => item.userId === userId,
        );
        if (listed !== undefined || userId === undefined) {
          return listed ?? (yield* new ClientOperationUnknown());
        }
        // A colleague needs no contact row: the list may not name them.
        return {
          userId,
          username: card?.userId === userId ? card.username : null,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        } satisfies ChatContact;
      }),
    ),
    ignoreContactRequest: contactRequestChange(
      ChatContactRequestIgnore,
      ignoreContactRequest,
      none,
    ),
    blockContactRequest: contactRequestChange(
      ChatContactRequestBlock,
      blockContactRequest,
      none,
      blockRefs,
    ),
    withdrawContactRequest: contactRequestChange(
      ChatContactRequestWithdraw,
      withdrawContactRequest,
      none,
    ),
    removeContact: chatOperation({
      definition: ChatContactRemove,
      key: (body) => chatOperationKeys.person(body.userId),
      affects: contactRefs,
      legacy: (body) => removeContact(body.userId),
      answer: none,
    }),
    setBlocked: chatOperation({
      definition: ChatBlockSet,
      key: (body) => chatOperationKeys.person(body.userId),
      affects: blockRefs,
      legacy: (body) => (body.blocked ? block(body.userId) : unblock(body.userId)),
      answer: none,
    }),
    renameGroup: groupChange(ChatGroupRename, (body) =>
      groupAction("renameGroup", FwaiChatRelay.renameGroup)(body.conversationId, body.title),
    ),
    setMemberRole: groupChange(ChatGroupSetRole, (body) =>
      groupAction("setMemberRole", FwaiChatRelay.setMemberRole)(
        body.conversationId,
        body.userId,
        body.role,
      ),
    ),
    removeMember: groupChange(ChatGroupRemoveMember, (body) =>
      groupAction("removeMember", FwaiChatRelay.removeMember)(body.conversationId, body.userId),
    ),
    // Out of the group, an invitation to it that waited for them shows again.
    leaveGroup: groupChange(
      ChatGroupLeave,
      (body) => groupAction("leaveGroup", FwaiChatRelay.leaveGroup)(body.conversationId),
      (body) => [...groupRefs(body), refs.invitations],
    ),
    transferGroup: groupChange(ChatGroupTransfer, (body) =>
      groupAction("transferGroup", FwaiChatRelay.transferGroup)(body.conversationId, body.userId),
    ),
    dissolveGroup: groupChange(ChatGroupDissolve, (body) =>
      groupAction("dissolveGroup", FwaiChatRelay.dissolveGroup)(body.conversationId),
    ),
    revokeGroupLink: chatOperation({
      definition: ChatGroupRevokeLink,
      key: (body) => chatOperationKeys.groupLink(body.conversationId, body.inviteId),
      affects: (body) => [refs.group(body.conversationId)],
      legacy: (body) => revokeGroupLink(body.conversationId, body.inviteId),
      answer: none,
    }),
    inviteContacts: chatOperation({
      definition: ChatGroupInvite,
      key: (body) => chatOperationKeys.group(body.conversationId),
      affects: groupRefs,
      legacy: (body) => inviteContacts(body.conversationId, body.userIds),
      answer: Effect.fn("RelayChatConversations.invited")(function* (
        body: typeof ChatGroupInvite.body.Type,
        data: unknown,
      ) {
        const outcomes = Option.getOrUndefined(decodeInvited(data))?.outcomes;
        if (outcomes === undefined || outcomes.length !== body.userIds.length) {
          return yield* new ClientOperationUnknown();
        }
        const results = body.userIds.flatMap(
          (userId, index): ReadonlyArray<ChatInvitationOutcome> => {
            const outcome = outcomes[index];
            return outcome === null || outcome === undefined ? [] : [{ userId, outcome }];
          },
        );
        yield* rememberUnknown(
          results.flatMap((item) => (item.outcome === "unknown_account" ? [item.userId] : [])),
        );
        return results;
      }),
    }),
    acceptInvitation: chatOperation({
      definition: ChatInvitationAccept,
      key: (body) => chatOperationKeys.invitation(body.invitationId),
      affects: () => [refs.invitations, refs.conversations],
      legacy: (body) => acceptInvitation(body.invitationId),
      answer: Effect.fn("RelayChatConversations.joined")(function* (_body, data) {
        const joined = Option.getOrUndefined(decodeJoined(data));
        if (joined === undefined) return yield* new ClientOperationUnknown();
        return yield* summaryReadBack(joined.conversationId, undefined);
      }),
    }),
    declineInvitation: chatOperation({
      definition: ChatInvitationDecline,
      key: (body) => chatOperationKeys.invitation(body.invitationId),
      affects: () => [refs.invitations],
      legacy: (body) => declineInvitation(body.invitationId),
      answer: none,
    }),
    revokeInvitation: chatOperation({
      definition: ChatInvitationRevoke,
      key: (body) => chatOperationKeys.invitation(body.invitationId),
      affects: (body) => [refs.group(body.conversationId)],
      legacy: (body) => revokeInvitation(body.conversationId, body.invitationId),
      answer: none,
    }),
  };

  const service: RelayChatConversations["Service"] = {
    dropUpload,
    localHistory,
    deleteLocalHistory,
    localAttachment,
    conversations,
    contacts,
    botsRevision,
    timeline,
    loadOlder,
    loadOlderMessages,
    readTimelineNow,
    jumpTo,
    loadNewer,
    leaveAround,
    search,
    send,
    sendForOutcome,
    uploadAttachment,
    attachmentLinks,
    retry,
    discard,
    editMessage,
    deleteMessage,
    markRead,
    openDm,
    removeContact: (userId) => operations.removeContact({ userId }),
    block: (userId) => operations.setBlocked({ userId, blocked: true }),
    unblock: (userId) => operations.setBlocked({ userId, blocked: false }),
    createContactInvite: entry(request(FwaiChatRelay.createContactInvite)),
    previewInvite,
    acceptInvite: touching(ownLists, acceptInvite),
    refresh: entry(refresh),
    hiddenConversations,
    loadHidden: entry(loadHidden),
    setHidden,
    clearConversation,
    reveal,
    invitations,
    group,
    readGroupNow,
    createGroup: groupAction("createGroup", FwaiChatRelay.createGroup),
    renameGroup: (conversationId, title) => operations.renameGroup({ conversationId, title }),
    setMuted,
    setMemberRole: (conversationId, userId, role) =>
      operations.setMemberRole({ conversationId, userId, role }),
    removeMember: (conversationId, userId) => operations.removeMember({ conversationId, userId }),
    leaveGroup: (conversationId) => operations.leaveGroup({ conversationId }),
    transferGroup: (conversationId, userId) => operations.transferGroup({ conversationId, userId }),
    dissolveGroup: (conversationId) => operations.dissolveGroup({ conversationId }),
    createGroupLink: touching(groupOf, createGroupLink),
    revokeGroupLink: (conversationId, inviteId) =>
      operations.revokeGroupLink({ conversationId, inviteId }),
    joinGroup: groupAction("joinGroup", FwaiChatRelay.joinGroup),
    inviteContacts: (conversationId, userIds) =>
      operations.inviteContacts({ conversationId, userIds }),
    revokeInvitation: (conversationId, invitationId) =>
      operations.revokeInvitation({ conversationId, invitationId }),
    previewInvitation,
    acceptInvitation: (invitationId) => operations.acceptInvitation({ invitationId }),
    declineInvitation: (invitationId) => operations.declineInvitation({ invitationId }),
    contactRequests,
    addContact: touching(ownLists, addContact),
    acceptContactRequest: (requestId) => operations.acceptContactRequest({ requestId }),
    ignoreContactRequest: (requestId) => operations.ignoreContactRequest({ requestId }),
    blockContactRequest: (requestId) => operations.blockContactRequest({ requestId }),
    withdrawContactRequest: (requestId) => operations.withdrawContactRequest({ requestId }),
    updateBot: botOps?.updateBot ?? botAction("updateBot", FwaiChatRelay.updateBot),
    readBots: touching(groupOf, readBots),
    setBotCap: botOps?.setBotCap ?? botAction("setBotCap", FwaiChatRelay.setBotCap),
    removeBot: botOps?.removeBot ?? botAction("removeBot", FwaiChatRelay.removeBot),
    cancelBotDelivery:
      botOps?.cancelBotDelivery ?? botAction("cancelBotDelivery", FwaiChatRelay.cancelBotDelivery),
    retryBotDelivery:
      botOps?.retryBotDelivery ?? botAction("retryBotDelivery", FwaiChatRelay.retryBotDelivery),
    stopBotChain: botOps?.stopBotChain ?? botAction("stopBotChain", FwaiChatRelay.stopBotChain),
    botPermissionRequests,
    decideBotPermission: Effect.fn("RelayChatConversations.decideBotPermission")(function* (
      id: string,
      requestId: string,
      decision: RelayChatBotPermissionDecisionRequest,
    ) {
      const readAgain = readBots(id).pipe(Effect.ignore);
      if (botOps !== undefined) {
        return yield* botOps.decideBotPermission(id, requestId, decision, readAgain);
      }
      const response = yield* request(
        FwaiChatRelay.decideBotPermissionRequest(id, requestId, decision),
      );
      yield* readAgain;
      return response;
    }),
    cancelBotPermission:
      botOps?.cancelBotPermission ??
      botAction("cancelBotPermission", FwaiChatRelay.cancelBotPermissionRequest),
    pauseBotPermissions: Effect.fn("RelayChatConversations.pauseBotPermissions")(function* (
      id: string,
      botId: string,
      paused: boolean,
    ) {
      if (botOps !== undefined) return yield* botOps.pauseBotPermissions(id, botId, paused);
      return yield* request(FwaiChatRelay.pauseBotPermissionRequests(id, botId, paused));
    }),
    setBotScheduleEnabled:
      botOps?.setBotScheduleEnabled ??
      botAction("setBotScheduleEnabled", FwaiChatRelay.setBotScheduleEnabled),
    deleteBotSchedule:
      botOps?.deleteBotSchedule ?? botAction("deleteBotSchedule", FwaiChatRelay.deleteBotSchedule),
    confirmBotSchedule:
      botOps?.confirmBotSchedule ??
      botAction("confirmBotSchedule", FwaiChatRelay.confirmBotSchedule),
  };
  // Every call is an operation of the epoch it started in (streams and refs pass through).
  const stampedService = Object.fromEntries(
    Object.entries(service).map(([key, value]) => [
      key,
      typeof value === "function"
        ? (...args: ReadonlyArray<unknown>) => {
            const result = (value as (...args: ReadonlyArray<unknown>) => unknown)(...args);
            // Each member keeps its own type; only the epoch it runs under is added.
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the wrapper is generic over every member
            return Effect.isEffect(result) ? entry(result) : result;
          }
        : value,
    ]),
  ) as unknown as RelayChatConversations["Service"];
  return RelayChatConversations.of(stampedService);
});

const isManagedRelayError = Schema.is(ManagedRelay.ManagedRelayClientError);

/** Whether a merge left a summary as it was: merges build a new object even when equal. */
const sameSummary = (
  a: ChatConversationSummary | undefined,
  b: ChatConversationSummary | undefined,
) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    JSON.stringify({ ...a, hidden: a.hidden ?? false }) ===
      JSON.stringify({ ...b, hidden: b.hidden ?? false }));

/** A message as a list line shows it. */
function chatPreviewOf(message: ChatMessage): NonNullable<ChatConversationSummary["lastMessage"]> {
  return {
    seq: message.seq,
    authorKind: message.authorKind,
    authorId: message.authorId,
    authorUsername: message.authorUsername,
    text: message.body.slice(0, CHAT_MESSAGE_PREVIEW_MAX_LENGTH),
    createdAt: message.createdAt,
    ...(message.system === undefined ? {} : { system: message.system }),
    ...(message.recalled === undefined ? {} : { recalled: message.recalled }),
    ...(message.attachments === undefined
      ? {}
      : {
          attachments: message.attachments.map((file) => ({ kind: file.kind, name: file.name })),
        }),
  };
}
const isChatStoreError = Schema.is(ChatStoreError);

/** Below it the relay serves no pages: what this device lacks there is gone. */
const lowerOf = (summary: ChatConversationSummary | undefined) =>
  Math.max(summary?.readableFrom ?? 1, summary?.retainedFrom ?? 1);

const botNamesOf = (bots: ReadonlyArray<ChatBot>): Readonly<Record<string, string>> =>
  Object.fromEntries(bots.map((bot) => [bot.id, bot.name]));

/** The text around the first match, on one line, "…" where cut. */
function localSnippet(text: string, terms: ReadonlyArray<string>): string {
  const folded = text.normalize("NFKC").toLowerCase();
  const at = Math.max(
    0,
    Math.min(...terms.map((term) => folded.indexOf(term)).filter((i) => i >= 0)),
  );
  const start = Math.max(0, at - 30);
  const end = Math.min(text.length, start + 120);
  const body = text.slice(start, end).replace(/\s+/gu, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

const encodeCursor = (cursor: ChatSearchCursor) =>
  `${cursor.createdAt}|${cursor.seq}|${cursor.conversationId}`;
const decodeCursor = (value: string): ChatSearchCursor | null => {
  const [createdAt, seq, ...rest] = value.split("|");
  const conversationId = rest.join("|");
  return createdAt === undefined ||
    seq === undefined ||
    conversationId === "" ||
    !/^\d+$/u.test(seq)
    ? null
    : { createdAt, conversationId, seq: Number(seq) };
};

/** System messages that add an AI to a group or take one out. */
const CHAT_BOT_SYSTEM_TYPES: ReadonlySet<string> = new Set(["bot_added", "bot_removed"]);

/** Deliveries that left the group's list: finished one way or another. */
const CHAT_BOT_DELIVERY_FINISHED: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "expired",
  "cancelled",
]);

function mapError(error: Exclude<ChatError, ChatStaleError>): ConnectionAttemptError {
  return isManagedRelayError(error) ? mapManagedRelayError(error) : error;
}

/** An attachment's bytes from its signed link. */
const fetchBytes = (url: string) =>
  Effect.tryPromise({
    try: async () => {
      // Signed links to the relay's file route; no relay client is involved.
      // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- signed relay file links need no relay client
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
    catch: (cause) => new ChatStoreError({ cause }),
  });

const withoutFailure = (row: ChatOutboxRow): ChatOutboxRow => {
  const { failure: _failure, ...rest } = row;
  return rest;
};

const newClientMessageId = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  const a = yield* Random.nextIntBetween(0, 2 ** 31 - 1);
  const b = yield* Random.nextIntBetween(0, 2 ** 31 - 1);
  return `${now.toString(36)}-${a.toString(36)}${b.toString(36)}`;
});

export const layer = Layer.effect(RelayChatConversations, make());
