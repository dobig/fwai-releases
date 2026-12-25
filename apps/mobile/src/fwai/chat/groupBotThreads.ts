// fwai: group AI threads outside the list itself: thread order and moves never order them, nor
// threads that list in the Automations folder. Each shell's `fwaiGroupBot` says which threads are
// group AIs'; `state/chat` provides the fallback keys for shells without it when it loads, so
// ordering code stays free of chat state.
import {
  createStableGroupBotKeys,
  EMPTY_GROUP_BOT_THREAD_KEYS,
  type GroupBotThreadKeys,
  groupBotEnvironmentsKey,
  groupBotShellKeys,
  isGroupBotShell,
  isGroupBotThreadKey,
} from "@t3tools/client-runtime/state/chat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells, steadyNavigationThreadShellsAtom } from "../../state/threads";
import { inAutomationFolder, withoutAutomationFolder } from "./automationOrder";

type ThreadRef = Pick<EnvironmentThreadShell, "environmentId" | "id">;
type KeysFamily = (environmentsKey: string) => Atom.Atom<GroupBotThreadKeys>;

const keyOf = (thread: ThreadRef) => `${thread.environmentId}:${thread.id}`;

const keysSourceAtom = Atom.make<{ readonly family: KeysFamily | null }>({ family: null }).pipe(
  Atom.keepAlive,
  Atom.withLabel("fwai-group-bot-keys-source"),
);

/** Called by `state/chat` with `chatBotsState.groupBotKeysAtom`, the fallback keys. */
export function provideGroupBotKeys(family: KeysFamily): void {
  appAtomRegistry.set(keysSourceAtom, { family });
}

const keysAtom = Atom.family((environmentsKey: string) =>
  Atom.make((get): GroupBotThreadKeys => {
    const { family } = get(keysSourceAtom);
    return family === null ? EMPTY_GROUP_BOT_THREAD_KEYS : get(family(environmentsKey));
  }),
);

const stableShellKeys = createStableGroupBotKeys();
const shellGroupBotKeysAtom = Atom.make((get) => {
  const shells = get(steadyNavigationThreadShellsAtom);
  return stableShellKeys(groupBotShellKeys(shells, get(keysAtom(groupBotEnvironmentsKey(shells)))));
}).pipe(Atom.withLabel("fwai-group-bot-shell-keys"));

/**
 * The steady shells without group AI threads, which list by their binding, and without threads in
 * the Automations folder, which lists by activity; neither is ever ordered.
 */
export const orderableThreadShellsAtom = Atom.make((get) => {
  const shells = get(steadyNavigationThreadShellsAtom);
  const keys = get(shellGroupBotKeysAtom);
  const orderable = withoutAutomationFolder(shells);
  if (keys === EMPTY_GROUP_BOT_THREAD_KEYS) return orderable;
  return orderable.filter((thread) => !isGroupBotThreadKey(keys, keyOf(thread)));
}).pipe(Atom.withLabel("fwai-orderable-thread-shells"));

/** Whether a thread is a group AI's (live or retired), read outside render. */
export function readIsGroupBotThread(thread: ThreadRef): boolean {
  return isGroupBotShell(
    appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({
        environmentId: thread.environmentId,
        threadId: thread.id,
      }),
    ),
    keyOf(thread),
    appAtomRegistry.get(keysAtom(thread.environmentId)),
  );
}

/** `shells` without group AI threads or threads in the Automations folder, for planning a move. */
export function withoutGroupBotThreads<T extends EnvironmentThreadShell>(
  shells: ReadonlyArray<T>,
): T[] {
  return shells.filter((thread) => !readIsGroupBotThread(thread) && !inAutomationFolder(thread));
}
