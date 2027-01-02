import { botTurns } from "@t3tools/client-runtime/fwai/bot-jobs/botTurns";
import { botWindowItems, botWindowRows } from "@t3tools/client-runtime/fwai/bot-jobs/botWindow";
import {
  FOLDED_CONVERSATION,
  WHOLE_CONVERSATION,
  wholeConversation,
} from "@t3tools/client-runtime/fwai/bot-window-scenario";
import type { ToolCallVisibility } from "@t3tools/contracts";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { deriveMessagesTimelineRows } from "../../components/chat/MessagesTimeline.logic";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { botTurnRows } from "./botTurnRows";
import { keepsBanner } from "./windowBanners";

const rowsOf = (
  visibleTurnItems: ReturnType<typeof wholeConversation>,
  toolCallVisibility: ToolCallVisibility,
  isWorking = false,
) =>
  deriveMessagesTimelineRows({
    timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems,
      optimisticMessages: [],
    }),
    latestRun: null,
    isWorking,
    activeTurnStartedAt: isWorking ? "2026-12-28T09:01:00.000Z" : null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    toolCallVisibility,
  });

describe("fwai Bot's window on the web", () => {
  it("draws only the conversation, all of it, and a plain sign while the Bot is at it", () => {
    const items = [...botWindowItems(wholeConversation())];
    for (const visibility of ["showAll", "zen"] as const) {
      const words = WHOLE_CONVERSATION.map((id) => ["message", id]);
      const drawn = (working: boolean) =>
        botWindowRows(rowsOf(items, visibility, working)).map((row) => [
          row.kind,
          row.kind === "message" ? String(row.message.id) : "",
        ]);
      expect(drawn(false)).toEqual(words);
      expect(drawn(true)).toEqual([...words, ["thinking", ""]]);
    }
  });

  it("offers copy, fork and reply on the last words of each turn", () => {
    const rows = rowsOf([...botWindowItems(wholeConversation())], "showAll");
    const withButtons = rows.flatMap((row) =>
      row.kind === "message" && row.message.role === "assistant" && row.showAssistantMeta
        ? [String(row.message.id)]
        : [],
    );
    expect(withButtons).toEqual(expect.arrayContaining(["result", "news-said"]));
  });

  it("keeps the few notices the user has to act on over the composer", () => {
    const shown = ["environment-unavailable:e", "usage-limit-recovery:r", "held-composer-send"];
    const left = ["server-version:e", "branch-mismatch:b", "fallback-model", "new-kind"];
    expect([...shown, ...left].filter(keepsBanner)).toEqual(shown);
  });
});

it("only thinks on the web, whatever the program behind it is starting", () => {
  const items = wholeConversation();
  const rows = botWindowRows(rowsOf([...botWindowItems(items)], "showAll", true));
  const [thinking] = botTurnRows(
    rows,
    { turns: [] },
    { workGroups: new Set(), runs: new Set() },
    mSource,
  ).slice(-1);
  expect(thinking).toMatchObject({ kind: "thinking", label: "Thinking" });
});

describe("what the Bot thought and did, on the web", () => {
  const rows = (open: boolean) => {
    const items = wholeConversation();
    return botTurnRows(
      botWindowRows(rowsOf([...botWindowItems(items)], "zen")),
      { turns: botTurns(items, []) },
      { workGroups: new Set(open ? ["bot-turn:ask"] : []), runs: new Set() },
      mSource,
    );
  };

  it("is one closed row over the turn's words, without agents", () => {
    const [first, fold, words] = rows(false);
    expect([first!.kind, words!.kind]).toEqual(["message", "message"]);
    expect(fold).toMatchObject({ kind: "turn-fold", expanded: false });
    expect(fold).not.toHaveProperty("agents");
    expect(rows(false).some(({ kind }) => kind === "work")).toBe(false);
  });

  const words = (open: boolean) =>
    rows(open).flatMap((row) => (row.kind === "message" ? [row.message.id] : []));

  it("opens to the thoughts, the steps and what it said on the way, in order", () => {
    const steps = rows(true).flatMap((row) => (row.kind === "work" ? [row] : []));
    // A thought alone would be drawn like the words around it.
    expect(steps.map(({ isExpandedToolGroup }) => isExpandedToolGroup)).toEqual([false, true]);
    expect(steps.map(({ groupedEntries }) => groupedEntries.map(({ id }) => id))).toEqual([
      ["thought"],
      ["read"],
    ]);
    expect(words(false)).toEqual(FOLDED_CONVERSATION);
    expect(words(true)).toEqual(WHOLE_CONVERSATION);
    expect(new Set(rows(true).map(({ id }) => id)).size).toBe(rows(true).length);
  });
});
