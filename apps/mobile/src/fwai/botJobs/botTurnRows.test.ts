import { type BotTurn, botTurns } from "@t3tools/client-runtime/fwai/bot-jobs/botTurns";
import { botWindowItems, botWindowRows } from "@t3tools/client-runtime/fwai/bot-jobs/botWindow";
import {
  botWindowScenario,
  FOLDED_CONVERSATION,
  WHOLE_CONVERSATION,
  wholeConversation,
} from "@t3tools/client-runtime/fwai/bot-window-scenario";
import {
  buildThreadFeed,
  deriveThreadFeedPresentation,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { mSource } from "gt-react-native";
import { expect, it } from "vite-plus/test";

import { botTurnRows } from "./botTurnRows";

const items = wholeConversation();
const draw = (turns: ReadonlyArray<BotTurn>, open: boolean, working = false) => {
  const feed = deriveThreadFeedPresentation(
    buildThreadFeed([...botWindowItems(items)]),
    null,
    new Set(),
    new Set(),
    working ? "2026-12-28T09:01:00.000Z" : null,
  );
  return botTurnRows(
    botWindowRows(feed),
    { turns },
    { workGroups: new Set(open ? ["bot-turn:ask"] : []), runs: new Set() },
    mSource,
  );
};

it("the phone has one closed row over a turn's words, which opens to all that led there", () => {
  const turns = botTurns(items, []);
  const closed = draw(turns, false);
  expect(closed.map(({ type }) => type).slice(0, 3)).toEqual(["message", "run-fold", "message"]);
  expect(closed[1]).not.toHaveProperty("agents");
  expect(closed.some(({ type }) => type === "activity-group")).toBe(false);
  const open = draw(turns, true);
  const steps = open.flatMap((row) => (row.type === "activity-group" ? [row] : []));
  expect(steps).toMatchObject([
    { activities: [{ projectedItem: { item: { id: "thought" } } }] },
    { activities: [{ groupedToolDetail: true }] },
  ]);
  // A thought alone would be drawn like the words around it.
  expect(steps[0]!.activities[0]).not.toHaveProperty("groupedToolDetail");
  const words = (rows: typeof open) =>
    rows.flatMap(({ type, id }) => (type === "message" ? [id] : []));
  expect(words(closed)).toEqual(FOLDED_CONVERSATION);
  expect(words(open)).toEqual(WHOLE_CONVERSATION);
});

it("Thinking opens on the phone while the Bot works", () => {
  const turns = botTurns(items, [{ id: "ask", status: "running" } as never]);
  expect(draw(turns, false, true).at(-1)).toMatchObject({ type: "work-toggle", expanded: false });
  expect(draw(turns, true, true).slice(-2)).toMatchObject([
    { type: "work-toggle", expanded: true, groupId: "bot-turn:ask" },
    { type: "activity-group" },
  ]);
});

it("the row stays over what the Bot sent with its tool while it worked", () => {
  const { add, rows, says, user } = botWindowScenario();
  user("look", "look", "看三份，看完一份说一份");
  add("look", "read", "command_execution", { input: "cat hours.md", output: "", exitCode: 0 });
  for (const id of ["hours", "returns"]) {
    add("look", id, "dynamic_tool", {
      toolName: "mcp__fwai-code__send_to_user",
      input: { message: id },
      output: { structuredContent: { sentMessage: id } },
      status: "completed",
    });
  }
  says("look", "parking", "停车十五分钟。");
  const feed = deriveThreadFeedPresentation(
    buildThreadFeed([...botWindowItems(rows)]),
    null,
    new Set(),
    new Set(),
    null,
  );
  const drawn = botTurnRows(
    botWindowRows(feed),
    { turns: botTurns(rows, []) },
    { workGroups: new Set(), runs: new Set() },
    mSource,
  );
  expect(drawn.map(({ type }) => type)).toEqual([
    "message",
    "run-fold",
    "sent-message",
    "sent-message",
    "message",
  ]);
});
