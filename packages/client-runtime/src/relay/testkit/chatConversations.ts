// oxlint-disable effecttsgo/global-json-in-effect -- fakes the relay, which answers plain JSON.
// The relay and push channel the conversation service runs against in tests.
import type {
  ChatBot,
  ChatBotMentionOutcome,
  ChatConversationSummary,
  ChatGroupPermission,
  RelayChatBotPermissionRequestsResponse,
  RelayChatBotsResponse,
  ChatInvitation,
  ChatMessage,
  RelayChatMessagesQuery,
} from "@t3tools/contracts";
import {
  ChatBotPermissionsTopic,
  ChatContactsTopic,
  ChatConversationsTopic,
  ChatGroupTopic,
  ChatInvitationsTopic,
  ChatMessagesTopic,
  ChatSendOperation,
  RelayClientSyncClosedError,
  type ChatSendBody,
  RelayMessageRefusal,
  type RelayClientIncrementalPos,
  type RelayClientMessageResult,
  type RelayClientReceive,
  type RelayClientSyncRequest,
  type RelayClientSyncResponse,
} from "@t3tools/contracts/fwai/relayApi";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import { FWAI_FEATURE_STAGES } from "@t3tools/shared/fwaiFeatureStages";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RelayChat from "../chat.ts";
import * as RelayChatConversations from "../chatConversations.ts";
import { FwaiChatOutbox, type ChatOutboxFactory } from "../fwaiChatOutbox.ts";
import { FwaiChatStore, type ChatStoreFactory } from "../fwaiChatStore.ts";
import * as FwaiClientSync from "../fwaiSync/clientSyncService.ts";
import * as ManagedRelay from "../managedRelay.ts";
import type * as RelaySharedThreads from "../sharedThreads.ts";
import { RelaySharedThreads as RelaySharedThreadsService } from "../sharedThreads.ts";
import * as Connectivity from "../../connection/connectivity.ts";
import * as ClientCapabilities from "../../platform/capabilities.ts";

export const CONVERSATION = "c1";
export const T0 = "2026-12-05T10:00:00.000Z";

export function summary(seq: number, lastReadSeq: number): ChatConversationSummary {
  return {
    id: CONVERSATION,
    kind: "dm",
    title: null,
    seq,
    lastReadSeq,
    unreadCount: seq - lastReadSeq,
    lastMessage: null,
    muted: false,
    state: "active",
    members: [
      { userId: "usr_me", username: "me", role: "member", state: "active" },
      { userId: "usr_alice", username: "alice", role: "member", state: "active" },
    ],
    canSend: true,
    readonlyReason: null,
    updatedAt: T0,
  };
}

export function message(
  seq: number,
  authorId: string,
  body: string,
  clientMessageId: string | null,
) {
  return {
    conversationId: CONVERSATION,
    seq,
    authorKind: "user",
    authorId,
    authorUsername: authorId === "usr_me" ? "me" : "alice",
    clientMessageId,
    body,
    mentions: [],
    replyToSeq: null,
    createdAt: T0,
  } satisfies ChatMessage;
}

export function contactOf(userId: string) {
  return { userId, username: userId, createdAt: T0 };
}

export function groupSummary(role: "owner" | "admin" | "member"): ChatConversationSummary {
  return {
    ...summary(2, 2),
    id: "g1",
    kind: "group",
    title: "Launch",
    members: [
      { userId: "usr_me", username: "me", role, state: "active" },
      { userId: "usr_alice", username: "alice", role: "owner", state: "active" },
    ],
  };
}

export function invitation(id: string, inviteeUserId: string): ChatInvitation {
  return {
    id,
    conversationId: "g1",
    title: "Launch",
    inviterUserId: "usr_alice",
    inviterUsername: "alice",
    inviteeUserId,
    inviteeUsername: null,
    memberCount: 2,
    hasExternalMembers: false,
    createdAt: T0,
    expiresAt: T0,
  };
}

const failed = () =>
  new ManagedRelay.ManagedRelayRequestFailedError({
    action: "call relay chat",
    cause: null,
    status: 500,
  });

/** Contact and group management on the channel (U4c), by the prefix of its types. */
const MANAGEMENT_TYPES = {
  has: (type: string) =>
    ["chat.contact-request.", "chat.contact.", "chat.group.", "chat.invitation."].some((prefix) =>
      type.startsWith(prefix),
    ) || type === "chat.block",
};

export const makeHarness = Effect.fn("ChatConversationsTest.makeHarness")(function* (input?: {
  readonly enabled?: boolean;
  readonly online?: boolean;
  /** The device's chat store; the default forgets everything. */
  readonly store?: ChatStoreFactory;
  /** The device's outbox of unsent messages; the default forgets everything. */
  readonly outbox?: ChatOutboxFactory;
  /** Runs the message channel's engine where this stage is. */
  readonly sync?: FwaiStage;
  /** The stage table the engine opens by; the default is the shipped one. */
  readonly syncStages?: Readonly<Record<string, FwaiStage>>;
}) {
  const account = yield* Ref.make("usr_me");
  /** The relay's side: one conversation between usr_me and usr_alice. */
  const messages = yield* Ref.make<ReadonlyArray<ChatMessage>>([]);
  const lastRead = yield* Ref.make(0);
  const failSends = yield* Ref.make(false);
  const sendGate = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(Option.none());
  /** A list read waits on this, when set, after it has read the relay for its account. */
  const listGate = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(Option.none());
  /** List reads that fail before the relay answers. */
  const failLists = yield* Ref.make(0);
  const online = yield* Ref.make(input?.online ?? true);
  const connectivityChanges = yield* PubSub.unbounded<"online" | "offline">();
  const calls = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
  const record = (call: string) => SubscriptionRef.update(calls, (all) => [...all, call]);
  /** Invitations waiting for usr_me, those usr_me sent into its group, and its groups. */
  const received = yield* Ref.make<ReadonlyArray<ChatInvitation>>([]);
  const sent = yield* Ref.make<ReadonlyArray<ChatInvitation>>([]);
  const groups = yield* Ref.make<ReadonlyArray<ChatConversationSummary>>([]);
  /** The group's AIs as the relay lists them; `failBots` makes the read fail. */
  const bots = yield* Ref.make<RelayChatBotsResponse>({ bots: [], deliveries: [], schedules: [] });
  const failBots = yield* Ref.make(false);
  /** The old read of the owner's cards fails. */
  const failCards = yield* Ref.make(false);
  /** The owner's cards as the relay lists them, read the old way or on the channel. */
  const botCards = yield* Ref.make<RelayChatBotPermissionRequestsResponse>({
    requests: [],
    silenced: [],
    pausedBotIds: [],
  });
  /** What the relay says of the AIs the next sends name. */
  const botMentions = yield* Ref.make<ReadonlyArray<ChatBotMentionOutcome>>([]);
  /** Edits and recalls the relay has counted. */
  const revision = yield* Ref.make(0);
  /** Hiding waits on this, when set, and then answers with `hiddenAnswer` when that is set. */
  const hiddenGate = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(Option.none());
  const hiddenAnswer = yield* Ref.make<Option.Option<ChatConversationSummary>>(Option.none());
  /** What `?hidden=1` lists, read before it waits on `hiddenListGate`. */
  const hiddenList = yield* Ref.make<ReadonlyArray<ChatConversationSummary>>([]);
  const hiddenListGate = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(Option.none());
  /** The main list's answer, when set, instead of the relay's own conversation. */
  const listAnswer = yield* Ref.make<Option.Option<ChatConversationSummary>>(Option.none());
  /** The person's own settings of the conversation, as the relay holds them. */
  const own = yield* Ref.make({ muted: false, hidden: false, readableFrom: 0, metaRevision: 0 });
  const currentSummary = Effect.gen(function* () {
    const all = yield* Ref.get(messages);
    const changed = yield* Ref.get(revision);
    const kept = yield* Ref.get(retainedFrom);
    const { muted, hidden, readableFrom, metaRevision } = yield* Ref.get(own);
    return {
      ...summary(all.at(-1)?.seq ?? 0, yield* Ref.get(lastRead)),
      muted,
      ...(changed === 0 ? {} : { revision: changed }),
      ...(kept === 1 ? {} : { retainedFrom: kept }),
      ...(hidden ? { hidden } : {}),
      ...(readableFrom === 0 ? {} : { readableFrom }),
      ...(metaRevision === 0 ? {} : { metaRevision }),
    };
  });
  const setOwn = (change: Partial<{ muted: boolean; hidden: boolean; readableFrom: number }>) =>
    Ref.update(own, (state) => ({ ...state, ...change, metaRevision: state.metaRevision + 1 }));
  /** The relay applies an edit (a body) or a recall (null) and counts it. */
  const change = (seq: number, body: string | null) =>
    Effect.gen(function* () {
      const next = (yield* Ref.get(revision)) + 1;
      yield* Ref.set(revision, next);
      yield* Ref.update(messages, (all) =>
        all.map((m) =>
          m.seq !== seq
            ? m
            : body === null
              ? {
                  ...m,
                  body: "",
                  revision: next,
                  recalled: { userId: m.authorId, username: m.authorUsername, at: T0 },
                }
              : { ...m, body, revision: next, editedAt: T0 },
        ),
      );
      return (yield* Ref.get(messages)).find((m) => m.seq === seq)!;
    });
  /** Delivery cursors the relay holds for usr_me, by conversation. */
  const delivered = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  /** The next group invitations read waits on this, when set (once). */
  const groupGate = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(Option.none());
  /** The next message read waits on this, when set (once). */
  const messagesGate = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(Option.none());
  /** The relay's `retainedFrom`, when it dropped a prefix. */
  const retainedFrom = yield* Ref.make(1);
  /** Attachments the relay no longer serves (expired, recalled, deleted). */
  const goneAttachments = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** When the relay's next attachment links expire. */
  const linkExpiresAt = yield* Ref.make("2999-01-01T00:00:00.000Z");
  /** The message channel: closed answers 404, as an older relay does. */
  const syncClosed = yield* Ref.make(false);
  /** The message channel's requests fail as a relay that answers 500. */
  const syncFailing = yield* Ref.make(false);
  /** Topics the relay lists as `unsupported`. */
  const syncUnsupported = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** Operation types the relay refuses as `unsupported`, as an older relay does. */
  const syncUnsupportedTypes = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** Responses to requests with operations that fail after the relay ran them. */
  const syncLoseAnswers = yield* Ref.make(0);
  /** Operations get no conclusion (the relay is busy); a closing one still does. */
  const syncHoldOperations = yield* Ref.make(false);
  /** Operation types the relay refuses, with the code it refuses them with. */
  const syncRefusals = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  /** The next sync request waits on this, when set (once), after it has read the relay. */
  const syncGate = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(Option.none());
  /** Conversations the relay answers `gone` for. */
  const syncGone = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** Conversations listed as usual whose messages the relay answers `gone` for. */
  const syncMessagesGone = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** The person's contacts as the relay lists them, and the event seq it hands out. */
  const contactIds = yield* Ref.make<ReadonlyArray<string>>([]);
  const eventSeq = yield* Ref.make(10);
  /**
   * fwai: answers each operation a sync request sends, in order, before its topics are read; an
   * operation it leaves undefined has no conclusion, and a failure loses the whole response. None
   * is answered by default.
   */
  const syncOperations = yield* Ref.make<
    (
      message: unknown,
    ) => Effect.Effect<
      RelayClientMessageResult | undefined,
      ManagedRelay.ManagedRelayRequestFailedError
    >
  >(() => Effect.undefined);
  /** Group roles the relay set for each member, through either path, in order. */
  const roleChanges = yield* Ref.make<ReadonlyArray<string>>([]);
  /**
   * Every operation the channel's requests carried, in order, whatever became of them; group AI
   * operations go to `syncOperations` instead.
   */
  const syncSent = yield* Ref.make<ReadonlyArray<{ readonly id: string; readonly type: string }>>(
    [],
  );
  /** The next sends on the channel are refused with this code, when set. */
  const syncSendRefusal = yield* Ref.make<Option.Option<string>>(Option.none());
  /** Each AI wake the relay started, by the message that named it. */
  const wakes = yield* Ref.make<ReadonlyArray<string>>([]);
  /** Every sync request and response, as sent. */
  const exchanges = yield* Ref.make<
    ReadonlyArray<{
      readonly request: RelayClientSyncRequest;
      readonly response: RelayClientSyncResponse;
    }>
  >([]);
  const fakeChatClient = {
    listChatBotPermissionRequests: () =>
      Effect.gen(function* () {
        yield* record("bot-permissions");
        if (yield* Ref.get(failCards)) return yield* failed();
        return yield* Ref.get(botCards);
      }),
    uploadChatAttachment: ({
      query,
      payload,
    }: {
      readonly query: { readonly name: string };
      readonly payload: Uint8Array;
    }) =>
      Effect.gen(function* () {
        yield* record(`upload:${query.name}`);
        const video = query.name.endsWith(".mp4");
        const image = query.name.endsWith(".png");
        return {
          attachment: {
            id: `up-${query.name}`,
            kind: image ? ("image" as const) : ("file" as const),
            name: query.name,
            mimeType: video ? "video/mp4" : image ? "image/png" : "text/plain",
            sizeBytes: payload.length,
          },
          expiresAt: "2999-01-01T00:00:00.000Z",
        };
      }),
    linkChatAttachments: ({
      payload,
    }: {
      readonly payload: { readonly ids: ReadonlyArray<string> };
    }) =>
      Effect.gen(function* () {
        yield* record(`links:${payload.ids.join(",")}`);
        const gone = yield* Ref.get(goneAttachments);
        const expiresAt = yield* Ref.get(linkExpiresAt);
        return {
          links: payload.ids
            .filter((id) => !gone.has(id))
            .map((id) => ({
              id,
              url: `https://relay.test/v1/chat/files/${id}`,
              expiresAt,
            })),
        };
      }),
    markChatDelivered: ({
      payload,
    }: {
      readonly payload: {
        readonly cursors: ReadonlyArray<{ conversationId: string; from: number; seq: number }>;
      };
    }) =>
      Effect.gen(function* () {
        yield* record(`delivered:${JSON.stringify(payload.cursors)}`);
        const next = new Map(yield* Ref.get(delivered));
        for (const cursor of payload.cursors) {
          next.set(
            cursor.conversationId,
            Math.max(next.get(cursor.conversationId) ?? 0, cursor.seq),
          );
        }
        yield* Ref.set(delivered, next);
        return {
          cursors: payload.cursors.map((cursor) => ({
            conversationId: cursor.conversationId,
            deliveredThrough: next.get(cursor.conversationId) ?? 0,
          })),
        };
      }),
    listChatConversations: ({ query }: { readonly query?: { readonly hidden?: string } }) =>
      Effect.gen(function* () {
        if (query?.hidden === "1") {
          // Older relays only: the engine reads hidden=all.
          yield* record("hidden-list");
          const answer = yield* Ref.get(hiddenList);
          const gate = yield* Ref.get(hiddenListGate);
          if (Option.isSome(gate)) yield* Deferred.await(gate.value);
          return { conversations: answer };
        }
        yield* record("list");
        if ((yield* Ref.get(failLists)) > 0) {
          yield* Ref.update(failLists, (n) => n - 1);
          return yield* failed();
        }
        // Each account sees its own conversation, as the relay answers for the token's account.
        const asked = yield* Ref.get(account);
        const fixed = yield* Ref.get(listAnswer);
        const answer = Option.isSome(fixed)
          ? fixed.value
          : asked === "usr_me"
            ? yield* currentSummary
            : { ...(yield* currentSummary), id: "c-other" };
        const gate = yield* Ref.get(listGate);
        if (Option.isSome(gate)) yield* Deferred.await(gate.value);
        return { conversations: [answer, ...(yield* Ref.get(groups))] };
      }),
    listChatMessages: ({ query }: { readonly query: RelayChatMessagesQuery }) =>
      Effect.gen(function* () {
        yield* record(`messages:${JSON.stringify(query)}`);
        const messagesWait = yield* Ref.getAndSet(messagesGate, Option.none());
        if (Option.isSome(messagesWait)) yield* Deferred.await(messagesWait.value);
        // The conversation is usr_me's: the relay answers any other account "not found".
        if ((yield* Ref.get(account)) !== "usr_me") {
          return yield* Effect.fail({ _tag: "RelayChatNotFoundError" as const });
        }
        const all = yield* Ref.get(messages);
        const limit = query.limit ?? 50;
        let page: ReadonlyArray<ChatMessage>;
        let hasMore: boolean;
        if (query.changedAfter !== undefined) {
          const rest = all
            .filter((m) => (m.revision ?? 0) > query.changedAfter!)
            .sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0));
          page = rest.slice(0, limit);
          hasMore = rest.length > limit;
        } else if (query.after !== undefined) {
          const kept = yield* Ref.get(retainedFrom);
          const rest = all.filter((m) => m.seq > query.after! && m.seq >= kept);
          page = rest.slice(0, limit);
          hasMore = rest.length > limit;
        } else {
          const kept = yield* Ref.get(retainedFrom);
          const held = all.filter((m) => m.seq >= kept);
          const rest =
            query.before === undefined ? held : held.filter((m) => m.seq < query.before!);
          page = rest.slice(-limit);
          hasMore = rest.length > limit;
        }
        return { messages: page, hasMore, conversation: yield* currentSummary };
      }),
    sendChatMessage: ({
      payload,
    }: {
      readonly payload: {
        readonly clientMessageId: string;
        readonly body: string;
        readonly mentions?: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
      };
    }) =>
      Effect.gen(function* () {
        yield* record(`send:${payload.clientMessageId}`);
        const gate = yield* Ref.get(sendGate);
        // Only the first send waits, so a later one could overtake it.
        if (Option.isSome(gate)) {
          yield* Ref.set(sendGate, Option.none());
          yield* Deferred.await(gate.value);
        }
        if (yield* Ref.get(failSends)) return yield* failed();
        return yield* storeMessage(payload);
      }),
    markChatRead: ({ payload }: { readonly payload: { readonly seq: number } }) =>
      Effect.gen(function* () {
        yield* record(`read:${payload.seq}`);
        yield* Ref.update(lastRead, (seq) => Math.max(seq, payload.seq));
        return { lastReadSeq: yield* Ref.get(lastRead) };
      }),
    editChatMessage: ({
      params,
      payload,
    }: {
      readonly params: { readonly seq: number };
      readonly payload: { readonly body: string };
    }) =>
      record(`edit:${params.seq}`).pipe(
        Effect.andThen(change(params.seq, payload.body)),
        Effect.map((message) => ({ message })),
      ),
    deleteChatMessage: ({ params }: { readonly params: { readonly seq: number } }) =>
      record(`delete:${params.seq}`).pipe(
        Effect.andThen(change(params.seq, null)),
        Effect.map((message) => ({ message })),
      ),
    setChatHidden: ({ payload }: { readonly payload: { readonly hidden: boolean } }) =>
      Effect.gen(function* () {
        yield* record(`hidden:${payload.hidden}`);
        const gate = yield* Ref.get(hiddenGate);
        if (Option.isSome(gate)) yield* Deferred.await(gate.value);
        const answer = yield* Ref.get(hiddenAnswer);
        return {
          conversation: Option.isSome(answer)
            ? answer.value
            : { ...(yield* currentSummary), hidden: payload.hidden },
        };
      }),
    setChatMuted: ({ payload }: { readonly payload: { readonly muted: boolean } }) =>
      Effect.gen(function* () {
        yield* record(`muted:${payload.muted}`);
        yield* setOwn({ muted: payload.muted });
        return { conversation: yield* currentSummary };
      }),
    clearChatConversation: () =>
      Effect.gen(function* () {
        yield* record("clear");
        const last = (yield* Ref.get(messages)).at(-1)?.seq ?? 0;
        yield* setOwn({ hidden: true, readableFrom: last + 1 });
        return { conversation: yield* currentSummary };
      }),
    getChatConversation: ({ params }: { readonly params: { readonly id: string } }) =>
      record(`get:${params.id}`).pipe(
        Effect.andThen(currentSummary),
        Effect.map((conversation) => ({ conversation: { ...conversation, id: params.id } })),
      ),
    listChatContacts: () =>
      record("contacts").pipe(
        Effect.andThen(Ref.get(contactIds)),
        Effect.map((ids) => ({ contacts: ids.map(contactOf) })),
      ),
    listChatBlocks: () => record("blocks").pipe(Effect.as({ blocks: [] })),
    // Contact requests have their own tests; read with invitations, unrecorded here.
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () =>
      Effect.gen(function* () {
        yield* record("invitations");
        return { invitations: yield* Ref.get(received) };
      }),
    acceptChatInvitation: ({ params }: { readonly params: { readonly invitationId: string } }) =>
      Effect.gen(function* () {
        yield* record(`accept:${params.invitationId}`);
        yield* Ref.update(received, (all) => all.filter((it) => it.id !== params.invitationId));
        const joined = { ...groupSummary("member"), id: "g-joined" };
        yield* Ref.update(groups, (all) => [...all, joined]);
        return { conversation: joined };
      }),
    declineChatInvitation: ({ params }: { readonly params: { readonly invitationId: string } }) =>
      Effect.gen(function* () {
        yield* record(`decline:${params.invitationId}`);
        yield* Ref.update(received, (all) => all.filter((it) => it.id !== params.invitationId));
        return { invitations: yield* Ref.get(received) };
      }),
    listChatGroupInvitations: ({ params }: { readonly params: { readonly id: string } }) =>
      record(`group-invitations:${params.id}`).pipe(
        Effect.andThen(Ref.getAndSet(groupGate, Option.none())),
        Effect.flatMap((wait) => (Option.isSome(wait) ? Deferred.await(wait.value) : Effect.void)),
        Effect.andThen(Ref.get(sent)),
        Effect.map((invitations) => ({ invitations })),
      ),
    listChatGroupLinks: ({ params }: { readonly params: { readonly id: string } }) =>
      record(`group-links:${params.id}`).pipe(Effect.as({ links: [] })),
    listChatBots: () =>
      Effect.gen(function* () {
        if (yield* Ref.get(failBots)) return yield* failed();
        return yield* Ref.get(bots);
      }),
    updateChatBot: ({
      params,
      payload,
    }: {
      readonly params: { readonly botId: string };
      readonly payload: { readonly paused?: boolean };
    }) =>
      Effect.gen(function* () {
        yield* record(`update-bot:${params.botId}:${JSON.stringify(payload)}`);
        yield* Ref.update(bots, (state) => ({
          ...state,
          bots: state.bots.map((bot) =>
            bot.id === params.botId && payload.paused !== undefined
              ? { ...bot, status: payload.paused ? ("paused" as const) : ("active" as const) }
              : bot,
          ),
        }));
        return yield* Ref.get(bots);
      }),
    setChatBotCap: ({
      payload,
    }: {
      readonly payload: { readonly cap: ReadonlyArray<ChatGroupPermission> | null };
    }) =>
      Effect.gen(function* () {
        yield* Ref.update(bots, (state) => ({ ...state, botCap: payload.cap }));
        return yield* Ref.get(bots);
      }),
    stopChatBotChain: ({ params }: { readonly params: { readonly chainId: string } }) =>
      Effect.gen(function* () {
        yield* record(`stop-chain:${params.chainId}`);
        yield* Ref.update(bots, (state) => ({
          ...state,
          deliveries: state.deliveries.filter((it) => it.chainId !== params.chainId),
        }));
        return yield* Ref.get(bots);
      }),
    inviteChatContacts: ({
      payload,
    }: {
      readonly payload: { readonly userIds: ReadonlyArray<string> };
    }) =>
      Effect.gen(function* () {
        yield* record(`invite:${payload.userIds.join(",")}`);
        const results = payload.userIds.map((userId) => ({
          userId,
          outcome: userId === "usr_new" ? ("unknown_account" as const) : ("invited" as const),
        }));
        const added = results
          .filter((it) => it.outcome === "invited")
          .map((it) => invitation(`inv-${it.userId}`, it.userId));
        yield* Ref.update(sent, (all) => [...all, ...added]);
        return { results, invitations: yield* Ref.get(sent) };
      }),
    setChatMemberRole: ({
      params,
      payload,
    }: {
      readonly params: { readonly id: string; readonly userId: string };
      readonly payload: { readonly role: string };
    }) =>
      Effect.gen(function* () {
        yield* record(`role:${params.userId}:${payload.role}`);
        yield* Ref.update(roleChanges, (all) => [...all, `${params.userId}:${payload.role}`]);
        return { conversation: groupSummary("owner") };
      }),
    leaveChatGroup: ({ params }: { readonly params: { readonly id: string } }) =>
      Effect.gen(function* () {
        yield* record(`leave:${params.id}`);
        const left: ChatConversationSummary = {
          ...groupSummary("member"),
          id: params.id,
          seq: 3,
          state: "left",
          canSend: false,
          readonlyReason: "left",
        };
        yield* Ref.update(groups, (all) => all.map((it) => (it.id === params.id ? left : it)));
        return { conversation: left };
      }),
  };
  /** The relay stores a message once per client id; a new one wakes the AIs it names. */
  const storeMessage = (payload: {
    readonly clientMessageId: string;
    readonly body: string;
    readonly mentions?: ReadonlyArray<{ readonly kind: string; readonly id: string }> | undefined;
  }): Effect.Effect<{
    readonly message: ChatMessage;
    readonly created: boolean;
    readonly botMentions?: ReadonlyArray<ChatBotMentionOutcome>;
  }> =>
    Effect.gen(function* () {
      const all = yield* Ref.get(messages);
      const existing = all.find((m) => m.clientMessageId === payload.clientMessageId);
      if (existing) return { message: existing, created: false };
      const sent = message(all.length + 1, "usr_me", payload.body, payload.clientMessageId);
      yield* Ref.set(messages, [...all, sent]);
      yield* Ref.set(lastRead, sent.seq);
      if ((payload.mentions ?? []).some((mention) => mention.kind === "bot")) {
        yield* Ref.update(wakes, (all) => [...all, payload.clientMessageId]);
      }
      const mentioned = yield* Ref.get(botMentions);
      return {
        message: sent,
        created: true,
        ...(mentioned.length > 0 ? { botMentions: mentioned } : {}),
      };
    });
  /** A `chat.send` on the channel, as the relay's handler runs it. */
  const sendOnChannel = (raw: unknown) =>
    Effect.gen(function* () {
      const sent = raw as {
        readonly id: string;
        readonly type: string;
        readonly key: string;
        readonly ttlSeconds: number;
        readonly body: ChatSendBody;
      };
      yield* record(`sync-send:${sent.body.clientMessageId}`);
      if ((yield* Ref.get(syncUnsupportedTypes)).has(sent.type)) {
        return { id: sent.id, refused: "unsupported" } as RelayClientMessageResult;
      }
      const earlier = (yield* Ref.get(messages)).find(
        (m) => m.clientMessageId === sent.body.clientMessageId,
      );
      if (earlier !== undefined) {
        return { id: sent.id, data: { seq: earlier.seq } } as RelayClientMessageResult;
      }
      if (sent.ttlSeconds === 0) {
        return { id: sent.id, refused: "expired" } as RelayClientMessageResult;
      }
      const refusal = yield* Ref.get(syncSendRefusal);
      if (Option.isSome(refusal)) {
        return { id: sent.id, refused: refusal.value } as RelayClientMessageResult;
      }
      if ((yield* Ref.get(account)) !== "usr_me" || sent.key !== CONVERSATION) {
        return { id: sent.id, refused: "not_found" } as RelayClientMessageResult;
      }
      const stored = yield* storeMessage(sent.body);
      return {
        id: sent.id,
        data: {
          seq: stored.message.seq,
          ...(stored.botMentions === undefined ? {} : { botMentions: stored.botMentions }),
        },
      } as RelayClientMessageResult;
    });
  /** Each operation's conclusion by message id, as the relay's receipts keep it. */
  const receipts = new Map<string, RelayClientMessageResult>();
  /** Operations the relay ran, by type, however often each was sent. */
  const ran = yield* Ref.make<ReadonlyArray<string>>([]);
  /** One operation's run on the relay's state; null is no conclusion (sent again). */
  const runOperation = (sent: {
    readonly id: string;
    readonly type: string;
    readonly body: never;
  }): Effect.Effect<Omit<RelayClientMessageResult, "id"> | null> =>
    Effect.gen(function* () {
      yield* Ref.update(ran, (all) => [...all, sent.type]);
      const body = sent.body as {
        readonly seq: number;
        readonly body: string;
        readonly hidden: boolean;
        readonly muted: boolean;
        readonly cursors: ReadonlyArray<{ conversationId: string; from: number; seq: number }>;
        readonly conversationId: string;
        readonly userId: string;
        readonly role: string;
        readonly invitationId: string;
      };
      switch (sent.type) {
        case "chat.edit":
          yield* record(`edit:${body.seq}`);
          yield* change(body.seq, body.body);
          return {};
        case "chat.recall":
          yield* record(`delete:${body.seq}`);
          yield* change(body.seq, null);
          return {};
        case "chat.hide":
          yield* record(`hidden:${body.hidden}`);
          yield* setOwn({ hidden: body.hidden });
          return {};
        case "chat.mute":
          yield* record(`muted:${body.muted}`);
          yield* setOwn({ muted: body.muted });
          return {};
        case "chat.clear": {
          yield* record("clear");
          const last = (yield* Ref.get(messages)).at(-1)?.seq ?? 0;
          yield* setOwn({ hidden: true, readableFrom: last + 1 });
          return {};
        }
        case "chat.read":
          return {
            data: yield* fakeChatClient.markChatRead({ payload: { seq: body.seq } }),
          };
        case "chat.delivered":
          return {
            data: yield* fakeChatClient.markChatDelivered({ payload: { cursors: body.cursors } }),
          };
        case "chat.group.role":
          yield* Ref.update(roleChanges, (all) => [...all, `${body.userId}:${body.role}`]);
          return {};
        case "chat.group.leave":
          yield* fakeChatClient.leaveChatGroup({ params: { id: body.conversationId } });
          return {};
        case "chat.invitation.accept": {
          const { conversation } = yield* fakeChatClient.acceptChatInvitation({
            params: { invitationId: body.invitationId },
          });
          return { data: { conversationId: conversation.id } };
        }
        default:
          // Contact and group management the tests do not look into: accepted as it is.
          return MANAGEMENT_TYPES.has(sent.type)
            ? {}
            : { refused: RelayMessageRefusal.unsupported };
      }
    });
  /** The relay's side of the clients' message channel, over the same state as the endpoints. */
  const syncClientMessages = ({ payload }: { readonly payload: RelayClientSyncRequest }) =>
    Effect.gen(function* () {
      yield* record(`sync:${payload.have.map((item) => item.topic).join(",")}`);
      if (yield* Ref.get(syncClosed)) {
        // As the relay declares its 404, decoded by the API client.
        return yield* new RelayClientSyncClosedError({});
      }
      if (yield* Ref.get(syncFailing)) return yield* failed();
      // `send` before `have`, in order; a key waits for its head to have a conclusion.
      const results: Array<RelayClientMessageResult> = [];
      const blocked = new Set<string>();
      const unsupportedTypes = yield* Ref.get(syncUnsupportedTypes);
      const answer = yield* Ref.get(syncOperations);
      for (const raw of payload.send) {
        // Group AI management answers through `syncOperations`.
        if ((raw as { readonly type: string }).type.startsWith("chat.bot.")) {
          const result = yield* answer(raw);
          if (result !== undefined) results.push(result);
          continue;
        }
        const sent = raw as {
          readonly id: RelayClientMessageResult["id"];
          readonly type: string;
          readonly key: string;
          readonly ttlSeconds: number;
          readonly body: never;
        };
        yield* record(`op:${sent.type}:${sent.ttlSeconds === 0 ? "close" : "send"}`);
        yield* Ref.update(syncSent, (all) => [...all, { id: sent.id, type: sent.type }]);
        if (blocked.has(sent.key)) continue;
        // A send keeps no receipt: it finds an earlier one by its client message id.
        if (sent.type === ChatSendOperation.type) {
          results.push(yield* sendOnChannel(raw));
          continue;
        }
        const known = receipts.get(sent.id);
        if (known !== undefined) {
          results.push(known);
          continue;
        }
        if (unsupportedTypes.has(sent.type)) {
          results.push({ id: sent.id, refused: RelayMessageRefusal.unsupported });
          continue;
        }
        const refusal = (yield* Ref.get(syncRefusals)).get(sent.type);
        const outcome =
          sent.ttlSeconds === 0
            ? { refused: RelayMessageRefusal.expired }
            : (yield* Ref.get(syncHoldOperations))
              ? null
              : refusal !== undefined
                ? { refused: refusal }
                : yield* runOperation(sent);
        if (outcome === null) {
          blocked.add(sent.key);
          continue;
        }
        const result = { id: sent.id, ...outcome };
        receipts.set(sent.id, result);
        results.push(result);
      }
      // The relay ran what it could, and its answer is lost on the way back.
      if ((yield* Ref.get(syncLoseAnswers)) > 0 && payload.send.length > 0) {
        yield* Ref.update(syncLoseAnswers, (n) => n - 1);
        return yield* failed();
      }
      const unsupported = yield* Ref.get(syncUnsupported);
      const gone = yield* Ref.get(syncGone);
      const receive: Array<RelayClientReceive> = [];
      const pending: Array<{ readonly topic: string; readonly key: string }> = [];
      const listed = (): Effect.Effect<ReadonlyArray<ChatConversationSummary>> =>
        Effect.gen(function* () {
          const fixed = yield* Ref.get(listAnswer);
          // Each account sees its own conversation, as the list endpoint answers.
          const own = Option.isSome(fixed)
            ? fixed.value
            : (yield* Ref.get(account)) === "usr_me"
              ? yield* currentSummary
              : { ...(yield* currentSummary), id: "c-other" };
          return [own, ...(yield* Ref.get(groups))].filter((it) => !gone.has(it.id));
        });
      const whole = (topic: string, key: string, have: unknown, body: unknown, digest: unknown) => {
        const pos = JSON.stringify(digest);
        if (have !== pos) receive.push({ topic, key, pos, body });
      };
      for (const item of payload.have) {
        if (unsupported.has(item.topic)) continue;
        switch (item.topic) {
          case ChatConversationsTopic.topic: {
            const list = yield* listed();
            whole(item.topic, item.key, item.pos, { conversations: list }, list);
            break;
          }
          case ChatContactsTopic.topic: {
            const seq = yield* Ref.updateAndGet(eventSeq, (n) => n + 1);
            const value = {
              contacts: (yield* Ref.get(contactIds)).map(contactOf),
              blocks: [],
              contactRequests: { incoming: [], outgoing: [] },
            };
            whole(item.topic, item.key, item.pos, { eventSeq: seq, ...value }, value);
            break;
          }
          case ChatInvitationsTopic.topic: {
            const seq = yield* Ref.updateAndGet(eventSeq, (n) => n + 1);
            const value = yield* Ref.get(received);
            whole(item.topic, item.key, item.pos, { eventSeq: seq, invitations: value }, value);
            break;
          }
          case ChatGroupTopic.topic: {
            const value = {
              links: [],
              invitations: yield* Ref.get(sent),
              bots: yield* Ref.get(bots),
            };
            whole(item.topic, item.key, item.pos, { metaRevision: 0, ...value }, value);
            break;
          }
          case ChatBotPermissionsTopic.topic: {
            const value = yield* Ref.get(botCards);
            whole(item.topic, item.key, item.pos, value, value);
            break;
          }
          case ChatMessagesTopic.topic: {
            if (
              gone.has(item.key) ||
              (yield* Ref.get(syncMessagesGone)).has(item.key) ||
              (yield* Ref.get(account)) !== "usr_me"
            ) {
              receive.push({ topic: item.topic, key: item.key, gone: true });
              break;
            }
            const conversation =
              (yield* listed()).find((it) => it.id === item.key) ?? (yield* currentSummary);
            const all = item.key === CONVERSATION ? yield* Ref.get(messages) : [];
            const kept = yield* Ref.get(retainedFrom);
            const pos = item.pos as RelayClientIncrementalPos | undefined;
            if (pos === undefined) {
              const held = all.filter((m) => m.seq >= kept);
              receive.push({
                topic: item.topic,
                key: item.key,
                pos: { after: conversation.seq, changedAfter: 0 },
                body: {
                  conversation,
                  newest: { messages: held.slice(-50), hasMore: held.length > 50 },
                },
              });
              break;
            }
            const ahead = all.filter((m) => m.seq > pos.after && m.seq >= kept);
            const changed = all
              .filter((m) => (m.revision ?? 0) > pos.changedAfter)
              .sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0));
            const forward = conversation.seq > pos.after;
            const changes = (conversation.revision ?? 0) > pos.changedAfter;
            if (!forward && !changes) break;
            const forwardPage = ahead.slice(0, 200);
            receive.push({
              topic: item.topic,
              key: item.key,
              pos: { after: conversation.seq, changedAfter: conversation.revision ?? 0 },
              body: {
                conversation,
                ...(forward
                  ? {
                      forward: {
                        after: pos.after,
                        messages: forwardPage,
                        hasMore: ahead.length > 200,
                      },
                    }
                  : {}),
                ...(changes
                  ? {
                      changes: {
                        after: pos.changedAfter,
                        reached: conversation.revision ?? 0,
                        messages: changed,
                        hasMore: false,
                      },
                    }
                  : {}),
              },
            });
            if (ahead.length > 200) pending.push({ topic: item.topic, key: item.key });
            break;
          }
        }
      }
      const gate = yield* Ref.getAndSet(syncGate, Option.none());
      if (Option.isSome(gate)) yield* Deferred.await(gate.value);
      const response: RelayClientSyncResponse = {
        results,
        receive,
        unsupported: [...new Set(payload.have.map((item) => item.topic))].filter((topic) =>
          unsupported.has(topic),
        ),
        pending,
      };
      yield* Ref.update(exchanges, (all) => [...all, { request: payload, response }]);
      return response;
    });
  const syncClient = { syncClientMessages };
  const relay = {
    chatCall: (call: {
      readonly request: {
        readonly call: (client: never, headers: unknown) => Effect.Effect<unknown, never>;
        readonly group?: string;
      };
    }) =>
      call.request.call(
        (call.request.group === "fwaiClientSync" ? syncClient : fakeChatClient) as never,
        {
          authorization: "DPoP t",
          dpop: "p",
        },
      ),
  } as unknown as ManagedRelay.ManagedRelayClient["Service"];
  const preferences = yield* SubscriptionRef.make<RelayChat.RelayChatPreferencesState>({
    ...RelayChat.EMPTY_RELAY_CHAT_PREFERENCES_STATE,
    enabled: input?.enabled ?? true,
    loaded: true,
    ready: true,
    signedIn: true,
    accountId: "usr_me",
  });
  const chatChanges = yield* PubSub.unbounded<RelaySharedThreads.ChatChange>();
  const session = ClientCapabilities.CloudSession.of({
    identity: Ref.get(account).pipe(Effect.map((accountId) => Option.some({ accountId }))),
    clerkToken: Ref.get(account).pipe(Effect.map((accountId) => `token-${accountId}`)),
  });
  const connectivity = Connectivity.Connectivity.of({
    status: Ref.get(online).pipe(Effect.map((up) => (up ? "online" : "offline"))),
    changes: Stream.fromPubSub(connectivityChanges),
  });
  const layerSync =
    input?.sync === undefined
      ? Layer.empty
      : FwaiClientSync.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
              Layer.succeed(ClientCapabilities.CloudSession, session),
              Layer.succeed(Connectivity.Connectivity, connectivity),
              Layer.succeed(FwaiClientSync.ClientSyncEnvironment, input.sync),
              Layer.succeed(
                FwaiClientSync.ClientSyncFeatureStages,
                input.syncStages ?? FWAI_FEATURE_STAGES,
              ),
            ),
          ),
        );
  const layer = RelayChatConversations.layer.pipe(
    Layer.provideMerge(layerSync),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
        Layer.succeed(RelaySharedThreadsService, {
          chatChanges,
        } as unknown as RelaySharedThreadsService["Service"]),
        Layer.succeed(RelayChat.RelayChat, {
          preferences,
        } as unknown as RelayChat.RelayChat["Service"]),
        Layer.succeed(ClientCapabilities.CloudSession, session),
        ...(input?.store === undefined ? [] : [Layer.succeed(FwaiChatStore, input.store)]),
        ...(input?.outbox === undefined ? [] : [Layer.succeed(FwaiChatOutbox, input.outbox)]),
        Layer.succeed(Connectivity.Connectivity, connectivity),
      ),
    ),
  );
  /** Another device or person writes to the relay, then the push channel hints. */
  const receive = (body: string) =>
    Effect.gen(function* () {
      const all = yield* Ref.get(messages);
      const incoming = message(all.length + 1, "usr_alice", body, null);
      yield* Ref.set(messages, [...all, incoming]);
      yield* PubSub.publish(chatChanges, {
        type: "chat-changed",
        conversationId: CONVERSATION,
        seq: incoming.seq,
      });
    });
  /** Someone on another device edits or recalls; the push channel hints. */
  const changeRemotely = (seq: number, body: string | null) =>
    change(seq, body).pipe(
      Effect.andThen(
        PubSub.publish(chatChanges, { type: "chat-changed", conversationId: CONVERSATION }),
      ),
    );
  return {
    layer,
    syncClosed,
    syncFailing,
    syncUnsupported,
    syncUnsupportedTypes,
    syncLoseAnswers,
    syncHoldOperations,
    syncRefusals,
    /** The relay's side of the channel, for a request that arrives late. */
    relaySync: syncClientMessages,
    ran,
    own,
    syncGate,
    syncGone,
    syncOperations,
    syncSent,
    roleChanges,
    syncMessagesGone,
    syncSendRefusal,
    wakes,
    contactIds,
    eventSeq,
    exchanges,
    delivered,
    retainedFrom,
    goneAttachments,
    linkExpiresAt,
    messagesGate,
    groupGate,
    messages,
    revision,
    hiddenGate,
    hiddenAnswer,
    hiddenList,
    hiddenListGate,
    listAnswer,
    change,
    changeRemotely,
    lastRead,
    failSends,
    sendGate,
    calls,
    preferences,
    account,
    online,
    connectivityChanges,
    failLists,
    listGate,
    chatChanges,
    receive,
    received,
    sent,
    groups,
    bots,
    failBots,
    failCards,
    botCards,
    botMentions,
  };
});

export function bot(id: string, status: ChatBot["status"] = "active"): ChatBot {
  return {
    id,
    conversationId: "g1",
    name: id === "b1" ? "Reviewer" : "Builder",
    ownerUserId: "usr_me",
    ownerUsername: "me",
    environmentId: "env-1" as ChatBot["environmentId"],
    threadId: `thread-${id}` as ChatBot["threadId"],
    status,
    pausedReason: status === "paused" ? "owner" : null,
    policy: {
      mentionPolicy: "all_members",
      selectedUserIds: [],
      runtimeModeCeiling: null,
      allowSchedules: true,
    },
    createdSeq: 1,
    lastReplySeq: null,
    createdAt: T0,
  };
}

export const service = RelayChatConversations.RelayChatConversations.pipe(
  Effect.map((chat) => chat),
);

/** Waits until the state satisfies the predicate; the service works on forked fibers. */
export const until = <A>(
  ref: SubscriptionRef.SubscriptionRef<A>,
  predicate: (value: A) => boolean,
) =>
  SubscriptionRef.changes(ref).pipe(
    Stream.filter(predicate),
    Stream.take(1),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

/** Keeps a conversation open, as a screen showing it does, and returns its latest state. */
export const watch = Effect.fn("ChatConversationsTest.watch")(function* (conversationId: string) {
  const chat = yield* service;
  const latest = yield* SubscriptionRef.make(RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE);
  yield* chat.timeline(conversationId).pipe(
    Stream.runForEach((state) => SubscriptionRef.set(latest, state)),
    Effect.forkScoped,
  );
  return latest;
});
