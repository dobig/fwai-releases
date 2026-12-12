// fwai: where a group AI's thread lists. A live bot's thread is in Working while it works and in
// the "Group bot" folder below Settled otherwise; a retired one (its bots removed or invalid) is in
// Working or Settled. Display only: the thread's own pin, snooze and settle state is never changed.
import type { ChatBot, EnvironmentId, FwaiChatBotsState } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { GroupBotThreadIds } from "./fwaiGroupBotMemory.ts";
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

/** A state's live and retired thread ids, as `groupBotThreadKeys` files them. */
export function groupBotThreadIds(state: FwaiChatBotsState): GroupBotThreadIds {
  const live = new Set<string>();
  const retired = new Set<string>();
  for (const bot of state.bots) (isLiveGroupBot(bot) ? live : retired).add(bot.threadId);
  // An older server lists no retired threads; its invalid bots still say which ones are.
  for (const threadId of state.retiredThreadIds ?? []) retired.add(threadId);
  for (const threadId of live) retired.delete(threadId);
  return { live: [...live].sort(), retired: [...retired].sort() };
}

/** Live and retired group AI threads across the given environments' states. */
export function groupBotThreadKeys(
  states: Iterable<readonly [EnvironmentId, FwaiChatBotsState | null]>,
): GroupBotThreadKeys {
  const ids: Array<readonly [EnvironmentId, GroupBotThreadIds | null]> = [];
  for (const [environmentId, state] of states) {
    ids.push([environmentId, state === null ? null : groupBotThreadIds(state)]);
  }
  return groupBotThreadKeysFromIds(ids);
}

function groupBotThreadKeysFromIds(
  environments: Iterable<readonly [EnvironmentId, GroupBotThreadIds | null]>,
): GroupBotThreadKeys {
  const live = new Set<string>();
  const retired = new Set<string>();
  for (const [environmentId, ids] of environments) {
    if (ids === null) continue;
    const key = (threadId: string) =>
      scopedThreadKey(scopeThreadRef(environmentId, threadId as EnvironmentThreadShell["id"]));
    for (const threadId of ids.live) live.add(key(threadId));
    for (const threadId of ids.retired) retired.add(key(threadId));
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
    const live = keys.live.has(threadKey);
    if (!live && !keys.retired.has(threadKey)) return fallback?.(thread, threadKey) ?? null;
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

/** The atom family's key: the environments the list holds threads from. */
export function groupBotEnvironmentsKey(
  threads: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): string {
  const ids = new Set<string>();
  for (const thread of threads) ids.add(thread.environmentId);
  return [...ids].sort().join("\n");
}

/**
 * Group AI thread keys for the environments in `groupBotEnvironmentsKey`, while messages are on.
 * An environment that has not answered yet is filed by `rememberedAtom` (the last answer's ids).
 * Someone else's (shared) environment never contributes, and its state is never read.
 */
export function createFwaiGroupBotKeysAtom(options: {
  readonly enabledAtom: Atom.Atom<boolean>;
  readonly isSharedEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly stateAtom: (environmentId: EnvironmentId) => Atom.Atom<FwaiChatBotsState | null>;
  readonly rememberedAtom?: (environmentId: EnvironmentId) => Atom.Atom<GroupBotThreadIds | null>;
}) {
  return Atom.family((environmentsKey: string) => {
    let last = EMPTY_GROUP_BOT_THREAD_KEYS;
    return Atom.make((get) => {
      if (environmentsKey === "" || !get(options.enabledAtom)) return EMPTY_GROUP_BOT_THREAD_KEYS;
      const environments: Array<readonly [EnvironmentId, GroupBotThreadIds | null]> = [];
      for (const id of environmentsKey.split("\n") as EnvironmentId[]) {
        if (get(options.isSharedEnvironmentAtom(id))) continue;
        const state = get(options.stateAtom(id));
        environments.push([
          id,
          state !== null
            ? groupBotThreadIds(state)
            : options.rememberedAtom === undefined
              ? null
              : get(options.rememberedAtom(id)),
        ]);
      }
      const next = groupBotThreadKeysFromIds(environments);
      // The same sets keep their identity, so lists that read them are not rebuilt.
      if (next.signature !== last.signature) last = next;
      return last;
    }).pipe(Atom.withLabel(`fwai-group-bot-keys:${environmentsKey}`));
  });
}
