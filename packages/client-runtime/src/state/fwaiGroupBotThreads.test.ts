import {
  type ChatBot,
  EnvironmentId,
  type FwaiChatBotsState,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import {
  createFwaiGroupBotKeysAtom,
  createGroupBotTopicsAtom,
  createStableGroupBotKeys,
  EMPTY_GROUP_BOT_THREAD_KEYS,
  groupBotEnvironmentsKey,
  groupBotShellKeys,
  groupBotThreadKeys,
  groupBotThreadOverride,
  groupBotTopicThreads,
  isGroupBotShell,
  sortGroupBotThreads,
} from "./fwaiGroupBotThreads.ts";
import { partitionThreadList } from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const env = EnvironmentId.make("environment-1");
const otherEnv = EnvironmentId.make("environment-2");
const [botThread, plain, retiredThread, workingBot] = previewThreads({
  environmentId: env,
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

const key = (thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId }) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const bot = (threadId: string, status: ChatBot["status"] = "active"): ChatBot => ({
  id: `bot-${threadId}-${status}`,
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: env,
  threadId: ThreadId.make(threadId),
  status,
  pausedReason: null,
  policy: {
    mentionPolicy: "all_members",
    selectedUserIds: [],
    runtimeModeCeiling: null,
    allowSchedules: true,
  },
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: NOW,
});

const state = (
  bots: ReadonlyArray<ChatBot>,
  retiredThreadIds?: ReadonlyArray<string>,
): FwaiChatBotsState => ({
  relayLinked: true,
  tunnel: true,
  bots,
  ...(retiredThreadIds === undefined
    ? {}
    : { retiredThreadIds: retiredThreadIds.map((id) => ThreadId.make(id)) }),
});

describe("groupBotThreadKeys", () => {
  it("keeps paused bots live and counts removed and invalid ones as retired", () => {
    const keys = groupBotThreadKeys([
      [
        env,
        state(
          [bot("t-live"), bot("t-paused", "paused"), bot("t-invalid", "invalid")],
          ["t-gone", "t-live"],
        ),
      ],
      [otherEnv, null],
    ]);
    expect([...keys.live].toSorted()).toEqual([`${env}:t-live`, `${env}:t-paused`]);
    expect([...keys.retired].toSorted()).toEqual([`${env}:t-gone`, `${env}:t-invalid`]);
  });

  it("is the shared empty value when nothing is a group AI's", () => {
    expect(
      groupBotThreadKeys([
        [env, state([])],
        [otherEnv, null],
      ]),
    ).toBe(EMPTY_GROUP_BOT_THREAD_KEYS);
  });
});

describe("partitionThreadList with the group bot override", () => {
  const partition = (workingShelfEnabled: boolean) => {
    const keys = groupBotThreadKeys([
      [env, state([bot(botThread!.id), bot(workingBot!.id)], [retiredThread!.id])],
    ]);
    const isWorking = (thread: { readonly id: ThreadId }) => thread.id === workingBot!.id;
    const threads = [
      { ...botThread!, pinnedAt: "2026-06-01T00:00:00.000Z" },
      plain!,
      { ...retiredThread!, snoozedAt: NOW, snoozedUntil: "2099-01-01T00:00:00.000Z" },
      workingBot!,
    ];
    return partitionThreadList({
      threads,
      now: NOW,
      workingShelfEnabled,
      isWorking,
      fwaiOverrideThread: groupBotThreadOverride<(typeof threads)[number]>(keys, {
        workingShelfEnabled,
        isWorking,
      }),
    });
  };

  it("puts a live bot's thread in the folder whatever its pin, and a retired one in Settled", () => {
    const result = partition(true);
    expect(result.pinnedThreads).toEqual([]);
    expect(result.snoozedThreads).toEqual([]);
    expect(result.activeThreads.map((thread) => thread.id)).toEqual([plain!.id]);
    expect(result.workingThreads.map((thread) => thread.id)).toEqual([workingBot!.id]);
    expect(result.settledThreads.map((thread) => thread.id)).toEqual([retiredThread!.id]);
    expect(result.omittedThreads.map((thread) => thread.id)).toEqual([botThread!.id]);
    expect(result.searchableThreads.map((thread) => thread.id)).toContain(botThread!.id);
    // Display only: the pin stays on the thread.
    expect(result.omittedThreads[0]!.pinnedAt).not.toBeNull();
  });

  it("keeps a working bot in the folder when the Working shelf is off", () => {
    const result = partition(false);
    expect(result.workingThreads).toEqual([]);
    expect(result.omittedThreads.map((thread) => thread.id).toSorted()).toEqual(
      [botThread!.id, workingBot!.id].toSorted(),
    );
  });

  it("hands other threads to the fallback override", () => {
    const keys = groupBotThreadKeys([[env, state([bot(botThread!.id)])]]);
    const override = groupBotThreadOverride(
      keys,
      { workingShelfEnabled: false, isWorking: () => false },
      (thread, threadKey) => (threadKey === key(plain!) ? { section: "pinned", thread } : null),
    )!;
    expect(override(plain!, key(plain!))?.section).toBe("pinned");
    expect(override(botThread!, key(botThread!))?.section).toBeNull();
    expect(override(retiredThread!, key(retiredThread!))).toBeNull();
  });

  it("adds no override without group AIs", () => {
    expect(
      groupBotThreadOverride(EMPTY_GROUP_BOT_THREAD_KEYS, {
        workingShelfEnabled: true,
        isWorking: () => false,
      }),
    ).toBeUndefined();
  });
});

describe("groupBotShellKeys", () => {
  const live = { ...botThread!, fwaiGroupBot: "live" as const };
  const retired = { ...retiredThread!, fwaiGroupBot: "retired" as const };

  it("files threads from their shells alone, before any chatBots.state answer", () => {
    const threads = [live, plain!, retired];
    const keys = groupBotShellKeys(threads);
    expect([...keys.live]).toEqual([key(live)]);
    expect([...keys.retired]).toEqual([key(retired)]);
    const result = partitionThreadList({
      threads,
      now: NOW,
      workingShelfEnabled: true,
      isWorking: () => false,
      fwaiOverrideThread: groupBotThreadOverride<(typeof threads)[number]>(keys, {
        workingShelfEnabled: true,
        isWorking: () => false,
      }),
    });
    expect(result.omittedThreads.map((thread) => thread.id)).toEqual([live.id]);
    expect(result.settledThreads.map((thread) => thread.id)).toEqual([retired.id]);
    expect(result.activeThreads.map((thread) => thread.id)).toEqual([plain!.id]);
  });

  it("follows the shell over chatBots.state, which files only shells without the field", () => {
    // chatBots.state already says retired while the shell still says live, and an older
    // server's thread (no field) is filed by chatBots.state as before.
    const fallback = groupBotThreadKeys([
      [env, state([bot(botThread!.id, "removed"), bot(workingBot!.id)])],
    ]);
    const keys = groupBotShellKeys([live, workingBot!], fallback);
    expect([...keys.live].toSorted()).toEqual([key(live), key(workingBot!)].toSorted());
    expect([...keys.retired]).toEqual([]);
    expect(groupBotShellKeys([plain!], fallback)).toBe(fallback);
    expect(isGroupBotShell(retired, key(retired), EMPTY_GROUP_BOT_THREAD_KEYS)).toBe(true);
    expect(isGroupBotShell(plain!, key(plain!), EMPTY_GROUP_BOT_THREAD_KEYS)).toBe(false);
    expect(isGroupBotShell(null, key(workingBot!), fallback)).toBe(true);
  });

  it("files a shell by its field even when the keys were read from other threads", () => {
    const override = groupBotThreadOverride(groupBotShellKeys([live]), {
      workingShelfEnabled: false,
      isWorking: () => false,
    })!;
    expect(override(retired, key(retired))?.section).toBe("settled");
    expect(override(plain!, key(plain!))).toBeNull();
  });

  it("keeps the same keys while the same threads are group AIs'", () => {
    const stable = createStableGroupBotKeys();
    const first = stable(groupBotShellKeys([live, retired]));
    const renamed = { ...live, title: "Renamed" };
    expect(stable(groupBotShellKeys([renamed, retired]))).toBe(first);
    expect(stable(groupBotShellKeys([{ ...live, fwaiGroupBot: "retired" }, retired]))).not.toBe(
      first,
    );
  });
});

describe("sortGroupBotThreads", () => {
  it("lists the latest activity first", () => {
    const older = { ...plain!, latestUserMessageAt: "2026-06-01T00:00:00.000Z", latestRun: null };
    const newer = {
      ...botThread!,
      latestUserMessageAt: "2026-06-01T05:00:00.000Z",
      latestRun: null,
    };
    expect(sortGroupBotThreads([older, newer]).map((thread) => thread.id)).toEqual([
      newer.id,
      older.id,
    ]);
  });
});

describe("createFwaiGroupBotKeysAtom", () => {
  const setup = () => {
    const enabled = Atom.make(true);
    const shared = Atom.make(false);
    const reads: string[] = [];
    const states = Atom.family((environmentId: EnvironmentId) =>
      Atom.make(() => {
        reads.push(environmentId);
        return state([bot("t1")], ["t2"]);
      }),
    );
    const family = createFwaiGroupBotKeysAtom({
      enabledAtom: enabled,
      isSharedEnvironmentAtom: (environmentId) =>
        environmentId === otherEnv ? shared : Atom.make(false),
      stateAtom: states,
    });
    return { enabled, shared, reads, family, registry: AtomRegistry.make() };
  };

  it("reads nothing while messages are off", () => {
    const { enabled, reads, family, registry } = setup();
    registry.set(enabled, false);
    const environmentsKey = groupBotEnvironmentsKey([{ environmentId: env }]);
    expect(registry.get(family(environmentsKey))).toBe(EMPTY_GROUP_BOT_THREAD_KEYS);
    expect(reads).toEqual([]);
  });

  it("never folders someone else's environment", () => {
    const { shared, reads, family, registry } = setup();
    registry.set(shared, true);
    const environmentsKey = groupBotEnvironmentsKey([{ environmentId: otherEnv }]);
    expect(registry.get(family(environmentsKey))).toBe(EMPTY_GROUP_BOT_THREAD_KEYS);
    expect(reads).toEqual([]);
  });

  it("lists an own environment's live and retired threads", () => {
    const { family, registry } = setup();
    const keys = registry.get(family(groupBotEnvironmentsKey([{ environmentId: env }])));
    expect([...keys.live]).toEqual([`${env}:t1`]);
    expect([...keys.retired]).toEqual([`${env}:t2`]);
  });
});

describe("a group AI's topics", () => {
  const sideChat = (id: string, at: string, extra: Partial<typeof plain> = {}) => ({
    ...plain!,
    id: ThreadId.make(id),
    title: id,
    latestUserMessageAt: at,
    latestRun: null,
    archivedAt: null,
    ...extra,
  });
  const older = sideChat("chat-bot-topic-old", "2026-06-01T00:00:00.000Z");
  const newer = sideChat("chat-bot-topic-new", "2026-06-01T05:00:00.000Z");
  const archived = sideChat("chat-bot-topic-archived", "2026-06-01T09:00:00.000Z", {
    archivedAt: NOW,
  });
  const ownSideChat = sideChat("side-chat-of-owner", "2026-06-01T10:00:00.000Z");

  it("lists its open topics' side chats, the latest active first, and no other side chat", () => {
    expect(
      groupBotTopicThreads([older, ownSideChat, archived, newer]).map((thread) => thread.id),
    ).toEqual([newer.id, older.id]);
  });

  it("keeps the same array while only a turn streams, and reorders on new activity", () => {
    const sideChats = Atom.make<ReadonlyArray<typeof plain>>([older, newer] as never);
    const shells = new Map([older, newer].map((thread) => [thread.id, Atom.make(thread)]));
    const family = createGroupBotTopicsAtom({
      sideChatsAtom: () => sideChats as never,
      quietThreadShellAtom: (ref) => (shells.get(ref.threadId) ?? Atom.make(null)) as never,
    });
    const registry = AtomRegistry.make();
    const topics = family(key(botThread!));
    const first = registry.get(topics);
    expect(first.map((thread) => thread.id)).toEqual([newer.id, older.id]);
    registry.set(shells.get(newer.id)!, { ...newer, updatedAt: "2026-06-01T06:00:00.000Z" });
    expect(registry.get(topics)).toBe(first);
    registry.set(shells.get(older.id)!, { ...older, latestUserMessageAt: NOW });
    expect(registry.get(topics).map((thread) => thread.id)).toEqual([older.id, newer.id]);
  });
});
