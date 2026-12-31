import * as PubSub from "effect/PubSub";
import type { AnyRouter } from "@tanstack/react-router";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/** The relay as every device of the account sees it, and the test's hand on its timing. */
const relay = vi.hoisted(() => ({
  enabled: false,
  account: "usr_me" as string | undefined,
  failWrites: false,
  /** A write waits on this before the relay stores it. */
  writeGate: Promise.resolve(),
  chatChanges: undefined as unknown,
}));

/** The gateway account the app shell signed in; null where the build has no account features. */
const gateway = vi.hoisted(() => ({
  session: null as import("@t3tools/client-runtime/account").FwaiAccountSession | null,
}));

// The real RelayChat service and atoms; only the relay, the session and the push channel are fakes.
vi.mock(import("~/state/chat"), async () => {
  const Effect = await import("effect/Effect");
  const PubSub = await import("effect/PubSub");
  const { createChatAtoms, RelayChat, RelayChatConversations } =
    await import("@t3tools/client-runtime/state/chat");
  const { ManagedRelay, managedRelaySessionAtom, SharedThreads } =
    await import("@t3tools/client-runtime/relay");
  const { Connectivity } = await import("@t3tools/client-runtime/connection");
  const { ClientCapabilities } = await import("@t3tools/client-runtime/platform");
  const Layer = await import("effect/Layer");
  const Option = await import("effect/Option");
  const Stream = await import("effect/Stream");
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry, subscribeAtomChanges } = await import("../../rpc/atomRegistry");
  const relayAccount = () =>
    relay.account ?? appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
  const failed = () =>
    new ManagedRelay.ManagedRelayRequestFailedError({
      action: "call relay chat",
      cause: null,
      status: 500,
    });
  const fakeChatClient = {
    listChatBots: () => Effect.succeed({ bots: [], deliveries: [], schedules: [] }),
    getChatPreferences: () => Effect.sync(() => ({ enabled: relay.enabled, updatedAt: null })),
    setChatPreferences: ({ payload }: { readonly payload: { readonly enabled: boolean } }) =>
      Effect.promise(() => relay.writeGate).pipe(
        Effect.flatMap(() =>
          relay.failWrites
            ? Effect.fail(failed())
            : Effect.sync(() => {
                relay.enabled = payload.enabled;
                return { enabled: payload.enabled, updatedAt: null };
              }),
        ),
      ),
    listChatConversations: () =>
      Effect.succeed({
        conversations: [
          {
            id: "c1",
            kind: "dm",
            title: null,
            seq: 1,
            lastReadSeq: 1,
            unreadCount: 0,
            lastMessage: null,
            muted: false,
            state: "active",
            members: [
              { userId: "usr_me", username: "me", role: "member", state: "active" },
              { userId: "usr_alice", username: "alice", role: "member", state: "active" },
            ],
            canSend: true,
            readonlyReason: null,
            updatedAt: "2026-12-05T00:00:00.000Z",
          },
        ],
      }),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
    // Each link names its own inviter: the first token alice, any other bob.
    previewChatInvite: ({ params }: { readonly params: { readonly token: string } }) =>
      Effect.succeed({
        kind: "contact",
        inviterUserId: params.token === "abcdefghijklmnopqrstuvwx" ? "usr_alice" : "usr_bob",
        inviterUsername: params.token === "abcdefghijklmnopqrstuvwx" ? "alice" : "bob",
        expiresAt: "2026-12-12T00:00:00.000Z",
        own: false,
        alreadyContact: false,
        refusal: null,
      }),
  };
  // A layer of its own: RelayChat.layer itself is memoized with the app's connection runtime.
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
            Effect.tap((chatChanges) =>
              Effect.sync(() => {
                relay.chatChanges = chatChanges;
                // As the push channel does when the relay account changes.
                subscribeAtomChanges(managedRelaySessionAtom, () =>
                  PubSub.publishUnsafe(chatChanges, {
                    type: "catch-up",
                    reason: "woke",
                    socketOpen: false,
                  }),
                );
              }),
            ),
            Effect.map(
              (chatChanges) =>
                ({ chatChanges }) as unknown as SharedThreadsTypes.RelaySharedThreads["Service"],
            ),
          ),
        ),
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Effect.sync(() => {
            const account = relayAccount();
            return account === undefined ? Option.none() : Option.some({ accountId: account });
          }),
          clerkToken: Effect.suspend(() =>
            relayAccount() === undefined
              ? Effect.fail(new Error("Signed out.") as never)
              : Effect.succeed("token"),
          ),
        } as unknown as CapabilityTypes.CloudSession["Service"]),
        Layer.succeed(Connectivity.Connectivity, {
          status: Effect.succeed("online"),
          changes: Stream.empty,
        } as unknown as ConnectivityTypes.Connectivity["Service"]),
        Layer.succeed(RelayChat.ChatPreferencesCache, {
          getItem: () => null,
          setItem: () => {},
        }),
      ),
    ),
  );
  return { chat: createChatAtoms(Atom.runtime(layer)) };
});

vi.mock(import("~/cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => true,
}));

vi.mock(import("~/fwaiAccount/session"), async (original) => ({
  ...(await original()),
  getFwaiAccountSession: () => gateway.session,
}));

const { createFwaiAccountSession } = await import("@t3tools/client-runtime/account");
const { makeFakeFwaiGateway } = await import("@t3tools/shared/testing/fwaiGatewayFake");
const { chat } = await import("~/state/chat");
const { appAtomRegistry } = await import("../../rpc/atomRegistry");
const { ManagedRelayAuthProvider } = await import("../../cloud/managedAuth");
const { FwaiChatSidebarToggle } = await import("./FwaiChatSidebarToggle");
const { FwaiChatContactsPage, FwaiChatConversationPage, FwaiChatHomePage, FwaiChatInvitePage } =
  await import("./FwaiChatPages");
const { FwaiChatSettingsSection } = await import("./FwaiChatSettingsSection");
const { FwaiChatSidebarSwitch } = await import("./FwaiChatSidebar");
const { SidebarProvider, useSidebar } = await import("../../components/ui/sidebar");

/** Opens the drawer of a narrow window and says whether it is open. */
function DrawerProbe() {
  const { openMobile, setOpenMobile, isMobile } = useSidebar();
  return (
    <button type="button" onClick={() => setOpenMobile(true)}>
      {isMobile ? (openMobile ? "drawer open" : "drawer closed") : "wide"}
    </button>
  );
}

/** What the relay's hint after a change on another device makes this one do. */
function hint(change: object) {
  PubSub.publishUnsafe(relay.chatChanges as PubSub.PubSub<object>, change);
}
function holdWrites() {
  let release = () => {};
  relay.writeGate = new Promise((resolve) => {
    release = resolve;
  });
  return () => release();
}
function reset(input: { readonly enabled: boolean; readonly account?: string | undefined }) {
  relay.enabled = input.enabled;
  relay.account = "account" in input ? input.account : "usr_me";
  relay.failWrites = false;
  relay.writeGate = Promise.resolve();
}

const TOKEN = "abcdefghijklmnopqrstuvwx";

/**
 * A page opened cold, as after a reload or from a pasted link: the shell has restored the gateway
 * account, but the relay session is not attached yet, so chat still reads as signed out. The real
 * account service attaches it once `ManagedRelayAuthProvider` mounts.
 */
async function coldOpen(input: { readonly enabled: boolean }) {
  reset({ enabled: input.enabled, account: undefined });
  const fake = makeFakeFwaiGateway((request) =>
    request.path === "/v1/auth/introspect"
      ? { status: 200, body: { active: true, sub: "usr_me", fwai_access: { allowed: true } } }
      : { status: 404 },
  );
  const session = createFwaiAccountSession({
    gateway: { gatewayUrl: "https://gateway.test", clientId: "fwai" },
    device: { deviceName: "browser", platform: "web", appVersion: "0.1.0" },
    storage: {
      load: async () =>
        JSON.stringify({
          accessToken: "access",
          refreshToken: "refresh",
          expiresAtEpochMs: null,
          user: { id: "usr_me", username: "me", email: null },
        }),
      save: async () => {},
      clear: async () => {},
    },
    httpClient: fake.layer,
  });
  await session.start();
  expect(session.getState().status).toBe("signedIn");
  gateway.session = session;
  const unmount = appAtomRegistry.mount(chat.preferencesValueAtom);
  hint({ type: "catch-up", reason: "opened", socketOpen: false });
  await expect
    .poll(() => appAtomRegistry.get(chat.preferencesValueAtom))
    .toMatchObject({ ready: true, enabled: false, accountId: undefined });
  return {
    [Symbol.dispose]() {
      unmount();
      gateway.session = null;
    },
  };
}

/** The three pages behind the switch, and what each shows once it is on. */
const SWITCHED_PAGES = [
  {
    path: "/chat/c1",
    shows: "alice",
    page: () => <FwaiChatConversationPage conversationId="c1" />,
  },
  { path: "/chat", shows: "Select a conversation", page: () => <FwaiChatHomePage /> },
  { path: "/chat/contacts", shows: "Contacts", page: () => <FwaiChatContactsPage /> },
];

/** Every location the router went to, from the one it was opened at. */
function visits(router: AnyRouter) {
  const paths = [router.state.location.pathname];
  router.history.subscribe(() => paths.push(router.history.location.pathname));
  return paths;
}

describe("messages and group chats entry points", () => {
  it("shows no entry point while the switch is off, and /chat goes home", async () => {
    reset({ enabled: false });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <FwaiChatSidebarToggle />
        </SidebarProvider>
        <FwaiChatHomePage />
      </AppAtomRegistryProvider>,
      { router: "/chat" },
    );
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/");
    if (relay.chatChanges) hint({ type: "chat-changed" });
    expect(screen.container.textContent).toBe("");
  });

  it("turns messages on from an invite only once the relay stored it", async () => {
    reset({ enabled: false });
    if (relay.chatChanges) hint({ type: "chat-changed" });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <FwaiChatSidebarToggle />
        </SidebarProvider>
        <FwaiChatInvitePage token={TOKEN} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Messages and group chats are off")).toBeVisible();
    const release = holdWrites();
    await userEvent.click(screen.getByRole("button", { name: "Turn on messages and group chats" }));

    // Saving: still the explanation, no toggle flashing in.
    await expect.element(screen.getByRole("button", { name: "Turning on…" })).toBeDisabled();
    expect(screen.container.textContent).toContain("Messages and group chats are off");
    expect(screen.getByRole("button", { name: "Messages" }).query()).toBeNull();

    release();
    // On: the link itself, from its inviter.
    await expect.element(screen.getByText("alice")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Add contact" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Messages" })).toBeVisible();
  });

  it("shows the link it is given, also when another link replaces it", async () => {
    reset({ enabled: true });
    hint({ type: "chat-changed" });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatInvitePage key="page" token={TOKEN} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("alice")).toBeVisible();
    await screen.rerender(
      <AppAtomRegistryProvider>
        <FwaiChatInvitePage key="page" token="zyxwvutsrqponmlkjihgfedc" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("bob")).toBeVisible();
    expect(screen.container.textContent).not.toContain("alice");
  });

  it("unmounts the thread sidebar on chat pages and keeps it elsewhere", async () => {
    reset({ enabled: true });
    hint({ type: "chat-changed" });
    {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <FwaiChatSidebarSwitch threads={<p>thread sidebar</p>} />
          </SidebarProvider>
        </AppAtomRegistryProvider>,
        { router: "/chat" },
      );
      await expect.element(screen.getByRole("button", { name: "Contacts" })).toBeVisible();
      expect(screen.container.textContent).not.toContain("thread sidebar");
    }
    {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <FwaiChatSidebarSwitch threads={<p>thread sidebar</p>} />
          </SidebarProvider>
        </AppAtomRegistryProvider>,
        { router: "/" },
      );
      await expect.element(screen.getByText("thread sidebar")).toBeVisible();
    }
  });

  it("closes the drawer of a narrow window once a conversation or Contacts is picked", async () => {
    reset({ enabled: true });
    if (relay.chatChanges) hint({ type: "chat-changed" });
    await page.viewport(600, 800);
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <DrawerProbe />
            <FwaiChatSidebarSwitch threads={<p>thread sidebar</p>} />
          </SidebarProvider>
        </AppAtomRegistryProvider>,
        { router: "/chat" },
      );
      await userEvent.click(screen.getByRole("button", { name: "drawer closed" }));
      await expect.element(screen.getByRole("button", { name: "drawer open" })).toBeVisible();
      // Without the app's sidebar layout the fixed header overlaps the list; click the card itself.
      const card = screen.getByRole("link", { name: /External/ });
      await expect.element(card).toBeInTheDocument();
      (card.element() as HTMLElement).click();
      await expect.element(screen.getByRole("button", { name: "drawer closed" })).toBeVisible();

      await userEvent.click(screen.getByRole("button", { name: "drawer closed" }));
      await userEvent.click(screen.getByRole("button", { name: "Contacts" }));
      await expect.element(screen.getByRole("button", { name: "drawer closed" })).toBeVisible();
    } finally {
      await page.viewport(1280, 800);
    }
  });

  it("stays off and offers the button again when the relay refuses", async () => {
    reset({ enabled: false });
    hint({ type: "chat-changed" });
    relay.failWrites = true;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatInvitePage token={TOKEN} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Messages and group chats are off")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Turn on messages and group chats" }));
    await expect
      .element(screen.getByRole("button", { name: "Turn on messages and group chats" }))
      .toBeEnabled();
    expect(screen.container.textContent).not.toContain("No messages yet");
  });

  it("follows another device turning it off, without a reload", async () => {
    reset({ enabled: true });
    hint({ type: "chat-changed" });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <FwaiChatSidebarToggle />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByRole("button", { name: "Messages" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Messages" }));
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/chat");

    relay.enabled = false;
    hint({ type: "chat-changed" });
    await expect.poll(() => screen.container.textContent).toBe("");
  });

  it("asks a signed-out person to sign in, and sends /chat home", async () => {
    reset({ enabled: false, account: undefined });
    hint({ type: "catch-up", reason: "opened", socketOpen: false });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatInvitePage token={TOKEN} />
        <FwaiChatSettingsSection cloudConfigured />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(
        screen.getByText("Sign in to your fwai account to use messages and group chats.").first(),
      )
      .toBeVisible();
    expect(
      screen.getByRole("button", { name: "Turn on messages and group chats" }).query(),
    ).toBeNull();
    await expect
      .element(page.getByRole("switch", { name: "Messages and group chats" }))
      .toBeDisabled();

    await using home = await render(
      <AppAtomRegistryProvider>
        <FwaiChatHomePage />
      </AppAtomRegistryProvider>,
      { router: "/chat" },
    );
    await expect.poll(() => home.router?.state.location.pathname).toBe("/");
  });

  it("turns the switch on from Settings → General", async () => {
    reset({ enabled: false });
    hint({ type: "catch-up", reason: "opened", socketOpen: false });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatSettingsSection cloudConfigured />
      </AppAtomRegistryProvider>,
    );
    const toggle = page.getByRole("switch", { name: "Messages and group chats" });
    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await expect.element(toggle).toBeChecked();
    expect(relay.enabled).toBe(true);
    expect(screen.container.textContent).toContain("Applies on all your devices.");
  });

  it("hides the section where the relay is not configured", async () => {
    reset({ enabled: true });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatSettingsSection cloudConfigured={false} />
      </AppAtomRegistryProvider>,
    );
    expect(screen.container.textContent).toBe("");
  });

  it("stays on a chat page opened cold until the relay account attaches", async () => {
    for (const { path, shows, page } of SWITCHED_PAGES) {
      using _cold = await coldOpen({ enabled: true });
      await using screen = await render(
        <AppAtomRegistryProvider>
          <ManagedRelayAuthProvider>{page()}</ManagedRelayAuthProvider>
        </AppAtomRegistryProvider>,
        { router: path },
      );
      const paths = visits(screen.router!);
      await expect.element(screen.getByText(shows).first()).toBeVisible();
      expect(paths, path).toEqual([path]);
      expect(screen.router?.state.location.pathname).toBe(path);
    }
  });

  it("shows a link opened cold without asking to sign in or turn messages on", async () => {
    using _cold = await coldOpen({ enabled: true });
    const seen: Array<string> = [];
    const observer = new MutationObserver(() => seen.push(document.body.textContent ?? ""));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <ManagedRelayAuthProvider>
            <FwaiChatInvitePage token={TOKEN} />
          </ManagedRelayAuthProvider>
        </AppAtomRegistryProvider>,
      );
      await expect.element(screen.getByRole("button", { name: "Add contact" })).toBeVisible();
    } finally {
      observer.disconnect();
    }
    for (const text of seen) {
      expect(text).not.toContain("Sign in to your fwai account");
      expect(text).not.toContain("Messages and group chats are off");
    }
  });

  it("still sends chat pages opened cold home, and asks to turn messages on, when off", async () => {
    for (const { path, page } of SWITCHED_PAGES) {
      using _cold = await coldOpen({ enabled: false });
      await using screen = await render(
        <AppAtomRegistryProvider>
          <ManagedRelayAuthProvider>{page()}</ManagedRelayAuthProvider>
        </AppAtomRegistryProvider>,
        { router: path },
      );
      await expect.poll(() => [path, screen.router?.state.location.pathname]).toEqual([path, "/"]);
    }
    using _cold = await coldOpen({ enabled: false });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ManagedRelayAuthProvider>
          <FwaiChatInvitePage token={TOKEN} />
        </ManagedRelayAuthProvider>
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(screen.getByRole("button", { name: "Turn on messages and group chats" }))
      .toBeVisible();
  });
});
