// oxlint-disable effecttsgo/global-date -- Local wall-clock fixtures, so the tests hold in any time zone.
import type { ChatMessage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chatFoldScheduleRuns,
  chatScheduleCardHasMore,
  chatScheduleDisplayOf,
  chatScheduleRunHidden,
  chatScheduleRunTime,
  chatScheduleRunTitle,
  chatScheduleTaskCard,
  chatScheduleTimelineEntries,
} from "./fwaiChatScheduleRuns.ts";

const at = (minute: number) => new Date(2026, 11, 5, 9, minute).toISOString();

const message = (seq: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  conversationId: "g1",
  seq,
  authorKind: "user",
  authorId: "usr_alice",
  authorUsername: "alice",
  clientMessageId: null,
  body: `m${seq}`,
  mentions: [],
  replyToSeq: null,
  createdAt: at(seq),
  ...extra,
});
const fired = (seq: number, scheduleName = "Daily sweep") =>
  message(seq, {
    authorKind: "system",
    authorId: "system",
    authorUsername: null,
    system: {
      type: "schedule_fired",
      actor: { userId: "usr_alice", username: "alice" },
      bot: { id: "b1", name: "Reviewer" },
      scheduleName,
    },
  });
/** A reply its task woke (hop 1), answering the note that said it ran. */
const run = (seq: number, note: number, scheduleId = "s1", extra: Partial<ChatMessage> = {}) =>
  message(seq, {
    authorKind: "bot",
    authorId: "b1",
    authorUsername: null,
    replyToSeq: note,
    botRun: {
      deliveryId: `d${seq}`,
      hop: 1,
      trigger: {
        kind: "schedule",
        scheduleId,
        scheduleName: scheduleId === "s1" ? "Daily sweep" : "Weekly",
      },
      rootUserId: "usr_alice",
      finishedAt: at(seq),
    },
    ...extra,
  });

const entries = (messages: ReadonlyArray<ChatMessage>, fold: boolean) =>
  chatScheduleTimelineEntries(chatFoldScheduleRuns(messages, fold)).map(describeEntry);

const describeEntry = (
  entry: ReturnType<typeof chatScheduleTimelineEntries<ChatMessage>>[number],
) =>
  entry.kind === "day"
    ? "day"
    : entry.kind === "system"
      ? `system:${entry.messages.map((item) => item.seq).join(",")}`
      : entry.kind === "schedule"
        ? `${entry.card.answered ? "card*" : "card"}:${entry.card.scheduleId}:${entry.card.runs.map((item) => item.seq).join(",")}`
        : entry.kind === "scheduleRun"
          ? `${entry.display}:${entry.message.seq}`
          : `${entry.message.seq}`;

describe("chatScheduleTimelineEntries", () => {
  it("shows one task's runs as one card at its newest run, with each run newest first", () => {
    const messages = [fired(1), run(2, 1), message(3), fired(4), run(5, 4), fired(6), run(7, 6)];
    expect(entries(messages, true)).toEqual(["day", "3", "card:s1:7,5,2"]);
  });

  it("gives each task its own card", () => {
    const messages = [fired(1), run(2, 1), fired(3), run(4, 3, "s2"), fired(5), run(6, 5)];
    expect(entries(messages, true)).toEqual(["day", "card:s2:4", "card:s1:6,2"]);
    const card = chatFoldScheduleRuns(messages, true).cards.get(4);
    expect(card?.scheduleName).toBe("Weekly");
  });

  it("leaves people's answers, later AI hops and replies with no trigger in the stream", () => {
    const messages = [
      fired(1),
      run(2, 1),
      message(3, { replyToSeq: 2 }),
      run(4, 2, "s1", {
        botRun: {
          deliveryId: "d4",
          hop: 2,
          trigger: { kind: "schedule", scheduleId: "s1", scheduleName: "Daily sweep" },
          finishedAt: at(4),
        },
      }),
      message(5, { authorKind: "bot", authorId: "b1", authorUsername: null }),
      run(6, 1, "s1", { botRun: { deliveryId: "d6", hop: 1, finishedAt: at(6) } }),
      fired(7),
      run(8, 7),
    ];
    // Run 2 has answers, so it stays in place as a card of its own.
    expect(entries(messages, true)).toEqual(["day", "card*:s1:2", "3", "4", "5", "6", "card:s1:8"]);
  });

  it("keeps a run that never replied, and folds nothing in a search window", () => {
    const messages = [fired(1), run(2, 1), fired(3), fired(4), run(5, 4)];
    expect(entries(messages, true)).toEqual(["day", "system:3", "card:s1:5,2"]);
    expect(entries(messages, false)).toEqual(["day", "system:1", "2", "system:3,4", "5"]);
  });

  it("falls back to the run before when the newest is taken back, and shows none once all are", () => {
    const recall = { userId: "usr_alice", username: "alice", at: at(9) };
    // A recalled reply loses its run and reply, as the relay sends it.
    const taken = (seq: number) =>
      message(seq, {
        authorKind: "bot",
        authorId: "b1",
        authorUsername: null,
        body: "",
        recalled: recall,
      });
    const messages = [fired(1), run(2, 1), fired(3), taken(4)];
    expect(entries(messages, true)).toEqual(["day", "card:s1:2", "system:3", "4"]);
    // Even one still carrying its run counts as gone.
    const kept = [fired(1), run(2, 1, "s1", { recalled: recall }), fired(3), taken(4)];
    expect(entries(kept, true)).toEqual(["day", "system:1", "2", "system:3", "4"]);
  });

  it("leaves a run someone answered where it is, and folds the runs after it", () => {
    const messages = [fired(1), run(2, 1), message(3, { replyToSeq: 2 }), fired(4), run(5, 4)];
    expect(entries(messages, true)).toEqual(["day", "card*:s1:2", "3", "card:s1:5"]);
    // An answer is only one that says so: a message right after a run is not one.
    const plain = [fired(1), run(2, 1), message(3), fired(4), run(5, 4)];
    expect(entries(plain, true)).toEqual(["day", "3", "card:s1:5,2"]);
  });

  it("keeps the card's newest run in place for its answer once the next run comes", () => {
    const before = [fired(1), run(2, 1), fired(3), run(4, 3), message(5, { replyToSeq: 4 })];
    expect(entries(before, true)).toEqual(["day", "card:s1:4,2", "5"]);
    const after = [...before, fired(6), run(7, 6)];
    expect(entries(after, true)).toEqual(["day", "card*:s1:4", "5", "card:s1:7,2"]);
    const quoted = chatFoldScheduleRuns(after, true).messages.find((item) => item.seq === 4);
    expect(quoted?.botRun?.trigger).toMatchObject({ kind: "schedule", scheduleId: "s1" });
  });

  it("knows which card holds each run left out, for a jump to it", () => {
    const fold = chatFoldScheduleRuns([fired(1), run(2, 1), fired(3), run(4, 3)], true);
    expect([...fold.heldBy]).toEqual([[2, 4]]);
    expect(fold.messages.map((item) => item.seq)).toEqual([4]);
  });

  it("counts an answered run on its own card, never on its task's", () => {
    const messages = [
      fired(1),
      run(2, 1),
      message(3, { replyToSeq: 2 }),
      fired(4),
      run(5, 4),
      fired(6),
      run(7, 6),
    ];
    const fold = chatFoldScheduleRuns(messages, true);
    expect(chatScheduleTaskCard(fold, "s1")?.runs.map((item) => item.seq)).toEqual([7, 5]);
    expect(fold.cards.get(2)).toMatchObject({ answered: true, scheduleName: "Daily sweep" });
    expect(fold.cards.get(2)?.runs.map((item) => item.seq)).toEqual([2]);
    expect(chatScheduleTaskCard(fold, "s2")).toBeUndefined();
  });

  it("opens a jump's run in full when its card does not list it", () => {
    const messages = [1, 3, 5, 7, 9].flatMap((note) => [fired(note), run(note + 1, note)]);
    const card = chatFoldScheduleRuns(messages, true).cards.get(10)!;
    expect(card.runs.map((item) => item.seq)).toEqual([10, 8, 6, 4, 2]);
    // The card lists 10, 8 and 6; a jump to those lands on it.
    expect([10, 8, 6, 4, 2].map((seq) => chatScheduleRunHidden(card, seq))).toEqual([
      false,
      false,
      false,
      true,
      true,
    ]);
    expect(chatScheduleRunHidden(card, 3)).toBe(false);
  });
});

describe("resolved runs", () => {
  const resolved = { botResolved: { at: at(30) } };
  const done = (seq: number, note: number, scheduleId = "s1") =>
    run(seq, note, scheduleId, resolved);
  const seqs = (items: ReadonlyArray<ChatMessage> | undefined) => items?.map((item) => item.seq);

  it("leaves resolved runs off the card and its count, and lists them in its history", () => {
    const messages = [fired(1), run(2, 1), fired(3), done(4, 3), fired(5), run(6, 5)];
    expect(entries(messages, true)).toEqual(["day", "card:s1:6,2"]);
    const fold = chatFoldScheduleRuns(messages, true);
    const card = chatScheduleTaskCard(fold, "s1")!;
    expect(seqs(card.runs)).toEqual([6, 2]);
    expect(seqs(card.history)).toEqual([6, 4, 2]);
    expect(card.history.find((item) => item.seq === 4)?.botResolved).toEqual({ at: at(30) });
    // Two lines, three runs: "See all" shows the resolved one; a jump to it opens it in full.
    expect(chatScheduleCardHasMore(card)).toBe(true);
    expect(fold.heldBy.get(4)).toBe(6);
    expect(chatScheduleRunHidden(card, 4)).toBe(true);
    expect(chatScheduleRunHidden(card, 2)).toBe(false);
  });

  it("shows the card at the newest open run when the newest is resolved", () => {
    const messages = [fired(1), run(2, 1), message(3), fired(4), done(5, 4)];
    expect(entries(messages, true)).toEqual(["day", "card:s1:2", "3"]);
    const card = chatFoldScheduleRuns(messages, true).cards.get(2)!;
    expect(seqs(card.history)).toEqual([5, 2]);
    expect(card.scheduleName).toBe("Daily sweep");
  });

  it("shows no card once every run of a task is resolved, and leaves other tasks alone", () => {
    const messages = [fired(1), done(2, 1), fired(3), run(4, 3, "s2"), fired(5), done(6, 5)];
    expect(entries(messages, true)).toEqual(["day", "card:s2:4"]);
    const fold = chatFoldScheduleRuns(messages, true);
    expect(chatScheduleTaskCard(fold, "s1")).toBeUndefined();
    expect(fold.heldBy.has(2)).toBe(false);
    expect(fold.heldBy.has(6)).toBe(false);
    // Unfolded, as in a search window, every run is there as it is.
    expect(entries(messages, false)).toEqual([
      "day",
      "system:1",
      "2",
      "system:3",
      "4",
      "system:5",
      "6",
    ]);
  });

  it("names the task of each run a cardless task hides, where a jump to it opens", () => {
    const messages = [
      fired(1),
      done(2, 1),
      message(3, { replyToSeq: 2 }),
      fired(4),
      done(5, 4),
      fired(6),
      done(7, 6),
      fired(8),
      run(9, 8, "s2"),
      fired(10),
      done(11, 10, "s2"),
    ];
    const fold = chatFoldScheduleRuns(messages, true);
    // The answered run keeps its own card; a resolved run of a task with a card is held by it.
    expect([...fold.hiddenScheduleOf]).toEqual([
      [7, "s1"],
      [5, "s1"],
    ]);
    expect(fold.heldBy.get(11)).toBe(9);
    expect(chatFoldScheduleRuns(messages, false).hiddenScheduleOf.size).toBe(0);
  });

  it("keeps a resolved run someone answered in place for its answer", () => {
    const messages = [fired(1), done(2, 1), message(3, { replyToSeq: 2 }), fired(4), run(5, 4)];
    expect(entries(messages, true)).toEqual(["day", "card*:s1:2", "3", "card:s1:5"]);
  });

  it("offers See all only for runs the card does not list", () => {
    const open = chatFoldScheduleRuns([fired(1), run(2, 1), fired(3), run(4, 3)], true);
    expect(chatScheduleCardHasMore(open.cards.get(4)!)).toBe(false);
    const many = [1, 3, 5, 7].flatMap((note) => [fired(note), run(note + 1, note)]);
    expect(chatScheduleCardHasMore(chatFoldScheduleRuns(many, true).cards.get(8)!)).toBe(true);
  });
});

describe("chatScheduleRunTitle", () => {
  const title = (body: string, attachments?: ChatMessage["attachments"]) =>
    chatScheduleRunTitle({ body, ...(attachments === undefined ? {} : { attachments }) });

  it("reads the first line with text, without its Markdown", () => {
    expect(title("**Build report**: 42 builds, *40* green.\n\nMore below.")).toBe(
      "Build report: 42 builds, 40 green.",
    );
    expect(title("## ✅ Merged: #686 Web and desktop ##\nBody")).toBe(
      "✅ Merged: #686 Web and desktop",
    );
    expect(title("[#685 Focus layer](https://example.com/pr/685) merged")).toBe(
      "#685 Focus layer merged",
    );
    expect(title("- __Fixed__ the `relay` ~~crash~~ hang")).toBe("Fixed the relay crash hang");
    expect(title("1. First step\n2. Second")).toBe("First step");
    expect(title("> Quoted *note*")).toBe("Quoted note");
    expect(title("- [x] Shipped 🚀")).toBe("Shipped 🚀");
    expect(title("![build chart](chart.png) trend")).toBe("build chart trend");
    expect(title("snake_case_name and 2 * 3")).toBe("snake_case_name and 2 * 3");
  });

  it("skips blank lines, fences and rules before the text", () => {
    expect(title("\n\n   \n🎉 **Release 1.4** is out")).toBe("🎉 Release 1.4 is out");
    expect(title("---\n```sh\npnpm build\n```")).toBe("pnpm build");
    expect(title("#\n\n**\nreal line")).toBe("real line");
  });

  it("names what a reply without text carries", () => {
    const image = {
      id: "f1",
      kind: "image" as const,
      name: "chart.png",
      mimeType: "image/png",
      sizeBytes: 10,
    };
    expect(title("", [image])).toBe("[Image]");
    expect(title("  \n ", [image, { ...image, id: "f2" }])).toBe("[2 files]");
    expect(title("")).toBe("");
  });
});

describe("chatScheduleRunTime", () => {
  const now = new Date(2026, 11, 5, 18, 0).getTime();
  const clock = (iso: string) => `time:${new Date(iso).getHours()}`;

  it("shows today's runs by time of day and earlier ones by day", () => {
    expect(chatScheduleRunTime(at(30), now, clock)).toBe("time:9");
    expect(chatScheduleRunTime(new Date(2026, 11, 4, 9).toISOString(), now, clock)).toBe(
      "Yesterday",
    );
    expect(
      chatScheduleRunTime(new Date(2026, 10, 20, 9).toISOString(), now, clock, undefined, "en-US"),
    ).toBe("Fri, Nov 20");
  });
});

describe("schedule display", () => {
  const bot = (id: string, scheduleDisplay?: "card" | "inline" | "full") => ({
    id,
    policy: {
      mentionPolicy: "all_members" as const,
      selectedUserIds: [],
      runtimeModeCeiling: null,
      allowSchedules: true,
      ...(scheduleDisplay === undefined ? {} : { scheduleDisplay }),
    },
  });
  const shown = (messages: ReadonlyArray<ChatMessage>, bots: ReturnType<typeof bot>[]) =>
    chatScheduleTimelineEntries(
      chatFoldScheduleRuns(messages, true, chatScheduleDisplayOf(bots)),
    ).map(describeEntry);
  const resolved = { botResolved: { at: at(30) } };
  /** b2's run of its own task. */
  const other = (seq: number, note: number, extra: Partial<ChatMessage> = {}) =>
    run(seq, note, "s2", { authorId: "b2", ...extra });
  // Run 2 answered, 4 resolved, 5's run never replied, 7 open.
  const messages = [
    fired(1),
    run(2, 1),
    message(3, { replyToSeq: 2 }),
    fired(4),
    run(6, 4, "s1", resolved),
    fired(5),
    fired(7),
    run(8, 7),
  ];

  it("shows a card by default, for a bot left at it, one it cannot find, and none chosen", () => {
    const card = ["day", "card*:s1:2", "3", "system:5", "card:s1:8"];
    expect(entries(messages, true)).toEqual(card);
    expect(shown(messages, [])).toEqual(card);
    expect(shown(messages, [bot("b1")])).toEqual(card);
    expect(shown(messages, [bot("b1", "card")])).toEqual(card);
  });

  it("folds each run in place to a line, resolved and answered ones too, without its note", () => {
    const fold = chatFoldScheduleRuns(messages, true, chatScheduleDisplayOf([bot("b1", "inline")]));
    expect(chatScheduleTimelineEntries(fold).map(describeEntry)).toEqual([
      "day",
      "inline:2",
      "3",
      "inline:6",
      // The run that never replied keeps its note, where what failed shows.
      "system:5",
      "inline:8",
    ]);
    expect(fold.cards.size).toBe(0);
    expect(fold.heldBy.size).toBe(0);
    expect(fold.hiddenScheduleOf.size).toBe(0);
    const entry = chatScheduleTimelineEntries(fold).find((item) => item.kind === "scheduleRun");
    expect(entry).toMatchObject({ scheduleName: "Daily sweep" });
  });

  it("shows each run in full in place, with its note", () => {
    expect(shown(messages, [bot("b1", "full")])).toEqual([
      "day",
      "system:1",
      "full:2",
      "3",
      "system:4",
      "full:6",
      "system:5,7",
      "full:8",
    ]);
  });

  it("follows each bot's own choice in one group", () => {
    const mixed = [fired(1), run(2, 1), fired(3), other(4, 3), fired(5), run(6, 5), fired(7)];
    expect(shown(mixed, [bot("b1"), bot("b2", "inline")])).toEqual([
      "day",
      "inline:4",
      "card:s1:6,2",
      "system:7",
    ]);
    expect(shown(mixed, [bot("b1", "full"), bot("b2", "inline")])).toEqual([
      "day",
      "system:1",
      "full:2",
      "inline:4",
      "system:5",
      "full:6",
      "system:7",
    ]);
  });

  it("folds nothing in a search window, whatever the bot chose", () => {
    const fold = chatFoldScheduleRuns(
      messages,
      false,
      chatScheduleDisplayOf([bot("b1", "inline")]),
    );
    expect(fold.inPlace.size).toBe(0);
    expect(fold.messages).toBe(messages);
  });
});
