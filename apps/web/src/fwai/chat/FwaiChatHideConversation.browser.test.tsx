import * as PubSub from "effect/PubSub";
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
  /** Hiding and deleting fail; otherwise the conversation is gone from the list. */
  failHide: false,
  hidden: false,
  /** The conversation's meta revision; every change takes the next one. */
  revision: 0,
  /** A write waits on this before the relay stores it. */
  writeGate: Promise.resolve(),
  chatChanges: undefined as unknown,
}));

// The real RelayChat service and atoms; only the relay, the session and the push channel are fakes.
vi.mock(import("~/state/chat"), async () => {
  const Effect = await import("effect/Effect");
  const PubSub = await import("effect/PubSub");
  const { createChatAtoms, RelayChat, RelayChatConversations } =
    await import("@t3tools/client-runtime/state/chat");
  const { ManagedRelay, SharedThreads } = await import("@t3tools/client-runtime/relay");
  const { Connectivity } = await import("@t3tools/client-runtime/connection");
  const { ClientCapabilities } = await import("@t3tools/client-runtime/platform");
  const Layer = await import("effect/Layer");
  const Option = await import("effect/Option");
  const Stream = await import("effect/Stream");
  const { Atom } = await import("effect/reactivity");
  const failed = () =>
    new ManagedRelay.ManagedRelayRequestFailedError({
      action: "call relay chat",
      cause: null,
      status: 500,
    });
  const conversation = () => ({
    metaRevision: relay.revision,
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
    setChatHidden: ({ payload }: { readonly payload: { readonly hidden: boolean } }) =>
      relay.failHide
        ? Effect.fail(failed())
        : Effect.sync(() => {
            relay.hidden = payload.hidden;
            relay.revision += 1;
            return { conversation: { ...conversation(), hidden: payload.hidden } };
          }),
    clearChatConversation: () =>
      relay.failHide
        ? Effect.fail(failed())
        : Effect.sync(() => {
            relay.hidden = true;
            relay.revision += 1;
            return { conversation: { ...conversation(), hidden: true, readableFrom: 2 } };
          }),
    listChatConversations: () =>
      Effect.succeed({
        conversations: relay.hidden ? [] : [conversation()],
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
            Effect.tap((chatChanges) => Effect.sync(() => void (relay.chatChanges = chatChanges))),
            Effect.map(
              (chatChanges) =>
                ({ chatChanges }) as unknown as SharedThreadsTypes.RelaySharedThreads["Service"],
            ),
          ),
        ),
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Effect.sync(() => {
            return relay.account === undefined
              ? Option.none()
              : Option.some({ accountId: relay.account });
          }),
          clerkToken: Effect.suspend(() =>
            relay.account === undefined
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

const { FwaiChatSidebarList } = await import("./FwaiChatSidebarList");
const { SidebarProvider } = await import("../../components/ui/sidebar");

function hint(change: object) {
  PubSub.publishUnsafe(relay.chatChanges as PubSub.PubSub<object>, change);
}

async function openMenu(screen: Awaited<ReturnType<typeof render>>) {
  const card = screen.getByRole("link", { name: /External/ });
  await expect.element(card).toBeInTheDocument();
  (card.element() as HTMLElement).dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
  );
}

describe("hiding and deleting from the conversation list (R184)", () => {
  it("leaves the open conversation only once hiding worked", async () => {
    relay.enabled = true;
    relay.hidden = false;
    relay.revision += 1;
    relay.failHide = true;
    if (relay.chatChanges) hint({ type: "chat-changed" });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <FwaiChatSidebarList />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { router: "/chat/c1" },
    );
    if (relay.chatChanges) hint({ type: "chat-changed" });
    await openMenu(screen);
    await userEvent.click(page.getByRole("menuitem", { name: "Hide" }));
    // Refused: still here, with the conversation still listed.
    await expect.element(screen.getByRole("link", { name: /External/ })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/chat/c1");

    relay.failHide = false;
    // The row's own "…" opens the same menu where right-click is not at hand.
    await userEvent.click(screen.getByRole("button", { name: /^Conversation actions: / }));
    await userEvent.click(page.getByRole("menuitem", { name: "Hide" }));
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/chat");
  });

  it("deletes only after the question, and stays when deleting fails", async () => {
    relay.enabled = true;
    relay.hidden = false;
    relay.revision += 1;
    relay.failHide = true;
    if (relay.chatChanges) hint({ type: "chat-changed" });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <FwaiChatSidebarList />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { router: "/chat/c1" },
    );
    if (relay.chatChanges) hint({ type: "chat-changed" });
    await openMenu(screen);
    await userEvent.click(page.getByRole("menuitem", { name: "Delete" }));
    await expect.element(page.getByText("Delete this conversation?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Delete" }));
    await expect.element(page.getByText("Delete this conversation?")).not.toBeInTheDocument();
    expect(screen.router?.state.location.pathname).toBe("/chat/c1");
  });
});
