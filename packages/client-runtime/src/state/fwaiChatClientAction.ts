// fwai: a chat tool call the owner's agent asked this client for, run on the same chat services
// its chat screens and Settings use, as the account signed in here. Web, desktop and mobile share it.
import {
  type FwaiChatClientRequest,
  type FwaiChatGroupToolInput,
  type FwaiChatToolResult,
  fwaiChatToolInputProblem,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { Atom, AtomRegistry } from "effect/reactivity";
import {
  chatInviteAppPathFromDeepLink,
  chatInviteTokenFromPath,
  isThreadInviteToken,
} from "@t3tools/shared/threadInvites";

import * as Connectivity from "../connection/connectivity.ts";
import * as RelayChat from "../relay/chat.ts";
import * as RelayChatConversations from "../relay/chatConversations.ts";
import type { FwaiClientActionOutcome } from "./fwaiClientActions.ts";
import { provideAtomRuntime } from "./runtime.ts";

/** How long a read waits for the relay or this device's history before giving up. */
const SETTLE_TIMEOUT = Duration.seconds(20);
const DEFAULT_MESSAGES = 30;
/** Pages read back for one `messages` call at most. */
const MAX_PAGES = 10;
const DAY_SECONDS = 24 * 60 * 60;

/** Why a chat tool call did not complete; its message is what the agent reads. */
export class FwaiChatClientActionError extends Schema.TaggedError<FwaiChatClientActionError>()(
  "FwaiChatClientActionError",
  { message: Schema.String },
) {}

const isChatActionError = Schema.is(FwaiChatClientActionError);

const fail = (message: string) => Effect.fail(new FwaiChatClientActionError({ message }));

/** What a failed chat call means, in words the agent can act on. */
export function fwaiChatFailureText(cause: unknown): string {
  const tagged = cause as {
    readonly _tag?: unknown;
    readonly reason?: unknown;
    readonly detail?: unknown;
    readonly step?: unknown;
    readonly message?: unknown;
  } | null;
  switch (tagged?._tag) {
    case "FwaiChatClientActionError":
      return String(tagged.message);
    case "ChatStaleError":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
      return "The signed-in account or the messages switch changed while this ran; try again.";
    case "ChatLocalHistoryError":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
      return `Could not delete this device's chat history (stopped at ${String(tagged.step)}).`;
    case "ConnectionTransientError":
    case "ConnectionBlockedError":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
      return `Could not reach chat (${String(tagged.reason)}): ${String(tagged.detail)}`;
  }
  const failure = RelayChatConversations.chatFailure(cause);
  if (failure === "unknown") {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
    return "Sent, but no answer came back; read the conversation again to see whether it happened.";
  }
  if (failure === "offline" || failure === "no_network") {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
    return "This client is offline or the relay did not answer.";
  }
  if (failure === "failed") {
    return typeof tagged?.message === "string" && tagged.message !== ""
      ? // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
        `Chat failed: ${tagged.message}`
      : // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
        "Chat failed.";
  }
  // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
  return `Chat refused: ${failure}.`;
}

const asActionError = (cause: unknown) =>
  isChatActionError(cause)
    ? cause
    : new FwaiChatClientActionError({ message: fwaiChatFailureText(cause) });

const settled = <A>(
  values: Stream.Stream<A>,
  done: (value: A) => boolean,
  what: string,
): Effect.Effect<A, FwaiChatClientActionError> =>
  values.pipe(
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap((head) =>
      Option.isSome(head) ? Effect.succeed(head.value) : fail(`${what} ended early.`),
    ),
    Effect.timeoutOrElse({
      duration: SETTLE_TIMEOUT,
      orElse: () => fail(`${what} did not load in time; try again.`),
    }),
  );

type Loadable = { readonly loaded: boolean; readonly error: Option.Option<unknown> };

const isOffline = Connectivity.Connectivity.pipe(
  Effect.flatMap((connectivity) => connectivity.status),
  Effect.map((status) => status === "offline"),
);

/**
 * A state the service keeps loaded: as it is once loaded; read again first when an earlier read
 * failed; at once an offline failure when there is nothing to show yet.
 */
const loaded = Effect.fn("fwai.chatClientAction.loaded")(function* <A extends Loadable>(
  ref: SubscriptionRef.SubscriptionRef<A>,
  what: string,
  reread: Effect.Effect<void>,
) {
  let rereadOnce = false;
  while (true) {
    const now = yield* SubscriptionRef.get(ref);
    if (now.loaded) return now;
    if (yield* isOffline) return yield* fail(`This client is offline and has no ${what} yet.`);
    if (Option.isSome(now.error)) {
      if (rereadOnce) return yield* asActionError(now.error.value);
      rereadOnce = true;
      yield* reread;
      continue;
    }
    yield* settled(
      SubscriptionRef.changes(ref),
      (it) => it.loaded || Option.isSome(it.error),
      what,
    );
  }
});

const listed = <A extends Loadable>(
  pick: (
    service: RelayChatConversations.RelayChatConversations["Service"],
  ) => SubscriptionRef.SubscriptionRef<A>,
  what: string,
) =>
  RelayChatConversations.RelayChatConversations.pipe(
    Effect.flatMap((service) => loaded(pick(service), what, service.refresh)),
  );

/** The account signed in here, once the relay or the cache answered for it. */
const signedInPreferences = Effect.gen(function* () {
  const chat = yield* RelayChat.RelayChat;
  const ready = yield* settled(
    SubscriptionRef.changes(chat.preferences),
    (state) => state.ready,
    "Chat preferences",
  );
  if (!ready.signedIn || ready.accountId === undefined) {
    return yield* fail("This client is not signed in to an fwai account.");
  }
  return { ...ready, accountId: ready.accountId };
});

const chatOn = signedInPreferences.pipe(
  Effect.tap((preferences) =>
    preferences.enabled
      ? Effect.void
      : fail("Messages and group chats are off for this account; turn them on first."),
  ),
);

const need = <A>(
  value: A | undefined,
  field: string,
): Effect.Effect<A, FwaiChatClientActionError> =>
  value === undefined ? fail(`Give \`${field}\`.`) : Effect.succeed(value);

const DONE: FwaiChatToolResult = { done: true };

/** The token in a chat invite link (`…/chat/invite/<token>`, `fwai://chat/invite/<token>`), or the token itself. */
export function fwaiChatInviteToken(link: string): string | null {
  const value = link.trim();
  if (isThreadInviteToken(value)) return value;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return chatInviteTokenFromPath(url.pathname);
    }
    const path = chatInviteAppPathFromDeepLink(url);
    return typeof path === "string" ? chatInviteTokenFromPath(path) : null;
  } catch {
    return null;
  }
}

const inviteToken = (link: string | undefined, field: string) =>
  need(link, field).pipe(
    Effect.flatMap((value) => {
      const token = fwaiChatInviteToken(value);
      return token === null
        ? fail(`\`${field}\` is not a chat invite link or token.`)
        : Effect.succeed(token);
    }),
  );

/** A conversation the person may see, listed or hidden. */
const findConversation = Effect.fn("fwai.chatClientAction.findConversation")(function* (
  conversationId: string,
) {
  const service = yield* RelayChatConversations.RelayChatConversations;
  const list = yield* listed((it) => it.conversations, "conversations");
  const shown = list.conversations.find((it) => it.id === conversationId);
  if (shown !== undefined) return shown;
  yield* service.loadHidden;
  const hidden = yield* SubscriptionRef.get(service.hiddenConversations);
  const found = hidden.conversations.find((it) => it.id === conversationId);
  if (found !== undefined) return found;
  if (Option.isSome(hidden.error)) return yield* asActionError(hidden.error.value);
  return yield* fail(`No conversation \`${conversationId}\` for this account.`);
});

const readMessages = Effect.fn("fwai.chatClientAction.messages")(function* (
  conversationId: string,
  before: number | undefined,
  limit: number,
) {
  const service = yield* RelayChatConversations.RelayChatConversations;
  // Held open while it is read, as a screen showing the conversation holds it.
  yield* service.timeline(conversationId).pipe(Stream.runDrain, Effect.forkScoped);
  let state = yield* service.readTimelineNow(conversationId).pipe(Effect.mapError(asActionError));
  if (!state.loaded) {
    return yield* fail(
      (yield* isOffline)
        ? "This client is offline and holds no messages for this conversation."
        : "The conversation's messages did not load; try again.",
    );
  }
  const wanted = (all: typeof state.messages) =>
    before === undefined ? all : all.filter((message) => message.seq < before);
  for (let page = 0; page < MAX_PAGES; page++) {
    if (wanted(state.messages).length >= limit || !state.hasOlder) break;
    const first = state.messages[0]?.seq;
    // Its own run of messages: a search window the person has open stays as it is.
    state = yield* service.loadOlderMessages(conversationId).pipe(Effect.mapError(asActionError));
    if (state.messages[0]?.seq === first && state.hasOlder) break;
  }
  const all = wanted(state.messages);
  const messages = all.slice(-limit);
  return {
    messages,
    hasOlder: all.length > messages.length || state.hasOlder,
  } satisfies FwaiChatToolResult;
});

/** A group's links and invitations, read from the relay now. */
const groupNow = (conversationId: string) =>
  RelayChatConversations.RelayChatConversations.pipe(
    Effect.flatMap((service) => service.readGroupNow(conversationId)),
    Effect.mapError(asActionError),
  );

const conversationDetails = Effect.fn("fwai.chatClientAction.conversation")(function* (
  conversationId: string,
) {
  const summary = yield* findConversation(conversationId);
  if (summary.kind !== "group") return { conversation: summary } satisfies FwaiChatToolResult;
  const group = yield* groupNow(conversationId);
  return {
    conversation: summary,
    links: group.links,
    invitations: group.invitations,
  } satisfies FwaiChatToolResult;
});

const runRead = Effect.fn("fwai.chatClientAction.read")(function* (
  input: Extract<FwaiChatClientRequest, { tool: "read" }>["input"],
) {
  const service = yield* RelayChatConversations.RelayChatConversations;
  switch (input.action) {
    case "conversations": {
      if (input.hidden === true) {
        yield* service.loadHidden;
        const hidden = yield* loaded(
          service.hiddenConversations,
          "hidden conversations",
          service.loadHidden,
        );
        return { conversations: hidden.conversations } satisfies FwaiChatToolResult;
      }
      const list = yield* listed((it) => it.conversations, "conversations");
      return { conversations: list.conversations } satisfies FwaiChatToolResult;
    }
    case "conversation":
      return yield* conversationDetails(yield* need(input.conversationId, "conversationId"));
    case "messages": {
      const id = yield* need(input.conversationId, "conversationId");
      yield* findConversation(id);
      return yield* readMessages(id, input.before, input.limit ?? DEFAULT_MESSAGES);
    }
    case "search": {
      const found = yield* service.search({
        q: yield* need(input.q, "q"),
        ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      });
      return { hits: found.hits, nextCursor: found.nextCursor } satisfies FwaiChatToolResult;
    }
    case "contacts": {
      const contacts = yield* listed((it) => it.contacts, "contacts");
      return { contacts: contacts.contacts, blocks: contacts.blocks } satisfies FwaiChatToolResult;
    }
    case "pending": {
      const requests = yield* listed((it) => it.contactRequests, "contact requests");
      const invitations = yield* listed((it) => it.invitations, "group invitations");
      return {
        requests: { incoming: requests.incoming, outgoing: requests.outgoing },
        invitations: invitations.invitations,
      } satisfies FwaiChatToolResult;
    }
  }
});

const runSend = Effect.fn("fwai.chatClientAction.send")(function* (
  input: Extract<FwaiChatClientRequest, { tool: "send" }>["input"],
) {
  const service = yield* RelayChatConversations.RelayChatConversations;
  if (input.action === "open_dm") {
    return { conversation: yield* service.openDm(yield* need(input.userId, "userId")) };
  }
  const id = yield* need(input.conversationId, "conversationId");
  switch (input.action) {
    case "send": {
      const outcome = yield* service.sendForOutcome(
        id,
        yield* need(input.body, "body"),
        input.mentions ?? [],
        [],
        input.replyToSeq,
      );
      switch (outcome.status) {
        case "sent":
          return { seq: outcome.message.seq } satisfies FwaiChatToolResult;
        case "failed":
          // Not left on screen as "Not sent": the agent hears why and may send again.
          yield* service.discard(id, outcome.clientMessageId);
          return yield* fail(`Not sent: ${outcome.failure}.`);
        case "stale":
          return yield* fail(fwaiChatFailureText({ _tag: "ChatStaleError" }));
      }
    }
    case "edit":
      yield* service.editMessage(
        id,
        yield* need(input.seq, "seq"),
        yield* need(input.body, "body"),
        input.mentions ?? [],
      );
      return DONE;
    case "recall":
      yield* service.deleteMessage(id, yield* need(input.seq, "seq"));
      return DONE;
    case "mark_read": {
      const summary = yield* findConversation(id);
      yield* service.markRead(id, input.seq ?? summary.seq);
      return DONE;
    }
    case "mute":
    case "unmute":
      return { conversation: yield* service.setMuted(id, input.action === "mute") };
    case "hide":
    case "unhide":
      return { conversation: yield* service.setHidden(id, input.action === "hide") };
    case "clear":
      return { conversation: yield* service.clearConversation(id) };
  }
});

const linkResult = (
  made: {
    readonly id: string;
    readonly token: string;
    readonly expiresAt: string;
    readonly maxUses: number;
  },
  inviteUrl: (token: string) => string,
) =>
  ({
    link: {
      id: made.id,
      url: inviteUrl(made.token),
      expiresAt: made.expiresAt,
      maxUses: made.maxUses,
    },
  }) satisfies FwaiChatToolResult;

const runGroup = Effect.fn("fwai.chatClientAction.group")(function* (
  input: FwaiChatGroupToolInput,
  inviteUrl: (token: string) => string,
) {
  const service = yield* RelayChatConversations.RelayChatConversations;
  switch (input.action) {
    case "create":
      return { conversation: yield* service.createGroup(yield* need(input.title, "title")) };
    case "join":
      return { conversation: yield* service.joinGroup(yield* inviteToken(input.token, "token")) };
    case "accept":
      return {
        conversation: yield* service.acceptInvitation(
          yield* need(input.invitationId, "invitationId"),
        ),
      };
    case "decline":
      yield* service.declineInvitation(yield* need(input.invitationId, "invitationId"));
      return DONE;
  }
  const id = yield* need(input.conversationId, "conversationId");
  switch (input.action) {
    case "rename":
      return { conversation: yield* service.renameGroup(id, yield* need(input.title, "title")) };
    case "invite":
      return { invited: yield* service.inviteContacts(id, yield* need(input.userIds, "userIds")) };
    case "uninvite":
      yield* service.revokeInvitation(id, yield* need(input.invitationId, "invitationId"));
      return DONE;
    case "link":
      return linkResult(
        yield* service.createGroupLink(id, {
          expiresInSeconds: (input.days ?? 7) * DAY_SECONDS,
          maxUses: input.uses ?? 10,
        }),
        inviteUrl,
      );
    case "links":
      yield* findConversation(id);
      return { links: (yield* groupNow(id)).links } satisfies FwaiChatToolResult;
    case "revoke_link":
      yield* service.revokeGroupLink(id, yield* need(input.inviteId, "inviteId"));
      return DONE;
    case "role":
      return {
        conversation: yield* service.setMemberRole(
          id,
          yield* need(input.userId, "userId"),
          yield* need(input.role, "role"),
        ),
      };
    case "remove":
      return { conversation: yield* service.removeMember(id, yield* need(input.userId, "userId")) };
    case "leave":
      return { conversation: yield* service.leaveGroup(id) };
    case "transfer":
      return {
        conversation: yield* service.transferGroup(id, yield* need(input.userId, "userId")),
      };
    case "dissolve":
      return { conversation: yield* service.dissolveGroup(id) };
  }
});

const runContacts = Effect.fn("fwai.chatClientAction.contacts")(function* (
  input: Extract<FwaiChatClientRequest, { tool: "contacts" }>["input"],
  inviteUrl: (token: string) => string,
) {
  const service = yield* RelayChatConversations.RelayChatConversations;
  switch (input.action) {
    case "add": {
      const added = yield* service.addContact(yield* need(input.query, "query"));
      return {
        added: {
          outcome: added.outcome,
          ...(added.person === undefined ? {} : { person: added.person }),
        },
        requests: added.requests,
      } satisfies FwaiChatToolResult;
    }
    case "accept":
      return {
        contact: yield* service.acceptContactRequest(yield* need(input.requestId, "requestId")),
      };
    case "ignore":
      yield* service.ignoreContactRequest(yield* need(input.requestId, "requestId"));
      return DONE;
    case "block_request":
      yield* service.blockContactRequest(yield* need(input.requestId, "requestId"));
      return DONE;
    case "link":
      return linkResult(yield* service.createContactInvite, inviteUrl);
    case "accept_link":
      return { contact: yield* service.acceptInvite(yield* inviteToken(input.token, "token")) };
    case "withdraw":
      yield* service.withdrawContactRequest(yield* need(input.requestId, "requestId"));
      return DONE;
    case "delete":
      yield* service.removeContact(yield* need(input.userId, "userId"));
      return DONE;
    case "block":
      yield* service.block(yield* need(input.userId, "userId"));
      return DONE;
    case "unblock":
      yield* service.unblock(yield* need(input.userId, "userId"));
      return DONE;
  }
});

/** The account's switches once the relay answered, and this device's history for it. */
const preferencesResult = Effect.gen(function* () {
  const chat = yield* RelayChat.RelayChat;
  const service = yield* RelayChatConversations.RelayChatConversations;
  let preferences = yield* SubscriptionRef.get(chat.preferences);
  if (!preferences.loaded) {
    yield* chat.refreshPreferences;
    preferences = yield* SubscriptionRef.get(chat.preferences);
    if (!preferences.loaded) {
      return yield* Option.isSome(preferences.error)
        ? asActionError(preferences.error.value)
        : new FwaiChatClientActionError({
            message: "Chat preferences could not be read from the relay; try again.",
          });
    }
  }
  const account = preferences.accountId;
  const local = yield* settled(
    SubscriptionRef.changes(service.localHistory),
    (it) => it.accountId === account,
    "This device's chat history",
  );
  return {
    preferences: {
      enabled: preferences.enabled,
      discoverable: preferences.discoverable,
      pushPreview: preferences.pushPreview,
      localHistory: local.present,
    },
  } satisfies FwaiChatToolResult;
});

const runPreferences = Effect.fn("fwai.chatClientAction.preferences")(function* (
  input: Extract<FwaiChatClientRequest, { tool: "preferences" }>["input"],
) {
  const chat = yield* RelayChat.RelayChat;
  const service = yield* RelayChatConversations.RelayChatConversations;
  yield* signedInPreferences;
  switch (input.action) {
    case "read":
      return yield* preferencesResult;
    case "update":
      yield* chat.update({
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.discoverable === undefined ? {} : { discoverable: input.discoverable }),
        ...(input.pushPreview === undefined ? {} : { pushPreview: input.pushPreview }),
      });
      return yield* preferencesResult;
    case "clear_local_history":
      // As Settings' "Delete chat history on this device": only this device's copy.
      yield* service.deleteLocalHistory();
      return DONE;
  }
});

export interface FwaiChatClientActionOptions {
  /** The shareable link for an invite token, as this client's chat screens show it. */
  readonly inviteUrl: (token: string) => string;
}

const dispatch = (
  request: Exclude<FwaiChatClientRequest, { tool: "preferences" }>,
  options: FwaiChatClientActionOptions,
) => {
  switch (request.tool) {
    case "read":
      return runRead(request.input);
    case "send":
      return runSend(request.input);
    case "group":
      return runGroup(request.input, options.inviteUrl);
    case "contacts":
      return runContacts(request.input, options.inviteUrl);
  }
};

/** Runs one chat tool call on this client's chat services. */
export const runFwaiChatClientRequest = Effect.fn("fwai.chatClientAction")(
  function* (request: FwaiChatClientRequest, options: FwaiChatClientActionOptions) {
    const problem = fwaiChatToolInputProblem(request);
    if (problem !== undefined) return yield* fail(problem);
    const result: FwaiChatToolResult =
      request.tool === "preferences"
        ? yield* runPreferences(request.input)
        : yield* chatOn.pipe(Effect.andThen(dispatch(request, options)));
    return result;
  },
  Effect.scoped,
  Effect.mapError(asActionError),
);

/** The client action's answer, for a platform handler: runs on the app's own runtime. */
export async function fwaiChatClientActionOutcome<E>(input: {
  readonly runtime: Atom.AtomRuntime<
    RelayChat.RelayChat | RelayChatConversations.RelayChatConversations | Connectivity.Connectivity,
    E
  >;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly request: FwaiChatClientRequest;
  readonly options: FwaiChatClientActionOptions;
}): Promise<FwaiClientActionOutcome> {
  const exit = await Effect.runPromiseExit(
    runFwaiChatClientRequest(input.request, input.options).pipe(
      provideAtomRuntime(input.registry, input.runtime),
    ),
  );
  if (Exit.isSuccess(exit)) return { type: "ok", result: { action: "chat", result: exit.value } };
  const failure = Cause.findErrorOption(exit.cause);
  return {
    type: "error",
    message:
      Option.isSome(failure) && isChatActionError(failure.value)
        ? failure.value.message
        : // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
          "Chat failed on this client.",
  };
}
