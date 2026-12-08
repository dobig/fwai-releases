import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import type { ChatContactRequest } from "@t3tools/contracts";
import * as PubSub from "effect/PubSub";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/** With VITE_FWAI_CHAT_SHOTS=1, review screenshots land in the gitignored __screenshots__. */
async function shot(name: string) {
  if (import.meta.env.VITE_FWAI_CHAT_SHOTS !== "1") return;
  await page.screenshot({ path: `__screenshots__/contact-requests/${name}.png` });
}

const T0 = "2026-12-06T10:00:00.000Z";

/** The relay for usr_me: requests both ways, and what adding by each query answers. */
const relay = vi.hoisted(() => ({
  incoming: [] as Array<ChatContactRequest>,
  outgoing: [] as Array<ChatContactRequest>,
  calls: [] as Array<string>,
  chatChanges: undefined as unknown,
}));

const request = (
  id: string,
  direction: ChatContactRequest["direction"],
  name: string,
): ChatContactRequest => ({ id, direction, userId: `usr_${name}`, username: name, createdAt: T0 });

/** Resets the relay, and hints like the push channel so a mounted client reads it again. */
function seed() {
  relay.incoming = [request("r-alice", "incoming", "alice"), request("r-dan", "incoming", "dan")];
  relay.outgoing = [request("r-erin", "outgoing", "erin")];
  relay.calls = [];
  if (relay.chatChanges) {
    PubSub.publishUnsafe(relay.chatChanges as PubSub.PubSub<object>, { type: "chat-changed" });
  }
}

vi.mock(import("~/state/chat"), async () => {
  const Effect = await import("effect/Effect");
  const PubSub = await import("effect/PubSub");
  const { createChatAtoms, RelayChat, RelayChatConversations } =
    await import("@t3tools/client-runtime/state/chat");
  const { ManagedRelay, SharedThreads } = await import("@t3tools/client-runtime/relay");
  const { Connectivity } = await import("@t3tools/client-runtime/connection");
  const { ClientCapabilities } = await import("@t3tools/client-runtime/platform");
  const { RelayChatInviteUnavailableError } = await import("@t3tools/contracts");
  const Layer = await import("effect/Layer");
  const Stream = await import("effect/Stream");
  const { Atom } = await import("effect/reactivity");
  const lists = () => ({ incoming: [...relay.incoming], outgoing: [...relay.outgoing] });
  const answer = (name: string, requestId: string) =>
    Effect.suspend(() => {
      relay.calls.push(`${name}:${requestId}`);
      if (![...relay.incoming, ...relay.outgoing].some((item) => item.id === requestId)) {
        return Effect.fail(
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "call relay chat",
            cause: new RelayChatInviteUnavailableError({
              code: "invite_unavailable",
              traceId: "t",
            }),
            status: 404,
          }),
        );
      }
      relay.incoming = relay.incoming.filter((item) => item.id !== requestId);
      relay.outgoing = relay.outgoing.filter((item) => item.id !== requestId);
      return Effect.succeed(lists());
    });
  const fakeChatClient = {
    getChatPreferences: () =>
      Effect.succeed({ enabled: true, updatedAt: null, discoverable: true }),
    listChatConversations: () => Effect.succeed({ conversations: [] }),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatBots: () => Effect.succeed({ bots: [], deliveries: [], schedules: [] }),
    listChatContactRequests: () => Effect.sync(lists),
    addChatContact: ({ payload }: { readonly payload: { readonly query: string } }) =>
      Effect.sync(() => {
        relay.calls.push(`add:${payload.query}`);
        const name = payload.query.toLowerCase();
        if (name.includes("@")) {
          return { outcome: "email_lookup_unavailable" as const, requests: lists() };
        }
        if (name === "nobody") return { outcome: "not_found" as const, requests: lists() };
        const person = { userId: `usr_${name}`, username: name };
        if (name === "carol")
          return { outcome: "contact_added" as const, person, requests: lists() };
        relay.outgoing = [request(`r-${name}`, "outgoing", name), ...relay.outgoing];
        return { outcome: "sent" as const, person, requests: lists() };
      }),
    acceptChatContactRequest: ({ params }: { readonly params: { readonly requestId: string } }) =>
      answer("accept", params.requestId).pipe(
        Effect.map((requests) => ({
          contact: { userId: "usr_alice", username: "alice", createdAt: T0 },
          requests,
        })),
      ),
    ignoreChatContactRequest: ({ params }: { readonly params: { readonly requestId: string } }) =>
      answer("ignore", params.requestId),
    blockChatContactRequest: ({ params }: { readonly params: { readonly requestId: string } }) =>
      answer("block", params.requestId),
    withdrawChatContactRequest: ({ params }: { readonly params: { readonly requestId: string } }) =>
      answer("withdraw", params.requestId),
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
}));

vi.mock(import("~/cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => true,
}));

seed();
const { FwaiChatSidebarList } = await import("./FwaiChatSidebarList");
const { FwaiChatContacts } = await import("./FwaiChatContacts");
const { NewMessageDialog } = await import("./FwaiChatDialogs");
const { FwaiChatSettingsSection } = await import("./FwaiChatSettingsSection");
const { SidebarProvider } = await import("../../components/ui/sidebar");
const { toastManager } = await import("../../components/ui/toast");

describe("contact requests", () => {
  it("shows requests as cards above the conversations, and answers them", async () => {
    seed();
    await page.viewport(420, 720);
    const toasts = vi.spyOn(toastManager, "add");
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <div className="w-80 bg-sidebar">
              <FwaiChatSidebarList />
            </div>
          </SidebarProvider>
        </AppAtomRegistryProvider>,
        { router: "/chat" },
      );
      const alice = screen.getByRole("listitem", { name: "Contact request: alice" });
      await expect.element(alice).toBeVisible();
      await expect
        .element(screen.getByRole("listitem", { name: "Contact request: dan" }))
        .toBeVisible();
      await shot("web-request-cards");

      await userEvent.click(alice.getByRole("button", { name: "Accept" }));
      await expect.element(alice).not.toBeInTheDocument();
      expect(toasts).toHaveBeenCalledWith(
        expect.objectContaining({ title: "alice is now a contact." }),
      );

      const dan = screen.getByRole("listitem", { name: "Contact request: dan" });
      await userEvent.click(dan.getByRole("button", { name: "More" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Block" }));
      await expect.element(dan).not.toBeInTheDocument();
      expect(relay.calls).toEqual(["accept:r-alice", "block:r-dan"]);
    } finally {
      toasts.mockRestore();
      await page.viewport(1280, 800);
    }
  });

  it("ignores a request without telling its sender", async () => {
    seed();
    const toasts = vi.spyOn(toastManager, "add");
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <FwaiChatSidebarList />
          </SidebarProvider>
        </AppAtomRegistryProvider>,
        { router: "/chat" },
      );
      const dan = screen.getByRole("listitem", { name: "Contact request: dan" });
      await userEvent.click(dan.getByRole("button", { name: "Ignore" }));
      await expect.element(dan).not.toBeInTheDocument();
      expect(toasts).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Request ignored. dan is not told." }),
      );
    } finally {
      toasts.mockRestore();
    }
  });

  it("adds by username from the contacts page, says each outcome, and withdraws", async () => {
    seed();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatContacts />
      </AppAtomRegistryProvider>,
      { router: "/chat/contacts" },
    );
    const sent = screen.getByRole("listitem").filter({ hasText: "erin" });
    await expect.element(sent.getByText("Waiting for them to accept")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Add contact" }));
    const dialog = page.getByRole("dialog", { name: "Add a contact" });
    await expect.element(dialog).toBeVisible();
    const field = dialog.getByRole("textbox", { name: "Username or email" });
    await userEvent.fill(field, "bob");
    await userEvent.click(dialog.getByRole("button", { name: "Send request" }));
    await expect
      .element(dialog.getByRole("status"))
      .toHaveTextContent("Request sent. bob becomes your contact once they accept.");
    await shot("web-add-sent");

    await userEvent.fill(field, "nobody");
    await userEvent.keyboard("{Enter}");
    await expect.element(dialog.getByRole("alert")).toHaveTextContent("User not found.");
    await shot("web-add-not-found");

    await userEvent.fill(field, "bob@example.com");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(dialog.getByRole("alert"))
      .toHaveTextContent("Adding by email isn't available yet. Use their username.");
    await shot("web-add-email-unavailable");

    await userEvent.fill(field, "carol");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(dialog.getByRole("status"))
      .toHaveTextContent("carol had asked you too. You are now contacts.");
    await userEvent.click(dialog.getByRole("button", { name: "Done" }));

    const bob = screen.getByRole("listitem").filter({ hasText: "bob" });
    await expect.element(bob.getByText("Waiting for them to accept")).toBeVisible();
    await shot("web-sent-requests");
    await userEvent.click(bob.getByRole("button", { name: "Withdraw" }));
    await expect.element(bob).not.toBeInTheDocument();
    expect(relay.calls).toEqual([
      "add:bob",
      "add:nobody",
      "add:bob@example.com",
      "add:carol",
      "withdraw:r-bob",
    ]);
  });

  it("offers adding a contact from the new-message dialog", async () => {
    seed();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <NewMessageDialog onClose={() => {}} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { router: "/chat" },
    );
    void screen;
    const addItem = page.getByRole("option", { name: "Add a contact by username or email…" });
    await expect.element(page.getByRole("option", { name: "New group" })).toBeVisible();
    await expect.element(addItem).toBeVisible();
    await shot("web-new-message-menu");
    // Nobody matches: the add-contact item stays, and takes the search along.
    await userEvent.fill(page.getByRole("combobox"), "zed@example.com");
    await expect.element(page.getByRole("option", { name: "New group" })).not.toBeInTheDocument();
    await userEvent.click(addItem);
    const dialog = page.getByRole("dialog", { name: "Add a contact" });
    await expect.element(dialog).toBeVisible();
    await expect
      .element(dialog.getByRole("textbox", { name: "Username or email" }))
      .toHaveValue("zed@example.com");
  });

  it("reads in the person's language", async () => {
    seed();
    await page.viewport(420, 720);
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <div className="w-80 bg-sidebar">
              <FwaiChatSidebarList />
            </div>
          </SidebarProvider>
        </AppAtomRegistryProvider>,
        { router: "/chat", locale: "zh" },
      );
      const card = screen.getByRole("listitem", { name: "好友请求: alice" });
      await expect.element(card.getByRole("button", { name: "同意" })).toBeVisible();
      await expect.element(card.getByRole("button", { name: "忽略" })).toBeVisible();
      await shot("web-request-cards-zh");
      await userEvent.click(card.getByRole("button", { name: "更多" }));
      await expect.element(page.getByRole("menuitem", { name: "拉黑" })).toBeVisible();
    } finally {
      await page.viewport(1280, 800);
    }
  });

  it("shows the discoverable switch with messages on", async () => {
    seed();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatSettingsSection cloudConfigured />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(screen.getByRole("switch", { name: "Let others find me by email or username" }))
      .toBeChecked();
    await shot("web-settings-discoverable");
  });
});
