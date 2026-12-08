import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

// flash-plan v3.1: a conversation opened again shows its messages on the first frame, even while
// this device's store is slow; one never read shows a blank area, and a failed read says so.

const relay = vi.hoisted(() => ({
  messages: new Map<string, Array<ChatMessage>>(),
  /** Message reads of these conversations fail. */
  failing: new Set<string>(),
  /** Message reads of these conversations wait for `held` to resolve. */
  holding: new Set<string>(),
  held: Promise.resolve(),
  /** This device's store answers reads of a conversation once this resolves. */
  storeReads: Promise.resolve(),
}));

const T0 = "2026-12-05T10:00:00.000Z";
const IDS = ["c1", "c2", "c3", "c4"] as const;

vi.mock(import("~/state/chat"), async () => {
  const Effect = await import("effect/Effect");
  const PubSub = await import("effect/PubSub");
  const { createChatAtoms, FwaiChatStore, RelayChat, RelayChatConversations } =
    await import("@t3tools/client-runtime/state/chat");
  const { ManagedRelay, SharedThreads } = await import("@t3tools/client-runtime/relay");
  const { Connectivity } = await import("@t3tools/client-runtime/connection");
  const { ClientCapabilities } = await import("@t3tools/client-runtime/platform");
  const Layer = await import("effect/Layer");
  const Stream = await import("effect/Stream");
  const { Atom } = await import("effect/reactivity");
  const summary = (id: string): ChatConversationSummary => {
    const seq = relay.messages.get(id)?.at(-1)?.seq ?? 0;
    return {
      id,
      kind: "dm",
      title: null,
      seq,
      lastReadSeq: seq,
      unreadCount: 0,
      lastMessage: null,
      muted: false,
      state: "active",
      members: [
        { userId: "usr_me", username: "me", role: "member", state: "active" },
        { userId: `usr_${id}`, username: `person ${id}`, role: "member", state: "active" },
      ],
      canSend: true,
      readonlyReason: null,
      updatedAt: T0,
    };
  };
  const failed = () =>
    new ManagedRelay.ManagedRelayRequestFailedError({
      action: "call relay chat",
      cause: null,
      status: 500,
    });
  const fakeChatClient = {
    listChatBots: () => Effect.succeed({ bots: [], deliveries: [], schedules: [] }),
    getChatPreferences: () => Effect.succeed({ enabled: true, updatedAt: null }),
    listChatConversations: () =>
      Effect.sync(() => ({ conversations: IDS.map((id) => summary(id)) })),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
    listChatMessages: ({ params }: { readonly params: { readonly id: string } }) =>
      Effect.gen(function* () {
        if (relay.holding.has(params.id)) yield* Effect.promise(() => relay.held);
        if (relay.failing.has(params.id)) return yield* failed();
        return {
          messages: relay.messages.get(params.id) ?? [],
          hasMore: false,
          conversation: summary(params.id),
        };
      }),
    markChatRead: ({ payload }: { readonly payload: { readonly seq: number } }) =>
      Effect.succeed({ lastReadSeq: payload.seq }),
    markChatDelivered: () => Effect.succeed({ cursors: [] }),
  };
  const memory = FwaiChatStore.memoryChatStoreFactory;
  const store: typeof memory = {
    ...memory,
    open: async (accountId) => {
      const handle = await memory.open(accountId);
      return {
        ...handle,
        meta: async (id) => {
          await relay.storeReads;
          return handle.meta(id);
        },
        range: async (id, bounds) => {
          await relay.storeReads;
          return handle.range(id, bounds);
        },
      };
    },
  };
  const layer = Layer.effect(
    RelayChatConversations.RelayChatConversations,
    RelayChatConversations.make(),
  ).pipe(
    Layer.provideMerge(Layer.effect(RelayChat.RelayChat, RelayChat.make())),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, {
          chatCall: (call: {
            readonly request: { readonly call: (client: never, headers: unknown) => unknown };
          }) => call.request.call(fakeChatClient as never, {}),
        } as unknown as ManagedRelayTypes.ManagedRelayClient["Service"]),
        Layer.effect(
          SharedThreads.RelaySharedThreads,
          PubSub.unbounded<SharedThreadsTypes.ChatChange>().pipe(
            Effect.map(
              (chatChanges) =>
                ({ chatChanges }) as unknown as SharedThreadsTypes.RelaySharedThreads["Service"],
            ),
          ),
        ),
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Effect.succeedSome({ accountId: "usr_me" }),
          clerkToken: Effect.succeed("token"),
        } as unknown as CapabilityTypes.CloudSession["Service"]),
        Layer.succeed(Connectivity.Connectivity, {
          status: Effect.succeed("online"),
          changes: Stream.empty,
        } as unknown as ConnectivityTypes.Connectivity["Service"]),
        Layer.succeed(RelayChat.ChatPreferencesCache, {
          getItem: () => "1",
          setItem: () => {},
        }),
        Layer.succeed(FwaiChatStore.FwaiChatStore, store),
      ),
    ),
  );
  return { chat: createChatAtoms(Atom.runtime(layer)) };
});

vi.mock(import("../../components/sharing/colleagues"), async (original) => ({
  ...(await original()),
  useSignedInUserId: () => "usr_me",
  useOrganizationDirectory: () => null,
}));

const { FwaiChatConversationPage } = await import("./FwaiChatPages");

function message(conversationId: string, body: string): ChatMessage {
  return {
    conversationId,
    seq: 1,
    authorKind: "user",
    authorId: `usr_${conversationId}`,
    authorUsername: `person ${conversationId}`,
    clientMessageId: null,
    body,
    mentions: [],
    replyToSeq: null,
    createdAt: T0,
  };
}

const page = (conversationId: string) => (
  <AppAtomRegistryProvider>
    <FwaiChatConversationPage conversationId={conversationId} />
  </AppAtomRegistryProvider>
);

const holdUntilReleased = () => {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

describe("opening a conversation", () => {
  it("shows a conversation opened again at once, while the store is still reading", async () => {
    relay.messages.set("c1", [message("c1", "first conversation")]);
    relay.messages.set("c2", [message("c2", "second conversation")]);
    await using screen = await render(page("c1"));
    await expect.element(screen.getByText("first conversation")).toBeVisible();
    await screen.rerender(page("c2"));
    await expect.element(screen.getByText("second conversation")).toBeVisible();

    const store = holdUntilReleased();
    relay.storeReads = store.promise;
    try {
      await screen.rerender(page("c1"));
      // Read at once, before any retry could wait for the store.
      expect(screen.getByText("first conversation").query()).not.toBeNull();
      expect(screen.getByLabelText("Loading…").query()).toBeNull();
    } finally {
      store.release();
      relay.storeReads = Promise.resolve();
    }
  });

  it("shows a blank area, not a spinner, for one never read until its messages arrive", async () => {
    relay.messages.set("c3", [message("c3", "third conversation")]);
    const held = holdUntilReleased();
    relay.held = held.promise;
    relay.holding.add("c3");
    try {
      await using screen = await render(page("c3"));
      await expect.element(screen.getByRole("textbox", { name: "Message" })).toBeVisible();
      expect(screen.getByText("third conversation").query()).toBeNull();
      expect(screen.getByLabelText("Loading…").query()).toBeNull();
      expect(screen.getByRole("alert").query()).toBeNull();
      held.release();
      await expect.element(screen.getByText("third conversation")).toBeVisible();
    } finally {
      relay.holding.delete("c3");
      held.release();
    }
  });

  it("says so when the first read fails", async () => {
    relay.failing.add("c4");
    await using screen = await render(page("c4"));
    await expect.element(screen.getByText("Could not load messages.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });
});
