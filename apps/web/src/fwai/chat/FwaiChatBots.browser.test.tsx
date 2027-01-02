import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import type {
  ChatBot,
  ChatBotDeliverySummary,
  ChatBotMentionOutcome,
  ChatBotGroupCap,
  ChatBotPermissionRequest,
  ChatBotSchedule,
  ChatConversationSummary,
  ChatMention,
  ChatMessage,
  ChatParticipant,
  FwaiChatBotsState,
} from "@t3tools/contracts";
import { DEFAULT_CHAT_BOT_MACHINE_CEILING } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { type Locator, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/** With VITE_FWAI_CHAT_SHOTS=1, review screenshots land in the gitignored __screenshots__. */
async function shot(name: string) {
  if (import.meta.env.VITE_FWAI_CHAT_SHOTS !== "1") return;
  await page.screenshot({ path: `__screenshots__/bots/${name}.png` });
}

/** Searches the permission picker in `scope` and adds the one found by its purpose. */
async function addPermission(scope: Pick<Locator, "getByRole">, query: string, purpose: RegExp) {
  await userEvent.fill(scope.getByRole("searchbox", { name: "Add permission" }), query);
  await userEvent.click(
    scope.getByRole("list", { name: "Add permission" }).getByRole("button", { name: purpose }),
  );
}

/** The ids the picker lists as granted, by its rows' attribute. */
const grantedIds = (attribute = "data-chat-bot-permission") =>
  [...document.querySelectorAll(`[data-chat-bot-permissions-granted] [${attribute}]`)].map((node) =>
    node.getAttribute(attribute),
  );

/**
 * The relay for usr_me, owner of "Launch review": alice is an admin, bob a member, carol from
 * outside. The group has usr_me's Reviewer, alice's Builder and bob's Docs (paused).
 */
const relay = vi.hoisted(() => ({
  group: undefined as unknown as ChatConversationSummary,
  /** Other groups usr_me is in, listed after "Launch review". */
  otherGroups: [] as Array<ChatConversationSummary>,
  messages: [] as Array<ChatMessage>,
  bots: [] as Array<ChatBot>,
  deliveries: [] as Array<ChatBotDeliverySummary>,
  failedDeliveries: [] as Array<ChatBotDeliverySummary>,
  schedules: [] as Array<ChatBotSchedule>,
  botCap: null as ChatBotGroupCap,
  /** fwai: permission cards of the group's AIs, as the relay shows them to usr_me. */
  permissionRequests: [] as Array<ChatBotPermissionRequest>,
  /** The relay's push channel, to land a reply the way the relay sends it. */
  changes: undefined as unknown as { readonly publish: (event: unknown) => Promise<void> },
  sends: [] as Array<{ body: string; mentions: ReadonlyArray<ChatMention> }>,
  calls: [] as Array<string>,
  /** The group and bot of each bot update, to tell which group's binding a thread chip acted on. */
  updates: [] as Array<{ readonly conversationId: string; readonly botId: string }>,
  botMentions: [] as Array<ChatBotMentionOutcome>,
  /** The relay refuses bot updates. */
  refuseUpdates: false,
  /** How many ceiling writes the environment refuses next. */
  refuseCaps: 0,
  /** The environment refuses "only this once" past its ceiling. */
  refuseOnce: false,
  /** The environment's machine ceiling for its group AIs; null keeps the default. */
  ceiling: null as { fwai: Array<string>; mcpServers: Array<string> } | null,
}));

const T0 = "2026-12-05T10:00:00.000Z";
const at = (second: number) =>
  `2026-12-05T10:${String(Math.floor(second / 60)).padStart(2, "0")}:${String(second % 60).padStart(2, "0")}.000Z`;

function person(userId: string, role: ChatParticipant["role"] = "member"): ChatParticipant {
  return { userId, username: userId.replace("usr_", ""), role, state: "active" };
}

function bot(
  id: string,
  name: string,
  owner: string,
  status: ChatBot["status"] = "active",
): ChatBot {
  return {
    id,
    conversationId: "g1",
    name,
    ownerUserId: owner,
    ownerUsername: owner.replace("usr_", ""),
    environmentId: "env-mbp" as ChatBot["environmentId"],
    threadId: `thread-${id}` as ChatBot["threadId"],
    status,
    pausedReason: status === "paused" ? "owner" : null,
    policy: {
      mentionPolicy: "all_members",
      selectedUserIds: [],
      runtimeModeCeiling: null,
      allowSchedules: true,
    },
    createdSeq: 2,
    lastReplySeq: null,
    createdAt: T0,
  };
}

/** Set once the page is imported: each test reads its environment's ceiling afresh. */
const forgetCeilings = vi.hoisted(() => ({ run: () => {} }));

function seed() {
  forgetCeilings.run();
  connection.ids = ["env-mbp"];
  relay.refuseUpdates = false;
  relay.refuseCaps = 0;
  relay.refuseOnce = false;
  relay.ceiling = null;
  relay.botCap = null;
  relay.permissionRequests = [];
  relay.otherGroups = [];
  relay.updates = [];
  relay.group = {
    id: "g1",
    kind: "group",
    title: "Launch review",
    seq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessage: null,
    muted: false,
    state: "active",
    members: [
      person("usr_me", "owner"),
      person("usr_alice", "admin"),
      person("usr_bob"),
      person("usr_carol"),
    ],
    canSend: true,
    readonlyReason: null,
    updatedAt: T0,
  };
  const base = (seq: number, second: number): ChatMessage => ({
    conversationId: "g1",
    seq,
    authorKind: "user",
    authorId: "usr_me",
    authorUsername: "me",
    clientMessageId: null,
    body: "",
    mentions: [],
    replyToSeq: null,
    createdAt: at(second),
  });
  const system = (seq: number, event: NonNullable<ChatMessage["system"]>): ChatMessage => ({
    ...base(seq, 0),
    authorKind: "system",
    authorId: "system",
    authorUsername: null,
    body: "(system)",
    system: event,
  });
  const user = (
    seq: number,
    who: string,
    body: string,
    second: number,
    mentions: Array<string>,
  ) => ({
    ...base(seq, second),
    authorId: who,
    authorUsername: who.replace("usr_", ""),
    body,
    mentions: mentions.map((id) => ({ kind: "bot" as const, id })),
  });
  const reply = (
    seq: number,
    botId: string,
    replyTo: number,
    body: string,
    second: number,
    woke: Array<string> = [],
  ): ChatMessage => ({
    ...base(seq, second),
    authorKind: "bot",
    authorId: botId,
    authorUsername: null,
    clientMessageId: `delivery-${seq}`,
    body,
    replyToSeq: replyTo,
    mentions: woke.map((id) => ({ kind: "bot" as const, id })),
  });
  const me = { userId: "usr_me", username: "me" };
  const alice = { userId: "usr_alice", username: "alice" };
  relay.messages = [
    system(1, { type: "created", actor: me, title: "Launch review" }),
    system(2, { type: "bot_added", actor: me, bot: { id: "b1", name: "Reviewer" } }),
    system(3, { type: "bot_added", actor: alice, bot: { id: "b2", name: "Builder" } }),
    user(4, "usr_bob", "@Reviewer does #321 risk a regression?", 30, ["b1"]),
    reply(
      5,
      "b1",
      4,
      "#321 only changes the skeleton's background token; dark mode lost a fallback, hence the flash. I asked Builder to run the visual checks.",
      68,
      ["b2"],
    ),
    reply(6, "b2", 5, "Visual checks done: 1 of 42 screenshots differs (dark/home-skeleton).", 192),
    system(7, { type: "schedule_fired", actor: alice, scheduleName: "Daily PR sweep" }),
    user(8, "usr_alice", "@Builder run the visual checks on main too", 300, ["b2"]),
  ];
  relay.group = { ...relay.group, seq: 8, lastReadSeq: 8 };
  relay.bots = [
    bot("b1", "Reviewer", "usr_me"),
    { ...bot("b2", "Builder", "usr_alice"), instructions: "Runs the visual checks on request." },
    bot("b3", "Docs", "usr_bob", "paused"),
  ];
  relay.deliveries = [
    {
      id: "d1",
      botId: "b1",
      chainId: "chain-2",
      hop: 1,
      triggerSeq: 7,
      rootUserId: "usr_alice",
      state: "running",
      createdAt: at(310),
      updatedAt: at(310),
    },
    {
      id: "d2",
      botId: "b2",
      chainId: "chain-3",
      hop: 1,
      triggerSeq: 8,
      rootUserId: "usr_alice",
      state: "waiting_for_owner",
      createdAt: at(320),
      updatedAt: at(320),
    },
  ];
  relay.schedules = [
    {
      id: "s1",
      botId: "b1",
      creatorUserId: "usr_alice",
      name: "Daily PR sweep",
      schedule: "Weekdays 09:30",
      enabled: true,
      nextAt: null,
      updatedAt: T0,
    },
    {
      id: "s2",
      botId: "b2",
      creatorUserId: "usr_bob",
      name: "Nightly visual check",
      schedule: "Every day 02:00",
      enabled: false,
      nextAt: null,
      updatedAt: T0,
    },
  ];
  relay.failedDeliveries = [];
  relay.sends = [];
  relay.calls = [];
  relay.botMentions = [];
}

const botsState = vi.hoisted(() => ({
  "env-mbp": {
    relayLinked: true,
    tunnel: true,
    bots: [] as Array<unknown>,
  },
  "env-old": { relayLinked: false, tunnel: false, bots: [] as Array<unknown> },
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
  const { RelayChatBotRefusedError } = await import("@t3tools/contracts");
  const list = () =>
    Effect.sync(() => ({
      bots: relay.bots,
      deliveries: relay.deliveries,
      schedules: relay.schedules,
      failedDeliveries: relay.failedDeliveries,
      botCap: relay.botCap,
      permissionRequests: relay.permissionRequests,
    }));
  const fakeClient = {
    getChatPreferences: () => Effect.succeed({ enabled: true, updatedAt: null }),
    listChatConversations: () =>
      Effect.sync(() => ({ conversations: [relay.group, ...relay.otherGroups] })),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatMessages: () =>
      Effect.sync(() => ({ messages: relay.messages, hasMore: false, conversation: relay.group })),
    markChatRead: ({ payload }: { readonly payload: { readonly seq: number } }) =>
      Effect.succeed({ lastReadSeq: payload.seq }),
    listChatGroupInvitations: () => Effect.succeed({ invitations: [] }),
    listChatGroupLinks: () => Effect.succeed({ links: [] }),
    sendChatMessage: ({
      payload,
    }: {
      readonly payload: {
        readonly clientMessageId: string;
        readonly body: string;
        readonly mentions?: ReadonlyArray<ChatMention>;
      };
    }) =>
      Effect.sync(() => {
        relay.sends.push({ body: payload.body, mentions: payload.mentions ?? [] });
        const message: ChatMessage = {
          conversationId: "g1",
          seq: relay.messages.length + 1,
          authorKind: "user",
          authorId: "usr_me",
          authorUsername: "me",
          clientMessageId: payload.clientMessageId,
          body: payload.body,
          mentions: payload.mentions ?? [],
          replyToSeq: null,
          createdAt: at(400),
        };
        relay.messages = [...relay.messages, message];
        relay.group = { ...relay.group, seq: message.seq, lastReadSeq: message.seq };
        return { message, created: true, botMentions: relay.botMentions };
      }),
    listChatBots: list,
    linkChatAttachments: ({ payload }: { readonly payload: { readonly ids: Array<string> } }) =>
      Effect.succeed({
        links: payload.ids.map((id) => ({
          id,
          url: `https://relay.test/files/${id}`,
          expiresAt: "2099-01-01T00:00:00.000Z",
        })),
      }),
    updateChatBot: ({
      params,
      payload,
    }: {
      readonly params: { readonly id: string; readonly botId: string };
      readonly payload: {
        readonly paused?: boolean;
        readonly policy?: ChatBot["policy"];
        readonly instructions?: string;
        readonly grant?: ChatBot["grant"];
      };
    }) =>
      Effect.suspend(() => {
        relay.calls.push(`update:${params.botId}:${JSON.stringify(payload)}`);
        relay.updates.push({ conversationId: params.id, botId: params.botId });
        if (relay.refuseUpdates) {
          return Effect.fail(new RelayChatBotRefusedError({ code: "not_allowed", traceId: "t1" }));
        }
        relay.bots = relay.bots.map((item) =>
          item.id !== params.botId
            ? item
            : {
                ...item,
                ...(payload.policy === undefined ? {} : { policy: payload.policy }),
                ...(payload.grant === undefined ? {} : { grant: payload.grant }),
                ...(payload.instructions === undefined
                  ? {}
                  : { instructions: payload.instructions }),
                ...(payload.paused === undefined
                  ? {}
                  : { status: payload.paused ? ("paused" as const) : ("active" as const) }),
              },
        );
        return list();
      }),
    removeChatBot: ({ params }: { readonly params: { readonly botId: string } }) =>
      Effect.suspend(() => {
        relay.calls.push(`remove:${params.botId}`);
        relay.bots = relay.bots.map((item) =>
          item.id === params.botId ? { ...item, status: "removed" as const } : item,
        );
        return list();
      }),
    cancelChatBotDelivery: ({ params }: { readonly params: { readonly deliveryId: string } }) =>
      Effect.suspend(() => {
        relay.calls.push(`cancel:${params.deliveryId}`);
        relay.deliveries = relay.deliveries.filter((item) => item.id !== params.deliveryId);
        return list();
      }),
    retryChatBotDelivery: ({ params }: { readonly params: { readonly deliveryId: string } }) =>
      Effect.suspend(() => {
        relay.calls.push(`retry:${params.deliveryId}`);
        const failed = relay.failedDeliveries.find((item) => item.id === params.deliveryId)!;
        relay.failedDeliveries = relay.failedDeliveries.filter((item) => item !== failed);
        const { failure: _failure, ...rest } = failed;
        relay.deliveries = [
          ...relay.deliveries,
          { ...rest, id: `retry-${failed.id}`, retryOf: failed.id, state: "running" },
        ];
        return list();
      }),
    stopChatBotChain: ({ params }: { readonly params: { readonly chainId: string } }) =>
      Effect.suspend(() => {
        relay.calls.push(`stop:${params.chainId}`);
        relay.deliveries = relay.deliveries.filter((item) => item.chainId !== params.chainId);
        return list();
      }),
    setChatBotScheduleEnabled: ({
      params,
      payload,
    }: {
      readonly params: { readonly scheduleId: string };
      readonly payload: { readonly enabled: boolean };
    }) =>
      Effect.suspend(() => {
        relay.calls.push(`schedule:${params.scheduleId}:${payload.enabled}`);
        relay.schedules = relay.schedules.map((item) =>
          item.id === params.scheduleId ? { ...item, enabled: payload.enabled } : item,
        );
        return list();
      }),
    confirmChatBotSchedule: ({
      params,
      payload,
    }: {
      readonly params: { readonly scheduleId: string };
      readonly payload: { readonly updatedAt: string };
    }) =>
      Effect.suspend(() => {
        relay.calls.push(`confirm-schedule:${params.scheduleId}:${payload.updatedAt}`);
        relay.schedules = relay.schedules.map((item) =>
          item.id === params.scheduleId
            ? { ...item, confirmedAt: at(400), confirmedBy: "usr_me" }
            : item,
        );
        return list();
      }),
    decideChatBotPermissionRequest: ({
      params,
      payload,
    }: {
      readonly params: { readonly requestId: string };
      readonly payload: unknown;
    }) =>
      Effect.sync(() => {
        relay.calls.push(`decide:${params.requestId}:${JSON.stringify(payload)}`);
        return { requests: [], silenced: [], pausedBotIds: [] };
      }),
    deleteChatBotSchedule: ({ params }: { readonly params: { readonly scheduleId: string } }) =>
      Effect.suspend(() => {
        relay.calls.push(`delete-schedule:${params.scheduleId}`);
        relay.schedules = relay.schedules.filter((item) => item.id !== params.scheduleId);
        return list();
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
          }) => call.request.call(fakeClient as never, {}),
        } as unknown as ManagedRelayTypes.ManagedRelayClient["Service"]),
        Layer.effect(
          SharedThreads.RelaySharedThreads,
          PubSub.unbounded<SharedThreadsTypes.ChatChange>().pipe(
            Effect.map((chatChanges) => {
              relay.changes = {
                publish: async (event) => {
                  PubSub.publishUnsafe(chatChanges, event as SharedThreadsTypes.ChatChange);
                },
              };
              return { chatChanges } as unknown as SharedThreadsTypes.RelaySharedThreads["Service"];
            }),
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
    chatBotsState: {
      stateAtom: Atom.family((environmentId: string) =>
        Atom.make(
          (botsState as Record<string, FwaiChatBotsState | undefined>)[environmentId] ?? null,
        ),
      ),
      versionAtom: Atom.family((_environmentId: string) => Atom.make(0).pipe(Atom.keepAlive)),
    },
  } as never;
});

/** The environments this client reaches now; a test empties it to read a bot's machine side only. */
const connection = vi.hoisted(() => ({ ids: ["env-mbp"] as Array<string> }));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => connection.ids as never,
  useEnvironment: (environmentId: string | null) =>
    (environmentId === "env-mbp" ? { environmentId, label: "Lin's MacBook Pro" } : null) as never,
  useEnvironments: () =>
    ({
      isReady: true,
      environments: [
        {
          environmentId: "env-old",
          label: "Old Mac mini",
          entry: { target: { _tag: "Local" } },
          connection: { phase: "connected" },
          serverConfig: null,
        },
        {
          environmentId: "env-mbp",
          label: "Lin's MacBook Pro",
          entry: { target: { _tag: "Local" } },
          connection: { phase: "connected" },
          serverConfig: null,
        },
      ],
    }) as never,
}));

/** This session may bind and operate on both environments; R103 gates on these scopes. */
const sessionScopes = vi.hoisted(() => ({ operate: true }));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  // As the real hook: a disconnected environment's session grants nothing.
  useEnvironmentsWithScope: (environments: ReadonlyArray<{ readonly environmentId: string }>) =>
    new Set(
      environments
        .map((environment) => environment.environmentId)
        .filter((environmentId) => connection.ids.includes(environmentId)),
    ) as never,
  useEnvironmentScope: () => sessionScopes.operate,
}));

vi.mock(import("~/state/shell"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const plainThread = {
    lineage: { relationshipToParent: null },
    archivedAt: null,
    deletedAt: null,
  };
  return {
    ...(await original()),
    environmentSnapshotAtom: Atom.family((_environmentId: string) =>
      Atom.make({
        projects: [{ id: "p1", title: "fwai_code" }],
        threads: [
          { id: "t0", projectId: "p1", title: "Shared plan", shareCount: 1, ...plainThread },
          { id: "t1", projectId: "p1", title: "Fix relay reconnect", ...plainThread },
          { id: "thread-b1", projectId: "p1", title: "Group AI · Reviewer", ...plainThread },
          {
            id: "t2",
            projectId: "p1",
            title: "Subagent task",
            ...plainThread,
            lineage: { relationshipToParent: "subagent" },
          },
        ],
      }),
    ) as never,
  };
});

/** The add dialog lists threads from the merged thread shells. */
vi.mock(import("~/state/entities"), async (original) => {
  const shell = (id: string, title: string, minute: number, extra: object = {}) => ({
    environmentId: "env-mbp",
    id,
    projectId: "p1",
    title,
    branch: null,
    createdAt: "2026-12-05T10:00:00.000Z",
    updatedAt: `2026-12-05T10:${String(minute).padStart(2, "0")}:00.000Z`,
    latestUserMessageAt: `2026-12-05T10:${String(minute).padStart(2, "0")}:00.000Z`,
    latestUserAuthoredMessageAt: `2026-12-05T10:${String(minute).padStart(2, "0")}:00.000Z`,
    opens: null,
    lineage: { relationshipToParent: null },
    archivedAt: null,
    deletedAt: null,
    delegatedFrom: null,
    shareCount: 0,
    ...extra,
  });
  const shells = [
    shell("t0", "Shared plan", 40, { shareCount: 1 }),
    shell("t1", "Fix relay reconnect", 30),
    shell("thread-b1", "Group AI · Reviewer", 20),
    shell("t2", "Subagent task", 10, { lineage: { relationshipToParent: "subagent" } }),
  ];
  return {
    ...(await original()),
    useVisibleThreadShells: () => shells as never,
  };
});

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const { Atom } = await import("effect/reactivity");
  const { createRuntimeCommand } = await import("@t3tools/client-runtime/state/runtime");
  const { DEFAULT_CHAT_BOT_MACHINE_CEILING } = await import("@t3tools/contracts");
  const runtime = Atom.runtime(Layer.empty);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      bindChatBot: createRuntimeCommand(runtime, {
        label: "test:bind-chat-bot",
        execute: (input: { readonly environmentId: string; readonly input: unknown }) =>
          Effect.sync(() => {
            relay.calls.push(`bind:${input.environmentId}:${JSON.stringify(input.input)}`);
            return {} as never;
          }),
      }) as never,
      chatBotMachineCeiling: createRuntimeCommand(runtime, {
        label: "test:chat-bot-machine-ceiling",
        execute: () =>
          Effect.sync(() => ({
            ceiling: relay.ceiling ?? DEFAULT_CHAT_BOT_MACHINE_CEILING,
            isDefault: relay.ceiling === null,
          })) as never,
      }) as never,
      setChatBotMachineCeiling: {
        ...createRuntimeCommand(runtime, {
          label: "test:set-chat-bot-machine-ceiling",
          execute: (input: {
            readonly environmentId: string;
            readonly input: {
              readonly ceiling: { fwai: Array<string>; mcpServers: Array<string> };
              readonly add?: boolean;
            };
          }) =>
            Effect.suspend(() => {
              relay.calls.push(`setCeiling:${input.environmentId}:${JSON.stringify(input.input)}`);
              if (relay.refuseCaps > 0) {
                relay.refuseCaps -= 1;
                return Effect.fail({ reason: "relay_unavailable" as const });
              }
              const current = relay.ceiling ?? {
                fwai: [...DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai],
                mcpServers: [],
              };
              relay.ceiling =
                input.input.add === true
                  ? {
                      fwai: [...new Set([...current.fwai, ...input.input.ceiling.fwai])].sort(),
                      mcpServers: [
                        ...new Set([...current.mcpServers, ...input.input.ceiling.mcpServers]),
                      ].sort(),
                    }
                  : input.input.ceiling;
              return Effect.succeed({ ceiling: relay.ceiling, isDefault: false } as never);
            }),
        }),
        permissionAtom: Atom.family((_environmentId: string) => Atom.make(true)),
      } as never,
      allowChatBotOnce: createRuntimeCommand(runtime, {
        label: "test:allow-chat-bot-once",
        execute: (input: { readonly environmentId: string; readonly input: unknown }) =>
          Effect.suspend(() => {
            relay.calls.push(`allowOnce:${input.environmentId}:${JSON.stringify(input.input)}`);
            return relay.refuseOnce
              ? Effect.fail({ reason: "relay_unavailable" as const })
              : Effect.succeed({} as never);
          }),
      }) as never,
      settingsValueAtom: Atom.family((_environmentId: string) =>
        Atom.make({ mcpServers: { linear: { transport: "http" } } }),
      ) as never,
      unbindChatBot: createRuntimeCommand(runtime, {
        label: "test:unbind-chat-bot",
        execute: (input: { readonly environmentId: string; readonly input: { botId: string } }) =>
          Effect.sync(() => {
            relay.calls.push(`unbind:${input.environmentId}:${input.input.botId}`);
            return {} as never;
          }),
      }) as never,
    },
  };
});

const directory = vi.hoisted(() => ({
  listAllMembers: async () =>
    ["usr_me", "usr_alice", "usr_bob"].map((user_id) => ({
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
botsState["env-mbp"].bots = [relay.bots[0]!];
const { FwaiChatConversationPage } = await import("./FwaiChatPages");
const { FwaiChatBotRowBadge, FwaiChatBotShareGate, FwaiChatBotThreadChip } =
  await import("./FwaiChatBotThreadChip");
const { appAtomRegistry } = await import("../../rpc/atomRegistry");
const { FwaiChatBotCeilingSettings, machineCeilingCacheAtom } =
  await import("./FwaiChatBotCeiling");
forgetCeilings.run = () => {
  for (const environmentId of ["env-mbp", "env-old"]) {
    appAtomRegistry.set(machineCeilingCacheAtom(environmentId as never), undefined);
  }
};

const { chatBotsState } = await import("~/state/chat");

const renderGroup = () =>
  render(
    <AppAtomRegistryProvider>
      <FwaiChatConversationPage conversationId="g1" />
    </AppAtomRegistryProvider>,
  );

describe("group AIs", () => {
  it("shows replies with what woke them, chains, wake-ups and work in progress", async () => {
    seed();
    await page.viewport(1280, 900);
    await using screen = await renderGroup();
    const reply = screen.getByText(/only changes the skeleton/);
    await expect.element(reply).toBeVisible();
    await expect.element(screen.getByText(/took 38s/)).toBeVisible();
    await expect.element(screen.getByText("bob mentioned it")).toBeVisible();
    await expect.element(screen.getByText("Woke Builder")).toBeVisible();
    await expect.element(screen.getByText(/took 2m 04s/)).toBeVisible();
    await expect.element(screen.getByText("Woken by Reviewer · from bob")).toBeVisible();
    await expect.element(screen.getByText("Chain 2/5")).toBeVisible();
    // A scheduled task's run, and an approval that waits for alice.
    await expect.element(screen.getByText("Scheduled: Daily PR sweep")).toBeVisible();
    await expect.element(screen.getByText("Working")).toBeVisible();
    await expect.element(screen.getByText("Waiting for alice to approve")).toBeVisible();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await expect.element(card.getByText("AI · 3")).toBeVisible();
    await expect.element(card.getByText("Paused", { exact: true })).toBeVisible();
    await expect.element(card.getByText("Scheduled tasks · 2")).toBeVisible();
    await expect.element(card.getByText("Builder · Every day 02:00 · by bob")).toBeVisible();
    await shot("web-ai-timeline");

    // As the group's owner usr_me may cancel either; alice's approval wait is cancelled here.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }).last());
    await expect.poll(() => relay.calls).toContain("cancel:d2");
    await expect.element(screen.getByText("Waiting for alice to approve")).not.toBeInTheDocument();
  });

  it("shows a failed request under its trigger, retries it, and the reply replaces the note", async () => {
    seed();
    const ask: ChatMessage = {
      ...relay.messages[3]!,
      seq: 9,
      body: "@Reviewer summarise the release notes",
      createdAt: at(330),
    };
    relay.messages = [...relay.messages, ask];
    relay.group = { ...relay.group, seq: 9, lastReadSeq: 9 };
    relay.deliveries = [];
    const failed = (id: string, botId: string, triggerSeq: number) =>
      ({
        id,
        botId,
        chainId: `chain-${id}`,
        hop: 1,
        triggerSeq,
        rootUserId: "usr_bob",
        state: "failed",
        createdAt: at(331),
        updatedAt: at(340),
      }) satisfies ChatBotDeliverySummary;
    relay.failedDeliveries = [
      // usr_me owns Reviewer: the reason, Retry and Open.
      {
        ...failed("f1", "b1", 9),
        failure: { reason: "model_error", detail: "unknown provider for model gpt-6-astra" },
      },
      // alice's Builder, started by bob: usr_me sees only that it failed.
      failed("f2", "b2", 4),
    ];
    await page.viewport(1280, 900);
    await using screen = await renderGroup();
    const mine = screen
      .getByRole("status")
      .filter({ hasText: "Reviewer couldn't reply this time" });
    await expect.element(mine).toBeVisible();
    await expect.element(mine.getByText("The model returned an error.")).toBeVisible();
    await expect.element(mine.getByText("unknown provider for model gpt-6-astra")).toBeVisible();
    await expect.element(mine.getByRole("button", { name: "Open" })).toBeVisible();
    const theirs = screen
      .getByRole("status")
      .filter({ hasText: "Builder couldn't reply this time" });
    await expect.element(theirs).toBeVisible();
    await expect.element(theirs.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    await expect.element(theirs.getByText("The model returned an error.")).not.toBeInTheDocument();
    await shot("web-ai-failed");

    await userEvent.click(mine.getByRole("button", { name: "Retry" }));
    await expect.poll(() => relay.calls).toContain("retry:f1");
    const retrying = screen.getByRole("status").filter({ hasText: "Reviewer is trying again" });
    await expect.element(retrying).toBeVisible();
    // One indicator: the retry's work row stays out, and stopping it is in the note.
    await expect.element(retrying.getByRole("button", { name: "Stop" })).toBeVisible();
    await expect.element(screen.getByText("Working")).not.toBeInTheDocument();
    await shot("web-ai-retrying");

    // The retry answers: the relay sends its reply and the group without the delivery.
    const answer: ChatMessage = {
      ...relay.messages[4]!,
      seq: 10,
      body: "Release notes: dark-mode skeleton fix, relay reconnect.",
      replyToSeq: 9,
      mentions: [],
      createdAt: at(360),
    };
    relay.messages = [...relay.messages, answer];
    relay.deliveries = [];
    await relay.changes.publish({
      type: "chat-message",
      v: 1,
      conversationId: "g1",
      messages: [answer],
      lastMessage: null,
      updatedAt: at(360),
      revision: 0,
    });
    await relay.changes.publish({
      type: "chat-group-part",
      v: 1,
      conversationId: "g1",
      metaRevision: 50,
      bots: {
        bots: relay.bots,
        deliveries: [],
        schedules: relay.schedules,
        failedDeliveries: relay.failedDeliveries,
      },
    });
    await expect.element(screen.getByText(/Release notes: dark-mode skeleton fix/)).toBeVisible();
    await expect.element(screen.getByText("Reviewer is trying again")).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Reviewer couldn't reply this time"))
      .not.toBeInTheDocument();
    await shot("web-ai-retried");
  });

  it("shows a retry waiting for approval in its note, and keeps its work row once the trigger is gone", async () => {
    seed();
    const retry = (id: string, triggerSeq: number) =>
      ({
        id,
        botId: "b2",
        chainId: `chain-${id}`,
        hop: 1,
        triggerSeq,
        rootUserId: "usr_bob",
        state: "waiting_for_owner",
        createdAt: at(331),
        updatedAt: at(340),
        retryOf: `failed-${id}`,
      }) satisfies ChatBotDeliverySummary;
    relay.deliveries = [retry("r1", 4)];
    await page.viewport(1280, 900);
    {
      await using screen = await renderGroup();
      const note = screen
        .getByRole("status")
        .filter({ hasText: "Builder · Waiting for alice to approve" });
      await expect.element(note).toBeVisible();
      await expect.element(note.getByRole("button", { name: "Cancel" })).toBeVisible();
      // One indicator: the work row at the end is left out while the note shows.
      await expect
        .element(screen.getByText("Waiting for alice to approve", { exact: true }))
        .not.toBeInTheDocument();
      await shot("web-ai-retry-waiting");
    }
    // Its trigger taken back while it runs: no note, so the work row shows and can be stopped.
    relay.messages = relay.messages.map((message) =>
      message.seq === 4
        ? { ...message, body: "", recalled: { userId: "usr_bob", username: "bob", at: at(335) } }
        : message,
    );
    await using screen = await renderGroup();
    await expect
      .element(screen.getByText("Waiting for alice to approve", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText("Builder · Waiting for alice to approve"))
      .not.toBeInTheDocument();
  });

  it("shows the files an AI's reply carries, like a person's", async () => {
    seed();
    relay.messages = relay.messages.map((message) =>
      message.seq === 6
        ? {
            ...message,
            attachments: [
              {
                id: "file-diff",
                kind: "file",
                name: "home-skeleton-diff.pdf",
                mimeType: "application/pdf",
                sizeBytes: 48_000,
              },
            ],
          }
        : message.seq === 5
          ? { ...message, attachments: [] }
          : message,
    );
    await using screen = await renderGroup();
    await expect.element(screen.getByText("home-skeleton-diff.pdf")).toBeVisible();
    const withFiles = document.querySelector('[data-chat-bot-reply="6"] [data-chat-attachments]');
    expect(withFiles?.getAttribute("data-chat-attachments")).toBe("1");
    // An empty list draws nothing under the reply.
    expect(document.querySelector('[data-chat-bot-reply="5"] [data-chat-attachments]')).toBeNull();
    await shot("web-ai-reply-files");
  });

  it("shows a reply's recorded run over what the timeline suggests", async () => {
    seed();
    // Builder's reply as a relay that records runs sends it: a longer chain than the page
    // shows, started by carol, timed from when it began running with an approval wait left out.
    relay.messages = relay.messages.map((message) =>
      message.seq === 6
        ? {
            ...message,
            botRun: {
              deliveryId: "delivery-6",
              hop: 3,
              trigger: {
                kind: "agent",
                botId: "b1",
                botName: "Reviewer",
                ownerUserId: "usr_me",
                ownerUsername: "me",
              },
              rootUserId: "usr_carol",
              rootUsername: "carol",
              startedAt: at(100),
              finishedAt: at(190),
              waitedMs: 45_000,
            },
          }
        : message,
    );
    await using screen = await renderGroup();
    await expect.element(screen.getByText(/Visual checks done/)).toBeVisible();
    await expect.element(screen.getByText(/took 45s/)).toBeVisible();
    await expect.element(screen.getByText("Woken by Reviewer · from carol")).toBeVisible();
    await expect.element(screen.getByText("Chain 3/5")).toBeVisible();
    // Reviewer's reply has no record and is still read from the timeline.
    await expect.element(screen.getByText(/took 38s/)).toBeVisible();
    await expect.element(screen.getByText(/took 2m 04s/)).not.toBeInTheDocument();
  });

  it("offers the AI's owner its reply's side chat, and nobody else", async () => {
    seed();
    const run = (deliveryId: string) => ({ deliveryId, hop: 1, finishedAt: at(200) });
    // usr_me owns Reviewer (reply 5); Builder (reply 6) is alice's.
    relay.messages = relay.messages.map((message) =>
      message.seq === 5 || message.seq === 6
        ? { ...message, botRun: run(`delivery-${message.seq}`) }
        : message,
    );
    await page.viewport(1280, 900);
    await using screen = await renderGroup();
    await expect.element(screen.getByText(/Visual checks done/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Side chat" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Side chat" }).elements()).toHaveLength(1);
    expect(document.querySelector('[data-chat-bot-side-chat="delivery-5"]')).not.toBeNull();
    expect(document.querySelector('[data-chat-bot-side-chat="delivery-6"]')).toBeNull();
    await shot("web-ai-reply-side-chat");
  });

  it("names only the waking AI when who started the chain is not the reader's to know", async () => {
    seed();
    relay.messages = relay.messages.map((message) =>
      message.seq === 6
        ? {
            ...message,
            botRun: {
              deliveryId: "delivery-6",
              hop: 2,
              trigger: {
                kind: "agent",
                botId: "b1",
                botName: "Reviewer",
                ownerUserId: "usr_me",
                ownerUsername: "me",
              },
              finishedAt: at(190),
            },
          }
        : message,
    );
    await using screen = await renderGroup();
    await expect.element(screen.getByText("Woken by Reviewer", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(/from …/)).not.toBeInTheDocument();
  });

  it("offers AIs first in the @ picker, greys a paused one, and tells the sender neutrally", async () => {
    seed();
    relay.botMentions = [
      { botId: "b1", outcome: "queued" },
      { botId: "b3", outcome: "paused" },
    ];
    await using screen = await renderGroup();
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.click(composer);
    await userEvent.keyboard("@");
    const picker = page.getByRole("listbox", { name: "Mention" });
    await expect.element(picker.getByRole("option", { name: /Reviewer/ })).toBeVisible();
    await expect
      .element(picker.getByRole("option", { name: /Docs/ }))
      .toHaveAttribute("aria-disabled", "true");
    await shot("web-ai-mention");
    await userEvent.keyboard("{Escape}");
    // Typed by hand, case aside, still names the AIs.
    await userEvent.keyboard("reviewer and @docs please look{Enter}");
    await expect
      .poll(() => relay.sends.at(-1))
      .toEqual({
        body: "@reviewer and @docs please look",
        mentions: [
          { kind: "bot", id: "b1" },
          { kind: "bot", id: "b3" },
        ],
      });
    await expect
      .element(screen.getByText("Docs is paused and did not get this message."))
      .toBeVisible();
    await shot("web-ai-mention-notice");
  });

  it("still mentions an AI whose environment is offline, and lets its owner pause it", async () => {
    const offline = () => {
      seed();
      relay.bots = relay.bots.map((item) =>
        item.id === "b1" ? { ...item, status: "offline" as const } : item,
      );
    };
    offline();
    relay.botMentions = [{ botId: "b1", outcome: "queued" }];
    await page.viewport(1280, 900);
    {
      await using screen = await renderGroup();
      await userEvent.click(screen.getByRole("textbox", { name: "Message" }));
      await userEvent.keyboard("@rev");
      const option = page.getByRole("listbox", { name: "Mention" }).getByRole("option", {
        name: /Reviewer/,
      });
      await expect.element(option).toHaveAttribute("aria-disabled", "false");
      await expect.element(option.getByText("Offline")).toBeVisible();
      await shot("web-offline-mention");
      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard("check the build{Enter}");
      await expect
        .poll(() => relay.sends.at(-1))
        .toEqual({ body: "@Reviewer check the build", mentions: [{ kind: "bot", id: "b1" }] });

      const card = screen.getByRole("complementary", { name: "Group info" });
      await shot("web-offline-details");
      await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Pause" }));
      await expect
        .poll(() => relay.calls)
        .toContain(`update:b1:${JSON.stringify({ paused: true })}`);
      await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Resume" }));
      await expect
        .poll(() => relay.calls)
        .toContain(`update:b1:${JSON.stringify({ paused: false })}`);
    }

    offline();
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const pause = page.getByRole("dialog").getByRole("switch", { name: "Pause" });
    await expect.element(pause).toBeEnabled();
    await shot("web-offline-settings");
    await userEvent.click(pause);
    await expect.poll(() => relay.calls).toContain(`update:b1:${JSON.stringify({ paused: true })}`);
  });

  it("adds an AI from an environment with fwai Connect, warning about outside members", async () => {
    await page.viewport(1280, 900);
    seed();
    connection.ids = ["env-old", "env-mbp"];
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Add AI" }).first());
    const dialog = page.getByRole("dialog");
    // The first environment has no tunnel: the dialog says so and will not add.
    await expect
      .element(dialog.getByText(/Turn on fwai Connect for this environment first/))
      .toBeVisible();
    await userEvent.fill(dialog.getByRole("textbox", { name: "Name" }), "Planner");
    await userEvent.fill(
      dialog.getByRole("textbox", { name: "Instructions" }),
      " Plan releases only. ",
    );
    await expect.element(dialog.getByText("21/2000")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Add" })).toBeDisabled();
    await userEvent.click(dialog.getByRole("combobox", { name: "Runs on" }));
    await userEvent.click(page.getByRole("option", { name: "Lin's MacBook Pro" }));
    await expect.element(dialog.getByText(/1 member of this group is outside/)).toBeVisible();
    await userEvent.click(dialog.getByRole("radio", { name: /Use an existing thread/ }));
    await expect
      .element(dialog.getByText(/runs in its own side chat of this thread/))
      .toBeVisible();
    // Shared and already bound threads show greyed with why; a subagent's is not offered.
    await userEvent.click(dialog.getByRole("combobox", { name: "Thread" }));
    await expect.element(page.getByRole("option", { name: /Fix relay reconnect/ })).toBeEnabled();
    await expect
      .element(page.getByRole("option", { name: /Shared plan.*Shared/ }))
      .toHaveAttribute("aria-disabled", "true");
    await expect
      .element(
        page.getByRole("option", { name: /Group AI · Reviewer.*Already an AI in this group/ }),
      )
      .toHaveAttribute("aria-disabled", "true");
    await expect
      .element(page.getByRole("option", { name: /Subagent task/ }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await shot("web-ai-add");
    const versionBefore = appAtomRegistry.get(chatBotsState.versionAtom("env-mbp" as never));
    await userEvent.click(dialog.getByRole("button", { name: "Add" }));
    // The environment's AIs are read again at once, so its thread header shows the new AI.
    await expect
      .poll(() => appAtomRegistry.get(chatBotsState.versionAtom("env-mbp" as never)))
      .toBe(versionBefore + 1);
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^bind:env-mbp:/);
    const bound = JSON.parse(relay.calls.at(-1)!.slice("bind:env-mbp:".length));
    expect(bound).toMatchObject({
      conversationId: "g1",
      name: "Planner",
      thread: { kind: "existing", threadId: "t1" },
      instructions: "Plan releases only.",
      policy: { mentionPolicy: "all_members", selectedUserIds: [] },
      // 普通 by default: the group grant is set as the bot is added, within the default ceiling.
      grant: { preset: "standard", runtimeMode: null, mcpServers: [] },
    });
    expect(bound.grant.chat).toContain("chat.messages.send");
    expect(bound.grant.chat).not.toContain("chat.members.remove");
    expect(bound.machineCeilingAdd).toBeUndefined();
  });

  it("asks the environment to add what a new AI is granted past its ceiling", async () => {
    seed();
    await page.viewport(1280, 900);
    relay.ceiling = { fwai: [], mcpServers: [] };
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Add AI" }).first());
    const dialog = page.getByRole("dialog");
    await userEvent.fill(dialog.getByRole("textbox", { name: "Name" }), "Planner");
    await userEvent.click(dialog.getByRole("combobox", { name: "Runs on" }));
    await userEvent.click(page.getByRole("option", { name: "Lin's MacBook Pro" }));
    await userEvent.click(dialog.getByRole("radio", { name: /Use an existing thread/ }));
    await expect
      .element(dialog.getByText(/saving adds it there, for every group AI on it/).first())
      .toBeVisible();
    // Above the button: what adding it puts in that environment's ceiling.
    await expect
      .element(dialog.getByText(/Adding this AI also adds these to Lin's MacBook Pro's ceiling/))
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Add to ceiling and add" }));
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^bind:env-mbp:/);
    const bound = JSON.parse(relay.calls.at(-1)!.slice("bind:env-mbp:".length));
    expect(bound.machineCeilingAdd).toEqual({ fwai: bound.grant.fwai, mcpServers: [] });
    expect(bound.machineCeilingAdd.fwai.length).toBeGreaterThan(0);
  });

  it("lets the owner tune an AI, shows others' read-only, and removes after asking", async () => {
    seed();
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Permissions")).toBeVisible();
    await userEvent.fill(
      dialog.getByRole("textbox", { name: "Instructions" }),
      "Review pull requests only.",
    );
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await expect
      .poll(() => relay.calls.at(-1))
      .toBe('update:b1:{"instructions":"Review pull requests only."}');
    await expect.element(dialog.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
    // Three requests at once unless the owner sets another number, saved once it is settled.
    const atOnce = dialog.getByRole("textbox", { name: "Requests at once" });
    await expect.element(atOnce).toHaveValue("3");
    const before = relay.calls.length;
    await userEvent.fill(atOnce, "12");
    expect(relay.calls.length).toBe(before);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => relay.calls.at(-1)).toContain('"maxConcurrentDeliveries":12');
    expect(relay.calls.at(-1)).toContain('"concurrentDeliveries":5');
    expect(relay.calls.length).toBe(before + 1);
    await userEvent.clear(atOnce);
    await userEvent.tab();
    await expect.element(atOnce).toHaveValue("12");
    expect(relay.calls.length).toBe(before + 1);
    // Leaving the field for another setting saves both, neither undoing the other.
    await userEvent.fill(atOnce, "20");
    await userEvent.click(dialog.getByRole("button", { name: "Expanded" }));
    await expect.poll(() => relay.calls.at(-1)).toContain('"scheduleDisplay":"full"');
    expect(relay.calls.at(-1)).toContain('"maxConcurrentDeliveries":20');
    await expect.element(atOnce).toHaveValue("20");
    await shot("web-ai-settings");
    await userEvent.click(dialog.getByRole("button", { name: "Done" }));

    await userEvent.click(card.getByRole("button", { name: "Settings: Builder" }));
    await userEvent.click(page.getByRole("menuitem", { name: "View settings" }));
    const other = page.getByRole("dialog");
    await expect.element(other.getByText(/Only its owner can change these settings/)).toBeVisible();
    // Nothing of another owner's grant shows.
    await expect.element(other.getByText("Permissions")).not.toBeInTheDocument();
    await expect.element(other.getByText("Runs the visual checks on request.")).toBeVisible();
    await expect
      .element(other.getByRole("textbox", { name: "Instructions" }))
      .not.toBeInTheDocument();
    await expect.element(other.getByRole("switch").first()).toBeDisabled();
    // usr_me runs the group, so removing is still offered.
    await userEvent.click(other.getByRole("button", { name: "Remove from group" }));
    const confirm = page.getByRole("alertdialog");
    await expect.element(confirm.getByText("Remove Builder from the group?")).toBeVisible();
    await shot("web-ai-remove");
    await userEvent.click(confirm.getByRole("button", { name: "Remove" }));
    await expect.poll(() => relay.calls).toContain("remove:b2");
  });

  it("lets only the AI's owner open a request waiting for approval, everyone sees it waits", async () => {
    seed();
    // bob asked usr_me's Reviewer for something that needs usr_me; alice's Builder waits for alice.
    relay.deliveries.push({
      id: "d3",
      botId: "b1",
      chainId: "chain-4",
      hop: 1,
      triggerSeq: 8,
      rootUserId: "usr_bob",
      state: "waiting_for_owner",
      createdAt: at(330),
      updatedAt: at(330),
    });
    await page.viewport(1280, 900);
    await using screen = await renderGroup();
    await expect.element(screen.getByText("Waiting for your approval")).toBeVisible();
    await expect.element(screen.getByText("Waiting for alice to approve")).toBeVisible();
    // One Review, on usr_me's own AI's row; alice's request is hers to answer.
    await expect.element(screen.getByRole("button", { name: "Review" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Review" }).elements()).toHaveLength(1);
    expect(
      document
        .querySelector('[data-chat-bot-delivery="d3"]')
        ?.querySelector("button")
        ?.textContent?.includes("Review"),
    ).toBe(true);
    expect(
      document.querySelector('[data-chat-bot-delivery="d2"]')?.textContent?.includes("Review"),
    ).toBe(false);
    await shot("web-ai-waiting-review");
  });

  it("grants a high-risk permission after a second yes, within the default ceiling", async () => {
    seed();
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    await addPermission(dialog, "thread_send", /Send messages to threads/);
    const confirm = page.getByRole("alertdialog");
    await expect.element(confirm.getByText("Grant a high-risk permission?")).toBeVisible();
    await userEvent.click(confirm.getByRole("button", { name: "Grant" }));
    await expect.poll(() => grantedIds()).toContain("fwai.threads.message");
    await userEvent.click(dialog.getByRole("combobox", { name: "Run mode" }));
    await userEvent.click(page.getByRole("option", { name: "Full access" }));
    await shot("web-ai-permissions");
    await userEvent.click(dialog.getByRole("button", { name: "Save permissions" }));
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^update:b1:/);
    // The default ceiling holds it: nothing to add there.
    expect(relay.calls.some((call) => call.startsWith("setCeiling:"))).toBe(false);
    const update = JSON.parse(relay.calls.at(-1)!.slice("update:b1:".length));
    expect(update.grant).toMatchObject({ runtimeMode: "full-access" });
    expect(update.grant.fwai).toContain("fwai.threads.message");
    expect(update.confirmHighRisk).toEqual(["fwai.threads.message"]);
  });

  it("grants only the high-risk ones ticked when the owner picks the owner preset", async () => {
    seed();
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("button", { name: "Everything (owner's)" }));
    const confirm = page.getByRole("alertdialog");
    await expect.element(confirm.getByText("Confirm high-risk permissions")).toBeVisible();
    await userEvent.click(confirm.getByRole("switch", { name: /Send messages to threads/ }));
    await userEvent.click(confirm.getByRole("button", { name: "Grant" }));
    await userEvent.click(dialog.getByRole("button", { name: "Save permissions" }));
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^update:b1:/);
    const update = JSON.parse(relay.calls.at(-1)!.slice("update:b1:".length));
    expect(update.grant.preset).toBe("owner");
    expect(update.grant.fwai).toContain("fwai.threads.message");
    // ★ ones left off are not granted; ordinary ones from the preset are.
    expect(update.grant.fwai).not.toContain("fwai.shell.exec");
    expect(update.grant.fwai).toContain("fwai.threads.read");
    expect(update.confirmHighRisk).toEqual(["fwai.threads.message"]);
    // An older relay reads the old switches.
    expect(update.policy).toMatchObject({ mentionPolicy: "all_members" });
    expect(typeof update.policy.allowSchedules).toBe("boolean");
  });

  it("adds to the ceiling first only what is newly granted past it, and marks what is outside", async () => {
    seed();
    await page.viewport(1280, 900);
    relay.ceiling = { fwai: ["fwai.threads.read"], mcpServers: [] };
    relay.bots = relay.bots.map((item) =>
      item.id === "b1"
        ? {
            ...item,
            grant: {
              preset: "standard",
              chat: ["chat.messages.read", "chat.messages.send"],
              fwai: ["fwai.tasks.create", "fwai.threads.read"],
              mcpServers: [],
              runtimeMode: null,
            },
          }
        : item,
    );
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    // Reading threads is in effect; delegating is kept but outside the ceiling.
    await expect
      .element(dialog.getByText(/Not within Lin's MacBook Pro's ceiling/).first())
      .toBeVisible();
    expect(document.querySelector("[data-chat-bot-permissions-in-effect]")?.textContent).toBe(
      "3 of 4 in effect",
    );
    const off = [...document.querySelectorAll("[data-chat-bot-permission-ceiling-off]")].map(
      (node) =>
        node.closest("[data-chat-bot-permission]")?.getAttribute("data-chat-bot-permission"),
    );
    expect(off).toEqual(["fwai.tasks.create"]);
    await addPermission(dialog, "task_cancel", /Cancel delegated tasks/);
    await expect
      .element(dialog.getByText(/saving adds it there, for every group AI on it/))
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Add to ceiling and save" }));
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^update:b1:/);
    const added = JSON.parse(relay.calls.at(-2)!.slice("setCeiling:env-mbp:".length));
    expect(added).toMatchObject({ add: true, ceiling: { fwai: ["fwai.tasks.cancel"] } });
    const update = JSON.parse(relay.calls.at(-1)!.slice("update:b1:".length));
    expect(update.grant.fwai).toEqual([
      "fwai.tasks.cancel",
      "fwai.tasks.create",
      "fwai.threads.read",
    ]);
  });

  it("saves nothing when the ceiling cannot be raised, and keeps the save on offer", async () => {
    seed();
    await page.viewport(1280, 900);
    relay.ceiling = { fwai: [], mcpServers: [] };
    relay.refuseCaps = 1;
    relay.bots = relay.bots.map((item) =>
      item.id === "b1"
        ? {
            ...item,
            grant: {
              preset: "standard",
              chat: ["chat.messages.read", "chat.messages.send"],
              fwai: [],
              mcpServers: [],
              runtimeMode: null,
            },
          }
        : item,
    );
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    await addPermission(dialog, "task_cancel", /Cancel delegated tasks/);
    await userEvent.click(dialog.getByRole("button", { name: "Add to ceiling and save" }));
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^setCeiling:/);
    expect(relay.calls.some((call) => call.startsWith("update:b1:"))).toBe(false);
    await expect
      .element(dialog.getByRole("button", { name: "Add to ceiling and save" }))
      .toBeVisible();
  });

  it("keeps the machine side read-only away from the bot's environment", async () => {
    seed();
    connection.ids = [];
    try {
      await using screen = await renderGroup();
      const card = screen.getByRole("complementary", { name: "Group info" });
      await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
      const dialog = page.getByRole("dialog");
      await expect
        .element(dialog.getByText("Connect to this environment to change these.").first())
        .toBeVisible();
      await userEvent.fill(
        dialog.getByRole("searchbox", { name: "Add permission" }),
        "thread_send",
      );
      const results = dialog.getByRole("list", { name: "Add permission" });
      await expect
        .element(results.getByRole("button", { name: /Send messages to threads/ }))
        .toBeDisabled();
      await expect
        .element(results.getByText("Connect to this environment to change these."))
        .toBeVisible();
      // The group side still changes.
      await addPermission(dialog, "chat_group_read", /See the group's details/);
      await expect.poll(() => grantedIds()).toContain("chat.groups.read");
    } finally {
      connection.ids = ["env-mbp"];
    }
  });

  it("keeps the draft through a save, and for a retry when the relay refuses it", async () => {
    seed();
    await page.viewport(1280, 900);
    relay.ceiling = { fwai: [], mcpServers: [] };
    relay.refuseUpdates = true;
    relay.bots = relay.bots.map((item) =>
      item.id === "b1"
        ? {
            ...item,
            grant: {
              preset: "standard",
              chat: ["chat.messages.read", "chat.messages.send"],
              fwai: [],
              mcpServers: [],
              runtimeMode: null,
            },
          }
        : item,
    );
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    await addPermission(dialog, "task_cancel", /Cancel delegated tasks/);
    const cancel = dialog.getByRole("button", { name: "Remove Cancel delegated tasks." });
    await userEvent.click(dialog.getByRole("button", { name: "Add to ceiling and save" }));
    // The ceiling took it; the relay did not: the draft stays, now within the ceiling.
    const updates = () => relay.calls.filter((call) => call.startsWith("update:b1:"));
    await expect.poll(() => updates().length).toBe(1);
    expect(relay.calls.at(-2)).toMatch(/^setCeiling:env-mbp:/);
    const retry = dialog.getByRole("button", { name: "Save permissions" });
    await expect.element(retry).toBeVisible();
    await expect.element(cancel).toBeVisible();
    expect(document.querySelector("[data-chat-bot-permissions-loading]")).toBeNull();
    relay.refuseUpdates = false;
    await userEvent.click(retry);
    await expect.poll(() => updates().length).toBe(2);
    const update = JSON.parse(updates()[1]!.slice("update:b1:".length));
    expect(update.grant.fwai).toEqual(["fwai.tasks.cancel"]);
    // Saved: still granted, nothing left to save, the ceiling not written again.
    await expect.element(cancel).toBeVisible();
    await expect.element(retry).not.toBeInTheDocument();
    expect(relay.calls.filter((call) => call.startsWith("setCeiling:"))).toHaveLength(1);
  });

  it("marks a permission the group's limits turn off, still editable, and leaves it out of the count", async () => {
    seed();
    relay.botCap = ["chat.messages.attach"];
    relay.bots = relay.bots.map((item) =>
      item.id === "b1"
        ? {
            ...item,
            grant: {
              preset: "standard",
              chat: ["chat.messages.attach", "chat.messages.read", "chat.messages.send"],
              fwai: [],
              mcpServers: [],
              runtimeMode: null,
            },
          }
        : item,
    );
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    // Reading and files are in effect; sending is held back by the cap.
    const send = dialog.getByRole("button", { name: "Remove Send messages to the group." });
    await expect.element(send).toBeEnabled();
    expect(document.querySelector("[data-chat-bot-permissions-in-effect]")?.textContent).toBe(
      "2 of 3 in effect",
    );
    await expect
      .element(dialog.getByText(/Turned off by the group's AI limits/).first())
      .toBeVisible();
    const marked = [...document.querySelectorAll("[data-chat-bot-permission-group-cap-off]")].map(
      (node) =>
        node.closest("[data-chat-bot-permission]")?.getAttribute("data-chat-bot-permission"),
    );
    expect(marked).toContain("chat.messages.send");
    expect(marked).not.toContain("chat.messages.attach");
    expect(marked).not.toContain("chat.messages.read");
  });

  it("picks permissions by search: by a tool, added, removed, greyed with why, and filled by a preset", async () => {
    seed();
    await page.viewport(1280, 900);
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    const search = dialog.getByRole("searchbox", { name: "Add permission" });
    const results = dialog.getByRole("list", { name: "Add permission" });
    // Nothing is listed before a search or a filter.
    await expect.element(search).toBeVisible();
    await expect.element(results).not.toBeInTheDocument();
    await userEvent.fill(search, "theme_set");
    const configure = results.getByRole("button", { name: /preferences and theme/ });
    await expect.element(configure).toBeEnabled();
    expect(configure.element().textContent).toContain("fwai_code_theme_set");
    results.element().scrollIntoView({ block: "end" });
    await shot("web-ai-permissions-search");
    await userEvent.click(configure);
    // High risk: a second yes before it is added.
    const confirm = page.getByRole("alertdialog");
    await expect.element(confirm.getByText("Grant a high-risk permission?")).toBeVisible();
    expect(grantedIds()).not.toContain("fwai.environment.configure");
    await userEvent.click(confirm.getByRole("button", { name: "Grant" }));
    await expect.poll(() => grantedIds()).toContain("fwai.environment.configure");
    await userEvent.click(
      dialog.getByRole("button", {
        name: "Remove Change the environment's preferences and theme.",
      }),
    );
    await expect.poll(() => grantedIds()).not.toContain("fwai.environment.configure");
    // What no AI may hold is found, greyed, with why.
    await userEvent.fill(search, "chat.bots.approve");
    const approve = results.getByRole("button", { name: /Approve a bot's permission requests/ });
    await expect.element(approve).toBeDisabled();
    await expect.element(results.getByText("AIs are never given this.")).toBeVisible();
    // Filtering by a preset lists only what it holds.
    await userEvent.fill(search, "");
    await userEvent.click(dialog.getByRole("combobox", { name: "Filter by preset" }));
    await userEvent.click(page.getByRole("option", { name: "Everything (owner's)" }));
    await expect.element(results).toBeVisible();
    expect(
      document.querySelector('[data-chat-bot-permission-result="fwai.workflows.run"]'),
    ).toBeNull();
    // A preset fills the list; its high-risk ones wait for a yes each.
    const before = grantedIds().length;
    await userEvent.click(dialog.getByRole("button", { name: "Everything (owner's)" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Grant" }));
    await expect.poll(() => grantedIds().length).toBeGreaterThan(before);
    expect(grantedIds()).toContain("fwai.threads.read");
    expect(grantedIds()).not.toContain("fwai.shell.exec");
    await userEvent.fill(search, "approve");
    results.element().scrollIntoView({ block: "end" });
    await shot("web-ai-permissions-picker");
  });

  it("brings the search results into view in a dialog too short to show them", async () => {
    seed();
    await page.viewport(1280, 560);
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    const search = dialog.getByRole("searchbox", { name: "Add permission" });
    await expect.element(search).toBeVisible();
    const scroller = (node: Element) => {
      for (let at = node.parentElement; at !== null; at = at.parentElement) {
        const overflow = getComputedStyle(at).overflowY;
        if ((overflow === "auto" || overflow === "scroll") && at.scrollHeight > at.clientHeight)
          return at;
      }
      return document.documentElement;
    };
    // The search box and the top of what it found both show in the dialog's scroll area.
    const topsInView = () => {
      const results = document.querySelector("[data-chat-bot-permission-results]");
      const input = search.element();
      if (results === null) return false;
      const frame = scroller(results).getBoundingClientRect();
      const top = Math.max(frame.top, 0) - 1;
      const bottom = Math.min(frame.bottom, window.innerHeight) + 1;
      const box = results.getBoundingClientRect();
      const field = input.getBoundingClientRect();
      return (
        box.height > 0 &&
        box.top >= top &&
        box.top < bottom &&
        field.top >= top &&
        field.bottom <= bottom
      );
    };
    await userEvent.fill(search, "theme_set");
    await expect.element(dialog.getByRole("list", { name: "Add permission" })).toBeInTheDocument();
    await expect.poll(topsInView).toBe(true);
    // A broad search, typed key by key, keeps the box in place instead of chasing the results.
    await userEvent.clear(search);
    await userEvent.type(search, "fwai");
    await expect.poll(topsInView).toBe(true);
  });

  it("finds what is granted, greyed, keeps fixed rows without a remove button, and clears on Escape", async () => {
    seed();
    await page.viewport(1280, 900);
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    const search = dialog.getByRole("searchbox", { name: "Add permission" });
    const results = dialog.getByRole("list", { name: "Add permission" });
    await expect.element(dialog.getByRole("list", { name: "Granted permissions" })).toBeVisible();
    const removeOf = (id: string) =>
      document.querySelector(
        `[data-chat-bot-permission="${id}"] [data-chat-bot-permission-remove]`,
      );
    // Every AI reads the group: fixed, so nothing to remove.
    expect(grantedIds()).toContain("chat.messages.read");
    expect(removeOf("chat.messages.read")).toBeNull();
    expect(removeOf("chat.messages.send")).not.toBeNull();
    // A granted permission is found, marked, and leads to its row.
    await userEvent.fill(search, "download");
    const read = results.getByRole("button", { name: /Read, search and download/ });
    expect(read.element().textContent).toContain("Granted");
    expect(
      document.querySelector(
        '[data-chat-bot-permission-result="chat.messages.read"][data-chat-bot-permission-result-granted]',
      ),
    ).not.toBeNull();
    await userEvent.click(read);
    await expect
      .poll(() =>
        document.activeElement
          ?.closest("[data-chat-bot-permission]")
          ?.getAttribute("data-chat-bot-permission"),
      )
      .toBe("chat.messages.read");
    // The account side is found too, never given to an AI.
    await userEvent.fill(search, "gateway quota");
    await expect
      .element(results.getByRole("button", { name: /Read gateway quota/ }))
      .toBeDisabled();
    await expect.element(results.getByText("AIs are never given this.")).toBeVisible();
    // Escape clears the search and leaves the dialog open; the clear button does the same.
    await userEvent.click(search);
    await userEvent.keyboard("{Escape}");
    await expect.element(search).toHaveValue("");
    await expect.element(dialog).toBeVisible();
    await userEvent.fill(search, "shell");
    await userEvent.click(dialog.getByRole("button", { name: "Clear search" }));
    await expect.element(search).toHaveValue("");
    await expect.element(search).toHaveFocus();
  });

  it("tells the owner of an AI converted from full access until its permissions are saved", async () => {
    seed();
    relay.bots = relay.bots.map((item) =>
      item.id === "b1"
        ? {
            ...item,
            grant: {
              preset: "developer",
              chat: ["chat.messages.read", "chat.messages.send"],
              fwai: [],
              mcpServers: [],
              runtimeMode: "full-access",
              converted: "fullAccess",
            },
          }
        : item,
    );
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Settings: Reviewer" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Settings" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText(/had full access before permissions/)).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Save permissions" }));
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^update:b1:/);
    const update = JSON.parse(relay.calls.at(-1)!.slice("update:b1:".length));
    expect(update.grant.converted).toBeUndefined();
    await expect
      .element(dialog.getByText(/had full access before permissions/))
      .not.toBeInTheDocument();
  });

  it("reads in Chinese", async () => {
    seed();
    await page.viewport(1280, 900);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="g1" />
      </AppAtomRegistryProvider>,
      { locale: "zh" },
    );
    await expect.element(screen.getByText(/用时 38s/)).toBeVisible();
    await expect.element(screen.getByText("由 Reviewer 唤醒 · 起因 bob")).toBeVisible();
    await expect.element(screen.getByText("等待 alice 审批")).toBeVisible();
    await shot("web-ai-timeline-zh");
  });

  it("stops a whole chain and pauses or deletes a scheduled task", async () => {
    seed();
    relay.deliveries = [{ ...relay.deliveries[0]!, chainId: "chain-1", triggerSeq: 6, hop: 3 }];
    await using screen = await renderGroup();
    await expect.element(screen.getByText("Chain 3/5")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Stop chain" }).first());
    await expect.poll(() => relay.calls).toContain("stop:chain-1");
    const card = screen.getByRole("complementary", { name: "Group info" });
    await userEvent.click(card.getByRole("button", { name: "Pause" }).first());
    await expect.poll(() => relay.calls).toContain("schedule:s1:false");
    await userEvent.click(card.getByRole("button", { name: "Delete" }).last());
    await expect.poll(() => relay.calls).toContain("delete-schedule:s2");
  });

  it("lets a group owner read a waiting task's whole prompt and confirm it", async () => {
    seed();
    const prompt =
      "Every morning list the pull requests waiting for review.\nSkip drafts, and name who should look at each one.";
    relay.schedules = [
      {
        id: "s3",
        botId: "b2",
        creatorUserId: "usr_bob",
        name: "Review queue",
        schedule: "every 1 min",
        prompt,
        enabled: true,
        nextAt: at(60),
        updatedAt: at(30),
        confirmedAt: null,
        confirmedBy: null,
      },
    ];
    await page.viewport(1280, 900);
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await expect.element(card.getByText("Waiting for confirmation")).toBeVisible();
    await expect.element(card.getByRole("button", { name: "Decline" })).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Confirm" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Confirm scheduled task?")).toBeVisible();
    await expect
      .poll(() => document.querySelector("[data-chat-schedule-prompt]")?.textContent)
      .toBe(prompt);
    await shot("web-ai-schedule-confirm");
    await userEvent.click(dialog.getByRole("button", { name: "Confirm" }));
    await expect.poll(() => relay.calls).toContain(`confirm-schedule:s3:${at(30)}`);
    await expect.element(card.getByText("Review queue", { exact: true })).toBeVisible();
    await expect.element(card.getByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
  });

  it("offers no Confirm to a plain member, even for their own waiting task", async () => {
    seed();
    relay.group = {
      ...relay.group,
      members: relay.group.members.map((member) =>
        member.userId === "usr_me" ? { ...member, role: "member" } : member,
      ),
    };
    relay.schedules = [
      {
        id: "s3",
        botId: "b1",
        creatorUserId: "usr_me",
        name: "Review queue",
        schedule: "every 1 min",
        prompt: "List the pull requests waiting for review.",
        enabled: true,
        nextAt: at(60),
        updatedAt: at(30),
        confirmedAt: null,
        confirmedBy: null,
      },
    ];
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    await expect.element(card.getByText("Waiting for confirmation")).toBeVisible();
    await expect.element(card.getByRole("button", { name: "Delete" })).toBeVisible();
    await expect.element(card.getByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
  });

  it("marks the owner's bound thread as the group's AI, with pause and unbind", async () => {
    seed();
    await page.viewport(900, 400);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <div className="flex justify-end p-4">
          <FwaiChatBotThreadChip
            threadRef={{ environmentId: "env-mbp", threadId: "thread-b1" } as never}
          />
        </div>
      </AppAtomRegistryProvider>,
    );
    const chip = screen.getByRole("button", { name: "AI in Launch review" });
    await expect.element(chip).toBeVisible();
    await userEvent.click(chip);
    await expect.element(page.getByRole("menuitem", { name: "Pause" })).toBeVisible();
    await shot("web-ai-thread-chip");
    await userEvent.click(page.getByRole("menuitem", { name: "Pause" }));
    await expect.poll(() => relay.calls).toContain(`update:b1:${JSON.stringify({ paused: true })}`);
    await userEvent.click(chip);
    await userEvent.click(page.getByRole("menuitem", { name: "Unbind" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Unbind" }));
    await expect.poll(() => relay.calls).toContain("unbind:env-mbp:b1");
  });
});

/** The colour as sRGB through a canvas, whatever space CSS gave it in (oklch for Tailwind). */
function rgbOf(color: string): [number, number, number] {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!];
}

function contrast(foreground: string, background: string) {
  const luminance = ([r, g, b]: [number, number, number]) => {
    const linear = (value: number) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  };
  const [light, dark] = [luminance(rgbOf(foreground)), luminance(rgbOf(background))].sort(
    (a, b) => b - a,
  );
  return (light! + 0.05) / (dark! + 0.05);
}

function alphaOf(color: string): number {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  return context.getImageData(0, 0, 1, 1).data[3]! / 255;
}

/** The first opaque background behind an element, the page's own at the end. */
function backgroundBehind(element: Element): string {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    // Any notation (rgb, oklab, color-mix): a tint under 90% opacity is not what the text sits on.
    if (color !== "transparent" && alphaOf(color) > 0.9) return color;
  }
  return getComputedStyle(document.body).backgroundColor;
}

describe("the External badge", () => {
  it.each(["light", "dark"])("reads clearly in %s mode", async (mode) => {
    seed();
    await page.viewport(1280, 900);
    document.documentElement.classList.toggle("dark", mode === "dark");
    await using screen = await renderGroup();
    const card = screen.getByRole("complementary", { name: "Group info" });
    const badge = card.getByText("External", { exact: true });
    await expect.element(badge).toBeVisible();
    const element = badge.element();
    const ratio = contrast(getComputedStyle(element).color, backgroundBehind(element));
    document.documentElement.classList.remove("dark");
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
});

describe("owner and group actions on AIs", () => {
  it("opens an AI's actions from its name in the timeline, as the caller may use them", async () => {
    seed();
    await page.viewport(1280, 900);
    await using screen = await renderGroup();
    // alice's Builder: usr_me runs the group, so may read its settings and remove it, not pause it.
    await userEvent.click(screen.getByRole("button", { name: "Settings: Builder" }).first());
    await expect.element(page.getByRole("menuitem", { name: "View settings" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Remove from group" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Pause" })).not.toBeInTheDocument();
    await shot("web-ai-name-menu");
    await userEvent.keyboard("{Escape}");
    // usr_me's own Reviewer can be paused, which re-reads its environment's AIs.
    const before = appAtomRegistry.get(chatBotsState.versionAtom("env-mbp" as never));
    await userEvent.click(screen.getByRole("button", { name: "Settings: Reviewer" }).first());
    await userEvent.click(page.getByRole("menuitem", { name: "Pause" }));
    await expect.poll(() => relay.calls).toContain(`update:b1:${JSON.stringify({ paused: true })}`);
    await expect
      .poll(() => appAtomRegistry.get(chatBotsState.versionAtom("env-mbp" as never)))
      .toBe(before + 1);
  });

  it("shows one chip for a thread that is the AI of two groups, acting per group", async () => {
    seed();
    relay.otherGroups = [{ ...relay.group, id: "g2", title: "Ops", members: [] }];
    const inLaunch = relay.bots[0]!;
    const inOps: ChatBot = { ...bot("b4", "Reviewer", "usr_me", "paused"), conversationId: "g2" };
    // The test's state atom is writable; the app's type says only readable.
    const state = chatBotsState.stateAtom("env-mbp" as never) as never;
    const withBots = (bots: Array<ChatBot>) => ({ ...botsState["env-mbp"], bots }) as never;
    // The state atom reads this when it mounts; the steps below change it while mounted.
    botsState["env-mbp"].bots = [inLaunch, { ...inOps, threadId: inLaunch.threadId }];
    try {
      await page.viewport(900, 500);
      await using screen = await render(
        <AppAtomRegistryProvider>
          <div className="flex justify-end gap-4 p-4">
            <FwaiChatBotRowBadge
              threadRef={{ environmentId: "env-mbp", threadId: "thread-b1" } as never}
            />
            <FwaiChatBotThreadChip
              threadRef={{ environmentId: "env-mbp", threadId: "thread-b1" } as never}
            />
          </div>
        </AppAtomRegistryProvider>,
      );
      // Earlier tests left the conversation list read without Ops.
      await relay.changes.publish({ type: "catch-up", reason: "test", socketOpen: true });
      await expect
        .element(screen.getByRole("img", { name: "AI in 2 groups: Launch review, Ops" }))
        .toBeInTheDocument();
      const chip = screen.getByRole("button", { name: "AI in 2 groups" });
      await userEvent.click(chip);
      const launch = page.getByRole("group", { name: "Launch review" });
      const ops = page.getByRole("group", { name: "Ops · Paused" });
      await expect.element(launch.getByRole("menuitem", { name: "Pause" })).toBeVisible();
      await expect.element(ops.getByRole("menuitem", { name: "Resume" })).toBeVisible();
      // Groups are set apart from each other only, not unbind from the rest inside each one.
      expect(document.querySelectorAll('[role="menu"] [role="separator"]')).toHaveLength(1);
      await shot("web-ai-thread-chip-groups");
      await userEvent.click(ops.getByRole("menuitem", { name: "Resume" }));
      await expect
        .poll(() => relay.calls)
        .toEqual([`update:b4:${JSON.stringify({ paused: false })}`]);
      expect(relay.updates).toEqual([{ conversationId: "g2", botId: "b4" }]);
      await userEvent.click(chip);
      await userEvent.click(ops.getByRole("menuitem", { name: "Open group" }));
      await expect.poll(() => screen.router?.state.location.pathname).toBe("/chat/g2");
      await userEvent.click(chip);
      await userEvent.click(launch.getByRole("menuitem", { name: "Unbind" }));
      const dialog = page.getByRole("alertdialog");
      await expect
        .element(dialog.getByText("Remove Reviewer from Launch review?"))
        .toBeInTheDocument();
      await userEvent.click(dialog.getByRole("button", { name: "Unbind" }));
      await expect.poll(() => relay.calls).toContain("unbind:env-mbp:b1");
      expect(relay.calls).not.toContain("unbind:env-mbp:b4");
      // Down to one group, paused: the chip names it and its status again, with a flat menu.
      appAtomRegistry.set(state, withBots([{ ...inOps, threadId: inLaunch.threadId }]));
      const single = screen.getByRole("button", { name: "AI in Ops · Paused" });
      await expect.element(single).toBeVisible();
      await expect.element(single.getByText("· Paused")).toBeVisible();
      await expect.element(screen.getByRole("img", { name: "AI in Ops" })).toBeInTheDocument();
      await userEvent.click(single);
      await expect.element(page.getByRole("menuitem", { name: "Ops" })).toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: "Resume" })).toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: "Unbind" })).toBeVisible();
      expect(document.querySelectorAll('[role="menu"] [role="group"]')).toHaveLength(0);
      await userEvent.keyboard("{Escape}");
      appAtomRegistry.set(state, withBots([]));
      await expect.element(screen.getByRole("button", { name: /^AI in/ })).not.toBeInTheDocument();
      await expect.element(screen.getByRole("img", { name: /^AI in/ })).not.toBeInTheDocument();
    } finally {
      botsState["env-mbp"].bots = [inLaunch];
    }
  });

  it("offers no unbind to a session that may not operate the environment", async () => {
    seed();
    sessionScopes.operate = false;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatBotThreadChip
          threadRef={{ environmentId: "env-mbp", threadId: "thread-b1" } as never}
        />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "AI in Launch review" }));
    await expect.element(page.getByRole("menuitem", { name: "Pause" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Unbind" })).not.toBeInTheDocument();
    sessionScopes.operate = true;
    await userEvent.keyboard("{Escape}");
  });

  it("says to unbind first instead of opening the share dialog for a bound thread", async () => {
    seed();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatBotShareGate
          threadRef={{ environmentId: "env-mbp", threadId: "thread-b1" } as never}
          onClose={() => {}}
        >
          <p>share dialog</p>
        </FwaiChatBotShareGate>
        <FwaiChatBotShareGate
          threadRef={{ environmentId: "env-mbp", threadId: "t1" } as never}
          onClose={() => {}}
        >
          <p>other share dialog</p>
        </FwaiChatBotShareGate>
        <FwaiChatBotShareGate
          threadRef={
            {
              environmentId: "env-mbp",
              threadId: "personal-agent-0b0e7b1c-1111-4222-8333-444455556666",
            } as never
          }
          onClose={() => {}}
        >
          <p>agent share dialog</p>
        </FwaiChatBotShareGate>
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByText("This conversation is only yours")).toBeVisible();
    await expect.element(screen.getByText("agent share dialog")).not.toBeInTheDocument();
    await expect.element(page.getByText("This thread works for a group")).toBeVisible();
    await expect.element(screen.getByText("share dialog", { exact: true })).not.toBeInTheDocument();
    await expect.element(screen.getByText("other share dialog")).toBeInTheDocument();
    await shot("web-ai-share-gate");
  });
  it("shows the AI's owner its permission card and approves what is ticked", async () => {
    seed();
    relay.botCap = ["chat.messages.send"];
    relay.ceiling = { fwai: [], mcpServers: [] };
    const card = (overrides: Partial<ChatBotPermissionRequest>): ChatBotPermissionRequest => ({
      id: "card-1",
      botId: "b1",
      conversationId: "g1" as ChatBotPermissionRequest["conversationId"],
      state: "pending",
      requesters: [
        {
          deliveryId: "delivery-a",
          rootUserId: "usr_bob" as ChatBotPermissionRequest["requesters"][number]["rootUserId"],
          rootUsername: "bob",
          triggerSeq: 4,
          replySeq: 5,
          excerpt: "does #321 risk a regression?",
        },
        {
          deliveryId: "delivery-b",
          rootUserId: "usr_alice" as ChatBotPermissionRequest["requesters"][number]["rootUserId"],
          rootUsername: "alice",
          triggerSeq: 8,
          replySeq: 5,
          excerpt: "run it on main too",
        },
      ],
      items: [
        { permission: "fwai.threads.read", resource: "fwai_code_thread_read", aboveCap: true },
        { permission: "fwai.pulls.merge" },
        { permission: "chat.schedules.create" },
      ],
      reason: "To read the PR thread.",
      createdAt: T0,
      expiresAt: at(3600),
      decidedAt: null,
      ...overrides,
    });
    relay.permissionRequests = [
      card({}),
      // alice's Builder: the relay shows usr_me, an owner of the group, only that it waits.
      card({
        id: "card-2",
        botId: "b2",
        items: undefined,
        reason: undefined,
        requesters: [
          {
            deliveryId: "delivery-c",
            rootUserId: "usr_bob" as ChatBotPermissionRequest["requesters"][number]["rootUserId"],
            triggerSeq: 5,
            replySeq: 6,
          },
        ],
      }),
    ];
    await page.viewport(1280, 900);
    await using screen = await renderGroup();
    await expect
      .element(screen.getByText("Reviewer asks for permissions to carry on for @bob, @alice"))
      .toBeVisible();
    await expect.element(screen.getByText("run it on main too", { exact: false })).toBeVisible();
    await expect.element(screen.getByText("fwai_code_thread_read")).toBeVisible();
    await expect
      .element(screen.getByText(/a group admin must widen the group's AI limit/))
      .toBeVisible();
    // Past the ceiling: approving adds it; "Only this once" leaves the ceiling alone.
    await expect
      .element(screen.getByText(/adds it to Lin's MacBook Pro's ceiling/).first())
      .toBeVisible();
    await expect
      .element(
        screen.getByText(/Changes neither the AI's permissions nor Lin's MacBook Pro's ceiling/),
      )
      .toBeVisible();
    await expect
      .element(screen.getByText("Waiting for the AI's owner to approve a permission."))
      .toBeVisible();
    await shot("web-permission-card");
    // ★ and past-the-cap items start unticked: "Only this once" sends the plain one once.
    await userEvent.click(screen.getByRole("button", { name: "Only this once" }));
    await expect
      .poll(() => relay.calls.at(-1))
      .toBe(
        `decide:card-1:${JSON.stringify({ decision: "approve", once: ["fwai.threads.read"], always: [] })}`,
      );
    // The environment lets it through for this card first; the ceiling stays as it is.
    expect(JSON.parse(relay.calls.at(-2)!.slice("allowOnce:env-mbp:".length))).toEqual({
      botId: "b1",
      requestId: "card-1",
      deliveryIds: ["delivery-a", "delivery-b"],
      fwai: ["fwai.threads.read"],
      expiresAt: at(3600),
      confirmHighRisk: [],
    });
    expect(relay.calls.some((call) => call.startsWith("setCeiling:"))).toBe(false);
  });

  it("approving for the group adds the machine side to the ceiling first", async () => {
    seed();
    await page.viewport(1280, 900);
    relay.ceiling = { fwai: [], mcpServers: [] };
    relay.permissionRequests = [
      {
        id: "card-1",
        botId: "b1",
        conversationId: "g1" as ChatBotPermissionRequest["conversationId"],
        state: "pending",
        requesters: [
          {
            deliveryId: "delivery-a",
            rootUserId: "usr_bob" as ChatBotPermissionRequest["requesters"][number]["rootUserId"],
            rootUsername: "bob",
            triggerSeq: 4,
            replySeq: 5,
          },
        ],
        items: [
          { permission: "fwai.threads.read", aboveCap: true },
          { permission: "chat.schedules.create" },
        ],
        createdAt: T0,
        expiresAt: at(3600),
        decidedAt: null,
      },
    ];
    await using screen = await renderGroup();
    await expect.element(screen.getByText(/adds it to Lin's MacBook Pro's ceiling/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^decide:card-1:/);
    expect(JSON.parse(relay.calls.at(-2)!.slice("setCeiling:env-mbp:".length))).toEqual({
      ceiling: { fwai: ["fwai.threads.read"], mcpServers: [] },
      add: true,
    });
    const decided = JSON.parse(relay.calls.at(-1)!.slice("decide:card-1:".length));
    expect(decided.always).toContain("fwai.threads.read");
  });

  it("decides by the ceiling as it is now, and stops when it cannot allow this once", async () => {
    seed();
    await page.viewport(1280, 900);
    // The card was sent while threads.read was past the ceiling; it is within it now, and
    // attachments.send, within it then, has since been taken out.
    relay.ceiling = {
      fwai: DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai.filter((id) => id !== "fwai.attachments.send"),
      mcpServers: [],
    };
    relay.refuseOnce = true;
    relay.permissionRequests = [
      {
        id: "card-1",
        botId: "b1",
        conversationId: "g1" as ChatBotPermissionRequest["conversationId"],
        state: "pending",
        requesters: [
          {
            deliveryId: "delivery-a",
            rootUserId: "usr_bob" as ChatBotPermissionRequest["requesters"][number]["rootUserId"],
            rootUsername: "bob",
            triggerSeq: 4,
            replySeq: 5,
          },
        ],
        items: [
          { permission: "fwai.threads.read", aboveCap: true },
          { permission: "fwai.attachments.send" },
        ],
        createdAt: T0,
        expiresAt: at(3600),
        decidedAt: null,
      },
    ];
    await using screen = await renderGroup();
    await expect.element(screen.getByText(/adds it to Lin's MacBook Pro's ceiling/)).toBeVisible();
    const notes = [...document.querySelectorAll("[data-fwai-permission-above-ceiling]")];
    expect(notes).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Only this once" }));
    await expect
      .element(screen.getByText(/Could not allow it on Lin's MacBook Pro for this request/))
      .toBeVisible();
    expect(relay.calls.some((call) => call.startsWith("decide:"))).toBe(false);
    const asked = JSON.parse(
      relay.calls.find((call) => call.startsWith("allowOnce:"))!.slice("allowOnce:env-mbp:".length),
    );
    expect(asked.fwai).toEqual(["fwai.attachments.send"]);
    // For the group, only what the ceiling lacks now is added to it.
    relay.refuseOnce = false;
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^decide:card-1:/);
    expect(JSON.parse(relay.calls.at(-2)!.slice("setCeiling:env-mbp:".length))).toEqual({
      ceiling: { fwai: ["fwai.attachments.send"], mcpServers: [] },
      add: true,
    });
  });

  it("declines, declines for 30 days and ignores from ⋯, each sent as before", async () => {
    seed();
    await page.viewport(1280, 900);
    relay.permissionRequests = [
      {
        id: "card-1",
        botId: "b1",
        conversationId: "g1" as ChatBotPermissionRequest["conversationId"],
        conversationTitle: "Release crew",
        state: "pending",
        requesters: [
          {
            deliveryId: "delivery-a",
            rootUserId: "usr_bob" as ChatBotPermissionRequest["requesters"][number]["rootUserId"],
            rootUsername: "bob",
            triggerSeq: 4,
            replySeq: 5,
            excerpt: "does #321 risk a regression?",
          },
        ],
        items: [{ permission: "fwai.threads.read" }],
        createdAt: T0,
        expiresAt: at(3600),
        decidedAt: null,
      },
    ];
    await using screen = await renderGroup();
    const card = screen.getByRole("group", { name: "Permission request" });
    // The group's name sits by the title; each permission says what it does and its id.
    await expect.element(card.getByText("Release crew")).toBeVisible();
    await expect.element(card.getByText("does #321 risk a regression?")).toBeVisible();
    await expect.element(card.getByText("fwai.threads.read", { exact: true })).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Decline", exact: true }));
    await expect.poll(() => relay.calls.at(-1)).toBe(`decide:card-1:{"decision":"deny"}`);
    await userEvent.click(card.getByRole("button", { name: "More approval options" }));
    await userEvent.click(
      page.getByRole("menuitem", { name: "Decline, don't ask again for 30 days" }),
    );
    await expect.poll(() => relay.calls.at(-1)).toBe(`decide:card-1:{"decision":"deny_snooze"}`);
    await userEvent.click(card.getByRole("button", { name: "More approval options" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Ignore" }));
    await expect.poll(() => relay.calls.at(-1)).toBe(`decide:card-1:{"decision":"ignore"}`);
  });
});

describe("the ceiling of each environment in settings", () => {
  it("lists every environment of the owner's, edits a reachable one, and says when one is offline", async () => {
    seed();
    relay.ceiling = { fwai: ["fwai.threads.read"], mcpServers: [] };
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatBotCeilingSettings />
      </AppAtomRegistryProvider>,
    );
    // The old Mac mini is not reachable: its ceiling lives there, so it cannot change now.
    const offline = screen.getByRole("button", { name: /Old Mac mini/ });
    await expect.element(offline).toBeVisible();
    expect(offline.element().textContent).toContain("Offline, cannot change");
    await expect.element(offline).toBeDisabled();
    const online = screen.getByRole("button", { name: /Lin's MacBook Pro/ });
    expect(online.element().textContent).toContain("1 group AI");
    expect(online.element().textContent).not.toContain("Offline");
    await userEvent.click(online);
    await shot("web-ceiling");
    await addPermission(screen, "task_cancel", /Cancel delegated tasks/);
    await userEvent.click(screen.getByRole("button", { name: "Save ceiling" }));
    await expect.poll(() => relay.calls.at(-1)).toMatch(/^setCeiling:env-mbp:/);
    const saved = JSON.parse(relay.calls.at(-1)!.slice("setCeiling:env-mbp:".length));
    expect(saved.ceiling.fwai).toEqual(["fwai.tasks.cancel", "fwai.threads.read"]);
    expect(saved.add).toBeUndefined();
  });
});
