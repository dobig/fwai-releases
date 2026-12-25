// fwai: the thread list's override for group AI threads, then for automation threads, kept
// stable across renders so the list's memos hold. No chat state: the screen passes the keys in.
import {
  EMPTY_GROUP_BOT_THREAD_KEYS,
  groupBotThreadOverride,
  type GroupBotThreadKeys,
} from "@t3tools/client-runtime/state/chat";
import { automationThreadOverride } from "@t3tools/client-runtime/state/fwai-automation-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useMemo } from "react";

export function useOverride(
  keys: GroupBotThreadKeys | undefined,
  inbox: { readonly isWorking: (thread: EnvironmentThreadShell) => boolean },
  workingShelfEnabled: boolean,
) {
  const groupBotKeys = keys ?? EMPTY_GROUP_BOT_THREAD_KEYS;
  const { isWorking } = inbox;
  return useMemo(
    () =>
      groupBotThreadOverride(
        groupBotKeys,
        { workingShelfEnabled, isWorking },
        automationThreadOverride({ now: () => new Date().toISOString() }),
      ),
    [groupBotKeys, workingShelfEnabled, isWorking],
  );
}
