// oxlint-disable effecttsgo/global-date -- Local wall-clock fixtures, so the tests hold in any time zone.
import type { ChatMessage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chatFoldScheduleRuns, chatScheduleTimelineEntries } from "./fwaiChatScheduleRuns.ts";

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
        ? `card:${entry.card.scheduleId}:${entry.card.runs.map((item) => item.seq).join(",")}`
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
    // Run 2 has answers, so it stays too.
    expect(entries(messages, true)).toEqual(["day", "2", "3", "4", "5", "6", "card:s1:8"]);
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
    expect(entries(messages, true)).toEqual(["day", "2", "3", "card:s1:5"]);
    // An answer is only one that says so: a message right after a run is not one.
    const plain = [fired(1), run(2, 1), message(3), fired(4), run(5, 4)];
    expect(entries(plain, true)).toEqual(["day", "3", "card:s1:5,2"]);
  });

  it("keeps the card's newest run in place for its answer once the next run comes", () => {
    const before = [fired(1), run(2, 1), fired(3), run(4, 3), message(5, { replyToSeq: 4 })];
    expect(entries(before, true)).toEqual(["day", "card:s1:4,2", "5"]);
    const after = [...before, fired(6), run(7, 6)];
    expect(entries(after, true)).toEqual(["day", "4", "5", "card:s1:7,2"]);
    const quoted = chatFoldScheduleRuns(after, true).messages.find((item) => item.seq === 4);
    expect(quoted?.botRun?.trigger).toMatchObject({ kind: "schedule", scheduleId: "s1" });
  });

  it("knows which card holds each run left out, for a jump to it", () => {
    const fold = chatFoldScheduleRuns([fired(1), run(2, 1), fired(3), run(4, 3)], true);
    expect([...fold.heldBy]).toEqual([[2, 4]]);
    expect(fold.messages.map((item) => item.seq)).toEqual([4]);
  });
});
