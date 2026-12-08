import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/**
 * The relay for usr_me in "Launch" (g1), with alice and bob, and usr_me's AI Reviewer: a timeline
 * over two days with a run of system messages, a run of alice's, AI replies and mentions.
 */
const relay = vi.hoisted(() => ({
  messages: [] as Array<ChatMessage>,
  revision: 0,
  edits: [] as Array<string>,
  deletes: [] as Array<number>,
}));

/** Local wall-clock times, so runs and days hold in any time zone. */
const at = (day: number, hour: number, minute: number) =>
  new Date(2026, 11, day, hour, minute).toISOString();
const OLD = at(4, 8, 0);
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
  const messagesOf = (_id: string) => relay.messages;
  const summary = (id: string): ChatConversationSummary => ({
    id,
    kind: "group",
    title: "Launch",
    seq: messagesOf(id).at(-1)?.seq ?? 0,
    revision: relay.revision,
    lastReadSeq: messagesOf(id).at(-1)?.seq ?? 0,
    unreadCount: 0,
    lastMessage: null,
    muted: false,
    state: "active",
    members: [
      { userId: "usr_me", username: "me", role: "admin", state: "active" },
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
    relay.messages = next;
    return { message: next.find((message) => message.seq === seq)! };
  };
  const helper = {
    id: "b1",
    conversationId: "g1",
    name: "Reviewer",
    ownerUserId: "usr_me",
    ownerUsername: "me",
    environmentId: "env-1",
    threadId: "thread-b1",
    status: "active",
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
        bots: params.id === "g1" ? [helper] : [],
        deliveries: [],
        schedules: [],
      }),
    listChatGroupInvitations: () => Effect.succeed({ invitations: [] }),
    listChatGroupLinks: () => Effect.succeed({ links: [] }),
    getChatPreferences: () => Effect.succeed({ enabled: true, updatedAt: null }),
    listChatConversations: () => Effect.sync(() => ({ conversations: [summary("g1")] })),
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
        relay.messages = [...relay.messages, message];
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
  createdAt: string,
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
    createdAt,
    ...extra,
  };
}

const me = { userId: "usr_me", username: "me" };
const system = (seq: number, createdAt: string, event: ChatMessage["system"]) =>
  message(seq, "system", "(system)", createdAt, {
    authorKind: "system",
    authorUsername: null,
    system: event,
  });

const row = (seq: number) => document.querySelector<HTMLElement>(`[data-chat-message="${seq}"]`)!;

describe("message rows", () => {
  it("lays out runs, days, system lines, AI replies and mentions like the rest of the app", async () => {
    relay.messages = [
      system(1, at(4, 9, 0), { type: "created", actor: me, title: "Launch" }),
      system(2, at(4, 9, 0), {
        type: "invited",
        actor: me,
        targets: [
          { userId: "usr_alice", username: "alice" },
          { userId: "usr_bob", username: "bob" },
        ],
      }),
      message(3, "usr_alice", "Release notes are in the doc.", at(4, 10, 0)),
      message(4, "usr_alice", "Can everyone skim before 4?", at(4, 10, 3)),
      message(5, "usr_alice", "Reminder: 4 o'clock.", at(4, 10, 9)),
      message(
        6,
        "b1",
        "Looked at it: **two typos**.\n\n![chart](https://img.example.test/chart.png)",
        at(4, 10, 10),
        { authorKind: "bot", authorUsername: "Reviewer" },
      ),
      message(7, "b1", "Both fixed.", at(4, 10, 11), {
        authorKind: "bot",
        authorUsername: "Reviewer",
      }),
      message(8, "usr_bob", "@me and @alice, shipping now. @carol is not here.", at(5, 9, 0), {
        mentions: [
          { kind: "user", id: "usr_me" },
          { kind: "user", id: "usr_alice" },
        ],
      }), // Tricks a naive rewrite misreads; each would load from evil.test if rendered as written.
      message(
        9,
        "b1",
        [
          "\\\\![even](https://evil.test/1.png)",
          "``![ticks](https://evil.test/2.png)`",
          "```inline```",
          "![](https://evil.test/3.png) ![][ref]",
          "",
          "[ref]: https://evil.test/4.png",
          "",
          // Read differently by ChatMarkdown's own parser than by CommonMark (V8).
          ':codex-followup[hi]{prompt="`"} ![leak](https://evil.test/5.png) `',
          "",
          "$$\n```\n$$\n![leak](https://evil.test/6.png)\n```",
          "",
          "\\[\n```\n\\]\n![leak](https://evil.test/7.png)\n```",
          "",
          "-      ![leak](https://evil.test/8.png)",
        ].join("\n"),
        at(5, 9, 5),
        { authorKind: "bot", authorUsername: "Reviewer" },
      ),
    ];
    relay.revision = 1;
    await page.viewport(1100, 900);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText(/shipping now/)).toBeVisible();

    // One line for the system messages in a row, a divider for each day.
    await expect
      .element(screen.getByText("You created the group · You invited alice, bob"))
      .toBeVisible();
    expect(document.querySelectorAll("[data-chat-day]")).toHaveLength(2);

    // alice's first two messages are one run; six minutes later a new run starts.
    expect(row(3).hasAttribute("data-chat-run-start")).toBe(true);
    expect(row(4).hasAttribute("data-chat-run-start")).toBe(false);
    expect(row(4).textContent).not.toContain("alice");
    expect(row(5).hasAttribute("data-chat-run-start")).toBe(true);

    // The name stands above the text: a size up and bold.
    const name = screen.getByText("alice", { exact: true }).first().element();
    const text = screen.getByText("Release notes are in the doc.").element();
    expect(parseFloat(getComputedStyle(name).fontSize)).toBeGreaterThan(
      parseFloat(getComputedStyle(text).fontSize),
    );
    expect(Number(getComputedStyle(name).fontWeight)).toBeGreaterThanOrEqual(600);

    // AI replies have the same row, never join the one before, and render Markdown.
    for (const seq of [6, 7]) {
      const reply = row(seq);
      expect(reply.hasAttribute("data-chat-run-start")).toBe(true);
      expect(reply.textContent).toContain("Reviewer");
      expect(reply.textContent).toContain("AI");
    }
    expect(row(6).querySelector("strong")?.textContent).toBe("two typos");
    // An image from someone else's AI is a link that loads nothing.
    expect(row(6).querySelector("img")).toBeNull();
    const chart = row(6).querySelector<HTMLAnchorElement>(
      'a[href="https://img.example.test/chart.png"]',
    );
    expect(chart?.textContent).toBe("chart");

    // Mentions stand out; the reader's more. A name the message did not mention stays text.
    const mentions = [...row(8).querySelectorAll<HTMLElement>("[data-chat-mention]")].map(
      (span) => `${span.dataset.chatMention}:${span.textContent}`,
    );
    expect(mentions).toEqual(["self:@me", "user:@alice"]);

    // V1: none of the tricks loads anything; each is a link that reads as something.
    const tricks = row(9);
    expect(tricks.querySelectorAll("img, video, audio, picture, iframe, source")).toHaveLength(0);
    expect(tricks.innerHTML).not.toMatch(/src="https:\/\/evil/u);
    const hrefs = [...tricks.querySelectorAll<HTMLAnchorElement>("a[href]")].map((link) => [
      link.getAttribute("href"),
      link.textContent?.trim(),
    ]);
    expect(hrefs).toEqual(
      expect.arrayContaining([
        ["https://evil.test/1.png", "even"],
        ["https://evil.test/2.png", "ticks"],
        ["https://evil.test/3.png", "https://evil.test/3.png"],
        ["https://evil.test/4.png", "ref"],
      ]),
    );

    // V3: a joined row is as tall as its line; the hover time stays on one line beside it.
    const joined = row(4).getBoundingClientRect().height;
    const line = screen
      .getByText("Can everyone skim before 4?")
      .element()
      .getBoundingClientRect().height;
    expect(joined).toBeLessThanOrEqual(line + 3);
    const time = row(4).querySelector("[data-chat-run-time] time")!;
    expect(getComputedStyle(time).whiteSpace).toBe("nowrap");
  });
});
