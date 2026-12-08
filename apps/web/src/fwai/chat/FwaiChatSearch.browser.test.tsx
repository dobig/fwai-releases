import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import type {
  ChatConversationSummary,
  ChatMessage,
  RelayChatMessagesQuery,
  RelayChatSearchQuery,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/** With VITE_FWAI_CHAT_SHOTS=1, review screenshots land in the gitignored __screenshots__. */
async function shot(name: string) {
  if (import.meta.env.VITE_FWAI_CHAT_SHOTS !== "1") return;
  await page.screenshot({ path: `__screenshots__/search/${name}.png` });
}

const OLD = "2026-12-05T08:00:00.000Z";

/** "Launch" (g1): 300 messages, a few about the staging deploy; `searches` records each query. */
const relay = vi.hoisted(() => ({
  messages: [] as Array<ChatMessage>,
  searches: [] as Array<RelayChatSearchQuery>,
  /** Forward reads wait on this. */
  newerGate: Promise.resolve() as Promise<void>,
}));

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
  const summary = (): ChatConversationSummary => ({
    id: "g1",
    kind: "group",
    title: "Launch",
    seq: relay.messages.at(-1)?.seq ?? 0,
    lastReadSeq: relay.messages.at(-1)?.seq ?? 0,
    unreadCount: 0,
    lastMessage: null,
    muted: false,
    state: "active",
    members: [
      { userId: "usr_me", username: "me", role: "owner", state: "active" },
      { userId: "usr_alice", username: "alice", role: "member", state: "active" },
    ],
    canSend: true,
    readonlyReason: null,
    updatedAt: OLD,
  });
  const fakeChatClient = {
    listChatBots: () => Effect.succeed({ bots: [], deliveries: [], schedules: [] }),
    listChatGroupInvitations: () => Effect.succeed({ invitations: [] }),
    listChatGroupLinks: () => Effect.succeed({ links: [] }),
    getChatPreferences: () => Effect.succeed({ enabled: true, updatedAt: null }),
    listChatConversations: () => Effect.sync(() => ({ conversations: [summary()] })),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
    markChatRead: ({ payload }: { readonly payload: { readonly seq: number } }) =>
      Effect.succeed({ lastReadSeq: payload.seq }),
    listChatMessages: ({ query }: { readonly query: RelayChatMessagesQuery }) =>
      Effect.promise(() => (query.after !== undefined ? relay.newerGate : Promise.resolve())).pipe(
        Effect.map(() => {
          const limit = query.limit ?? 50;
          const all = relay.messages;
          const rest =
            query.after !== undefined
              ? all.filter((m) => m.seq > query.after!)
              : query.before === undefined
                ? all
                : all.filter((m) => m.seq < query.before!);
          const page = query.after !== undefined ? rest.slice(0, limit) : rest.slice(-limit);
          return { messages: page, hasMore: rest.length > limit, conversation: summary() };
        }),
      ),
    searchChatMessages: ({ query }: { readonly query: RelayChatSearchQuery }) =>
      query.q === "的"
        ? Effect.fail({ _tag: "RelayChatRefusedError", code: "search_too_broad" })
        : Effect.sync(() => {
            relay.searches.push(query);
            const terms = query.q.toLowerCase().split(/\s+/u);
            const hits = relay.messages
              .filter((m) => terms.every((term) => m.body.toLowerCase().includes(term)))
              .toReversed()
              .map((m) => ({
                conversationId: m.conversationId,
                seq: m.seq,
                authorKind: m.authorKind,
                authorId: m.authorId,
                authorName: m.authorUsername,
                createdAt: m.createdAt,
                snippet: m.body,
              }));
            return { hits, nextCursor: null };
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
const { FwaiChatSidebarResults, FwaiChatSidebarSearch } = await import("./FwaiChatSearch");
const { SidebarProvider } = await import("../../components/ui/sidebar");

const BODIES: Record<number, string> = {
  37: "明天把服务部署到预发布环境，记得先跑数据库迁移",
  120: "Staging deploy is green, 预发布 looks good",
  280: "预发布环境的监控告警已经恢复",
};

relay.messages = Array.from({ length: 300 }, (_, index) => {
  const seq = index + 1;
  return {
    conversationId: "g1",
    seq,
    authorKind: "user",
    authorId: seq % 2 === 0 ? "usr_me" : "usr_alice",
    authorUsername: seq % 2 === 0 ? "me" : "alice",
    clientMessageId: null,
    body: BODIES[seq] ?? `例行同步 ${seq}`,
    mentions: [],
    replyToSeq: null,
    createdAt: OLD,
  } satisfies ChatMessage;
});

const app = () =>
  render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <div className="flex h-dvh w-full">
          <div className="flex w-72 shrink-0 flex-col border-e border-border">
            <FwaiChatSidebarSearch />
            <FwaiChatSidebarResults fallback={<p>conversation list</p>} />
          </div>
          <div className="relative flex min-w-0 flex-1 flex-col">
            <FwaiChatConversationPage conversationId="g1" />
          </div>
        </div>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/chat/g1" },
  );

const focused = () => document.querySelector("[data-chat-focused]")?.getAttribute("data-chat-seq");

/** The marked message lies within the timeline's visible area. */
function inView(seq: number) {
  const wrapper = document.querySelector(`[data-chat-seq="${seq}"]`)!;
  // Unmarked rows are `display: contents`; their first child has the box.
  const row = (
    getComputedStyle(wrapper).display === "contents" ? wrapper.firstElementChild! : wrapper
  ).getBoundingClientRect();
  const box = document.querySelector("[data-chat-timeline]")!.getBoundingClientRect();
  return row.top >= box.top && row.bottom <= box.bottom;
}

describe("message search", () => {
  it("finds Chinese text from the sidebar and jumps to an old message, then back", async () => {
    await page.viewport(1280, 800);
    await using screen = await app();
    await expect.element(screen.getByText("例行同步 300")).toBeInTheDocument();
    await expect.element(screen.getByText("conversation list")).toBeVisible();
    // A long conversation opens at its newest message, and can scroll back.
    await expect.poll(() => inView(300)).toBe(true);
    expect(document.querySelector("[data-chat-timeline]")!.scrollHeight).toBeGreaterThan(
      document.querySelector("[data-chat-timeline]")!.clientHeight,
    );

    // One Latin letter searches nothing; a Chinese word does.
    await userEvent.fill(screen.getByRole("searchbox", { name: "Search messages" }), "s");
    await expect.element(screen.getByText("conversation list")).toBeVisible();
    await userEvent.fill(screen.getByRole("searchbox", { name: "Search messages" }), "预发布");
    const results = screen.getByRole("list", { name: "Search messages" });
    await expect.element(results).toBeVisible();
    await expect.poll(() => results.getByRole("button").elements().length).toBe(3);
    // This device's history answers: the relay is not asked (plan §2.7).
    expect(relay.searches).toEqual([]);
    // The match is marked, and global hits name their conversation.
    expect(
      [...document.querySelectorAll("[data-chat-search-results] mark")].map((el) => el.textContent),
    ).toEqual(["预发布", "预发布", "预发布"]);
    expect(results.getByRole("button").first().element().textContent).toContain("Launch · You");
    await shot("sidebar-results");

    // Message 37 is older than the newest page: a window opens around it.
    await userEvent.click(document.querySelector<HTMLElement>('[data-chat-search-hit="g1:37"]')!);
    await expect.poll(focused).toBe("37");
    await expect.poll(() => inView(37)).toBe(true);
    await expect
      .element(page.elementLocator(document.querySelector('[data-chat-seq="37"]')!))
      .toBeVisible();
    expect(document.querySelector('[data-chat-seq="37"]')!.textContent).toContain(BODIES[37]);
    await expect.element(screen.getByRole("button", { name: "Back to latest" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Show newer messages" })).toBeVisible();
    await shot("jumped");

    await userEvent.click(screen.getByRole("button", { name: "Back to latest" }));
    await expect.element(screen.getByText("例行同步 300")).toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Back to latest" }))
      .not.toBeInTheDocument();

    // A hit the timeline holds needs no window.
    await userEvent.click(document.querySelector<HTMLElement>('[data-chat-search-hit="g1:280"]')!);
    await expect.poll(focused).toBe("280");
    expect(screen.getByRole("button", { name: "Back to latest" }).query()).toBeNull();
  });

  it("searches inside the open conversation and says when nothing matches", async () => {
    await page.viewport(1280, 800);
    await using screen = await app();
    await expect.element(screen.getByText("例行同步 300")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Search in conversation" }));
    const field = screen.getByRole("searchbox", { name: "Search in conversation" });
    await expect.element(field).toHaveFocus();
    await userEvent.fill(field, "staging DEPLOY");
    await expect
      .element(
        page
          .getByRole("complementary", { name: "Search in conversation" })
          .getByText("Staging", { exact: true }),
      )
      .toBeVisible();
    expect(relay.searches).toEqual([]);
    await shot("conversation-search");

    await userEvent.click(document.querySelector<HTMLElement>('[data-chat-search-hit="g1:120"]')!);
    await expect.poll(focused).toBe("120");
    await expect.poll(() => inView(120)).toBe(true);
    await shot("conversation-jumped");

    await userEvent.fill(field, "没有这个词");
    await expect.element(screen.getByText("No messages found")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(field).not.toBeInTheDocument();
  });

  it("holds earlier pages in place and pages a jumped window newer from this device", async () => {
    await page.viewport(1280, 800);
    await using screen = await app();
    await expect.element(screen.getByText("例行同步 300")).toBeInTheDocument();
    // Reading back from the top must not drag the view along with the inserted page.
    const earlier = screen.getByRole("button", { name: "Load earlier messages" });
    expect(getComputedStyle(earlier.element()).overflowAnchor).toBe("none");

    await userEvent.fill(screen.getByRole("searchbox", { name: "Search messages" }), "数据库迁移");
    const hit = await vi.waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-chat-search-hit="g1:37"]');
      if (element === null) throw new Error("no hit yet");
      return element;
    });
    await userEvent.click(hit);
    const newer = screen.getByRole("button", { name: "Show newer messages" });
    await expect.element(newer).toBeEnabled();
    await userEvent.click(newer);
    await expect.element(newer).toBeEnabled();
    await shot("paged-newer");
  });
});
