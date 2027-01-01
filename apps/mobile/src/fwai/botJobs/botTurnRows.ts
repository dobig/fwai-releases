// fwai: the rows of fwai Bot's window in the mobile app: the conversation, and how the Bot came to
// what it says, under "Thinking" while it works and under "Worked for" afterwards, there with what
// it said on the way.
import {
  type BotDisclosures,
  type BotTurn,
  botTurnLabel,
  withBotTurns,
} from "@t3tools/client-runtime/fwai/bot-jobs/botTurns";
import type { BotWindowTurns } from "@t3tools/client-runtime/state/fwai-bot-window";
import {
  buildThreadFeed,
  LIVE_ACTIVITY_ROW_ID,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { RunId } from "@t3tools/contracts";
import { type M, msg } from "gt-react-native";

export function botTurnRows<Row extends { readonly type: string; readonly id: string }>(
  rows: ReadonlyArray<Row>,
  { turns }: Pick<BotWindowTurns, "turns">,
  disclosures: BotDisclosures,
  resolve: M,
  locale?: string,
): Array<Row | ThreadFeedEntry> {
  const createdAt = (turn: BotTurn) => new Date(turn.startedAt).toISOString();
  return withBotTurns<Row | ThreadFeedEntry>(rows, {
    turns,
    disclosures,
    isThinking: (row) => row.type === "thinking",
    thinking: (_row, turn, expanded) => ({
      type: "work-toggle",
      id: LIVE_ACTIVITY_ROW_ID,
      createdAt: createdAt(turn),
      runId: RunId.make(turn.runId),
      groupId: turn.liveKey,
      hiddenCount: turn.steps.size,
      expanded,
      summary: resolve(msg("Thinking")),
      summaryKind: "reasoning",
      hasFailure: false,
      live: true,
      shimmer: true,
    }),
    fold: (turn, expanded, press) => ({
      type: "run-fold",
      // The list keeps this row in place on a press by this name.
      id: `run-fold:${press}`,
      createdAt: createdAt(turn),
      runId: RunId.make(press),
      label: botTurnLabel(turn, resolve),
      expanded,
      ...(turn.deferred.length > 0 ? { deferredWorkItemIds: turn.deferred } : {}),
    }),
    steps: (turn, steps, part) => {
      const found = buildThreadFeed([...steps], {
        resolve,
        ...(locale === undefined ? {} : { locale }),
      }).flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []));
      // A group of thoughts alone is drawn as plain text, like words said between the steps.
      const grouped =
        turn.live || found.some(({ workEntry }) => workEntry.itemType !== "reasoning");
      const activities = grouped
        ? found.map((activity) => ({ ...activity, groupedToolDetail: true as const }))
        : found;
      return activities.length === 0
        ? []
        : [
            {
              type: "activity-group",
              id: `work-details:${turn.key}:${part}`,
              createdAt: createdAt(turn),
              runId: RunId.make(turn.runId),
              activities,
            },
          ];
    },
  });
}
