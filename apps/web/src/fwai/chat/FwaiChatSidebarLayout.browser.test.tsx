import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import { createRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/** With VITE_FWAI_CHAT_SHOTS=1, review screenshots land in the gitignored __screenshots__. */
async function shot(name: string) {
  if (import.meta.env.VITE_FWAI_CHAT_SHOTS !== "1") return;
  await page.screenshot({ path: `__screenshots__/sidebar/${name}.png` });
}

vi.mock(import("~/state/chat"), async () => {
  const Effect = await import("effect/Effect");
  const { createChatAtoms, RelayChat, RelayChatConversations } =
    await import("@t3tools/client-runtime/state/chat");
  const { ManagedRelay, SharedThreads } = await import("@t3tools/client-runtime/relay");
  const { Connectivity } = await import("@t3tools/client-runtime/connection");
  const { ClientCapabilities } = await import("@t3tools/client-runtime/platform");
  const PubSub = await import("effect/PubSub");
  const Layer = await import("effect/Layer");
  const Stream = await import("effect/Stream");
  const { Atom } = await import("effect/reactivity");
  const fakeChatClient = {
    listChatBots: () => Effect.succeed({ bots: [], deliveries: [], schedules: [] }),
    getChatPreferences: () => Effect.succeed({ enabled: true, updatedAt: null }),
    listChatConversations: () => Effect.succeed({ conversations: [] }),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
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

// Signed in: the toggle has Agent, and no side has the old personal agent row.
vi.mock(import("~/fwaiAccount/useFwaiAccount"), async (original) => ({
  ...(await original()),
  useFwaiAccount: () => ({ status: "signedIn" }) as never,
}));
vi.mock(import("../../components/sharing/colleagues"), async (original) => ({
  ...(await original()),
  useSignedInUserId: () => "usr_me",
  useOrganizationDirectory: () => ({}) as never,
}));

const { FwaiChatSidebarSwitch } = await import("./FwaiChatSidebar");
const { FwaiChatSidebarToggle } = await import("./FwaiChatSidebarToggle");
const { SidebarThreadHeader } = await import("../../components/sidebar/SidebarThreadHeader");
const { SidebarChromeHeader } = await import("../../components/sidebar/SidebarChrome");
const { SidebarContent, SidebarGroup, SidebarProvider } =
  await import("../../components/ui/sidebar");

/** The thread sidebar's fixed header as `Sidebar.tsx` lays it out, with its real components. */
function ThreadsHeader() {
  return (
    <>
      <SidebarChromeHeader isElectron={false} />
      <SidebarContent
        className="min-h-full"
        fixedHeader={
          <SidebarGroup className="z-[1]">
            <SidebarThreadHeader
              hasProjects={false}
              projectScope={null}
              onNewThread={() => {}}
              newThreadDisabled={false}
              newThreadShortcutLabel={null}
              newThreadInProjectShortcutLabel={null}
              showNewThreadInProjectHint={false}
              searchInputRef={createRef()}
              searchQuery=""
              onSearchQueryChange={() => {}}
              onSearchKeyDown={() => {}}
              isSearching={false}
              searchResultCount={0}
              activeSearchResultIndex={0}
              onClearSearch={() => {}}
            />
            <FwaiChatSidebarToggle />
          </SidebarGroup>
        }
      >
        <p>thread list</p>
      </SidebarContent>
    </>
  );
}

/** Top, left and height of an element, relative to the sidebar column. */
function box(element: Element, column: Element) {
  const rect = element.getBoundingClientRect();
  const origin = column.getBoundingClientRect();
  return {
    top: Math.round(rect.top - origin.top),
    left: Math.round(rect.left - origin.left),
    height: Math.round(rect.height),
  };
}

/** The row above the toggle: search on Threads and Messages, the agent's window on Agent. */
function measure(column: HTMLElement) {
  const top =
    column.querySelector('input[type="search"]')?.closest(".h-8") ??
    column.querySelector("[data-fwai-chat-side]")!.previousElementSibling!;
  const toggle = column.querySelector("[data-fwai-chat-side]")!;
  return { top: box(top, column), toggle: box(toggle, column) };
}

describe("sidebar layout across Agent, Threads and Messages", () => {
  it("keeps the search row and toggle in place and swaps only the buttons", async () => {
    await page.viewport(1100, 700);
    // Each side at its own route, side by side, as switching would show them.
    const column = (side: "agent" | "threads" | "messages") => (
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <div className="flex bg-background p-4">
            <div data-column={side} className="flex h-[600px] w-72 flex-col bg-sidebar">
              {side === "threads" ? <ThreadsHeader /> : <FwaiChatSidebarSwitch threads={null} />}
            </div>
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>
    );
    await using threadsScreen = await render(column("threads"), { router: "/" });
    await using screen = await render(column("messages"), { router: "/chat" });
    await using agentScreen = await render(column("agent"), { router: "/agent" });
    threadsScreen.container.style.cssText = "position: fixed; left: 0; top: 0;";
    screen.container.style.cssText = "position: fixed; left: 320px; top: 0;";
    agentScreen.container.style.cssText = "position: fixed; left: 640px; top: 0;";
    const agent = agentScreen.container.querySelector<HTMLElement>('[data-column="agent"]')!;
    const threads = threadsScreen.container.querySelector<HTMLElement>('[data-column="threads"]')!;
    const messages = screen.container.querySelector<HTMLElement>('[data-column="messages"]')!;
    await expect
      .element(screen.getByRole("searchbox", { name: "Search messages" }))
      .toBeInTheDocument();
    await expect
      .element(agentScreen.getByRole("button", { name: "Personal agent" }))
      .toBeInTheDocument();
    await shot(import.meta.env.VITE_FWAI_SIDEBAR_SHOT ?? "sidebar-after");

    expect(measure(messages)).toEqual(measure(threads));
    expect(measure(agent)).toEqual(measure(threads));
    for (const [column, side] of [
      [threads, "threads"],
      [messages, "messages"],
      [agent, "agent"],
    ] as const) {
      expect(
        column.querySelector("[data-fwai-chat-side]")!.getAttribute("data-fwai-chat-side"),
      ).toBe(side);
      const tabs = [...column.querySelectorAll("[data-fwai-chat-side] button")].map((button) =>
        button.textContent?.trim(),
      );
      expect(tabs).toEqual(["Agent", "Threads", "Messages"]);
    }
    // The personal agent row and its switch left both lists; Settings → Agent keeps the switch.
    for (const column of [threads, messages]) {
      expect(column.textContent).not.toContain("Personal agent");
      expect(column.querySelector('[role="switch"]')).toBeNull();
    }

    const inThreads = (name: string) =>
      threads.querySelector(`button[aria-label="${name}"]`) !== null;
    const inMessages = (name: string) =>
      messages.querySelector(`button[aria-label="${name}"]`) !== null;
    expect(inThreads("New thread")).toBe(true);
    expect(inMessages("New thread")).toBe(false);
    for (const name of ["Contacts", "Add contact", "New message"]) {
      expect(inMessages(name)).toBe(true);
      expect(inThreads(name)).toBe(false);
    }
    // The Messages side has no title row of its own above the toggle any more.
    expect(messages.querySelector("[data-fwai-chat-side]")!.textContent).not.toMatch(/^Messages/);

    await userEvent.click(screen.getByRole("button", { name: "Add contact" }));
    await expect.element(page.getByRole("dialog", { name: "Add a contact" })).toBeVisible();
  });
});
