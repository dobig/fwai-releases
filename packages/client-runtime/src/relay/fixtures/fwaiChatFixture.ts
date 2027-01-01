// fwai: chat from memory for dev builds. Stands in for the relay's RelayChat and
// RelayChatConversations with the conversations in fwaiChatFixtureData.ts: no account, no relay,
// no local history. Sends, replies, recalls and reads change memory only. Apps load it with a
// dynamic import behind their dev-build check, so production bundles never contain it.
import {
  CHAT_ATTACHMENT_IMAGE_TYPES,
  CHAT_ATTACHMENT_VIDEO_TYPES,
  type ChatAttachmentLink,
  type ChatContact,
  type ChatConversationSummary,
  type ChatParticipant,
  type ChatSystemEvent,
  type ChatMention,
  type ChatMessage,
  type ChatMessageAttachment,
  chatAttachmentExtension,
  chatBotGrantFromPolicy,
  chatBotPolicyFieldsOf,
  chatBotScheduleOncePassed,
  chatBotUnconfirmedHighRisk,
  RelayChatBotRefusedError,
} from "@t3tools/contracts";
import { RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS } from "@t3tools/contracts/fwai/relayApi";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RelayChat from "../chat.ts";
import * as RelayChatConversations from "../chatConversations.ts";
import {
  chatFixtureData,
  type ChatFixtureOwnBotThread,
  chatFixturePreview,
  FIXTURE_IMAGES,
  FIXTURE_DM_BOB_ID,
  FIXTURE_SELF_ID,
  FIXTURE_SELF_NAME,
} from "./fwaiChatFixtureData.ts";
import { FwaiChatLayerOverride } from "../fwaiChatLayer.ts";
import {
  ClientOperationOffline,
  ClientOperationUnknown,
} from "../fwaiSync/clientOperationErrors.ts";
import { ManagedRelayRequestFailedError } from "../managedRelay.ts";
import { PersonalAgentLayerOverride } from "../personalAgent.ts";
import * as FwaiChatBotFixture from "./fwaiChatBotFixture.ts";
import * as PersonalAgentFixture from "./fwaiPersonalAgentFixture.ts";

export { FIXTURE_DM_ID, FIXTURE_GROUP_ID, FIXTURE_SELF_ID } from "./fwaiChatFixtureData.ts";
export { chatFixtureConfirmCards } from "./fwaiConfirmCardFixture.ts";

export interface ChatFixtureOptions {
  /**
   * The platform's scope for attachments shown from memory (web: a blob URL scope, mobile: a
   * temp directory scope), as its chat store would hand out.
   */
  readonly attachmentScope?: object;
  /** Puts your own AI (Planner) on this thread, so its owner-only model shows. */
  readonly ownBotThread?: ChatFixtureOwnBotThread | undefined;
  /** The personal agent and shares: where a share points, the relay's age, going offline. */
  readonly personalAgent?: Omit<PersonalAgentFixture.PersonalAgentFixtureOptions, "ownBotThread">;
  /** Contact and group changes never hear back, so they end "unknown". */
  readonly managementUnanswered?: boolean;
  /**
   * Whether the device has a network now (web: the browser's); with `offlineAfterSeconds` it has
   * none from then on. Without one, the person's own operations and contact and group changes
   * find no network.
   */
  readonly online?: Effect.Effect<boolean>;
}

const notInFixture = () =>
  new ManagedRelayRequestFailedError({
    action: "call relay chat",
    cause: new Error("The chat fixture does not do this."),
  });

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function bytesOf(encoded: string): Uint8Array {
  const binary = atob(encoded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function mimeTypeOf(name: string): { readonly kind: "image" | "file"; readonly mimeType: string } {
  const extension = chatAttachmentExtension(name);
  const image = (CHAT_ATTACHMENT_IMAGE_TYPES as Record<string, string>)[extension];
  if (image !== undefined) return { kind: "image", mimeType: image };
  const video = (CHAT_ATTACHMENT_VIDEO_TYPES as Record<string, string>)[extension];
  return { kind: "file", mimeType: video ?? "application/octet-stream" };
}

const make = Effect.fn("FwaiChatFixture.make")(function* (options: ChatFixtureOptions) {
  const nowMs = yield* Clock.currentTimeMillis;
  const offlineAfter = options.personalAgent?.offlineAfterSeconds;
  const online = Effect.flatMap(Clock.currentTimeMillis, (at) =>
    offlineAfter !== undefined && at - nowMs >= offlineAfter * 1_000
      ? Effect.succeed(false)
      : (options.online ?? Effect.succeed(true)),
  );
  /**
   * A person's own operation as the message channel answers it: no network says so at once, and
   * muting Bob never hears back, so "Result unknown" shows after a minute and nothing changes.
   */
  const operation = <A, E>(
    effect: Effect.Effect<A, E>,
    unanswered = false,
  ): Effect.Effect<A, E | ClientOperationOffline | ClientOperationUnknown> =>
    Effect.flatMap(
      online,
      (up): Effect.Effect<A, E | ClientOperationOffline | ClientOperationUnknown> =>
        !up
          ? Effect.fail(new ClientOperationOffline())
          : unanswered
            ? Effect.sleep(`${RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS} seconds`).pipe(
                Effect.andThen(Effect.fail(new ClientOperationUnknown())),
              )
            : effect,
    );
  const data = chatFixtureData(nowMs, options.ownBotThread);
  const isoNow = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const preferences = yield* SubscriptionRef.make<RelayChat.RelayChatPreferencesState>({
    ...RelayChat.EMPTY_RELAY_CHAT_PREFERENCES_STATE,
    enabled: true,
    loaded: true,
    ready: true,
    signedIn: true,
    accountId: FIXTURE_SELF_ID,
  });
  const conversations = yield* SubscriptionRef.make<RelayChatConversations.ChatConversationsState>({
    ...RelayChatConversations.EMPTY_CHAT_CONVERSATIONS_STATE,
    conversations: data.summaries,
    unsent: new Map(
      [...data.unsent].flatMap(([id, list]) => {
        const failed = list.filter((unsent) => unsent.status === "failed").length;
        return failed === 0 ? [] : [[id, failed] as const];
      }),
    ),
    loaded: true,
  });
  const timelines = yield* SubscriptionRef.make<
    ReadonlyMap<string, RelayChatConversations.ChatTimelineState>
  >(
    new Map(
      data.summaries.map((summary) => {
        const messages = data.messages.get(summary.id) ?? [];
        return [
          summary.id,
          {
            ...RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE,
            messages,
            pending: (data.unsent.get(summary.id) ?? []).map(
              (unsent): RelayChatConversations.ChatPendingMessage => ({
                clientMessageId: unsent.clientMessageId,
                body: unsent.body,
                mentions: [],
                createdAt: unsent.createdAt,
                status: unsent.status,
                failure: unsent.status === "failed" ? "failed" : null,
                queued: true,
                ...(unsent.maybeSent ? { maybeSent: true } : {}),
              }),
            ),
            syncedSeq: summary.seq,
            syncedRevision: summary.revision ?? 0,
            hintedSeq: summary.seq,
            loaded: true,
          },
        ];
      }),
    ),
  );
  const groups = yield* SubscriptionRef.make<
    ReadonlyMap<string, RelayChatConversations.ChatGroupState>
  >(
    new Map(
      data.summaries
        .filter((summary) => summary.kind === "group")
        .map((summary) => [
          summary.id,
          {
            ...RelayChatConversations.EMPTY_CHAT_GROUP_STATE,
            bots: data.bots.filter((bot) => bot.conversationId === summary.id),
            schedules: data.schedules,
            failedDeliveries: data.failedDeliveries,
            deliveries: data.deliveries,
            permissionRequests: data.permissionRequests.filter(
              (card) => card.conversationId === summary.id,
            ),
            loaded: true,
          },
        ]),
    ),
  );
  const loadedEmpty = <A extends { readonly loaded: boolean }>(empty: A): A => ({
    ...empty,
    loaded: true,
  });
  const contacts = yield* SubscriptionRef.make(
    loadedEmpty(RelayChatConversations.EMPTY_CHAT_CONTACTS_STATE),
  );
  const invitations = yield* SubscriptionRef.make<RelayChatConversations.ChatInvitationsState>({
    ...loadedEmpty(RelayChatConversations.EMPTY_CHAT_INVITATIONS_STATE),
    invitations: data.invitations.map((preview) => preview.invitation),
  });
  const contactRequests = yield* SubscriptionRef.make({
    ...loadedEmpty(RelayChatConversations.EMPTY_CHAT_CONTACT_REQUESTS_STATE),
    ...data.contactRequests,
  });
  const hiddenConversations = yield* SubscriptionRef.make(
    loadedEmpty(RelayChatConversations.EMPTY_CHAT_HIDDEN_CONVERSATIONS_STATE),
  );
  const botsRevision = yield* SubscriptionRef.make(0);
  const localHistory = yield* SubscriptionRef.make<RelayChatConversations.ChatLocalHistoryState>({
    accountId: FIXTURE_SELF_ID,
    present: false,
    persistent: false,
    closedElsewhere: false,
    generation: 0,
  });

  const files = new Map<string, Uint8Array>(
    Object.entries(FIXTURE_IMAGES).map(([id, encoded]) => [id, bytesOf(encoded)]),
  );
  /** Opened attachments: shown from "this device" afterwards, as a real store keeps them. */
  const kept = new Set<string>();
  let nextId = 0;
  const newId = (prefix: string) => `fixture-${prefix}-${++nextId}`;

  const updateSummary = (
    id: string,
    change: (summary: ChatConversationSummary) => ChatConversationSummary,
  ) =>
    SubscriptionRef.update(conversations, (state) => ({
      ...state,
      conversations: state.conversations
        .map((summary) => (summary.id === id ? change(summary) : summary))
        .sort((a, b) => (a.updatedAt === b.updatedAt ? 0 : a.updatedAt < b.updatedAt ? 1 : -1)),
    }));
  const updateMessages = (
    id: string,
    change: (messages: ReadonlyArray<ChatMessage>) => ReadonlyArray<ChatMessage>,
  ) =>
    SubscriptionRef.update(timelines, (map) => {
      const timeline = map.get(id);
      if (timeline === undefined) return map;
      const next = new Map(map);
      const messages = change(timeline.messages);
      const seq = messages.at(-1)?.seq ?? 0;
      next.set(id, { ...timeline, messages, syncedSeq: seq, hintedSeq: seq });
      return next;
    });
  /** Takes an unsent message off its conversation; what it was, if it was there. */
  const takeUnsent = (id: string, clientMessageId: string) =>
    SubscriptionRef.modify(timelines, (map) => {
      const timeline = map.get(id);
      const unsent = timeline?.pending.find((item) => item.clientMessageId === clientMessageId);
      if (timeline === undefined || unsent === undefined) return [undefined, map] as const;
      const next = new Map(map);
      next.set(id, {
        ...timeline,
        pending: timeline.pending.filter((item) => item.clientMessageId !== clientMessageId),
      });
      return [unsent, next] as const;
    }).pipe(
      Effect.tap((unsent) =>
        unsent?.status !== "failed"
          ? Effect.void
          : SubscriptionRef.update(conversations, (state) => {
              const left = (state.unsent.get(id) ?? 1) - 1;
              const counts = new Map(state.unsent);
              if (left > 0) counts.set(id, left);
              else counts.delete(id);
              return { ...state, unsent: counts };
            }),
      ),
    );
  const messagesOf = (id: string) =>
    SubscriptionRef.get(timelines).pipe(Effect.map((map) => map.get(id)?.messages ?? []));
  const summaryOf = (id: string) =>
    Effect.all([SubscriptionRef.get(conversations), SubscriptionRef.get(hiddenConversations)]).pipe(
      Effect.map(([shown, tucked]) =>
        [...shown.conversations, ...tucked.conversations].find((summary) => summary.id === id),
      ),
    );
  const byUpdate = (a: ChatConversationSummary, b: ChatConversationSummary) =>
    a.updatedAt === b.updatedAt ? 0 : a.updatedAt < b.updatedAt ? 1 : -1;
  /** Changes a summary and puts it in the list it now belongs to: shown, or hidden. */
  const placeSummary = (
    id: string,
    change: (summary: ChatConversationSummary) => ChatConversationSummary,
  ) =>
    Effect.gen(function* () {
      const next = change(yield* requireSummary(id));
      const hidden = next.hidden === true;
      yield* SubscriptionRef.update(conversations, (state) => ({
        ...state,
        conversations: [
          ...state.conversations.filter((summary) => summary.id !== id),
          ...(hidden ? [] : [next]),
        ].sort(byUpdate),
      }));
      yield* SubscriptionRef.update(hiddenConversations, (state) => ({
        ...state,
        conversations: [
          ...state.conversations.filter((summary) => summary.id !== id),
          ...(hidden ? [next] : []),
        ].sort(byUpdate),
      }));
      return next;
    });
  const requireSummary = (id: string) =>
    summaryOf(id).pipe(
      Effect.filterOrFail(
        (summary): summary is ChatConversationSummary => summary !== undefined,
        notInFixture,
      ),
    );
  /** A changed message also changes the list row when it is the newest. */
  const patchMessage = Effect.fn("FwaiChatFixture.patchMessage")(function* (
    id: string,
    seq: number,
    change: (message: ChatMessage, revision: number) => ChatMessage,
  ) {
    const summary = yield* requireSummary(id);
    const revision = (summary.revision ?? 0) + 1;
    let patched: ChatMessage | undefined;
    yield* updateMessages(id, (messages) =>
      messages.map((message) => {
        if (message.seq !== seq) return message;
        patched = change(message, revision);
        return patched;
      }),
    );
    if (patched === undefined) return yield* notInFixture();
    const changed = patched;
    yield* updateSummary(id, (current) => ({
      ...current,
      revision,
      lastMessage:
        current.lastMessage?.seq === seq ? chatFixturePreview(changed) : current.lastMessage,
    }));
  });

  const sendMessage = Effect.fn("FwaiChatFixture.send")(function* (
    id: string,
    body: string,
    mentions: ReadonlyArray<ChatMention> = [],
    attachments: ReadonlyArray<ChatMessageAttachment> = [],
    replyToSeq?: number,
  ) {
    const summary = yield* summaryOf(id);
    if (summary === undefined) return undefined;
    const createdAt = yield* isoNow;
    const message: ChatMessage = {
      conversationId: id,
      seq: summary.seq + 1,
      authorKind: "user",
      authorId: FIXTURE_SELF_ID,
      authorUsername: FIXTURE_SELF_NAME,
      clientMessageId: newId("message"),
      body,
      mentions,
      replyToSeq: replyToSeq ?? null,
      createdAt,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    yield* updateMessages(id, (messages) => [...messages, message]);
    yield* updateSummary(id, (current) => ({
      ...current,
      seq: message.seq,
      lastReadSeq: message.seq,
      unreadCount: 0,
      lastMessage: chatFixturePreview(message),
      updatedAt: createdAt,
      hidden: false,
    }));
    return message;
  });

  const deleteMessage = Effect.fn("FwaiChatFixture.deleteMessage")(function* (
    id: string,
    seq: number,
  ) {
    const at = yield* isoNow;
    yield* patchMessage(id, seq, (message, revision) => {
      const {
        botRun: _run,
        attachments: _files,
        editedAt: _edited,
        botResolved: _resolved,
        ...rest
      } = message;
      return {
        ...rest,
        body: "",
        mentions: [],
        replyToSeq: null,
        recalled: { userId: FIXTURE_SELF_ID, username: FIXTURE_SELF_NAME, at },
        revision,
      };
    });
  });

  const editMessage = Effect.fn("FwaiChatFixture.editMessage")(function* (
    id: string,
    seq: number,
    body: string,
    mentions: ReadonlyArray<ChatMention> = [],
  ) {
    const editedAt = yield* isoNow;
    yield* patchMessage(id, seq, (message, revision) => ({
      ...message,
      body,
      mentions,
      editedAt,
      revision,
    }));
  });

  const markRead = (id: string, seq: number) =>
    updateSummary(id, (summary) =>
      seq <= summary.lastReadSeq
        ? summary
        : { ...summary, lastReadSeq: seq, unreadCount: Math.max(0, summary.seq - seq) },
    );

  const setSummary = (
    id: string,
    change: (summary: ChatConversationSummary) => ChatConversationSummary,
  ) => updateSummary(id, change).pipe(Effect.andThen(requireSummary(id)));

  const updateGroup = (
    id: string,
    change: (group: RelayChatConversations.ChatGroupState) => RelayChatConversations.ChatGroupState,
  ) =>
    SubscriptionRef.update(groups, (map) => {
      const group = map.get(id);
      if (group === undefined) return map;
      return new Map(map).set(id, change(group));
    });

  const timelineNow = (id: string) =>
    SubscriptionRef.get(timelines).pipe(
      Effect.map((map) => map.get(id) ?? RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE),
    );
  const groupNow = (id: string) =>
    SubscriptionRef.get(groups).pipe(
      Effect.map((map) => {
        const group = map.get(id);
        return group === undefined ? RelayChatConversations.EMPTY_CHAT_GROUP_STATE : group;
      }),
    );
  const botsNow = (id: string) =>
    groupNow(id).pipe(
      Effect.map(
        ({ bots, deliveries, schedules, failedDeliveries, botCap, permissionRequests }) => ({
          bots,
          deliveries,
          schedules,
          failedDeliveries,
          botCap,
          permissionRequests,
        }),
      ),
    );
  const updateBots = (
    id: string,
    change: (group: RelayChatConversations.ChatGroupState) => RelayChatConversations.ChatGroupState,
  ) => updateGroup(id, change).pipe(Effect.andThen(botsNow(id)));

  const uploadAttachment = Effect.fn("FwaiChatFixture.uploadAttachment")(function* (
    _id: string,
    name: string,
    body: Uint8Array | Blob,
  ) {
    const bytes =
      body instanceof Uint8Array
        ? body
        : new Uint8Array(yield* Effect.promise(() => body.arrayBuffer()));
    const attachment: ChatMessageAttachment = {
      id: newId("file"),
      name,
      sizeBytes: bytes.byteLength,
      ...mimeTypeOf(name),
    };
    files.set(attachment.id, bytes);
    return attachment;
  });

  const attachmentLinks = Effect.fn("FwaiChatFixture.attachmentLinks")(function* (
    id: string,
    ids: ReadonlyArray<string>,
  ) {
    const expiresAt = DateTime.formatIso(
      DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 60 * 60_000),
    );
    const attachments = new Map(
      (yield* messagesOf(id)).flatMap((message) =>
        (message.attachments ?? []).map((attachment) => [attachment.id, attachment] as const),
      ),
    );
    const links = new Map<string, ChatAttachmentLink>();
    for (const fileId of ids) {
      const bytes = files.get(fileId);
      const attachment = attachments.get(fileId);
      if (bytes === undefined || attachment === undefined) continue;
      links.set(fileId, {
        id: fileId,
        url: `data:${attachment.mimeType};base64,${base64(bytes)}`,
        expiresAt,
      });
    }
    return links as ReadonlyMap<string, ChatAttachmentLink>;
  });

  const localAttachment = (
    _id: string,
    _seq: number,
    attachment: ChatMessageAttachment,
    localOptions?: { readonly download?: boolean },
  ) =>
    Effect.sync((): RelayChatConversations.ChatLocalAttachment => {
      const bytes = files.get(attachment.id);
      if (bytes === undefined) return { status: "gone" };
      if (localOptions?.download === true) kept.add(attachment.id);
      if (!kept.has(attachment.id)) return { status: "remote" };
      return { status: "saved", data: bytes, scope: options.attachmentScope };
    });

  const search = Effect.fn("FwaiChatFixture.search")(function* (query: {
    readonly q: string;
    readonly conversationId?: string;
  }) {
    const needle = query.q.trim().toLowerCase();
    const map = yield* SubscriptionRef.get(timelines);
    const hits = [...map.entries()]
      .filter(([id]) => query.conversationId === undefined || id === query.conversationId)
      .flatMap(([, timeline]) => timeline.messages)
      .filter((message) => needle !== "" && message.body.toLowerCase().includes(needle))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map((message) => ({
        conversationId: message.conversationId,
        seq: message.seq,
        authorKind: message.authorKind,
        authorId: message.authorId,
        authorName: message.authorUsername,
        createdAt: message.createdAt,
        snippet: message.body.replace(/\s+/gu, " ").slice(0, 120),
      }));
    return { hits, nextCursor: null };
  });

  // Contact and group changes end as on the message channel: without a network they are not
  // sent, and with `managementUnanswered` they never hear back.
  const manage = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      if (!(yield* online)) return yield* new ClientOperationOffline();
      if (options.managementUnanswered === true) return yield* new ClientOperationUnknown();
      return yield* effect;
    });
  const personIn = (summary: ChatConversationSummary, userId: string) => ({
    userId,
    username: summary.members.find((member) => member.userId === userId)?.username ?? null,
  });
  const self = { userId: FIXTURE_SELF_ID, username: FIXTURE_SELF_NAME };
  /** A group change with its system message, as the relay writes both. */
  const changeGroup = Effect.fn("FwaiChatFixture.changeGroup")(function* (
    id: string,
    change: (summary: ChatConversationSummary) => {
      readonly summary: ChatConversationSummary;
      readonly event: ChatSystemEvent;
      readonly body: string;
    },
  ) {
    const before = yield* requireSummary(id);
    const { summary, event, body } = change(before);
    const createdAt = yield* isoNow;
    const held = yield* messagesOf(id);
    const message: ChatMessage = {
      conversationId: id,
      seq: Math.max(before.seq, ...held.map((item) => item.seq)) + 1,
      authorKind: "system",
      authorId: FIXTURE_SELF_ID,
      authorUsername: FIXTURE_SELF_NAME,
      clientMessageId: null,
      body,
      mentions: [],
      replyToSeq: null,
      createdAt,
      system: event,
    };
    yield* updateMessages(id, (messages) => [...messages, message]);
    return yield* setSummary(id, () => ({
      ...summary,
      seq: message.seq,
      lastReadSeq: message.seq,
      unreadCount: 0,
      lastMessage: chatFixturePreview(message),
      updatedAt: createdAt,
    }));
  });
  const withMember = (
    summary: ChatConversationSummary,
    userId: string,
    change: (member: ChatParticipant) => ChatParticipant,
  ) => summary.members.map((member) => (member.userId === userId ? change(member) : member));
  const answerRequest = Effect.fn("FwaiChatFixture.answerRequest")(function* (
    requestId: string,
    answer: "accept" | "ignore" | "block" | "withdraw",
  ) {
    const state = yield* SubscriptionRef.get(contactRequests);
    const request = [...state.incoming, ...state.outgoing].find((item) => item.id === requestId);
    if (request === undefined) return yield* notInFixture();
    yield* SubscriptionRef.set(contactRequests, {
      ...state,
      incoming: state.incoming.filter((item) => item.id !== requestId),
      outgoing: state.outgoing.filter((item) => item.id !== requestId),
    });
    const createdAt = yield* isoNow;
    const person = { userId: request.userId, username: request.username, createdAt };
    if (answer === "accept") {
      yield* SubscriptionRef.update(contacts, (current) => ({
        ...current,
        contacts: [...current.contacts, person],
      }));
    }
    if (answer === "block") {
      yield* SubscriptionRef.update(contacts, (current) => ({
        ...current,
        blocks: [...current.blocks, person],
      }));
    }
    return person satisfies ChatContact;
  });

  const fail = () => Effect.fail(notInFixture());
  const pausedPermissionBots = new Set<string>();
  /** Sam's AIs' cards of every group, as the relay lists them for their owner. */
  const ownPermissionCards = SubscriptionRef.get(groups).pipe(
    Effect.map((map) => {
      const requests = [...map.values()].flatMap((group) =>
        group.permissionRequests.filter((card) =>
          group.bots.some((bot) => bot.id === card.botId && bot.ownerUserId === FIXTURE_SELF_ID),
        ),
      );
      return { requests, silenced: [], pausedBotIds: [...pausedPermissionBots] };
    }),
  );

  const updateBotInMemory = (
    id: string,
    botId: string,
    change: Parameters<FwaiChatBotFixture.ChatBotFixtureOps["updateBot"]>[2],
  ) =>
    updateBots(id, (group) => ({
      ...group,
      bots: group.bots.map((bot) =>
        bot.id !== botId
          ? bot
          : {
              ...bot,
              ...(change.name === undefined ? {} : { name: change.name }),
              ...(change.policy === undefined ? {} : { policy: change.policy }),
              ...(change.grant === undefined
                ? {}
                : {
                    grant: change.grant,
                    policy: {
                      ...(change.policy ?? bot.policy),
                      ...chatBotPolicyFieldsOf(change.grant),
                    },
                  }),
              ...(change.paused === undefined
                ? {}
                : change.paused
                  ? { status: "paused" as const, pausedReason: "owner" as const }
                  : { status: "active" as const, pausedReason: null }),
            },
      ),
    }));

  /** Group AI changes in memory, as the relay's old endpoints make them. */
  const botMemory: FwaiChatBotFixture.ChatBotFixtureOps = {
    updateBot: (id, botId, change) =>
      Effect.gen(function* () {
        const current = (yield* groupNow(id)).bots.find((bot) => bot.id === botId);
        // As the relay: a grant is stored only with each ★ permission it adds confirmed.
        if (
          change.grant !== undefined &&
          current !== undefined &&
          chatBotUnconfirmedHighRisk(
            current.grant ?? chatBotGrantFromPolicy(current.policy),
            change.grant,
            change.confirmHighRisk,
          ).length > 0
        ) {
          return yield* new ManagedRelayRequestFailedError({
            action: "call relay chat",
            cause: new RelayChatBotRefusedError({
              code: "unconfirmed_high_risk",
              traceId: "fixture",
            }),
          });
        }
        return yield* updateBotInMemory(id, botId, change);
      }),
    setBotCap: (id, cap) => updateBots(id, (group) => ({ ...group, botCap: cap })),
    removeBot: fail,
    cancelBotDelivery: (id, deliveryId) =>
      updateBots(id, (group) => ({
        ...group,
        deliveries: group.deliveries.filter((delivery) => delivery.id !== deliveryId),
      })),
    retryBotDelivery: (id, deliveryId) =>
      updateBots(id, (group) => ({
        ...group,
        failedDeliveries: group.failedDeliveries.filter((delivery) => delivery.id !== deliveryId),
      })),
    stopBotChain: fail,
    decideBotPermission: (id, requestId, decision) =>
      Effect.gen(function* () {
        const decidedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
        yield* updateGroup(id, (group) => ({
          ...group,
          permissionRequests: group.permissionRequests.map((card) =>
            card.id !== requestId
              ? card
              : {
                  ...card,
                  state: decision.decision === "approve" ? "approved" : "denied",
                  decidedAt,
                  ...(decision.decision === "approve"
                    ? { grantedOnce: decision.once, grantedAlways: decision.always }
                    : {}),
                  ...(decision.decision === "deny_snooze"
                    ? { end: "snoozed" as const }
                    : decision.decision === "ignore"
                      ? { end: "ignored" as const }
                      : {}),
                },
          ),
        }));
        return yield* ownPermissionCards;
      }),
    cancelBotPermission: (id, requestId) =>
      updateBots(id, (group) => ({
        ...group,
        permissionRequests: group.permissionRequests.map((card) =>
          card.id === requestId ? { ...card, state: "void", end: "cancelled" } : card,
        ),
      })),
    pauseBotPermissions: (_id, botId, paused) =>
      Effect.sync(() => {
        if (paused) pausedPermissionBots.add(botId);
        else pausedPermissionBots.delete(botId);
      }).pipe(Effect.andThen(ownPermissionCards)),
    setBotScheduleEnabled: (id, _botId, scheduleId, enabled) =>
      Effect.gen(function* () {
        const row = (yield* groupNow(id)).schedules.find((schedule) => schedule.id === scheduleId);
        if (
          enabled &&
          row?.enabled === false &&
          chatBotScheduleOncePassed(row.schedule, yield* Clock.currentTimeMillis)
        ) {
          return yield* new ManagedRelayRequestFailedError({
            action: "call relay chat",
            cause: new RelayChatBotRefusedError({ code: "schedule_passed", traceId: "fixture" }),
          });
        }
        return yield* updateBots(id, (group) => ({
          ...group,
          schedules: group.schedules.map((schedule) =>
            schedule.id === scheduleId ? { ...schedule, enabled } : schedule,
          ),
        }));
      }),
    deleteBotSchedule: (id, _botId, scheduleId) =>
      updateBots(id, (group) => ({
        ...group,
        schedules: group.schedules.filter((schedule) => schedule.id !== scheduleId),
      })),
    confirmBotSchedule: (id) => botsNow(id),
  };
  // As in the app: on the message channel's engine, unless the fixture plays an older relay.
  const botOps =
    options.personalAgent?.sync === "legacy"
      ? botMemory
      : yield* FwaiChatBotFixture.onChannel({
          memory: botMemory,
          botsNow,
          cards: ownPermissionCards,
          online,
        });

  const chat = RelayChat.RelayChat.of({
    preferences,
    refreshPreferences: Effect.void,
    setEnabled: (enabled) =>
      SubscriptionRef.update(preferences, (state) => ({ ...state, enabled })),
    update: (update) =>
      SubscriptionRef.update(preferences, (state) => ({
        ...state,
        ...(update.enabled === undefined ? {} : { enabled: update.enabled }),
        ...(update.pushPreview === undefined ? {} : { pushPreview: update.pushPreview }),
        ...(update.pushLocale === undefined ? {} : { pushLocale: update.pushLocale }),
        ...(update.discoverable === undefined ? {} : { discoverable: update.discoverable }),
      })),
  });

  const service = RelayChatConversations.RelayChatConversations.of({
    conversations,
    contacts,
    botsRevision,
    timeline: (id) =>
      SubscriptionRef.changes(timelines).pipe(
        Stream.map(
          (map) => map.get(id) ?? loadedEmpty(RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE),
        ),
        Stream.changes,
      ),
    loadOlder: () => Effect.void,
    jumpTo: () => Effect.void,
    loadNewer: () => Effect.void,
    leaveAround: () => Effect.void,
    search,
    send: (...args) => sendMessage(...args).pipe(Effect.asVoid),
    sendForOutcome: (...args) =>
      sendMessage(...args).pipe(
        Effect.map((message): RelayChatConversations.ChatSendOutcome =>
          message === undefined
            ? { status: "failed", clientMessageId: newId("message"), failure: "not_found" }
            : { status: "sent", clientMessageId: message.clientMessageId ?? "", seq: message.seq },
        ),
      ),
    readTimelineNow: (id) => timelineNow(id),
    loadOlderMessages: (id) => timelineNow(id),
    readGroupNow: groupNow,
    readBots: botsNow,
    uploadAttachment,
    attachmentLinks,
    // An unsent one sent again goes at once; a deleted one goes from memory.
    retry: (id, clientMessageId) =>
      takeUnsent(id, clientMessageId).pipe(
        Effect.flatMap((unsent) =>
          unsent === undefined ? Effect.void : sendMessage(id, unsent.body).pipe(Effect.asVoid),
        ),
      ),
    dropUpload: (_id, attachmentId) => Effect.sync(() => void files.delete(attachmentId)),
    discard: (id, clientMessageId) => takeUnsent(id, clientMessageId).pipe(Effect.asVoid),
    editMessage: (id, seq, body, mentions) => operation(editMessage(id, seq, body, mentions)),
    deleteMessage: (id, seq) => operation(deleteMessage(id, seq)),
    markRead,
    openDm: (userId) =>
      SubscriptionRef.get(conversations).pipe(
        Effect.map((state) =>
          state.conversations.find(
            (summary) =>
              summary.kind === "dm" && summary.members.some((member) => member.userId === userId),
          ),
        ),
        Effect.filterOrFail(
          (summary): summary is ChatConversationSummary => summary !== undefined,
          notInFixture,
        ),
      ),
    removeContact: fail,
    block: fail,
    unblock: fail,
    createContactInvite: fail(),
    previewInvite: fail,
    acceptInvite: fail,
    refresh: Effect.void,
    hiddenConversations,
    loadHidden: Effect.void,
    setHidden: (id, hidden) => operation(placeSummary(id, (summary) => ({ ...summary, hidden }))),
    clearConversation: (id) =>
      operation(
        updateMessages(id, () => []).pipe(
          Effect.andThen(
            placeSummary(id, (summary) => ({
              ...summary,
              hidden: true,
              readableFrom: summary.seq + 1,
              lastMessage: null,
              unreadCount: 0,
              lastReadSeq: summary.seq,
            })),
          ),
        ),
      ),
    reveal: (id) =>
      placeSummary(id, (summary) => ({ ...summary, hidden: false })).pipe(Effect.ignore),
    invitations,
    group: (id) =>
      SubscriptionRef.changes(groups).pipe(
        Stream.map(
          (map) => map.get(id) ?? loadedEmpty(RelayChatConversations.EMPTY_CHAT_GROUP_STATE),
        ),
        Stream.changes,
      ),
    createGroup: fail,
    renameGroup: (id, title) =>
      manage(
        changeGroup(id, (summary) => ({
          summary: { ...summary, title },
          event: { type: "renamed", actor: self, title },
          body: `${FIXTURE_SELF_NAME} renamed the group to ${title}`,
        })),
      ),
    setMuted: (id, muted) =>
      operation(
        setSummary(id, (summary) => ({ ...summary, muted })),
        id === FIXTURE_DM_BOB_ID,
      ),
    setMemberRole: (id, userId, role) =>
      manage(
        changeGroup(id, (summary) => ({
          summary: { ...summary, members: withMember(summary, userId, (m) => ({ ...m, role })) },
          event: { type: "role_changed", actor: self, targets: [personIn(summary, userId)], role },
          body: `${FIXTURE_SELF_NAME} changed a role`,
        })),
      ),
    removeMember: (id, userId) =>
      manage(
        changeGroup(id, (summary) => ({
          summary: {
            ...summary,
            members: withMember(summary, userId, (m) => ({ ...m, state: "removed" })),
          },
          event: { type: "removed", actor: self, targets: [personIn(summary, userId)] },
          body: `${FIXTURE_SELF_NAME} removed someone`,
        })),
      ),
    leaveGroup: (id) =>
      manage(
        changeGroup(id, (summary) => ({
          summary: {
            ...summary,
            state: "left",
            canSend: false,
            readonlyReason: "left",
            members: withMember(summary, FIXTURE_SELF_ID, (m) => ({ ...m, state: "left" })),
          },
          event: { type: "left", actor: self },
          body: `${FIXTURE_SELF_NAME} left`,
        })),
      ),
    transferGroup: (id, userId) =>
      manage(
        changeGroup(id, (summary) => ({
          summary: {
            ...summary,
            members: summary.members.map((member) =>
              member.userId === userId
                ? { ...member, role: "owner" as const }
                : member.userId === FIXTURE_SELF_ID
                  ? { ...member, role: "admin" as const }
                  : member,
            ),
          },
          event: { type: "transferred", actor: self, targets: [personIn(summary, userId)] },
          body: `${FIXTURE_SELF_NAME} handed the group over`,
        })),
      ),
    dissolveGroup: () => manage(fail()),
    createGroupLink: fail,
    revokeGroupLink: fail,
    joinGroup: fail,
    inviteContacts: fail,
    revokeInvitation: fail,
    previewInvitation: (invitationId) =>
      SubscriptionRef.get(invitations).pipe(
        Effect.flatMap((state) => {
          const preview = data.invitations.find((item) => item.invitation.id === invitationId);
          return preview !== undefined && state.invitations.some((item) => item.id === invitationId)
            ? Effect.succeed(preview)
            : fail();
        }),
      ),
    // Joining needs the group's history, which the fixture does not hold.
    acceptInvitation: () => manage(fail()),
    declineInvitation: (invitationId) =>
      manage(
        SubscriptionRef.update(invitations, (state) => ({
          ...state,
          invitations: state.invitations.filter((item) => item.id !== invitationId),
        })),
      ),
    contactRequests,
    addContact: fail,
    acceptContactRequest: (requestId) => manage(answerRequest(requestId, "accept")),
    ignoreContactRequest: (requestId) =>
      manage(answerRequest(requestId, "ignore")).pipe(Effect.asVoid),
    blockContactRequest: (requestId) =>
      manage(answerRequest(requestId, "block")).pipe(Effect.asVoid),
    withdrawContactRequest: (requestId) =>
      manage(answerRequest(requestId, "withdraw")).pipe(Effect.asVoid),
    ...botOps,
    botPermissionRequests: ownPermissionCards,
    localHistory,
    deleteLocalHistory: () => Effect.void,
    localAttachment,
  });

  return Layer.mergeAll(
    Layer.succeed(RelayChat.RelayChat, chat),
    Layer.succeed(RelayChatConversations.RelayChatConversations, service),
  );
});

/** The fixture's RelayChat and RelayChatConversations. */
export const layer = (options: ChatFixtureOptions = {}) => Layer.unwrap(make(options));

/**
 * Provided to the connection layer, it puts the fixture in place of the relay's chat, the personal
 * agent inbox and the threads shared with you.
 */
export const layerOverride = (options: ChatFixtureOptions = {}) =>
  Layer.mergeAll(
    Layer.succeed(FwaiChatLayerOverride, layer(options)),
    Layer.succeed(PersonalAgentLayerOverride, PersonalAgentFixture.layer),
    PersonalAgentFixture.relayOverride({
      ...options.personalAgent,
      ownBotThread: options.ownBotThread,
    }),
  );
