// fwai: how fwai Bot came to what it says, in its window on the web and desktop: its thoughts and
// steps open under "Thinking" while it works and under "Worked for" afterwards, there with what it
// said on the way.
import { useAtomValue } from "@effect/atom-react";
import {
  type BotDisclosures,
  type BotTurn,
  botTurnLabel,
  foldedMessages,
  withBotTurns,
} from "@t3tools/client-runtime/fwai/bot-jobs/botTurns";
import type { BotWindowTurns } from "@t3tools/client-runtime/state/fwai-bot-window";
import { RunId, type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { type M, msg, useGT, useLocale, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";

import {
  type MessagesTimelineRow,
  workEntryIsVisibleInGroup,
} from "../../components/chat/MessagesTimeline.logic";
import { Spinner } from "../../components/ui/spinner";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { useIsBotJobsWindow } from "./botJobsState";
import { botWindow } from "./botWindowState";

const NONE = Atom.make<BotWindowTurns | null>(null);
const LIVE_ROW_ID = "live-activity-row";

export function botTurnRows(
  rows: ReadonlyArray<MessagesTimelineRow>,
  { turns }: Pick<BotWindowTurns, "turns">,
  disclosures: BotDisclosures,
  m: M,
  locale?: string,
): MessagesTimelineRow[] {
  const createdAt = (turn: BotTurn) => new Date(turn.startedAt).toISOString();
  // Said here, or the row would tell what the program behind the Bot is doing instead.
  const label = m(msg("Thinking"));
  const plain = rows.map((row) => (row.kind === "thinking" ? { ...row, label } : row));
  return withBotTurns<MessagesTimelineRow>(plain, {
    turns,
    disclosures,
    isThinking: (row) => row.kind === "thinking",
    thinking: (row, { liveKey }, expanded) => ({
      kind: "thinking",
      id: LIVE_ROW_ID,
      createdAt: row?.createdAt ?? null,
      label,
      groupId: liveKey,
      expanded,
      ...(expanded ? { continuesWorkLog: true } : {}),
    }),
    fold: (turn, expanded, press) => ({
      kind: "turn-fold",
      // The list keeps this row in place on a press by this name.
      id: `turn-fold:${press}`,
      createdAt: createdAt(turn),
      runId: RunId.make(press),
      label: botTurnLabel(turn, m),
      expanded,
      ...(turn.deferred.length > 0 ? { deferredWorkItemIds: turn.deferred } : {}),
    }),
    steps: (turn, steps, part) => {
      const groupedEntries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: steps,
        optimisticMessages: [],
        resolve: m,
        ...(locale === undefined ? {} : { locale }),
      }).flatMap((entry) =>
        entry.kind === "work" && workEntryIsVisibleInGroup(entry.entry, true) ? [entry.entry] : [],
      );
      return groupedEntries.length === 0
        ? []
        : [
            {
              kind: "work",
              id: `${turn.key}:details:${part}`,
              createdAt: createdAt(turn),
              groupedEntries,
              // A group of thoughts alone is drawn as plain text, like words said between the steps.
              isExpandedToolGroup:
                turn.live || groupedEntries.some(({ itemType }) => itemType !== "reasoning"),
            },
          ];
    },
  });
}

/** The window's rows with what the Bot thought and did; `window` is null for any other thread. */
export function useBotTurnRows(
  rows: MessagesTimelineRow[],
  window: ScopedThreadRef | null,
  disclosures: BotDisclosures,
): MessagesTimelineRow[] {
  const turns = useAtomValue(window === null ? NONE : botWindow.turnsAtom(window));
  const m = useMessages();
  const locale = useLocale();
  return turns === null ? rows : botTurnRows(rows, turns, disclosures, m, locale);
}

/** Folds that find and a citation open to show a message in the window; null in any other thread. */
export function useBotFoldRunIds(
  ref: ScopedThreadRef | null,
  disclosures: BotDisclosures,
): ReadonlyMap<string, RunId> | null {
  const inWindow = useIsBotJobsWindow(ref);
  const window = useAtomValue(inWindow && ref !== null ? botWindow.turnsAtom(ref) : NONE);
  return window === null
    ? null
    : (foldedMessages(window.turns, disclosures) as ReadonlyMap<string, RunId>);
}

/** The end of what is loaded: a plain sign while more comes; the button to ask for it stays. */
export function BotHistoryLoading() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt`Loading earlier turns…`} className="flex justify-center py-2">
      <Spinner className="size-4" />
    </div>
  );
}

/** Shows that "Thinking" opens in the Bot's window; upstream's own disclosure has no sign. */
export function BotThinkingChevron(props: {
  readonly groupId: string;
  readonly expanded: boolean | undefined;
}) {
  if (!props.groupId.startsWith("bot-turn:")) return null;
  const Chevron = props.expanded === true ? ChevronDownIcon : ChevronRightIcon;
  return <Chevron aria-hidden className="ms-1 size-3.5 shrink-0 text-muted-foreground" />;
}
