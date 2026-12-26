import type { ChatBotDeliverySummary, ChatMessage } from "@t3tools/contracts";
import {
  type ChatBotFailureNotice,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import { describe, expect, it } from "vite-plus/test";

import { type Row, rowIndexOf, rowsOf } from "./chatRows";

const at = (day: number, hour: number, minute: number) =>
  new Date(2026, 11, day, hour, minute).toISOString();
const message = (
  seq: number,
  authorId: string,
  createdAt: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage => ({
  conversationId: "g1",
  seq,
  authorKind: "user",
  authorId,
  authorUsername: authorId,
  clientMessageId: null,
  body: `m${seq}`,
  mentions: [],
  replyToSeq: null,
  createdAt,
  ...extra,
});
const describeRow = (row: Row) =>
  row.kind === "day"
    ? `day:${row.key}`
    : row.kind === "system"
      ? `system:${row.messages.map((item) => item.seq).join(",")}`
      : row.kind === "message"
        ? `${row.message.seq}:${row.startsRun ? "start" : "join"}`
        : row.kind === "schedule"
          ? `${row.card.answered ? "card*" : "card"}:${row.card.runs.map((item) => item.seq).join(",")}`
          : row.kind === "scheduleRun"
            ? `${row.display}:${row.message.seq}`
            : row.kind === "pending"
              ? `pending:${row.startsRun ? "start" : "join"}`
              : row.kind === "expired"
                ? `expired:${row.key}`
                : row.kind === "failures"
                  ? `failures:${row.seq}`
                  : row.kind === "offline"
                    ? `offline:${row.seq}`
                    : `delivery:${row.delivery.id}`;
const timeline = (messages: ReadonlyArray<ChatMessage>, pending: Array<string> = []) => ({
  ...RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE,
  messages,
  pending: pending.map((createdAt, index) => ({
    clientMessageId: `p${index}`,
    body: "unsent",
    mentions: [],
    createdAt,
    status: "failed" as const,
    failure: null,
  })),
});

describe("rowsOf", () => {
  it("R133: starts a new run after a recalled message", () => {
    const rows = rowsOf(
      timeline([
        message(1, "alice", at(5, 10, 0)),
        message(2, "alice", at(5, 10, 0), {
          body: "",
          recalled: { userId: "alice", username: "alice", at: at(5, 10, 1) },
        }),
        message(3, "alice", at(5, 10, 1)),
      ]),
      [],
      "me",
    );
    expect(rows.map(describeRow)).toEqual(["day:2026-12-05", "1:start", "2:start", "3:start"]);
  });

  it("joins one person's messages, puts days and system runs on rows, and keeps AIs apart", () => {
    const rows = rowsOf(
      timeline([
        message(1, "alice", at(4, 9, 0), { authorKind: "system" }),
        message(2, "alice", at(4, 9, 0), { authorKind: "system" }),
        message(3, "alice", at(4, 10, 0)),
        message(4, "alice", at(4, 10, 4)),
        message(5, "b1", at(4, 10, 5), { authorKind: "bot" }),
        message(6, "b1", at(4, 10, 6), { authorKind: "bot" }),
        message(7, "alice", at(5, 10, 0)),
      ]),
      [],
      "me",
    );
    expect(rows.map(describeRow)).toEqual([
      "day:2026-12-04",
      "system:1,2",
      "3:start",
      "4:join",
      "5:start",
      "6:start",
      "day:2026-12-05",
      "7:start",
    ]);
  });

  it("lets unsent messages continue the reader's run, but not across AI work", () => {
    const mine = timeline([message(1, "me", at(5, 10, 0))], [at(5, 10, 1), at(5, 10, 2)]);
    expect(rowsOf(mine, [], "me").map(describeRow).slice(-2)).toEqual([
      "pending:join",
      "pending:join",
    ]);
    const delivery = { id: "d1", createdAt: at(5, 10, 0) } as ChatBotDeliverySummary;
    expect(rowsOf(mine, [delivery], "me").map(describeRow).slice(-3)).toEqual([
      "delivery:d1",
      "pending:start",
      "pending:join",
    ]);
  });

  it("puts a failed AI request under the message or scheduled run that woke it", () => {
    const notice = (seq: number) =>
      [
        { delivery: { id: `d${seq}`, triggerSeq: seq } },
      ] as unknown as ReadonlyArray<ChatBotFailureNotice>;
    const rows = rowsOf(
      timeline([
        message(1, "alice", at(4, 9, 0), { authorKind: "system" }),
        message(2, "alice", at(4, 9, 0)),
        message(3, "alice", at(4, 9, 1)),
      ]),
      [],
      "me",
      new Map([
        [1, notice(1)],
        [2, notice(2)],
      ]),
    );
    expect(rows.map(describeRow)).toEqual([
      "day:2026-12-04",
      "system:1",
      "failures:1",
      "2:start",
      "failures:2",
      "3:join",
    ]);
    expect(rows.find((row) => row.kind === "failures" && row.seq === 1)).toMatchObject({
      centered: true,
    });
  });

  it("marks where the relay dropped what this phone missed (plan §2.8)", () => {
    const rows = rowsOf(
      {
        ...timeline([message(5, "alice", "10:00"), message(9, "alice", "10:01")]),
        gapAt: [9, 10],
        syncedSeq: 9,
        expiredBefore: 5,
      },
      [],
      "me",
    ).map(describeRow);
    expect(rows.filter((row) => row.startsWith("expired"))).toEqual([
      "expired:top",
      "expired:9",
      "expired:end",
    ]);
    expect(rows.indexOf("expired:9")).toBe(rows.findIndex((row) => row.startsWith("9:")) - 1);
  });

  it("folds a group's scheduled runs into a card, an answered one into its own, but not in a search window or a DM", () => {
    const fired = (seq: number) =>
      message(seq, "system", at(5, 9, seq), {
        authorKind: "system",
        system: {
          type: "schedule_fired",
          actor: { userId: "alice", username: "alice" },
          scheduleName: "Daily sweep",
        },
      });
    const run = (seq: number, note: number) =>
      message(seq, "b1", at(5, 9, seq), {
        authorKind: "bot",
        replyToSeq: note,
        botRun: {
          deliveryId: `d${seq}`,
          hop: 1,
          trigger: { kind: "schedule", scheduleId: "s1", scheduleName: "Daily sweep" },
          finishedAt: at(5, 9, seq),
        },
      });
    const messages = [
      fired(1),
      run(2, 1),
      fired(3),
      run(4, 3),
      message(5, "alice", at(5, 9, 5), { replyToSeq: 2 }),
      fired(6),
      run(7, 6),
    ];
    const rows = (state: RelayChatConversations.ChatTimelineState, kind: "dm" | "group") =>
      rowsOf(state, [], "me", new Map(), new Map(), kind).map(describeRow);
    // Message 5 answers run 2, which stays above it as a one-line card; the task's card holds
    // the rest and does not count it.
    expect(rows(timeline(messages), "group")).toEqual([
      "day:2026-12-05",
      "card*:2",
      "5:start",
      "card:7,4",
    ]);
    const around = {
      ...timeline(messages),
      around: { messages, anchorSeq: 2, hasOlder: false, loading: false },
    };
    const unfolded = rows(around, "group");
    expect(rows(timeline(messages), "dm")).toEqual(unfolded);
    expect(unfolded).toEqual([
      "day:2026-12-05",
      "system:1",
      "2:start",
      "system:3",
      "4:start",
      "5:start",
      "system:6",
      "7:start",
    ]);
  });

  it("lands a jump to a resolved run on the card that holds it", () => {
    const run = (seq: number, resolved: boolean) =>
      message(seq, "b1", at(5, 9, seq), {
        authorKind: "bot",
        botRun: {
          deliveryId: `d${seq}`,
          hop: 1,
          trigger: { kind: "schedule", scheduleId: "s1", scheduleName: "Daily sweep" },
          finishedAt: at(5, 9, seq),
        },
        ...(resolved ? { botResolved: { at: at(5, 10, 0) } } : {}),
      });
    const rows = rowsOf(
      timeline([run(1, true), run(2, false)]),
      [],
      "me",
      new Map(),
      new Map(),
      "group",
    );
    expect(rows.map(describeRow)).toEqual(["day:2026-12-05", "card:2"]);
    expect(rowIndexOf(rows, 1)).toBe(1);
    expect(rowIndexOf(rows, 2)).toBe(1);
  });

  it("lands a jump on a run its AI keeps in place", () => {
    const run = (seq: number) =>
      message(seq, "b1", at(5, 9, seq), {
        authorKind: "bot",
        botRun: {
          deliveryId: `d${seq}`,
          hop: 1,
          trigger: { kind: "schedule", scheduleId: "s1", scheduleName: "Daily sweep" },
          finishedAt: at(5, 9, seq),
        },
      });
    const rows = rowsOf(
      timeline([run(1), message(2, "alice", at(5, 9, 2)), run(3)]),
      [],
      "me",
      new Map(),
      new Map(),
      "group",
      () => "inline",
    );
    expect(rows.map(describeRow)).toEqual(["day:2026-12-05", "inline:1", "2:start", "inline:3"]);
    expect(rowIndexOf(rows, 1)).toBe(1);
    expect(rowIndexOf(rows, 3)).toBe(3);
  });
});
