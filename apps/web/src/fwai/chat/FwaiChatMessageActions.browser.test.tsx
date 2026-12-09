import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/** With VITE_FWAI_CHAT_SHOTS=1, review screenshots land in the gitignored __screenshots__. */
async function shot(name: string) {
  if (import.meta.env.VITE_FWAI_CHAT_SHOTS !== "1") return;
  await page.screenshot({ path: `__screenshots__/message-actions/${name}.png` });
}

/**
 * The relay for usr_me: "Launch" (g1), where usr_me is an admin, bob the owner and alice a
 * member; and "Weekly" (g2), where usr_me is a member and owns the AI Helper, since removed.
 */
const relay = vi.hoisted(() => ({
  messages: [] as Array<ChatMessage>,
  weekly: [] as Array<ChatMessage>,
  revision: 0,
  edits: [] as Array<string>,
  deletes: [] as Array<number>,
}));

const OLD = "2026-12-05T08:00:00.000Z";
/** Later than any clock the test runs on, so one's own message is still inside both windows. */
const SENT = "2999-01-01T00:00:00.000Z";
const NOW = SENT;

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
  const messagesOf = (id: string) => (id === "g1" ? relay.messages : relay.weekly);
  const summary = (id: string): ChatConversationSummary => ({
    id,
    kind: "group",
    title: id === "g1" ? "Launch" : "Weekly",
    seq: messagesOf(id).at(-1)?.seq ?? 0,
    revision: relay.revision,
    lastReadSeq: messagesOf(id).at(-1)?.seq ?? 0,
    unreadCount: 0,
    lastMessage: null,
    muted: false,
    state: "active",
    members: [
      { userId: "usr_me", username: "me", role: id === "g1" ? "admin" : "member", state: "active" },
      { userId: "usr_bob", username: "bob", role: "owner", state: "active" },
      { userId: "usr_alice", username: "alice", role: "member", state: "active" },
    ],
    canSend: true,
    readonlyReason: null,
    updatedAt: OLD,
  });
  const change = (id: string, seq: number, apply: (message: ChatMessage) => ChatMessage) => {
    relay.revision += 1;
    const next = messagesOf(id).map((message) =>
      message.seq === seq ? { ...apply(message), revision: relay.revision } : message,
    );
    if (id === "g1") relay.messages = next;
    else relay.weekly = next;
    return { message: next.find((message) => message.seq === seq)! };
  };
  const helper = {
    id: "b1",
    conversationId: "g2",
    name: "Helper",
    ownerUserId: "usr_me",
    ownerUsername: "me",
    environmentId: "env-1",
    threadId: "thread-b1",
    status: "removed",
    pausedReason: null,
    policy: {
      mentionPolicy: "all_members",
      selectedUserIds: [],
      runtimeModeCeiling: null,
      allowSchedules: true,
    },
    createdSeq: 1,
    lastReplySeq: null,
    createdAt: OLD,
  };
  type Params = { readonly params: { readonly id: string; readonly seq: number } };
  const fakeChatClient = {
    listChatBots: ({ params }: Params) =>
      Effect.succeed({
        bots: params.id === "g2" ? [helper] : [],
        deliveries: [],
        schedules: [],
      }),
    listChatGroupInvitations: () => Effect.succeed({ invitations: [] }),
    listChatGroupLinks: () => Effect.succeed({ links: [] }),
    getChatPreferences: () => Effect.succeed({ enabled: true, updatedAt: null }),
    listChatConversations: () =>
      Effect.sync(() => ({ conversations: [summary("g1"), summary("g2")] })),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
    listChatMessages: ({ params }: Params) =>
      Effect.sync(() => ({
        messages: messagesOf(params.id),
        hasMore: false,
        conversation: summary(params.id),
      })),
    sendChatMessage: ({
      params,
      payload,
    }: Params & {
      readonly payload: { readonly clientMessageId: string; readonly body: string };
    }) =>
      Effect.sync(() => {
        const message: ChatMessage = {
          conversationId: params.id,
          seq: messagesOf(params.id).length + 1,
          authorKind: "user",
          authorId: "usr_me",
          authorUsername: "me",
          clientMessageId: payload.clientMessageId,
          body: payload.body,
          mentions: [],
          replyToSeq: null,
          createdAt: SENT,
        };
        if (params.id === "g1") relay.messages = [...relay.messages, message];
        else relay.weekly = [...relay.weekly, message];
        // The AI it named is paused: the sender sees a note under it.
        return { message, created: true, botMentions: [{ botId: "b1", outcome: "paused" }] };
      }),
    markChatRead: ({ payload }: { readonly payload: { readonly seq: number } }) =>
      Effect.succeed({ lastReadSeq: payload.seq }),
    editChatMessage: ({
      params,
      payload,
    }: Params & { readonly payload: { readonly body: string } }) =>
      Effect.sync(() => {
        relay.edits.push(payload.body);
        return change(params.id, params.seq, (message) => ({
          ...message,
          body: payload.body,
          editedAt: NOW,
        }));
      }),
    deleteChatMessage: ({ params }: Params) =>
      Effect.sync(() => {
        relay.deletes.push(params.seq);
        return change(params.id, params.seq, (message) => ({
          ...message,
          body: "",
          recalled: { userId: "usr_me", username: "me", at: NOW },
        }));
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

function message(
  seq: number,
  authorId: string,
  body: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    conversationId: "g1",
    seq,
    authorKind: "user",
    authorId,
    authorUsername: authorId.replace("usr_", ""),
    clientMessageId: null,
    body,
    mentions: [],
    replyToSeq: null,
    createdAt: OLD,
    ...extra,
  };
}

const actionsOf = (screen: Awaited<ReturnType<typeof render>>, seq: number) =>
  screen
    .getByRole("button", { name: "Message actions" })
    .elements()
    .find((element) => element.closest(`[data-chat-message="${seq}"]`) !== null)!;

describe("editing and taking back messages", () => {
  it("edits and recalls one's own message, and deletes a member's as an admin", async () => {
    relay.messages = [
      message(1, "usr_alice", "Ship it on Friday?"),
      message(2, "usr_bob", "Friday works, after the review.", { editedAt: OLD, revision: 1 }),
      message(3, "usr_alice", "", {
        recalled: { userId: "usr_alice", username: "alice", at: OLD },
        revision: 2,
      }),
      message(4, "usr_me", "Lets aim for Thursday", { createdAt: SENT }),
    ];
    relay.revision = 2;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("alice recalled a message")).toBeVisible();
    await expect.element(screen.getByText("(edited)")).toBeVisible();
    // The owner's message offers an admin only a reply; a member's and one's own more.
    const owners = document.querySelector('[data-chat-message="2"]');
    await userEvent.click(owners!.querySelector<HTMLElement>('[aria-label="Message actions"]')!);
    await expect.element(page.getByRole("menuitem", { name: "Reply" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Edit" }).query()).toBeNull();
    expect(page.getByRole("menuitem", { name: "Delete" }).query()).toBeNull();
    await userEvent.keyboard("{Escape}");

    await userEvent.hover(screen.getByText("Lets aim for Thursday"));
    await shot("hover");
    await userEvent.click(actionsOf(screen, 4));
    await expect.element(page.getByRole("menuitem", { name: "Edit" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Recall" })).toBeVisible();
    await shot("menu-own");
    await userEvent.click(page.getByRole("menuitem", { name: "Edit" }));

    const editor = screen.getByRole("textbox", { name: "Editing message" });
    await expect.element(editor).toHaveValue("Lets aim for Thursday");
    await userEvent.fill(editor, "Let's aim for Thursday");
    await shot("editing");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText(/^Let's aim for Thursday/)).toBeVisible();
    expect(relay.edits).toEqual(["Let's aim for Thursday"]);
    // The normal composer is back.
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toBeVisible();

    await userEvent.click(actionsOf(screen, 4));
    await userEvent.click(page.getByRole("menuitem", { name: "Recall" }));
    await expect.element(screen.getByText("You recalled a message")).toBeVisible();

    await userEvent.click(actionsOf(screen, 1));
    await expect.element(page.getByRole("menuitem", { name: "Edit" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("menuitem", { name: "Delete" }));
    await expect.element(page.getByText("Delete this message?")).toBeVisible();
    await shot("delete-confirm");
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Delete" }));
    await expect.element(screen.getByText("You deleted a message")).toBeVisible();
    expect(relay.deletes).toEqual([4, 1]);
    await shot("after");
  });

  const weekly = () =>
    render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g2" />
      </AppAtomRegistryProvider>,
    );

  // These three read "Weekly" in turn; the chat service, like the app's, keeps it between them.
  it("R133: keeps the author line of a run whose first message was recalled", async () => {
    relay.weekly = [
      message(1, "usr_alice", "", {
        conversationId: "g2",
        recalled: { userId: "usr_alice", username: "alice", at: OLD },
        revision: 1,
      }),
      message(2, "usr_alice", "Second in a row", { conversationId: "g2" }),
      message(3, "b1", "Here is the summary.", { conversationId: "g2", authorKind: "bot" }),
    ];
    relay.deletes = [];
    await using screen = await weekly();
    await expect.element(screen.getByText("Second in a row")).toBeVisible();
    // The note before it ends alice's run: her name shows again over the second message.
    expect(document.querySelector('[data-chat-message="2"]')!.textContent).toContain("alice");
    await shot("run-after-recall");
  });

  it("R130: lets a member who owns an AI delete its reply, the AI removed or not", async () => {
    await using screen = await weekly();
    await expect.element(screen.getByText("Here is the summary.")).toBeVisible();
    const reply = document.querySelector('[data-chat-bot-reply="3"]')!.parentElement!;
    await userEvent.click(reply.querySelector<HTMLElement>('[aria-label="Message actions"]')!);
    await userEvent.click(page.getByRole("menuitem", { name: "Delete" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Delete" }));
    await expect.element(screen.getByText("You deleted a message")).toBeVisible();
    expect(relay.deletes).toEqual([3]);
  });

  it("R133: drops the notes under a sent message when it is recalled", async () => {
    await using screen = await weekly();
    await userEvent.fill(screen.getByRole("textbox", { name: "Message" }), "@Helper ping");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("@Helper ping")).toBeVisible();
    await vi.waitFor(() =>
      expect(document.querySelector("[data-chat-bot-notices]")).not.toBeNull(),
    );
    await userEvent.click(actionsOf(screen, 4));
    await userEvent.click(page.getByRole("menuitem", { name: "Recall" }));
    await expect.element(screen.getByText("You recalled a message")).toBeVisible();
    expect(document.querySelector("[data-chat-bot-notices]")).toBeNull();
    await shot("after-recall-notes");
  });
});

describe("mentions in the edit draft", () => {
  it("marks a member's @name a sent message ends with, and keeps it aligned when scrolled", async () => {
    const long = `${"line\n".repeat(30)}thanks @alice`;
    // Earlier tests leave g1 read up to its last seq: a later one arrives as new.
    relay.revision += 1;
    relay.messages = [
      ...relay.messages,
      message(50, "usr_me", long, { createdAt: SENT, revision: relay.revision }),
    ];
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await expect.poll(() => document.querySelector('[data-chat-message="50"]')).not.toBeNull();
    await userEvent.click(actionsOf(screen, 50));
    await userEvent.click(page.getByRole("menuitem", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "Editing message" });
    await expect.element(editor).toHaveValue(long);
    const mirror = () => document.querySelector<HTMLElement>("[data-chat-composer-mirror]");
    await expect
      .poll(() => mirror()?.querySelector("[data-chat-mention]")?.textContent)
      .toBe("@alice");
    const textarea = editor.element() as HTMLTextAreaElement;
    expect(textarea.selectionStart).toBe(long.length);
    textarea.scrollTop = textarea.scrollHeight;
    await expect.poll(() => textarea.scrollTop).toBeGreaterThan(0);
    await expect.poll(() => mirror()?.scrollTop).toBe(textarea.scrollTop);
  });
});
