import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import type {
  ChatConversationSummary,
  ChatGroupLink,
  ChatInvitation,
  ChatMention,
  ChatMessage,
  ChatParticipant,
} from "@t3tools/contracts";
import * as PubSub from "effect/PubSub";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/** With VITE_FWAI_CHAT_SHOTS=1, review screenshots land in the gitignored __screenshots__. */
async function shot(name: string) {
  if (import.meta.env.VITE_FWAI_CHAT_SHOTS !== "1") return;
  await page.screenshot({ path: `__screenshots__/groups/${name}.png` });
}

/**
 * The relay for usr_me: owner of "Launch review" with an admin, a member and an outside contact;
 * a member of "Weekly"; and an invitation into "Design sync" waiting.
 */
const relay = vi.hoisted(() => ({
  groups: new Map<string, ChatConversationSummary>(),
  messages: new Map<string, Array<ChatMessage>>(),
  received: [] as Array<ChatInvitation>,
  sent: [] as Array<ChatInvitation>,
  links: [] as Array<ChatGroupLink>,
  sends: [] as Array<{ body: string; mentions: ReadonlyArray<ChatMention> }>,
  roles: [] as Array<string>,
  calls: [] as Array<string>,
  failSends: false,
  chatChanges: undefined as unknown,
}));

const T0 = "2026-12-05T10:00:00.000Z";

function person(
  userId: string,
  role: ChatParticipant["role"] = "member",
  state: ChatParticipant["state"] = "active",
): ChatParticipant {
  return { userId, username: userId.replace("usr_", ""), role, state };
}

function group(
  id: string,
  title: string,
  members: ReadonlyArray<ChatParticipant>,
  extra: Partial<ChatConversationSummary> = {},
): ChatConversationSummary {
  return {
    id,
    kind: "group",
    title,
    seq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessage: null,
    muted: false,
    state: "active",
    members,
    canSend: true,
    readonlyReason: null,
    updatedAt: T0,
    ...extra,
  };
}

function seed() {
  const launch = group("g1", "Launch review", [
    person("usr_me", "owner"),
    person("usr_alice", "admin"),
    person("usr_bob"),
    person("usr_carol"),
  ]);
  const weekly = group("g3", "Weekly", [person("usr_alice", "owner"), person("usr_me")]);
  const partners = group(
    "g6",
    "Partners",
    [person("usr_me", "owner"), person("usr_alice", "admin"), person("usr_carol")],
    { canSend: false, readonlyReason: "external_not_allowed" },
  );
  const big = group("g7", "All hands", [
    person("usr_me", "owner"),
    ...Array.from({ length: 11 }, (_, index) => person(`usr_p${String(index).padStart(2, "0")}`)),
  ]);
  const solo = group("g8", "Just me", [person("usr_me", "owner")]);
  relay.groups = new Map([
    ["g6", partners],
    ["g7", big],
    ["g8", solo],
    ["g1", launch],
    ["g3", weekly],
  ]);
  const at = (minute: number) => `2026-12-05T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const user = (seq: number, authorId: string, body: string): ChatMessage => ({
    conversationId: "g1",
    seq,
    authorKind: "user",
    authorId,
    authorUsername: authorId.replace("usr_", ""),
    clientMessageId: null,
    body,
    mentions: [],
    replyToSeq: null,
    createdAt: at(seq),
  });
  const system = (seq: number, event: ChatMessage["system"]): ChatMessage => ({
    ...user(seq, "system", "(system)"),
    authorKind: "system",
    authorUsername: null,
    system: event,
  });
  const me = { userId: "usr_me", username: "me" };
  relay.messages = new Map([
    [
      "g1",
      [
        system(1, { type: "created", actor: me, title: "Launch review" }),
        system(2, {
          type: "invited",
          actor: me,
          targets: [
            { userId: "usr_alice", username: "alice" },
            { userId: "usr_bob", username: "bob" },
          ],
        }),
        system(3, { type: "joined", actor: { userId: "usr_alice", username: "alice" } }),
        system(4, { type: "joined", actor: { userId: "usr_bob", username: "bob" } }),
        system(5, {
          type: "joined",
          actor: { userId: "usr_carol", username: "carol" },
          via: "link",
        }),
        user(6, "usr_alice", "Release notes are in the doc. Can everyone skim before 4?"),
        user(7, "usr_bob", "On it."),
        user(8, "usr_bob", "Two typos in the changelog, fixed."),
        user(9, "usr_me", "Thanks both. Carol, welcome!"),
      ],
    ],
    ["g3", [system(1, { type: "created", actor: { userId: "usr_alice", username: "alice" } })]],
    ["g6", []],
    ["g7", []],
    ["g8", []],
  ]);
  for (const [id, list] of relay.messages) {
    const summary = relay.groups.get(id)!;
    relay.groups.set(id, { ...summary, seq: list.length, lastReadSeq: list.length });
  }
  relay.received = [
    {
      id: "inv-design",
      conversationId: "g2",
      title: "Design sync",
      inviterUserId: "usr_alice",
      inviterUsername: "alice",
      inviteeUserId: "usr_me",
      inviteeUsername: "me",
      memberCount: 5,
      hasExternalMembers: true,
      createdAt: T0,
      expiresAt: "2026-12-12T10:00:00.000Z",
    },
  ];
  relay.sent = [
    {
      id: "inv-gina",
      conversationId: "g1",
      title: "Launch review",
      inviterUserId: "usr_me",
      inviterUsername: "me",
      inviteeUserId: "usr_gina",
      inviteeUsername: "gina",
      memberCount: 4,
      hasExternalMembers: true,
      createdAt: T0,
      expiresAt: "2026-12-12T10:00:00.000Z",
    },
  ];
  relay.links = [
    {
      id: "link-1",
      createdBy: "usr_alice",
      createdByUsername: "alice",
      expiresAt: "2026-12-12T10:00:00.000Z",
      maxUses: 10,
      useCount: 3,
      createdAt: T0,
    },
  ];
  relay.sends = [];
  relay.roles = [];
  relay.calls = [];
}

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
  const summaryOf = (id: string) => relay.groups.get(id)!;
  const append = (id: string, message: Omit<ChatMessage, "seq" | "conversationId">) => {
    const list = relay.messages.get(id) ?? [];
    const stored: ChatMessage = { ...message, conversationId: id, seq: list.length + 1 };
    relay.messages.set(id, [...list, stored]);
    const summary = summaryOf(id);
    relay.groups.set(id, { ...summary, seq: stored.seq, lastReadSeq: stored.seq });
    return stored;
  };
  const systemEvent = (id: string, event: NonNullable<ChatMessage["system"]>) =>
    append(id, {
      authorKind: "system",
      authorId: "system",
      authorUsername: null,
      clientMessageId: null,
      body: "(system)",
      mentions: [],
      replyToSeq: null,
      createdAt: T0,
      system: event,
    });
  const me = { userId: "usr_me", username: "me" };
  const fakeChatClient = {
    listChatBots: () => Effect.succeed({ bots: [], deliveries: [], schedules: [] }),
    getChatPreferences: () => Effect.succeed({ enabled: true, updatedAt: null }),
    listChatConversations: () => Effect.sync(() => ({ conversations: [...relay.groups.values()] })),
    listChatContacts: () =>
      Effect.succeed({
        contacts: ["usr_carol", "usr_dave", "usr_erin"].map((userId) => ({
          userId,
          username: userId.replace("usr_", ""),
          createdAt: T0,
        })),
      }),
    listChatBlocks: () =>
      Effect.succeed({ blocks: [{ userId: "usr_frank", username: "frank", createdAt: T0 }] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.sync(() => ({ invitations: relay.received })),
    listChatMessages: ({ params }: { readonly params: { readonly id: string } }) =>
      Effect.sync(() => ({
        messages: relay.messages.get(params.id) ?? [],
        hasMore: false,
        conversation: summaryOf(params.id),
      })),
    sendChatMessage: ({
      params,
      payload,
    }: {
      readonly params: { readonly id: string };
      readonly payload: {
        readonly clientMessageId: string;
        readonly body: string;
        readonly mentions?: ReadonlyArray<ChatMention>;
      };
    }) =>
      Effect.suspend(() => {
        relay.sends.push({ body: payload.body, mentions: payload.mentions ?? [] });
        if (relay.failSends) {
          return Effect.fail(
            new ManagedRelay.ManagedRelayRequestFailedError({
              action: "call relay chat",
              cause: null,
              status: 500,
            }),
          );
        }
        const message = append(params.id, {
          authorKind: "user",
          authorId: "usr_me",
          authorUsername: "me",
          clientMessageId: payload.clientMessageId,
          body: payload.body,
          mentions: payload.mentions ?? [],
          replyToSeq: null,
          createdAt: T0,
        });
        return Effect.succeed({ message, created: true });
      }),
    markChatRead: ({ payload }: { readonly payload: { readonly seq: number } }) =>
      Effect.succeed({ lastReadSeq: payload.seq }),
    listChatGroupInvitations: ({ params }: { readonly params: { readonly id: string } }) =>
      Effect.sync(() => ({
        invitations: relay.sent.filter((item) => item.conversationId === params.id),
      })),
    listChatGroupLinks: () => Effect.sync(() => ({ links: relay.links })),
    createChatInvite: ({
      payload,
    }: {
      readonly payload: { readonly maxUses?: number; readonly expiresInSeconds?: number };
    }) =>
      Effect.sync(() => {
        relay.links = [
          ...relay.links,
          {
            id: "link-2",
            createdBy: "usr_me",
            createdByUsername: "me",
            expiresAt: "2026-12-06T10:00:00.000Z",
            maxUses: payload.maxUses ?? 1,
            useCount: 0,
            createdAt: T0,
          },
        ];
        return {
          id: "link-2",
          token: "grp-token-abcdefghijklmnop",
          kind: "group" as const,
          expiresAt: "2026-12-06T10:00:00.000Z",
          maxUses: payload.maxUses ?? 1,
        };
      }),
    revokeChatGroupLink: ({ params }: { readonly params: { readonly inviteId: string } }) =>
      Effect.sync(() => {
        relay.links = relay.links.filter((link) => link.id !== params.inviteId);
        return { links: relay.links };
      }),
    inviteChatContacts: ({
      params,
      payload,
    }: {
      readonly params: { readonly id: string };
      readonly payload: { readonly userIds: ReadonlyArray<string> };
    }) =>
      Effect.sync(() => {
        const results = payload.userIds.map((userId) => ({
          userId,
          outcome: userId === "usr_erin" ? ("unknown_account" as const) : ("invited" as const),
        }));
        for (const item of results) {
          if (item.outcome !== "invited") continue;
          relay.sent.push({
            ...relay.sent[0]!,
            id: `inv-${item.userId}`,
            conversationId: params.id,
            inviteeUserId: item.userId,
            inviteeUsername: item.userId.replace("usr_", ""),
          });
        }
        return {
          results,
          invitations: relay.sent.filter((item) => item.conversationId === params.id),
        };
      }),
    setChatMemberRole: ({
      params,
      payload,
    }: {
      readonly params: { readonly id: string; readonly userId: string };
      readonly payload: { readonly role: "admin" | "member" };
    }) =>
      Effect.sync(() => {
        relay.roles.push(`${params.userId}:${payload.role}`);
        const summary = summaryOf(params.id);
        relay.groups.set(params.id, {
          ...summary,
          members: summary.members.map((member) =>
            member.userId === params.userId ? { ...member, role: payload.role } : member,
          ),
        });
        const target = { userId: params.userId, username: params.userId.replace("usr_", "") };
        systemEvent(params.id, {
          type: "role_changed",
          actor: me,
          targets: [target],
          role: payload.role,
        });
        return { conversation: summaryOf(params.id) };
      }),
    createChatGroup: ({ payload }: { readonly payload: { readonly title: string } }) =>
      Effect.sync(() => {
        relay.groups.set("g9", group("g9", payload.title, [person("usr_me", "owner")]));
        relay.messages.set("g9", []);
        systemEvent("g9", { type: "created", actor: me, title: payload.title });
        return { conversation: summaryOf("g9") };
      }),
    renameChatGroup: ({
      params,
      payload,
    }: {
      readonly params: { readonly id: string };
      readonly payload: { readonly title: string };
    }) =>
      Effect.sync(() => {
        relay.calls.push(`rename:${params.id}:${payload.title}`);
        relay.groups.set(params.id, { ...summaryOf(params.id), title: payload.title });
        systemEvent(params.id, { type: "renamed", actor: me, title: payload.title });
        return { conversation: summaryOf(params.id) };
      }),
    removeChatMember: ({
      params,
    }: {
      readonly params: { readonly id: string; readonly userId: string };
    }) =>
      Effect.sync(() => {
        relay.calls.push(`remove:${params.id}:${params.userId}`);
        const summary = summaryOf(params.id);
        relay.groups.set(params.id, {
          ...summary,
          members: summary.members.map((member) =>
            member.userId === params.userId ? { ...member, state: "removed" } : member,
          ),
        });
        const target = { userId: params.userId, username: params.userId.replace("usr_", "") };
        systemEvent(params.id, { type: "removed", actor: me, targets: [target] });
        return { conversation: summaryOf(params.id) };
      }),
    transferChatGroup: ({
      params,
      payload,
    }: {
      readonly params: { readonly id: string };
      readonly payload: { readonly userId: string };
    }) =>
      Effect.sync(() => {
        relay.calls.push(`transfer:${params.id}:${payload.userId}`);
        const summary = summaryOf(params.id);
        relay.groups.set(params.id, {
          ...summary,
          members: summary.members.map((member) =>
            member.userId === payload.userId
              ? { ...member, role: "owner" }
              : member.userId === "usr_me"
                ? { ...member, role: "admin" }
                : member,
          ),
        });
        const target = { userId: payload.userId, username: payload.userId.replace("usr_", "") };
        systemEvent(params.id, { type: "transferred", actor: me, targets: [target] });
        return { conversation: summaryOf(params.id) };
      }),
    dissolveChatGroup: ({ params }: { readonly params: { readonly id: string } }) =>
      Effect.sync(() => {
        relay.calls.push(`dissolve:${params.id}`);
        systemEvent(params.id, { type: "dissolved", actor: me });
        relay.groups.set(params.id, {
          ...summaryOf(params.id),
          canSend: false,
          readonlyReason: "dissolved",
        });
        return { conversation: summaryOf(params.id) };
      }),
    revokeChatInvitation: ({ params }: { readonly params: { readonly invitationId: string } }) =>
      Effect.sync(() => {
        relay.calls.push(`revoke:${params.invitationId}`);
        relay.sent = relay.sent.filter((item) => item.id !== params.invitationId);
        return { invitations: relay.sent };
      }),
    leaveChatGroup: ({ params }: { readonly params: { readonly id: string } }) =>
      Effect.sync(() => {
        systemEvent(params.id, { type: "left", actor: me });
        const summary = summaryOf(params.id);
        relay.groups.set(params.id, {
          ...summary,
          state: "left",
          canSend: false,
          readonlyReason: "left",
          members: summary.members.map((member) =>
            member.userId === "usr_me" ? { ...member, state: "left" } : member,
          ),
        });
        return { conversation: summaryOf(params.id) };
      }),
    previewChatInvitation: () =>
      Effect.sync(() => ({
        invitation: relay.received[0]!,
        members: [
          { userId: "usr_alice", username: "alice", role: "owner" as const, external: false },
          { userId: "usr_bob", username: "bob", role: "admin" as const, external: false },
          { userId: "usr_hana", username: "hana", role: "member" as const, external: false },
          { userId: "usr_ivan", username: "ivan", role: "member" as const, external: false },
          { userId: "usr_kai", username: "kai", role: "member" as const, external: true },
        ],
      })),
    acceptChatInvitation: () =>
      Effect.sync(() => {
        relay.received = [];
        const joined = group("g2", "Design sync", [person("usr_alice", "owner"), person("usr_me")]);
        relay.groups.set("g2", joined);
        relay.messages.set("g2", []);
        return { conversation: joined };
      }),
    declineChatInvitation: () =>
      Effect.sync(() => {
        relay.received = [];
        return { invitations: [] };
      }),
    previewChatInvite: () =>
      Effect.succeed({
        kind: "group" as const,
        inviterUserId: "usr_alice",
        inviterUsername: "alice",
        expiresAt: "2026-12-12T10:00:00.000Z",
        own: false,
        alreadyContact: false,
        refusal: null,
        group: {
          conversationId: "g4",
          title: "Field trip",
          memberCount: 6,
          hasExternalMembers: false,
          alreadyMember: false,
        },
      }),
    joinChatGroup: () =>
      Effect.sync(() => {
        const joined = group("g4", "Field trip", [person("usr_alice", "owner"), person("usr_me")]);
        relay.groups.set("g4", joined);
        relay.messages.set("g4", []);
        return { conversation: joined };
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

/** alice, bob, frank and gina are colleagues; carol, dave and erin are outside contacts. */
const directory = vi.hoisted(() => ({
  listAllMembers: async () =>
    ["usr_me", "usr_alice", "usr_bob", "usr_frank", "usr_gina"].map((user_id) => ({
      user_id,
      username: user_id.replace("usr_", ""),
      role: "member" as const,
      project_ids: [],
    })),
}));

vi.mock(import("../../components/sharing/colleagues"), async (original) => ({
  ...(await original()),
  useSignedInUserId: () => "usr_me",
  useOrganizationDirectory: () => directory as never,
}));

seed();
const { FwaiChatConversationPage, FwaiChatInvitePage } = await import("./FwaiChatPages");
const { FwaiChatSidebarList } = await import("./FwaiChatSidebarList");
const { NewGroupDialog } = await import("./FwaiChatGroupDialogs");
const { toastManager } = await import("../../components/ui/toast");
const { chatInviteAfterCreateAtom } = await import("./chatGroupState");
const { useAtomSet } = await import("@effect/atom-react");
const { SidebarProvider } = await import("../../components/ui/sidebar");

describe("group chats", () => {
  it("shows author lines, system messages and the details card with roles", async () => {
    await page.viewport(1280, 820);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Two typos in the changelog, fixed.")).toBeVisible();
    await expect.element(screen.getByText(/You created the group/)).toBeVisible();
    await expect.element(screen.getByText(/carol joined with a group link/)).toBeVisible();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await expect.element(card.getByText("Members · 4")).toBeVisible();
    await expect.element(card.getByText("Owner")).toBeVisible();
    await expect.element(card.getByText("Admin")).toBeVisible();
    // carol is an outside contact; gina has not answered yet.
    await expect.element(card.getByText("External")).toBeVisible();
    await expect.element(card.getByText("gina")).toBeVisible();
    await shot("web-group");
  });

  it("mentions a member from the @ picker and sends the mention", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.click(composer);
    await userEvent.keyboard("@al");
    await expect.element(page.getByRole("option", { name: "alice" })).toBeVisible();
    await shot("web-mention");
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard("please check the notes{Enter}");
    await expect
      .poll(() => relay.sends.at(-1))
      .toEqual({
        body: "@alice please check the notes",
        mentions: [{ kind: "user", id: "usr_alice" }],
      });
  });

  it("closes the picker when the @ button is pressed again", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    const button = screen.getByRole("button", { name: "Mention" });
    await userEvent.click(button);
    await expect.element(page.getByRole("listbox", { name: "Mention" })).toBeVisible();
    await userEvent.click(button);
    await expect.element(page.getByRole("listbox", { name: "Mention" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveValue("@");
  });

  it("invites contacts, greys people who never used fwai and shows who is waiting", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Invite contacts" }).first());
    const dialog = page.getByRole("dialog");
    await expect
      .element(dialog.getByText("They join Launch review once they accept."))
      .toBeVisible();
    // gina already has an invitation.
    await expect.element(dialog.getByRole("checkbox", { name: "gina" })).toBeDisabled();
    await userEvent.click(dialog.getByRole("checkbox", { name: "dave" }));
    await userEvent.click(dialog.getByRole("checkbox", { name: "erin" }));
    await userEvent.click(dialog.getByRole("button", { name: "Invite 2" }));
    // erin's row says it; no alert repeats it above the list.
    await expect.element(dialog.getByRole("checkbox", { name: "erin" })).toBeDisabled();
    await expect.element(dialog.getByText("Has not used fwai yet", { exact: true })).toBeVisible();
    expect(dialog.getByRole("alert").query()).toBeNull();
    await expect.element(dialog.getByRole("checkbox", { name: "dave" })).toBeDisabled();
    await shot("web-invite-contacts");
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  });

  it("makes an invite link, lists live links and revokes one", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Invite link" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("alice · 3 of 10 used")).toBeVisible();
    await userEvent.click(
      dialog
        .getByRole("radio", { name: "1 day" })
        .or(dialog.getByRole("button", { name: "1 day" })),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Make link" }));
    await expect
      .element(dialog.getByRole("textbox", { name: "Invite link" }))
      .toHaveValue(expect.stringContaining("/chat/invite/grp-token-abcdefghijklmnop"));
    await expect.element(dialog.getByText("You · 0 of 10 used")).toBeVisible();
    await shot("web-invite-link");
    await userEvent.click(dialog.getByRole("button", { name: "Revoke" }).first());
    await expect.element(dialog.getByText("alice · 3 of 10 used")).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Done" }).first());
  });

  it("lets the owner take admin away from a member", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Member actions: alice" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Remove as admin" }));
    await expect.poll(() => relay.roles).toEqual(["usr_alice:member"]);
    await expect.element(screen.getByText(/You made alice a member/)).toBeVisible();
  });

  it("turns read-only after leaving a group", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g3" />
      </AppAtomRegistryProvider>,
    );
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Leave group" }));
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Leave group" }),
    );
    await expect.element(screen.getByRole("status")).toHaveTextContent("You left this group.");
    expect(screen.getByRole("textbox", { name: "Message" }).query()).toBeNull();
    await shot("web-left");
  });

  it("shows a received invitation above the conversations, previews and joins it", async () => {
    await page.viewport(1280, 820);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <div className="w-72">
            <FwaiChatSidebarList />
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { router: "/chat" },
    );
    const card = screen.getByRole("listitem", { name: "Group invitation: Design sync" });
    await expect.element(card.getByText("alice invited you")).toBeVisible();
    await shot("web-invitation-card");
    await userEvent.click(card.getByRole("button", { name: "View" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Members · 5")).toBeVisible();
    await expect
      .element(dialog.getByText(/Some members are outside your organization/))
      .toBeVisible();
    await shot("web-invitation-preview");
    await userEvent.click(dialog.getByRole("button", { name: "Join group" }));
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/chat/g2");
    await expect
      .element(screen.getByRole("listitem", { name: "Group invitation: Design sync" }))
      .not.toBeInTheDocument();
  });

  it("joins a group from its link", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatInvitePage token="grp-link-token-abcdefghijk" />
      </AppAtomRegistryProvider>,
      { router: "/chat/invite/grp-link-token-abcdefghijk" },
    );
    await expect.element(screen.getByText("Field trip")).toBeVisible();
    await expect.element(screen.getByText("alice invited you · 6 members")).toBeVisible();
    await shot("web-group-link");
    await userEvent.click(screen.getByRole("button", { name: "Join group" }));
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/chat/g4");
  });

  it("names the reader You in system messages, joined on one line, with room after a message", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText(/You invited alice, bob/)).toBeVisible();
    // System messages in a row share one line; the role change follows a message.
    const note = screen.getByText(/You made alice a member/);
    await expect.element(note).toBeVisible();
    expect(getComputedStyle(note.element()).marginTop).toBe("12px");
  });

  it("starts a short conversation at the top, and keeps the composer clear of the card", async () => {
    await page.viewport(1100, 820);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g3" />
      </AppAtomRegistryProvider>,
    );
    const first = screen.getByText(/alice created the group/);
    await expect.element(first).toBeVisible();
    const timeline = screen.container.querySelector("[data-chat-timeline]")!;
    expect(
      first.element().getBoundingClientRect().top - timeline.getBoundingClientRect().top,
    ).toBeLessThan(100);
    const card = screen.getByRole("complementary", { name: "Group info" }).element();
    const composer = screen.container.querySelector("[data-chat-composer-area]")!;
    expect(composer.getBoundingClientRect().right).toBeLessThanOrEqual(
      card.getBoundingClientRect().left,
    );
    await page.viewport(1280, 820);
  });

  it("mentions typed by hand, without a space and before Chinese punctuation", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.click(composer);
    await userEvent.keyboard("请@al");
    await expect.element(page.getByRole("option", { name: "alice" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await userEvent.fill(composer, "@alice，帮我看下 @bob");
    await userEvent.keyboard("{Escape}{Enter}");
    await expect
      .poll(() => relay.sends.at(-1))
      .toEqual({
        body: "@alice，帮我看下 @bob",
        mentions: [
          { kind: "user", id: "usr_alice" },
          { kind: "user", id: "usr_bob" },
        ],
      });
  });

  it("keeps mentions when a failed send is retried", async () => {
    relay.failSends = true;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.fill(composer, "@bob ping");
    await userEvent.keyboard("{Escape}{Enter}");
    await expect.element(screen.getByText("Not sent")).toBeVisible();
    relay.failSends = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await expect.element(screen.getByText("Not sent")).not.toBeInTheDocument();
    expect(relay.sends.slice(-2)).toEqual([
      { body: "@bob ping", mentions: [{ kind: "user", id: "usr_bob" }] },
      { body: "@bob ping", mentions: [{ kind: "user", id: "usr_bob" }] },
    ]);
  });

  it("leaves blocked people out of the invite list", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Invite contacts" }).first());
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("checkbox", { name: "gina" })).toBeVisible();
    expect(dialog.getByRole("checkbox", { name: "frank" }).query()).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  });

  it("offers only removing and handing over in a group the owner cannot send in", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g6" />
      </AppAtomRegistryProvider>,
    );
    const card = screen.getByRole("complementary", { name: "Group info" });
    await expect.element(card.getByText("Members · 3")).toBeVisible();
    expect(screen.getByRole("button", { name: "Invite contacts" }).query()).toBeNull();
    expect(card.getByRole("button", { name: "Invite link" }).query()).toBeNull();
    expect(card.getByRole("button", { name: "Rename" }).query()).toBeNull();
    await userEvent.click(card.getByRole("button", { name: "Member actions: alice" }));
    await expect.element(page.getByRole("menuitem", { name: "Make owner" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Remove from group" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Remove as admin" }).query()).toBeNull();
    await userEvent.keyboard("{Escape}");
  });

  it("folds a long member list, shows the owner only dissolve, and says how to leave instead", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g7" />
      </AppAtomRegistryProvider>,
    );
    const card = screen.getByRole("complementary", { name: "Group info" });
    await expect.element(card.getByText("Members · 12")).toBeVisible();
    expect(card.element().querySelectorAll("[data-chat-member]")).toHaveLength(10);
    await userEvent.click(card.getByRole("button", { name: "Show all" }));
    expect(card.element().querySelectorAll("[data-chat-member]")).toHaveLength(12);
    expect(card.getByRole("button", { name: "Leave group" }).query()).toBeNull();
    // The way out for an owner who only wants to leave is in the dissolve question, not the card.
    expect(
      card.getByText("Make someone else the owner first, or dissolve the group.").query(),
    ).toBeNull();
    await userEvent.click(card.getByRole("button", { name: "Dissolve group" }));
    const question = page.getByRole("alertdialog", { name: "Dissolve this group?" });
    await expect
      .element(question.getByText(/To leave and keep the group, make someone else the owner first/))
      .toBeVisible();
    await userEvent.click(question.getByRole("button", { name: "Cancel" }));
  });

  it("gives a lone owner no hand-over hint", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g8" />
      </AppAtomRegistryProvider>,
    );
    const card = screen.getByRole("complementary", { name: "Group info" });
    await expect.element(card.getByRole("button", { name: "Dissolve group" })).toBeVisible();
    expect(
      card.getByText("Make someone else the owner first, or dissolve the group.").query(),
    ).toBeNull();
  });

  it("renames, removes, hands over and dissolves through the relay", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g7" />
      </AppAtomRegistryProvider>,
    );
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Rename" }));
    const rename = page.getByRole("dialog");
    await userEvent.fill(rename.getByRole("textbox", { name: "Group name" }), "Town hall");
    await userEvent.click(rename.getByRole("button", { name: "Save" }));
    await expect.element(screen.getByText(/You renamed the group to Town hall/)).toBeVisible();

    await userEvent.click(card.getByRole("button", { name: "Member actions: p00" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Remove from group" }));
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Remove from group" }),
    );
    await expect.element(screen.getByText(/You removed p00/)).toBeVisible();

    await userEvent.click(card.getByRole("button", { name: "Member actions: p01" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Make owner" }));
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Make owner" }),
    );
    await expect.element(screen.getByText(/You handed the group to p01/)).toBeVisible();
    expect(relay.calls).toEqual(
      expect.arrayContaining(["rename:g7:Town hall", "remove:g7:usr_p00", "transfer:g7:usr_p01"]),
    );

    // Owner again elsewhere: dissolve the lone group.
    {
      await using solo = await render(
        <AppAtomRegistryProvider>
          <FwaiChatConversationPage conversationId="g8" />
        </AppAtomRegistryProvider>,
      );
      const soloCard = solo.getByRole("complementary", { name: "Group info" });
      await userEvent.click(soloCard.getByRole("button", { name: "Dissolve group" }));
      await userEvent.click(
        page.getByRole("alertdialog").getByRole("button", { name: "Dissolve group" }),
      );
      await expect.element(solo.getByRole("status")).toHaveTextContent("This group was dissolved.");
    }
  });

  it("revokes a waiting invitation from the details card", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    const row = screen.getByRole("complementary", { name: "Group info" }).getByText("gina");
    await expect.element(row).toBeVisible();
    const invitation = screen.container.querySelector('[data-chat-invitation="inv-gina"]')!;
    await userEvent.click(invitation.querySelector("button")!);
    await expect.poll(() => relay.calls).toContain("revoke:inv-gina");
    await expect
      .poll(() => screen.container.querySelector('[data-chat-invitation="inv-gina"]'))
      .toBeNull();
  });

  it("opens the invite dialog on a group just made", async () => {
    function NewGroup() {
      const onCreated = useAtomSet(chatInviteAfterCreateAtom);
      return <NewGroupDialog onClose={() => {}} onCreated={onCreated} />;
    }
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <NewGroup />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { router: "/chat" },
    );
    await userEvent.fill(page.getByRole("textbox", { name: "Group name" }), "Offsite plan");
    await userEvent.click(page.getByRole("button", { name: "Create group" }));
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/chat/g9");
    await screen.rerender(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g9" />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(page.getByRole("dialog").getByText("They join Offsite plan once they accept."))
      .toBeVisible();
  });

  it("ignores a received invitation and says the inviter is not told", async () => {
    relay.received = [
      {
        id: "inv-2",
        conversationId: "g10",
        title: "Book club",
        inviterUserId: "usr_alice",
        inviterUsername: "alice",
        inviteeUserId: "usr_me",
        inviteeUsername: "me",
        memberCount: 3,
        hasExternalMembers: false,
        createdAt: T0,
        expiresAt: "2026-12-12T10:00:00.000Z",
      },
    ];
    if (relay.chatChanges) {
      PubSub.publishUnsafe(relay.chatChanges as PubSub.PubSub<object>, { type: "chat-changed" });
    }
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <FwaiChatSidebarList />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { router: "/chat" },
    );
    const toasts = vi.spyOn(toastManager, "add");
    const card = screen.getByRole("listitem", { name: "Group invitation: Book club" });
    await userEvent.click(card.getByRole("button", { name: "Ignore" }));
    await expect
      .poll(() => toasts.mock.calls.map(([toast]) => toast.title))
      .toContain("Invitation ignored. alice is not told.");
    toasts.mockRestore();
    await expect
      .element(screen.getByRole("listitem", { name: "Group invitation: Book club" }))
      .not.toBeInTheDocument();
  });

  it("lists conversations as two-line rows: title and time, then the latest line or the size", async () => {
    // Three new messages in Weekly since it was read.
    const weekly = relay.groups.get("g3")!;
    relay.groups.set("g3", { ...weekly, seq: weekly.seq + 3, unreadCount: 3 });
    if (relay.chatChanges) {
      PubSub.publishUnsafe(relay.chatChanges as PubSub.PubSub<object>, { type: "chat-changed" });
    }
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <div className="w-72">
            <FwaiChatSidebarList />
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { router: "/chat" },
    );
    // A group with nothing said yet says how many are in it; no kind-of-chat line above.
    const solo = screen.getByRole("link", { name: /Just me/ });
    await expect.element(solo).toBeVisible();
    // An earlier test dissolved it: the fake relay keeps no preview, so the row shows the line
    // this device holds (plan §2.6) where it would otherwise say how many are in it.
    expect(solo.element().textContent).toMatch(/1 member|You dissolved the group/);
    expect(solo.element().textContent).not.toMatch(/Group ·/);
    // Unread conversations stand out by weight.
    const weight = (title: string) =>
      Number(getComputedStyle(screen.getByText(title, { exact: true }).element()).fontWeight);
    await expect.poll(() => weight("Weekly")).toBe(600);
    expect(weight("Just me")).toBe(400);
    // Each row has its own "…" for touch and keyboard, beside right-click.
    await expect
      .element(screen.getByRole("button", { name: "Conversation actions: Just me" }))
      .toBeInTheDocument();
    relay.groups.set("g3", weekly);
  });
});

describe("mentions in the group draft", () => {
  const mirror = () => document.querySelector<HTMLElement>("[data-chat-composer-mirror]");

  it("marks a member's @name, leaves any other @word as text, and keeps the textarea", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.fill(composer, "@nobody hi");
    await expect.element(composer).toHaveValue("@nobody hi");
    expect(mirror()).toBeNull();

    await userEvent.fill(composer, "@bo hi");
    const textarea = composer.element() as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(3, 3);
    await userEvent.keyboard("b");
    await expect.poll(() => mirror()?.querySelectorAll("[data-chat-mention]").length).toBe(1);
    expect(mirror()!.querySelector("[data-chat-mention]")!.textContent).toBe("@bob");
    expect(composer.element()).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(4);

    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    await expect.poll(mirror).toBeNull();
    expect(composer.element()).toBe(textarea);
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
    await expect.poll(mirror).not.toBeNull();
    expect(composer.element()).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
  });

  it("keeps the marks aligned with a draft scrolled to its end, also after a pick", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
    );
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.fill(composer, `@bob hi${"\nline".repeat(30)}\n`);
    const textarea = composer.element() as HTMLTextAreaElement;
    textarea.scrollTop = textarea.scrollHeight;
    await expect.poll(() => textarea.scrollTop).toBeGreaterThan(0);
    await expect.poll(() => mirror()?.scrollTop).toBe(textarea.scrollTop);

    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    await userEvent.keyboard("@al");
    await expect.element(page.getByRole("option", { name: "alice" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => textarea.value.endsWith("@alice ")).toBe(true);
    await expect.poll(() => mirror()?.querySelectorAll("[data-chat-mention]").length).toBe(2);
    await expect.poll(() => mirror()?.scrollTop).toBe(textarea.scrollTop);
    expect(textarea.scrollTop).toBeGreaterThan(0);
  });
});
