// fwai: the rows of fwai Bot's window in the mobile app, from what the thread holds now.
import { useAtomValue } from "@effect/atom-react";
import {
  type BotDisclosures,
  foldedMessages,
} from "@t3tools/client-runtime/fwai/bot-jobs/botTurns";
import { botWindowRows } from "@t3tools/client-runtime/fwai/bot-jobs/botWindow";
import type { BotWindowTurns } from "@t3tools/client-runtime/state/fwai-bot-window";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { RunId, type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useLocale, useMessages } from "gt-react-native";

import { useIsBotJobsWindow } from "./botJobsState";
import { botTurnRows } from "./botTurnRows";
import { botWindow } from "./botWindowState";

const NONE = Atom.make<BotWindowTurns | null>(null);

const disclosuresOf = (
  expandedWorkGroups: Readonly<Record<string, boolean>>,
  runs: ReadonlySet<string>,
): BotDisclosures => ({
  workGroups: new Set(Object.keys(expandedWorkGroups).filter((id) => expandedWorkGroups[id])),
  runs,
});

/** The fold a jump opens to show a message in the window; null when none hides it. */
export function useBotFoldRunId(
  ref: ScopedThreadRef | null,
  messageId: string | null,
  expandedWorkGroups: Readonly<Record<string, boolean>>,
  expandedRuns: ReadonlySet<string>,
): RunId | null {
  const inWindow = useIsBotJobsWindow(ref);
  const window = useAtomValue(inWindow && ref !== null ? botWindow.turnsAtom(ref) : NONE);
  if (window === null || messageId === null) return null;
  const disclosures = disclosuresOf(expandedWorkGroups, expandedRuns);
  const key = foldedMessages(window.turns, disclosures).get(messageId);
  return key === undefined ? null : RunId.make(key);
}

/** The feed's rows; in the window only the conversation, with what the Bot thought and did. */
export function useBotWindowRows<Row extends { readonly type: string; readonly id: string }>(
  rows: ReadonlyArray<Row>,
  ref: ScopedThreadRef | null,
  expandedWorkGroups: Readonly<Record<string, boolean>>,
  expandedRuns: ReadonlySet<string>,
): ReadonlyArray<Row | ThreadFeedEntry> {
  const inWindow = useIsBotJobsWindow(ref);
  const turns = useAtomValue(inWindow && ref !== null ? botWindow.turnsAtom(ref) : NONE);
  const m = useMessages();
  const locale = useLocale();
  if (turns === null) return rows;
  return botTurnRows(
    botWindowRows(rows),
    turns,
    disclosuresOf(expandedWorkGroups, expandedRuns),
    m,
    locale,
  );
}
