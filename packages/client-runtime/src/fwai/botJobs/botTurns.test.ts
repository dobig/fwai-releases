import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as DateTime from "effect/DateTime";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadStructure } from "../../state/models.ts";
import { createBotWindowAtoms } from "../../state/fwaiBotWindow.ts";
import { botWindowScenario, wholeConversation } from "../fixtures/botWindowScenario.ts";
import { BOT_HISTORY_FILL_PAGES, fillBotHistory, NO_FILL } from "./botHistory.ts";
import { limitCardShown } from "./botTrouble.ts";
import {
  type BotRun,
  botTurnLabel,
  botTurns,
  foldedMessages,
  turnDisclosure,
  withBotTurns,
} from "./botTurns.ts";
import { botWindowItems } from "./botWindow.ts";

type Scenario = ReturnType<typeof botWindowScenario>;
const run = (id: string, status: BotRun["status"], seconds?: number) => {
  const startedAt = DateTime.makeUnsafe("2026-12-28T09:00:00.000Z");
  return {
    id,
    status,
    startedAt: seconds === undefined ? null : startedAt,
    completedAt:
      seconds === undefined ? null : DateTime.add(startedAt, { milliseconds: seconds * 1000 }),
  } as unknown as BotRun;
};
const thinks = (s: Scenario, runId: string, id: string) =>
  s.add(runId, id, "reasoning", { text: "Hm.", streaming: false });
const stepIds = (rows: Scenario["rows"], runs: ReadonlyArray<BotRun> = []) =>
  botTurns(rows, runs).map(({ runId, steps }) => [
    runId,
    [...steps].map(({ item }) => String(item.id)),
  ]);

describe("how the Bot came to what it says", () => {
  it("is there for each turn that said something, with thoughts and steps only", () => {
    // Not the handed out work, notices, compactions, checkpoints, errors or a schedule kept quiet.
    expect(stepIds(wholeConversation())).toEqual([
      ["ask", ["thought", "read"]],
      ["morning", ["news"]],
    ]);
  });

  it("is there for a turn that asked the user something and then said nothing", () => {
    const s = botWindowScenario();
    s.user("r", "go", "go");
    thinks(s, "r", "t");
    expect(stepIds(s.rows)).toEqual([]);
    s.add("r", "code", "secret_request", { secretStatus: "saved" });
    expect(stepIds(s.rows)).toEqual([["r", ["t"]]]);
  });

  it("holds nothing back that the server left to be loaded", () => {
    const s = botWindowScenario();
    s.add("r", "anchor", "todo_list", {
      deferredWork: { cursor: "c", itemCount: 9, lastOrdinal: 9 },
    });
    s.says("r", "said", "好了。");
    expect(botTurns(s.rows, [])[0]!.deferred).toHaveLength(1);
  });

  it("tells how long it took, as other threads do", () => {
    const s = botWindowScenario();
    thinks(s, "r", "t");
    s.says("r", "said", "好了。");
    const labels = (status: BotRun["status"]) =>
      botTurns(s.rows, [run("r", status, 12)]).map((turn) => botTurnLabel(turn, mSource));
    expect(labels("completed")).toEqual(["Worked for 12s"]);
    expect(labels("interrupted")).toEqual(["You stopped after 12s"]);
    s.user("r", "steer", "快点", { inputIntent: "steer" });
    thinks(s, "r", "t2");
    s.says("r", "again", "又好了。");
    expect(labels("completed")).toEqual(["Worked for 12s", "Continued for 1s"]);
  });
});

describe("a turn's disclosure", () => {
  interface Drawn {
    readonly id: string;
    readonly runId?: string | null;
    readonly message?: { readonly role: string; readonly runId: string | null };
  }
  const draw = (
    s: Scenario,
    runs: ReadonlyArray<BotRun>,
    { thinking = false, pressed = [] as string[], pressedLater = [] as string[] } = {},
  ) => {
    const disclosures = { workGroups: new Set(pressed), runs: new Set(pressedLater) };
    const rows: Drawn[] = botWindowItems(s.rows).map(({ item }) => ({
      id: String(item.id),
      message: { role: item.type === "user_message" ? "user" : "assistant", runId: item.runId },
    }));
    if (thinking) rows.push({ id: "thinking" });
    return withBotTurns<Drawn>(rows, {
      turns: botTurns(s.rows, runs),
      disclosures,
      isThinking: ({ id }) => id === "thinking",
      thinking: (_row, _turn, open) => ({ id: open ? "thinking v" : "thinking >" }),
      fold: ({ continued, runId }, open) => ({
        id: `${runId}${continued ? "+" : ""} ${open ? "v" : ">"}`,
      }),
      steps: (_turn, steps) => [{ id: steps.map(({ item }) => item.id).join("+") }],
    }).map(({ id }) => id);
  };
  const turn = () => {
    const s = botWindowScenario();
    s.user("r", "go", "go");
    thinks(s, "r", "t");
    s.says("r", "first", "我先看一眼。");
    s.add("r", "c", "command_execution", { input: "ls" });
    return s;
  };

  it("is closed until it is opened, and stays as it was left when the work ends", () => {
    const s = turn();
    const [live, over] = [[run("r", "running")], [run("r", "completed", 5)]];
    const pressed = ["bot-turn:r"];
    expect(draw(s, live, { thinking: true })).toEqual(["go", "first", "thinking >"]);
    expect(draw(s, live, { thinking: true, pressed })).toEqual([
      "go",
      "first",
      "thinking v",
      "t+c",
    ]);
    // Words come in: an open one does not fall shut meanwhile.
    expect(draw(s, live, { pressed })).toEqual(["go", "first", "thinking v", "t+c"]);
    expect(draw(s, live)).toEqual(["go", "first"]);
    s.says("r", "last", "好了。");
    // What it said on the way goes inside, in its place between the steps.
    expect(draw(s, over)).toEqual(["go", "r >", "last"]);
    expect(draw(s, over, { pressed })).toEqual(["go", "r v", "t", "first", "c", "last"]);
    // Closed again on "Worked for", which the apps remember elsewhere.
    const [over1] = botTurns(s.rows, over);
    const { press } = turnDisclosure(over1!, { workGroups: new Set(pressed), runs: new Set() });
    expect(draw(s, over, { pressed, pressedLater: [press] })[1]).toBe("r >");
    // The next turn starts closed, and this one stays open.
    s.user("next", "more", "more");
    thinks(s, "next", "t2");
    expect(draw(s, [...over, run("next", "running")], { thinking: true, pressed })).toEqual([
      "go",
      "r v",
      "t",
      "first",
      "c",
      "last",
      "more",
      "thinking >",
    ]);
  });

  it("opens nothing before there is a thought or a step", () => {
    const s = botWindowScenario();
    s.user("r", "go", "go");
    expect(draw(s, [run("r", "running")], { thinking: true })).toEqual(["go", "thinking"]);
  });

  it("follows the user's words where the Bot said none of its own", () => {
    const s = botWindowScenario();
    s.user("r", "go", "go");
    thinks(s, "r", "t");
    s.add("r", "code", "secret_request", { secretStatus: "saved" });
    expect(draw(s, [])).toEqual(["go", "r >"]);
  });

  const OPTIONS = "用哪个？\n\n```options\nid: i1\nlabel: 颜色\n- 红\n- 蓝\n```";

  it("keeps in view what asks the user to choose, and the last words of a turn cut short", () => {
    const s = turn();
    s.says("r", "ask", OPTIONS);
    s.add("r", "c2", "command_execution", { input: "ls" });
    s.says("r", "last", "先做红的。");
    s.add("r", "c3", "command_execution", { input: "ls", status: "interrupted" });
    const over = [run("r", "interrupted", 5)];
    expect(draw(s, over)).toEqual(["go", "r >", "ask", "last"]);
    expect(draw(s, over, { pressed: ["bot-turn:r"] })).toEqual([
      "go",
      "r v",
      "t",
      "first",
      "c",
      "ask",
      "c2",
      "last",
      "c3",
    ]);
  });

  it("folds on each side of what the user said in between, and of another turn's row", () => {
    const s = turn();
    s.user("next", "queued", "然后呢");
    s.user("r", "steer", "快点", { inputIntent: "steer" });
    thinks(s, "r", "t2");
    s.says("r", "second", "好，加快。");
    s.add("r", "c2", "command_execution", { input: "ls" });
    s.says("r", "last", "好了。");
    const live = [run("r", "running")];
    expect(draw(s, live, { thinking: true })).toEqual([
      "go",
      "first",
      "queued",
      "steer",
      "second",
      "last",
      "thinking >",
    ]);
    const over = [run("r", "completed", 9)];
    const closed = ["go", "r >", "queued", "steer", "r+ >", "last"];
    expect(draw(s, over)).toEqual(closed);
    // Opened while it worked, all of it stays open.
    expect(draw(s, over, { pressed: ["bot-turn:r"] })).toEqual([
      "go",
      "r v",
      "t",
      "first",
      "c",
      "queued",
      "steer",
      "r+ v",
      "t2",
      "second",
      "c2",
      "last",
    ]);
  });

  it("opens where a message that find or a quote leads to is folded", () => {
    const s = turn();
    s.says("r", "last", "好了。");
    const turns = botTurns(s.rows, [run("r", "completed", 5)]);
    const closed = new Set<string>();
    const folds = foldedMessages(turns, { workGroups: closed, runs: closed });
    expect([...folds.keys()]).toEqual(["first"]);
    const pressedLater = [folds.get("first")!];
    expect(draw(s, [], { pressedLater })).toContain("first");
    // Also one that was opened while it worked and closed since.
    const left = ["bot-turn:r"];
    const { press } = turnDisclosure(turns[0]!, { workGroups: new Set(left), runs: closed });
    expect(draw(s, [], { pressed: left, pressedLater: [press] })).not.toContain("first");
    expect(draw(s, [], { pressed: left, pressedLater: [press, ...pressedLater] })).toContain(
      "first",
    );
  });

  it("folds an answer that steps still held back by the server followed", () => {
    const s = botWindowScenario();
    s.user("r", "go", "go");
    s.add("r", "anchor", "command_execution", {
      deferredWork: { cursor: "c", itemCount: 9, lastOrdinal: 9 },
    });
    s.says("r", "long", "结果是这样的，".repeat(40));
    s.says("r", "last", "好了。");
    expect(draw(s, [])).toEqual(["go", "r >", "last"]);
  });
});

it("a quiet turn has none while it works, and no other thread has any", () => {
  const s = botWindowScenario();
  s.user("r", "start", "look", { scheduledTaskId: "morning" });
  thinks(s, "r", "t");
  const turns = (inWindow: boolean) => {
    const rows = [...s.rows];
    const atoms = createBotWindowAtoms({
      isWindow: () => inWindow,
      threads: () => ({
        quietThreadAtom: () =>
          Atom.make(
            () =>
              ({
                projection: { runs: [{ ...run("r", "running"), userMessageId: "start" }] },
              }) as unknown as EnvironmentThreadStructure,
          ),
        timelineVisibleTurnItemsAtom: () => Atom.make(() => rows),
        rowsAtom: () => Atom.make(() => rows),
      }),
    });
    const ref = { environmentId: "env", threadId: "thread" } as unknown as ScopedThreadRef;
    return AtomRegistry.make().get(atoms.turnsAtom(ref)).turns.length;
  };
  expect(turns(true)).toBe(0);
  s.says("r", "said", "有一件事。");
  expect(turns(true)).toBe(1);
  expect(turns(false)).toBe(0);
});

describe("older history of the window", () => {
  const ready = {
    threadKey: "bot",
    oldest: "100" as string | null | undefined,
    hasMore: true,
    loading: false,
    error: null,
    fillsScreen: false,
  };

  it("comes by itself while what is loaded fills no screen, and not without end", () => {
    let state = NO_FILL;
    let loads = 0;
    for (let page = 0; page < 40; page += 1) {
      const next = fillBotHistory(state, { ...ready, oldest: `${1000 - page}` });
      state = next.state;
      if (next.load) loads += 1;
    }
    expect(loads).toBe(BOT_HISTORY_FILL_PAGES);
    expect(fillBotHistory(state, { ...ready, threadKey: "other" }).load).toBe(true);
  });

  it("is not asked for twice, nor when there is a screenful, none left or an error", () => {
    const { state, load } = fillBotHistory(NO_FILL, ready);
    expect(load).toBe(true);
    expect(fillBotHistory(state, ready).load).toBe(false);
    for (const more of [
      { fillsScreen: true },
      { hasMore: false },
      { loading: true },
      { error: "offline" },
      // Any other thread.
      { oldest: undefined },
    ]) {
      expect(fillBotHistory(NO_FILL, { ...ready, ...more }).load).toBe(false);
    }
  });
});

it("the phone's own card tells of a limit only where it is drawn", () => {
  const runtime = { status: "failed", lastErrorClass: "usage_limit" } as const;
  expect(limitCardShown({ runtime, latestRun: { runId: "r" } })).toBe(true);
  expect(limitCardShown({ runtime, latestRun: null })).toBe(false);
  expect(
    limitCardShown({ runtime: { ...runtime, status: "idle" }, latestRun: { runId: "r" } }),
  ).toBe(false);
});

it("only the error a failed turn ends with is left out, not what the Bot says of errors", () => {
  const shown = (last: string, more: object = {}, then = "") => {
    const s = botWindowScenario();
    s.says("r", "said", last, more);
    if (then !== "") s.says("r", "then", then);
    s.add("r", "why", "error", { failure: { message: "The request was rejected." } });
    return botWindowItems(s.rows).some(({ item }) => String(item.id) === "said");
  };
  for (const raw of [
    "API Error: 529 overloaded_error",
    "Please run /login · API Error: 401 authentication_error",
    "Invalid API key · Fix external API key",
    "Credit balance is too low",
    "You've hit your weekly limit · resets 3am",
  ]) {
    expect([raw, shown(raw)]).toEqual([raw, false]);
  }
  for (const words of [
    "你的接口一直报 API Error，我先看看日志。",
    "登录页在 /login，我改好了。",
    "You hit your storage limit, so I deleted the old backups.",
  ]) {
    expect([words, shown(words)]).toEqual([words, true]);
  }
  expect(shown("API Error: 529", { attachments: [{ id: "a" }] })).toBe(true);
  expect(shown("API Error: 529", {}, "我再试一次。")).toBe(true);
});
