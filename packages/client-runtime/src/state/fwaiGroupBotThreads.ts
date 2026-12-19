// fwai: where a group AI's thread lists, by its shell's `fwaiGroupBot` (`chatBots.state` only for
// shells without it). A live bot's thread is in Working while it works, else the "Group bot" folder
// below Settled; a retired one (its bots removed or invalid) is in Working or Settled. Display only:
// the thread's own pin, snooze and settle state is never changed.
import {
  type ChatBot,
  type EnvironmentId,
  type FwaiChatBotsState,
  isFwaiChatBotTopicThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { parseScopedThreadKey, scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { ThreadListSection } from "./threadList.ts";
import { resolveThreadActivityTimestamp, toSortableTimestamp } from "./threadSort.ts";

/** The folder's name, the same in every locale. */
export const GROUP_BOT_FOLDER_LABEL = "Group bot";

/** A bot whose thread belongs in the folder. Switch to `=== "active"` here to narrow it. */
function isLiveGroupBot(bot: Pick<ChatBot, "status">): boolean {
  return bot.status !== "removed" && bot.status !== "invalid";
}

export interface GroupBotThreadKeys {
  /** Scoped thread keys of threads a live bot is bound to. */
  readonly live: ReadonlySet<string>;
  /** Scoped thread keys of threads that were a group AI's and no live bot holds now. */
  readonly retired: ReadonlySet<string>;
  /** Changes whenever either set does. */
  readonly signature: string;
}

export const EMPTY_GROUP_BOT_THREAD_KEYS: GroupBotThreadKeys = {
  live: new Set(),
  retired: new Set(),
  signature: "",
};

/** Live and retired group AI threads across the given environments' states. */
export function groupBotThreadKeys(
  states: Iterable<readonly [EnvironmentId, FwaiChatBotsState | null]>,
): GroupBotThreadKeys {
  const live = new Set<string>();
  const retired = new Set<string>();
  for (const [environmentId, state] of states) {
    if (state === null) continue;
    const key = (threadId: string) =>
      scopedThreadKey(scopeThreadRef(environmentId, threadId as EnvironmentThreadShell["id"]));
    for (const bot of state.bots) if (isLiveGroupBot(bot)) live.add(key(bot.threadId));
    // An older server lists no retired threads; its invalid bots still say which ones are.
    for (const bot of state.bots) if (!isLiveGroupBot(bot)) retired.add(key(bot.threadId));
    for (const threadId of state.retiredThreadIds ?? []) retired.add(key(threadId));
  }
  for (const key of live) retired.delete(key);
  if (live.size === 0 && retired.size === 0) return EMPTY_GROUP_BOT_THREAD_KEYS;
  return {
    live,
    retired,
    signature: `${[...live].sort().join(",")}|${[...retired].sort().join(",")}`,
  };
}

export function isGroupBotThreadKey(keys: GroupBotThreadKeys, threadKey: string): boolean {
  return keys.live.has(threadKey) || keys.retired.has(threadKey);
}

type GroupBotShell = Pick<EnvironmentThreadShell, "environmentId" | "id" | "fwaiGroupBot">;

/**
 * Live and retired group AI threads among `threads`, by each shell's `fwaiGroupBot`. A thread
 * whose shell has none (an older server) keeps what `fallback` (`chatBots.state`) says.
 */
export function groupBotShellKeys(
  threads: ReadonlyArray<GroupBotShell>,
  fallback: GroupBotThreadKeys = EMPTY_GROUP_BOT_THREAD_KEYS,
): GroupBotThreadKeys {
  let live: Set<string> | null = null;
  let retired: Set<string> | null = null;
  for (const thread of threads) {
    if (thread.fwaiGroupBot === undefined) continue;
    live ??= new Set(fallback.live);
    retired ??= new Set(fallback.retired);
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    (thread.fwaiGroupBot === "live" ? retired : live).delete(key);
    (thread.fwaiGroupBot === "live" ? live : retired).add(key);
  }
  if (live === null || retired === null) return fallback;
  if (live.size === 0 && retired.size === 0) return EMPTY_GROUP_BOT_THREAD_KEYS;
  return {
    live,
    retired,
    signature: `${[...live].sort().join(",")}|${[...retired].sort().join(",")}`,
  };
}

/** Whether a thread is a group AI's (live or retired): its shell says so, else `fallback`. */
export function isGroupBotShell(
  thread: Pick<EnvironmentThreadShell, "fwaiGroupBot"> | null,
  threadKey: string,
  fallback: GroupBotThreadKeys,
): boolean {
  return thread?.fwaiGroupBot !== undefined || isGroupBotThreadKey(fallback, threadKey);
}

/**
 * Returns the last keys while their signature holds, so lists that compare them by identity are
 * not rebuilt when a shell changes something else.
 */
export function createStableGroupBotKeys(): (next: GroupBotThreadKeys) => GroupBotThreadKeys {
  let last = EMPTY_GROUP_BOT_THREAD_KEYS;
  return (next) => {
    if (next.signature !== last.signature) last = next;
    return last;
  };
}

type ThreadOverride<T> = (
  thread: T,
  threadKey: string,
) => { readonly section: ThreadListSection | null; readonly thread: T } | null;

/**
 * `partitionThreadList`'s override for group AI threads: Working while working (Working shelf
 * on), else the folder (`null`) for a live bot and Settled for a retired one. Other threads go
 * to `fallback`. Undefined when there is nothing to override.
 */
export function groupBotThreadOverride<T>(
  keys: GroupBotThreadKeys,
  options: {
    readonly workingShelfEnabled: boolean;
    readonly isWorking: (thread: T) => boolean;
  },
  fallback?: ThreadOverride<T> | undefined,
): ThreadOverride<T> | undefined {
  if (keys === EMPTY_GROUP_BOT_THREAD_KEYS) return fallback;
  return (thread, threadKey) => {
    const binding = (thread as Partial<Pick<EnvironmentThreadShell, "fwaiGroupBot">>).fwaiGroupBot;
    const live = binding === undefined ? keys.live.has(threadKey) : binding === "live";
    if (!live && binding === undefined && !keys.retired.has(threadKey)) {
      return fallback?.(thread, threadKey) ?? null;
    }
    if (options.workingShelfEnabled && options.isWorking(thread)) {
      return { section: "working", thread };
    }
    return { section: live ? null : "settled", thread };
  };
}

/** The folder's order: the latest activity first, so an AI that just replied is on top. */
export function sortGroupBotThreads<
  T extends Pick<EnvironmentThreadShell, "id" | "latestUserMessageAt" | "latestRun" | "updatedAt">,
>(threads: readonly T[]): readonly T[] {
  if (threads.length < 2) return threads;
  const at = (thread: T) =>
    toSortableTimestamp(resolveThreadActivityTimestamp(thread) ?? undefined) ?? 0;
  // Hermes lacks Array.prototype.toSorted.
  return [...threads].sort(
    (left, right) => at(right) - at(left) || left.id.localeCompare(right.id),
  );
}

/**
 * A group AI thread's topics, listed under it in the folder: its side chats that are a topic's
 * and not archived, the latest active first.
 */
export function groupBotTopicThreads<
  T extends Pick<
    EnvironmentThreadShell,
    "id" | "archivedAt" | "latestUserMessageAt" | "latestRun" | "updatedAt"
  >,
>(sideChats: readonly T[]): readonly T[] {
  return sortGroupBotThreads(
    sideChats.filter(
      (thread) => isFwaiChatBotTopicThreadId(thread.id) && thread.archivedAt == null,
    ),
  );
}

/**
 * Each group AI thread's topics (`groupBotTopicThreads`), keyed by its scoped thread key and
 * ordered by their quiet shells' activity. The same array while the order and titles hold, so a
 * streaming turn does not rebuild the folder; each row follows its own live shell.
 */
export function createGroupBotTopicsAtom(threads: {
  readonly sideChatsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly quietThreadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
}) {
  const none: ReadonlyArray<EnvironmentThreadShell> = [];
  return Atom.family((threadKey: string) => {
    const ref = parseScopedThreadKey(threadKey);
    let previous = none;
    return Atom.make((get) => {
      if (ref === null) return none;
      const topics = groupBotTopicThreads(
        get(threads.sideChatsAtom(ref))
          .filter((thread) => isFwaiChatBotTopicThreadId(thread.id))
          .map(
            (thread) =>
              get(threads.quietThreadShellAtom(scopeThreadRef(thread.environmentId, thread.id))) ??
              thread,
          ),
      );
      if (
        previous.length === topics.length &&
        previous.every(
          (thread, index) =>
            thread.id === topics[index]?.id && thread.title === topics[index]?.title,
        )
      ) {
        return previous;
      }
      previous = topics.length === 0 ? none : topics;
      return previous;
    }).pipe(Atom.withLabel(`fwai-group-bot-topics:${threadKey}`));
  });
}

/** The atom family's key: the environments the list holds threads from. */
export function groupBotEnvironmentsKey(
  threads: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): string {
  const ids = new Set<string>();
  for (const thread of threads) ids.add(thread.environmentId);
  return [...ids].sort().join("\n");
}

/**
 * `chatBots.state`'s group AI thread keys for the environments in `groupBotEnvironmentsKey`, while
 * messages are on: the fallback for shells without `fwaiGroupBot`. Someone else's (shared)
 * environment never contributes, and its state is never read.
 */
export function createFwaiGroupBotKeysAtom(options: {
  readonly enabledAtom: Atom.Atom<boolean>;
  readonly isSharedEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly stateAtom: (environmentId: EnvironmentId) => Atom.Atom<FwaiChatBotsState | null>;
}) {
  return Atom.family((environmentsKey: string) => {
    let last = EMPTY_GROUP_BOT_THREAD_KEYS;
    return Atom.make((get) => {
      if (environmentsKey === "" || !get(options.enabledAtom)) return EMPTY_GROUP_BOT_THREAD_KEYS;
      const states: Array<readonly [EnvironmentId, FwaiChatBotsState | null]> = [];
      for (const id of environmentsKey.split("\n") as EnvironmentId[]) {
        if (get(options.isSharedEnvironmentAtom(id))) continue;
        states.push([id, get(options.stateAtom(id))]);
      }
      const next = groupBotThreadKeys(states);
      // The same sets keep their identity, so lists that read them are not rebuilt.
      if (next.signature !== last.signature) last = next;
      return last;
    }).pipe(Atom.withLabel(`fwai-group-bot-keys:${environmentsKey}`));
  });
}
