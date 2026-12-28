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

/**
 * The relay for usr_me in "Launch" (g1), with alice and bob, and usr_me's AI Reviewer: a timeline
 * over two days with a run of system messages, a run of alice's, AI replies and mentions.
 */
const relay = vi.hoisted(() => ({
  messages: [] as Array<ChatMessage>,
  /** "Sweeps" (g2), where alice's scheduled task posts. */
  sweeps: [] as Array<ChatMessage>,
  revision: 0,
  edits: [] as Array<string>,
  deletes: [] as Array<number>,
  sent: [] as Array<{
    readonly body: string;
    readonly mentions?: unknown;
    readonly replyToSeq?: number;
  }>,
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
  const messagesOf = (id: string) => (id === "g2" ? relay.sweeps : relay.messages);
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
        bots:
          params.id === "g1" || params.id === "g2"
            ? [{ ...helper, conversationId: params.id }]
            : [],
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
      readonly payload: {
        readonly clientMessageId: string;
        readonly body: string;
        readonly mentions?: unknown;
        readonly replyToSeq?: number;
      };
    }) =>
      Effect.sync(() => {
        relay.sent.push({
          body: payload.body,
          mentions: payload.mentions,
          ...(payload.replyToSeq === undefined ? {} : { replyToSeq: payload.replyToSeq }),
        });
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
  return {
    chat: createChatAtoms(Atom.runtime(layer)),
    // No environment here reports its group AIs, so rows show no model line.
    chatBotsState: {
      stateAtom: Atom.family((_environmentId: string) => Atom.make(null)),
      versionAtom: Atom.family((_environmentId: string) => Atom.make(0)),
    },
  } as never;
});

vi.mock(import("../../components/sharing/colleagues"), async (original) => ({
  ...(await original()),
  useSignedInUserId: () => "usr_me",
  useOrganizationDirectory: () => null,
}));

const { FwaiChatConversationPage } = await import("./FwaiChatPages");
const { setChatDraftReply } = await import("./chatDrafts");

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

/**
 * "Launch" as the relay holds it: a run of system messages, a run of alice's, AI replies with
 * Markdown, a code block and a link, and mentions. Each test seeds it; the chat service is shared.
 */
const launchMessages = (): Array<ChatMessage> => [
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
  message(7, "b1", "Both fixed.\n\n```sh\nvp test\n```", at(4, 10, 11), {
    authorKind: "bot",
    authorUsername: "Reviewer",
  }),
  message(8, "usr_bob", "@me and @alice, shipping now. @carol is not here.", at(5, 9, 0), {
    replyToSeq: 6,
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

/** Resets what the relay and this browser keep for "Launch". */
const setup = () => {
  relay.messages = launchMessages();
  relay.revision = 1;
  relay.edits = [];
  relay.deletes = [];
  relay.sent = [];
  setChatDraftReply("usr_me", "g1", undefined);
};

const row = (seq: number) => document.querySelector<HTMLElement>(`[data-chat-message="${seq}"]`)!;

describe("message rows", () => {
  it("lays out runs, days, system lines, AI replies and mentions like the rest of the app", async () => {
    setup();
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

  it("#600: a click answers a message, another switches, the same one again stops", async () => {
    setup();
    await page.viewport(1100, 900);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText(/shipping now/)).toBeVisible();
    const composer = screen.getByRole("textbox", { name: "Message" });
    const chip = () => document.querySelector("[data-chat-reply-chip]");
    const replying = () =>
      [...document.querySelectorAll<HTMLElement>("[data-chat-replying]")].map((element) =>
        Number(element.dataset.chatMessage),
      );

    await userEvent.click(screen.getByText("Release notes are in the doc."));
    await expect
      .element(screen.getByText("Replying to alice: Release notes are in the doc."))
      .toBeVisible();
    await expect.element(composer).toHaveFocus();
    expect(replying()).toEqual([3]);

    // An AI's reply too: the answer and the mark move to it.
    await userEvent.click(screen.getByText("Both fixed."));
    await expect.element(screen.getByText(/^Replying to Reviewer: Both fixed/)).toBeVisible();
    expect(replying()).toEqual([7]);

    // The same one again: no longer answered.
    await userEvent.click(screen.getByText("Both fixed."));
    await vi.waitFor(() => expect(chip()).toBeNull());
    expect(replying()).toEqual([]);

    // What has a click of its own keeps it: a link, a mention, the copy button, the menu button.
    const keepLinksHere = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("a")) event.preventDefault();
    };
    document.addEventListener("click", keepLinksHere, { capture: true });
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      await userEvent.click(row(6).querySelector("a")!);
      await userEvent.click(row(8).querySelector("[data-chat-mention]")!);
      await userEvent.click(row(7).querySelector('[aria-label="Copy code"]')!);
      await vi.waitFor(() => expect(write).toHaveBeenCalledWith("vp test"));
      await userEvent.click(row(3).querySelector('[aria-label="Message actions"]')!);
      await userEvent.keyboard("{Escape}");
      expect(chip()).toBeNull();
    } finally {
      document.removeEventListener("click", keepLinksHere, { capture: true });
    }

    // Text selected by dragging: the click that ends the drag answers nothing.
    const text = screen.getByText("Can everyone skim before 4?").element();
    window.getSelection()!.selectAllChildren(text);
    text.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    expect(chip()).toBeNull();
    window.getSelection()!.removeAllRanges();

    // The menu's Reply still answers, and its click does not reach the row through the portal.
    await userEvent.click(row(3).querySelector('[aria-label="Message actions"]')!);
    await userEvent.click(page.getByRole("menuitem", { name: "Reply" }));
    await expect.element(screen.getByText(/^Replying to alice: Release notes/)).toBeVisible();

    // The quote goes to the message it answers, and leaves the answer as it was.
    await userEvent.click(
      row(8).querySelector<HTMLElement>('[aria-label="Go to the message from Reviewer"]')!,
    );
    await vi.waitFor(() => expect(row(6).className).toContain("bg-warning/12"));
    expect(replying()).toEqual([3]);
    setChatDraftReply("usr_me", "g1", undefined);
  });

  it("#603: answering an AI names it at the start, and a change of answer takes that back", async () => {
    setup();
    await page.viewport(1100, 900);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText(/shipping now/)).toBeVisible();
    const composer = screen.getByRole("textbox", { name: "Message" });
    const textarea = () => composer.element() as HTMLTextAreaElement;
    const aiReply = () => screen.getByText("Both fixed.");
    const aliceMessage = () => screen.getByText("Release notes are in the doc.");
    await userEvent.fill(composer, "please look");

    await userEvent.click(aiReply());
    await expect.element(composer).toHaveValue("@Reviewer please look");
    await expect.element(composer).toHaveFocus();
    expect(textarea().selectionStart).toBe("@Reviewer ".length);
    expect(
      [...document.querySelectorAll("[data-chat-composer-body] [data-chat-mention]")].map(
        (span) => span.textContent,
      ),
    ).toEqual(["@Reviewer"]);

    // Answering a person instead, or nothing, takes it back.
    await userEvent.click(aliceMessage());
    await expect.element(composer).toHaveValue("please look");
    await userEvent.click(aiReply());
    await expect.element(composer).toHaveValue("@Reviewer please look");
    await userEvent.click(aiReply());
    await expect.element(composer).toHaveValue("please look");

    // The menu's Reply names it too, and the chip's ✕ takes it back.
    await userEvent.click(row(7).querySelector('[aria-label="Message actions"]')!);
    await userEvent.click(page.getByRole("menuitem", { name: "Reply" }));
    await expect.element(composer).toHaveValue("@Reviewer please look");
    await expect.element(composer).toHaveFocus();
    expect(textarea().selectionStart).toBe("@Reviewer ".length);
    await userEvent.click(screen.getByRole("button", { name: "Cancel reply" }));
    await expect.element(composer).toHaveValue("please look");

    // Once the writer deleted it, a change of answer leaves their text alone.
    await userEvent.click(aiReply());
    await userEvent.fill(composer, "plain words");
    await userEvent.click(aliceMessage());
    await expect.element(composer).toHaveValue("plain words");

    // A name the writer typed is not doubled, and stays when the answer changes.
    await userEvent.fill(composer, "ask @Reviewer");
    await userEvent.click(aiReply());
    await expect.element(composer).toHaveValue("ask @Reviewer");
    await userEvent.click(aliceMessage());
    await expect.element(composer).toHaveValue("ask @Reviewer");

    // Sent, the name is a mention, which is what wakes the AI.
    await userEvent.fill(composer, "go");
    await userEvent.click(aiReply());
    await expect.element(composer).toHaveValue("@Reviewer go");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(relay.sent).toEqual([
        { body: "@Reviewer go", mentions: [{ kind: "bot", id: "b1" }], replyToSeq: 7 },
      ]),
    );
    await expect.element(composer).toHaveValue("");
  });
});

const alice = { userId: "usr_alice", username: "alice" };
const sweepFired = (seq: number, createdAt: string) =>
  message(seq, "system", "(system)", createdAt, {
    authorKind: "system",
    authorUsername: null,
    system: {
      type: "schedule_fired",
      actor: alice,
      bot: { id: "b1", name: "Reviewer" },
      scheduleName: "Daily sweep",
    },
  });
/** The reply "Daily sweep" woke, answering the note that said it ran. */
const sweepRun = (seq: number, note: number, body: string, createdAt: string) =>
  message(seq, "b1", body, createdAt, {
    authorKind: "bot",
    authorUsername: "Reviewer",
    replyToSeq: note,
    botRun: {
      deliveryId: `d${seq}`,
      hop: 1,
      trigger: { kind: "schedule", scheduleId: "s1", scheduleName: "Daily sweep" },
      rootUserId: "usr_alice",
      rootUsername: "alice",
      finishedAt: createdAt,
    },
  });

/** A long report, as real scheduled runs post: a heading and ten paragraphs, about 1,800 characters. */
const report = (n: number) =>
  [
    `## Sweep ${n}: **${n + 1} open PRs**`,
    ...Array.from(
      { length: 10 },
      (_, line) =>
        `Paragraph ${line + 1} of sweep ${n}: the queue was reviewed again this morning, and the notes below say what moved, what is blocked and who is on it next.`,
    ),
  ].join("\n\n");

/** Five long runs of "Daily sweep" over five days, with bob's message after the second. */
const setupSweeps = (answer: number | null) => {
  relay.sweeps = [
    message(1, "system", "(system)", at(1, 9, 0), {
      authorKind: "system",
      authorUsername: null,
      system: { type: "created", actor: alice, title: "Launch" },
    }),
    sweepFired(2, at(1, 9, 30)),
    sweepRun(3, 2, report(1), at(1, 9, 31)),
    sweepFired(4, at(2, 9, 30)),
    sweepRun(5, 4, report(2), at(2, 9, 31)),
    message(6, "usr_bob", "Thanks, merging the first one.", at(2, 10, 0), { replyToSeq: answer }),
    sweepFired(7, at(3, 9, 30)),
    sweepRun(8, 7, report(3), at(3, 9, 31)),
    sweepFired(9, at(4, 9, 30)),
    sweepRun(10, 9, report(4), at(4, 9, 31)),
    sweepFired(11, at(5, 9, 30)),
    sweepRun(12, 11, report(5), at(5, 9, 31)),
  ].map((item) => ({ ...item, conversationId: "g2" }));
};

const cards = () => document.querySelectorAll<HTMLElement>("[data-chat-schedule-card]");
const timeline = () => document.querySelector<HTMLElement>("[data-chat-timeline]")!;
const timelineRows = () =>
  [...timeline().querySelectorAll<HTMLElement>("[data-chat-message]")].map((row) =>
    Number(row.dataset.chatMessage),
  );
const lines = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>("[data-chat-schedule-run]")].map((element) =>
    Number(element.dataset.chatScheduleRun),
  );
const lineOf = (root: ParentNode, seq: number) =>
  root.querySelector<HTMLElement>(`[data-chat-schedule-run="${seq}"]`)!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;

describe("scheduled task cards", () => {
  it("lists a task's newest runs one line each, and opens one in full or all of them", async () => {
    setupSweeps(null);
    await page.viewport(1100, 900);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g2" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Sweep 5: 6 open PRs")).toBeVisible();

    // One card for five runs, at the newest one, beside bob's message; no "task ran" lines.
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.dataset.chatSeq).toBe("12");
    expect(timelineRows()).toEqual([6, 12]);
    const card = cards()[0]!;
    expect(lines(card)).toEqual([12, 10, 8]);
    expect(lineOf(card, 10).textContent).toContain("Sweep 4: 5 open PRs");
    expect(card.textContent).toContain("Reviewer");
    expect(card.textContent).toContain("Daily sweep");
    expect(card.textContent).toContain("5 runs");
    // No run's text is in the timeline, only its first line.
    expect(timeline().textContent).not.toContain("Paragraph 1 of sweep");
    expect(timeline().querySelectorAll("[data-chat-bot-reply]")).toHaveLength(0);
    expect(timeline().textContent).not.toContain("Scheduled task Daily sweep by alice ran");

    // A line opens its run whole, never cut.
    await userEvent.click(lineOf(card, 10));
    await expect.element(page.getByRole("dialog").getByText("Daily sweep")).toBeVisible();
    for (let line = 1; line <= 10; line++) {
      await expect
        .element(
          page.getByRole("dialog").getByText(`Paragraph ${line} of sweep 4:`, { exact: false }),
        )
        .toBeVisible();
    }
    expect(dialog().querySelector("strong")?.textContent).toBe("5 open PRs");

    // Back goes to every run, which opens any of them.
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Back" }));
    await expect.element(page.getByRole("dialog").getByText("5 runs")).toBeVisible();
    expect(lines(dialog())).toEqual([12, 10, 8, 5, 3]);
    await userEvent.click(lineOf(dialog(), 3));
    await expect
      .element(page.getByRole("dialog").getByText("Paragraph 10 of sweep 1:", { exact: false }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    // See all lists them too.
    await screen.getByRole("button", { name: "See all" }).click();
    await expect.element(page.getByRole("dialog").getByText("5 runs")).toBeVisible();
    expect(lines(dialog())).toEqual([12, 10, 8, 5, 3]);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });

  it("replies to a run from its full text", async () => {
    setupSweeps(null);
    await page.viewport(1100, 900);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g2" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Sweep 5: 6 open PRs")).toBeVisible();
    await userEvent.click(lineOf(cards()[0]!, 12));
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Message actions" }),
    );
    await userEvent.click(page.getByRole("menuitem", { name: "Reply" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect
      .poll(() =>
        document.querySelector("[data-chat-reply-chip]")?.getAttribute("data-chat-reply-chip"),
      )
      .toBe("12");
  });

  it("keeps a run someone answered in place as a card of its own, not counted with its task", async () => {
    setupSweeps(3);
    await page.viewport(1100, 900);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g2" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Sweep 5: 6 open PRs")).toBeVisible();

    expect(timelineRows()).toEqual([3, 6, 12]);
    expect([...cards()].map((item) => item.dataset.chatSeq)).toEqual(["3", "12"]);
    const [answered, task] = [...cards()];
    expect(lines(answered!)).toEqual([3]);
    expect(answered!.textContent).toContain("Daily sweep");
    expect(answered!.textContent).not.toContain("run");
    expect(task!.textContent).toContain("4 runs");
    expect(lines(task!)).toEqual([12, 10, 8]);

    // bob's quote goes to the run above it.
    await userEvent.click(document.querySelector<HTMLElement>('[data-chat-reply-quote="3"]')!);
    await expect
      .poll(() => document.querySelector('[data-chat-seq="3"]')?.hasAttribute("data-chat-focused"))
      .toBe(true);

    // Its own card opens it, with no list to go back to.
    await userEvent.click(lineOf(answered!, 3));
    await expect
      .element(page.getByRole("dialog").getByText("Paragraph 1 of sweep 1:", { exact: false }))
      .toBeVisible();
    expect(dialog().querySelector('[aria-label="Back"]')).toBeNull();
    await userEvent.keyboard("{Escape}");

    await screen.getByRole("button", { name: "See all" }).click();
    await expect.element(page.getByRole("dialog").getByText("4 runs")).toBeVisible();
    expect(lines(dialog())).toEqual([12, 10, 8, 5]);
  });
});
