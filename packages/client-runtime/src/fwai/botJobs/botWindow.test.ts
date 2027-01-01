import type { OrchestrationV2TurnItem, ScopedThreadRef } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { type M, mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { createBotWindowAtoms } from "../../state/fwaiBotWindow.ts";
import { buildThreadFeed, deriveThreadFeedPresentation } from "../../work-log/threadFeed.ts";
import {
  botWindowScenario,
  WHOLE_CONVERSATION,
  wholeConversation,
} from "../fixtures/botWindowScenario.ts";
import { isBotJobNote } from "./botJobNote.ts";
import { botTrouble } from "./botTrouble.ts";
import { botWindowItems, botWindowQueue, botWindowRows, worksUnasked } from "./botWindow.ts";
import { fwaiTaskNoticeText } from "./taskNoticeText.ts";

type Rows = ReturnType<typeof wholeConversation>;
const ids = (rows: Rows) => rows.map(({ item }) => String(item.id));
const kept = (type: OrchestrationV2TurnItem["type"], fields: object, runId = "r") => {
  const { add, rows } = botWindowScenario();
  add(runId, "it", type, fields);
  return botWindowItems(rows).length === 1;
};

describe("fwai Bot's window", () => {
  it("shows what the user and the Bot said, and nothing between", () => {
    expect(ids([...botWindowItems(wholeConversation())])).toEqual(WHOLE_CONVERSATION);
  });

  it("hands the phone every word, with no folds, tools or durations of its own", () => {
    for (const toolCallVisibility of ["showAll", "zen"] as const) {
      const feed = buildThreadFeed([...botWindowItems(wholeConversation())]);
      const rows = botWindowRows(
        deriveThreadFeedPresentation(feed, null, new Set(), new Set(), null, false, undefined, {
          toolCallVisibility,
          revealedMessageId: null,
        }),
      );
      expect(rows.map(({ id, type }) => [type, id])).toEqual(
        WHOLE_CONVERSATION.map((id) => ["message", id]),
      );
    }
  });

  it("leaves out an error said as the agent's words, and keeps what it said before", () => {
    const { add, rows } = botWindowScenario();
    add("r", "said", "assistant_message", { text: "I'll look at the orders first." });
    add("r", "raw", "assistant_message", { text: "API Error: 400 unexpected block" });
    expect(ids([...botWindowItems(rows)])).toEqual(["said", "raw"]);
    add("r", "why", "error", { failure: { message: "The request was rejected." } });
    expect(ids([...botWindowItems(rows)])).toEqual(["said"]);
  });

  it("leaves out a kind of row it does not know", () => {
    expect(kept("something_new" as never, {})).toBe(false);
    expect(botWindowRows([{ kind: "message" }, { kind: "something-new" }])).toEqual([
      { kind: "message" },
    ]);
  });

  it("has a card while it waits for the user, and none afterwards", () => {
    const states = [
      ["secret_request", "secretStatus", "saved"],
      ["link_request", "linkStatus", "linked"],
      ["handoff_request", "handoffStatus", "declined"],
      ["feedback_request", "feedbackStatus", "sent"],
    ] as const;
    for (const [type, field, over] of states) {
      expect([type, kept(type, { [field]: "pending" }), kept(type, { [field]: over })]).toEqual([
        type,
        true,
        false,
      ]);
    }
    for (const type of ["user_input_request", "approval_request"] as const) {
      expect([kept(type, { status: "waiting" }), kept(type, { status: "completed" })]).toEqual([
        true,
        false,
      ]);
    }
  });

  it("shows the result of the user's own command, and the same thing from fwai not", () => {
    const { add, rows, user } = botWindowScenario();
    user("mine", "compact", "/compact");
    add("mine", "mine-done", "compaction", { driver: null });
    user("other", "path", "/ 是根目录吗");
    add("other", "by-itself", "compaction", { driver: null });
    expect(ids([...botWindowItems(rows)])).toEqual(["compact", "mine-done", "path"]);
  });

  it("keeps rows the same between renders, so nothing is drawn again", () => {
    const rows = wholeConversation();
    const [first, second] = [botWindowItems(rows), botWindowItems([...rows])];
    expect(first.every((row, at) => row === second[at])).toBe(true);
  });

  it("only thinks in one plain way", () => {
    const row = { type: "thinking", id: "live", label: "Waiting on 2 subagents" };
    expect(botWindowRows([row])).toEqual([{ type: "thinking", id: "live" }]);
  });

  it("queues only the user's own messages", () => {
    const queued = [
      { messageId: "mine", message: { text: "hi", createdBy: "user" as const } },
      { messageId: "s", message: { text: "look", scheduledTaskId: "morning" as never } },
      { messageId: "sending" },
    ];
    expect(botWindowQueue(queued).map(({ messageId }) => messageId)).toEqual(["mine", "sending"]);
  });
});

describe("work no user asked for", () => {
  const works = (fill: (scenario: ReturnType<typeof botWindowScenario>) => void, note = false) => {
    const scenario = botWindowScenario();
    if (note) scenario.add("r", "start", "notification", { source: {}, summary: "" });
    else scenario.user("r", "start", "look", { scheduledTaskId: "morning" });
    fill(scenario);
    return worksUnasked([{ id: "r", status: "running", userMessageId: "start" }], scenario.rows);
  };

  it("shows no sign until the Bot says something or asks", () => {
    for (const note of [false, true]) {
      expect(works(() => {}, note)).toBe(true);
      expect(works((s) => s.add("r", "c", "command_execution", { status: "failed" }), note)).toBe(
        true,
      );
      expect(works((s) => s.says("r", "m", "有"), note)).toBe(false);
      expect(works((s) => s.add("r", "q", "secret_request", { secretStatus: "pending" }), note))
        // It waits for the user, and says so on its card.
        .toBe(false);
      // The user wrote into it: it is their turn from then on.
      expect(works((s) => s.user("r", "u", "hi", { inputIntent: "steer" }), note)).toBe(false);
    }
  });

  it("is not what the user asked for", () => {
    const { rows, user } = botWindowScenario();
    user("r", "start", "hi");
    const run = { id: "r", status: "running", userMessageId: "start" } as const;
    expect(worksUnasked([run], rows)).toBe(false);
    // Just sent: its row is not there yet.
    expect(worksUnasked([run], [])).toBe(false);
  });
});

it("any other thread, and the window without jobs, is drawn as it always was", () => {
  const rows = wholeConversation();
  const shown = (inWindow: boolean) => {
    const atoms = createBotWindowAtoms({
      isWindow: () => inWindow,
      threads: () => ({
        quietThreadAtom: () => Atom.make(() => null),
        timelineVisibleTurnItemsAtom: () => Atom.make(() => rows),
        rowsAtom: () => Atom.make(() => rows),
      }),
    });
    const ref = { environmentId: "env", threadId: "thread" } as unknown as ScopedThreadRef;
    return AtomRegistry.make().get(atoms.shownRowsAtom(ref));
  };
  expect(shown(false)).toBe(rows);
  expect(shown(true)).toHaveLength(WHOLE_CONVERSATION.length);
});

it("the Bot says in one way why it cannot work, and nothing while it does", () => {
  const read = (more: Partial<Parameters<typeof botTrouble>[0]>) =>
    botTrouble({
      provider: { status: "ready", auth: { status: "authenticated" } },
      working: false,
      failed: false,
      errorClass: null,
      limitShown: false,
      refused: false,
      ...more,
    });
  const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;
  expect(read({})).toBeNull();
  expect(read({ provider: signedOut, failed: true, refused: true })).toBe("signed_out");
  expect(read({ provider: { ...signedOut, auth: { status: "unknown" } } })).toBe("unavailable");
  expect(read({ failed: true })).toBe("failed");
  expect(read({ failed: true, errorClass: "usage_limit" })).toBe("limit");
  // A card of its own tells when the quota is back.
  expect(read({ failed: true, errorClass: "usage_limit", limitShown: true })).toBeNull();
  expect(read({ refused: true, limitShown: true })).toBe("not_taken");
  expect(read({ failed: true, working: true })).toBeNull();
});

it("a note of fwai's to the Bot is known by its message", () => {
  const note = (messageId: string, type = "notification") =>
    isBotJobNote({ type, id: `turn-item:message:${encodeURIComponent(messageId)}` } as never);
  expect(
    ["fwai-agent-jobs:41", "fwai-job-ask:op", "fwai-job-said:op"].map((id) => note(id)),
  ).toEqual([true, true, true]);
  expect([note("task-done:1"), note("fwai-job-ask:op", "user_message")]).toEqual([false, false]);
});

it("a task's ending is told in the reader's language, and unknown words stay", () => {
  const read = (summary: string) =>
    fwaiTaskNoticeText(
      { source: { kind: "delegated_task", taskIds: [] }, summary },
      ((message: string) => `<${mSource(message)}>`) as M,
    );
  expect(read('Delegated task "换"新年"横幅" finished')).toBe(
    '<Delegated task "换"新年"横幅" finished>',
  );
  expect(read("2 of 3 delegated tasks failed: a, b")).toBe("<2/3 delegated tasks failed: a, b>");
  expect(
    [
      "Delegated task failed",
      'Delegated task "a" has a question',
      "Delegated task has a question",
      "3 delegated tasks stopped",
      'Delegated task "a" waits for you',
    ].map(read),
  ).toEqual([
    "<Delegated task failed>",
    '<Delegated task "a" has a question>',
    "<Delegated task has a question>",
    "<3 delegated tasks stopped>",
    '<Delegated task "a" waits for you>',
  ]);
  const notice = { kind: "system" } as const;
  const resolve = ((message: string) => `<${mSource(message)}>`) as M;
  expect(
    ['Thread "b" waits for you', "Something else waits for you"].map((summary) =>
      fwaiTaskNoticeText({ source: notice, summary }, resolve),
    ),
  ).toEqual(['<Thread "b" waits for you>', "Something else waits for you"]);
});
