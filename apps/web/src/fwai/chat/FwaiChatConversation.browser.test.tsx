import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import * as PubSub from "effect/PubSub";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import "../fwaiContentWidth.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/** One direct conversation between usr_me and usr_alice, as the relay holds it. */
const relay = vi.hoisted(() => ({
  messages: [] as Array<ChatMessage>,
  canSend: true,
  readonlyReason: null as ChatConversationSummary["readonlyReason"],
  blocks: [] as Array<{ userId: string; username: string | null; createdAt: string }>,
  failSends: false,
  sends: [] as Array<string>,
  /** Each send's `replyToSeq`, null when it answers nothing. */
  replies: [] as Array<number | null>,
  reads: [] as Array<number>,
  muted: false,
  mutes: [] as Array<boolean>,
  chatChanges: undefined as unknown,
}));

const T0 = "2026-12-05T10:00:00.000Z";

vi.mock(import("~/state/chat"), async () => {
  const Effect = await import("effect/Effect");
  const PubSub = await import("effect/PubSub");
  const { createChatAtoms, RelayChat, RelayChatConversations } =
    await import("@t3tools/client-runtime/state/chat");
  const { ManagedRelay, SharedThreads } = await import("@t3tools/client-runtime/relay");
  const { Connectivity } = await import("@t3tools/client-runtime/connection");
  const { ClientCapabilities } = await import("@t3tools/client-runtime/platform");
  const Layer = await import("effect/Layer");
  const Stream = await import("effect/Stream");
  const { Atom } = await import("effect/reactivity");
  const summary = (): ChatConversationSummary => {
    const seq = relay.messages.at(-1)?.seq ?? 0;
    return {
      id: "c1",
      kind: "dm",
      title: null,
      seq,
      lastReadSeq: Math.max(0, ...relay.reads),
      unreadCount: 0,
      lastMessage: null,
      muted: relay.muted,
      state: "active",
      members: [
        { userId: "usr_me", username: "me", role: "member", state: "active" },
        { userId: "usr_alice", username: "alice", role: "member", state: "active" },
      ],
      canSend: relay.canSend,
      readonlyReason: relay.readonlyReason,
      updatedAt: T0,
    };
  };
  const fakeChatClient = {
    listChatBots: () => Effect.succeed({ bots: [], deliveries: [], schedules: [] }),
    getChatPreferences: () => Effect.succeed({ enabled: true, updatedAt: null }),
    listChatConversations: () => Effect.sync(() => ({ conversations: [summary()] })),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatBlocks: () => Effect.sync(() => ({ blocks: relay.blocks })),
    listChatMessages: () =>
      Effect.sync(() => ({ messages: relay.messages, hasMore: false, conversation: summary() })),
    sendChatMessage: ({
      payload,
    }: {
      readonly payload: {
        readonly clientMessageId: string;
        readonly body: string;
        readonly replyToSeq?: number;
      };
    }) =>
      Effect.suspend(() => {
        relay.sends.push(payload.body);
        relay.replies.push(payload.replyToSeq ?? null);
        if (relay.failSends) {
          return Effect.fail(
            new ManagedRelay.ManagedRelayRequestFailedError({
              action: "call relay chat",
              cause: null,
              status: 500,
            }),
          );
        }
        const message: ChatMessage = {
          conversationId: "c1",
          seq: relay.messages.length + 1,
          authorKind: "user",
          authorId: "usr_me",
          authorUsername: "me",
          clientMessageId: payload.clientMessageId,
          body: payload.body,
          mentions: [],
          replyToSeq: payload.replyToSeq ?? null,
          createdAt: T0,
        };
        relay.messages.push(message);
        return Effect.succeed({ message, created: true });
      }),
    markChatRead: ({ payload }: { readonly payload: { readonly seq: number } }) =>
      Effect.sync(() => {
        relay.reads.push(payload.seq);
        return { lastReadSeq: payload.seq };
      }),
    setChatMuted: ({ payload }: { readonly payload: { readonly muted: boolean } }) =>
      Effect.sync(() => {
        relay.mutes.push(payload.muted);
        relay.muted = payload.muted;
        return { conversation: summary() };
      }),
    unblockChatUser: () =>
      Effect.sync(() => {
        relay.blocks = [];
        relay.canSend = true;
        relay.readonlyReason = null;
        return { blocks: [] };
      }),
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
            Effect.tap((chatChanges) => Effect.sync(() => void (relay.chatChanges = chatChanges))),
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
const { ChatListPlaceholder } = await import("./chatPeople");

function message(seq: number, authorId: string, body: string): ChatMessage {
  return {
    conversationId: "c1",
    seq,
    authorKind: "user",
    authorId,
    authorUsername: authorId === "usr_me" ? "me" : "alice",
    clientMessageId: null,
    body,
    mentions: [],
    replyToSeq: null,
    createdAt: T0,
  };
}

describe("direct conversation", () => {
  it("labels the other person's messages, sends and marks read", async () => {
    relay.messages = [message(1, "usr_alice", "Can we move the review to 4?")];
    relay.reads = [];
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="c1" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Can we move the review to 4?")).toBeVisible();
    // The author line names alice; the breadcrumb title does too.
    await expect.element(screen.getByRole("heading", { name: "alice" })).toBeVisible();

    const composer = screen.getByRole("textbox", { name: "Message" });
    // The timeline and the composer share one pane, so their width follows it.
    const pane = composer.element().closest<HTMLElement>("[data-fwai-content-pane]");
    expect(getComputedStyle(pane!).containerType).toBe("inline-size");
    expect(pane!.contains(screen.getByText("Can we move the review to 4?").element())).toBe(true);
    await userEvent.fill(composer, "Sure, 4 works");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Sure, 4 works")).toBeVisible();
    expect(relay.sends).toEqual(["Sure, 4 works"]);
  });

  it("keeps an unsent draft per account across a reload, and clears it once sent", async () => {
    relay.sends = [];
    // Another account's draft on this browser is never shown here.
    localStorage.setItem(
      "fwai:chat-drafts:v1:usr_other",
      JSON.stringify({ version: 1, drafts: { c1: { text: "not yours", uploads: [] } } }),
    );
    const page = () =>
      render(
        <AppAtomRegistryProvider>
          <FwaiChatConversationPage conversationId="c1" />
        </AppAtomRegistryProvider>,
      );
    {
      await using screen = await page();
      const composer = screen.getByRole("textbox", { name: "Message" });
      await expect.element(composer).toHaveValue("");
      await userEvent.fill(composer, "half a thought");
      await vi.waitFor(() =>
        expect(localStorage.getItem("fwai:chat-drafts:v1:usr_me")).toContain("half a thought"),
      );
    }
    // Left and opened again (a reload reads the same storage).
    await using screen = await page();
    const composer = screen.getByRole("textbox", { name: "Message" });
    await expect.element(composer).toHaveValue("half a thought");
    await userEvent.click(composer);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(relay.sends).toEqual(["half a thought"]));
    await expect.element(composer).toHaveValue("");
    await vi.waitFor(() =>
      expect(localStorage.getItem("fwai:chat-drafts:v1:usr_me")).not.toContain("half a thought"),
    );
    localStorage.removeItem("fwai:chat-drafts:v1:usr_other");
  });

  it("answers a message from its menu, then shows what the answer is to", async () => {
    relay.sends = [];
    relay.replies = [];
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="c1" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Can we move the review to 4?")).toBeVisible();
    const row = document.querySelector<HTMLElement>('[data-chat-message="1"]')!;
    const trigger = row.querySelector<HTMLButtonElement>('button[aria-label="Message actions"]')!;
    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("menuitem", { name: "Reply" }));
    // The thread's citation chip, over the composer; typing goes on there.
    await expect
      .element(screen.getByText("Replying to alice: Can we move the review to 4?"))
      .toBeVisible();
    const composer = screen.getByRole("textbox", { name: "Message" });
    await expect.element(composer).toHaveFocus();
    await userEvent.keyboard("Yes, 4 is fine");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(relay.replies).toEqual([1]));
    await expect.element(screen.getByText(/Replying to alice/)).not.toBeInTheDocument();
    // The sent answer carries a card that goes to the message it answers.
    const quote = screen.getByRole("button", { name: "Go to the message from alice" }).last();
    await expect.element(quote).toBeVisible();
    await userEvent.click(quote);
    // Marked as a search hit is (the same jump).
    await vi.waitFor(() =>
      expect(document.querySelector('[data-chat-message="1"]')?.className).toContain(
        "bg-warning/12",
      ),
    );
  });

  // The tests share one chat service, as the app does, so the conversation only grows.
  it("keeps a failed send with retry", async () => {
    relay.sends = [];
    relay.failSends = true;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="c1" />
      </AppAtomRegistryProvider>,
    );
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.fill(composer, "hello?");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Not sent")).toBeVisible();
    relay.failSends = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await expect.element(screen.getByText("Not sent")).not.toBeInTheDocument();
    expect(relay.sends).toEqual(["hello?", "hello?"]);
  });

  it("opens the details card on a narrow window too, and closes it", async () => {
    await page.viewport(800, 700);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="c1" />
      </AppAtomRegistryProvider>,
    );
    const details = screen.getByRole("button", { name: "Details" });
    await expect.element(details).toBeVisible();
    expect(screen.getByRole("complementary", { name: "Details" }).query()).toBeNull();
    await userEvent.click(details);
    await expect.element(screen.getByRole("button", { name: "Block" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Close details" }));
    expect(screen.getByRole("complementary", { name: "Details" }).query()).toBeNull();
    await page.viewport(1280, 800);
  });

  it("mutes notifications from the details card and shows it is on", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="c1" />
      </AppAtomRegistryProvider>,
    );
    const toggle = screen.getByRole("switch", { name: "Mute notifications" });
    await expect.element(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await expect.element(toggle).toBeChecked();
    expect(relay.mutes).toEqual([true]);
    await userEvent.click(toggle);
    await expect.element(toggle).not.toBeChecked();
    expect(relay.mutes).toEqual([true, false]);
  });

  it("offers to read again when the first read failed", async () => {
    await using screen = await render(
      <ChatListPlaceholder
        loaded={false}
        failed
        failedText="Could not load conversations."
        emptyText="No messages yet"
      />,
    );
    await expect.element(screen.getByText("Could not load conversations.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  it("shows why it is read-only and unblocks from there", async () => {
    relay.canSend = false;
    relay.readonlyReason = "blocked";
    relay.blocks = [{ userId: "usr_alice", username: "alice", createdAt: T0 }];
    // Blocking on another device: the relay hints every device of the account.
    if (relay.chatChanges) {
      PubSub.publishUnsafe(relay.chatChanges as PubSub.PubSub<object>, { type: "chat-changed" });
    }
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="c1" />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(screen.getByText("You blocked this person. Unblock them to send messages."))
      .toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message" }).query()).toBeNull();
    await userEvent.click(screen.getByRole("status").getByRole("button", { name: "Unblock" }));
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toBeVisible();
  });

  it("marks no @name in a direct conversation's draft, not even the other person's", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="c1" />
      </AppAtomRegistryProvider>,
    );
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.fill(composer, "@alice hi");
    await expect.element(composer).toHaveValue("@alice hi");
    expect(document.querySelector("[data-chat-composer-mirror]")).toBeNull();
  });
});
