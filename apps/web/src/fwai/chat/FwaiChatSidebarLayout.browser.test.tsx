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
import { getClientSettings, __setClientSettingsForTests } from "../../hooks/useSettings";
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

// Signed in: the personal agent row shows on both sides.
vi.mock(import("../../components/sharing/colleagues"), async (original) => ({
  ...(await original()),
  useSignedInUserId: () => "usr_me",
  useOrganizationDirectory: () => ({}) as never,
}));

const { FwaiChatSidebarSwitch } = await import("./FwaiChatSidebar");
const { FwaiChatSidebarToggle } = await import("./FwaiChatSidebarToggle");
const { SidebarPersonalAgentRow } =
  await import("../../components/personalAgent/SidebarPersonalAgentRow");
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
            <SidebarPersonalAgentRow routeThreadKey={null} />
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

function measure(column: HTMLElement) {
  const agent = column.querySelector(".group\\/agent")!;
  const search = column.querySelector('input[type="search"]')!.closest(".h-8")!;
  const toggle = column.querySelector("[data-fwai-chat-side]")!;
  return { agent: box(agent, column), search: box(search, column), toggle: box(toggle, column) };
}

describe("sidebar layout across Threads and Messages", () => {
  it("keeps the personal agent and search rows in place and swaps only the buttons", async () => {
    await page.viewport(1100, 700);
    // General mode shows its assistant row only while the assistant is on.
    __setClientSettingsForTests({ ...getClientSettings(), fwaiProfessionalMode: true });
    // Each side at its own route, side by side, as switching would show them.
    const column = (side: "threads" | "messages") => (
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
    threadsScreen.container.style.cssText = "position: fixed; left: 0; top: 0;";
    screen.container.style.cssText = "position: fixed; left: 320px; top: 0;";
    const threads = threadsScreen.container.querySelector<HTMLElement>('[data-column="threads"]')!;
    const messages = screen.container.querySelector<HTMLElement>('[data-column="messages"]')!;
    await expect
      .element(screen.getByRole("searchbox", { name: "Search messages" }))
      .toBeInTheDocument();
    await expect.poll(() => threads.querySelector(".group\\/agent")).not.toBeNull();
    await shot(import.meta.env.VITE_FWAI_SIDEBAR_SHOT ?? "sidebar-after");
    await expect.poll(() => messages.querySelector(".group\\/agent")).not.toBeNull();

    expect(measure(messages)).toEqual(measure(threads));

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
