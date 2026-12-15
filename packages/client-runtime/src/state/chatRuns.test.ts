// oxlint-disable effecttsgo/global-date -- Local wall-clock fixtures, so the tests hold in any time zone.
import type { ChatMessage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chatMentionSpans, chatMentionTargets } from "./chatMentions.ts";
import {
  chatDayKey,
  chatDayLabel,
  chatMessageRuns,
  chatSystemRun,
  chatTimelineEntries,
} from "./chatRuns.ts";

/** A local wall-clock time, so the tests hold in any time zone. */
const at = (day: number, hour: number, minute: number, second = 0) =>
  new Date(2026, 11, day, hour, minute, second).toISOString();

let seq = 0;
const message = (
  authorId: string,
  createdAt: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage => ({
  conversationId: "g1",
  seq: ++seq,
  authorKind: "user",
  authorId,
  authorUsername: authorId,
  clientMessageId: null,
  body: "hi",
  mentions: [],
  replyToSeq: null,
  createdAt,
  ...extra,
});
const system = (createdAt: string) =>
  message("alice", createdAt, { authorKind: "system", authorUsername: null });

describe("chatMessageRuns", () => {
  it("joins one person's messages up to five minutes apart, not past that", () => {
    expect(
      chatMessageRuns([
        message("alice", at(5, 10, 0)),
        message("alice", at(5, 10, 5)),
        message("alice", at(5, 10, 10, 1)),
        message("bob", at(5, 10, 11)),
      ]),
    ).toEqual([true, false, true, true]);
  });

  it("starts a run on a new day even a minute later", () => {
    expect(
      chatMessageRuns([message("alice", at(5, 23, 59, 30)), message("alice", at(6, 0, 0, 30))]),
    ).toEqual([true, true]);
  });

  it("never joins AI replies, or anything after a system message or recall note", () => {
    expect(
      chatMessageRuns([
        message("bot1", at(5, 10, 0), { authorKind: "bot" }),
        message("bot1", at(5, 10, 1), { authorKind: "bot" }),
        message("alice", at(5, 10, 2)),
        system(at(5, 10, 2)),
        message("alice", at(5, 10, 3)),
        message("alice", at(5, 10, 3), {
          recalled: { userId: "alice", username: "alice", at: at(5, 10, 4) },
        }),
        message("alice", at(5, 10, 4)),
      ]),
    ).toEqual([true, true, true, true, true, true, true]);
  });
});

describe("chatSystemRun and chatTimelineEntries", () => {
  it("joins system messages in a row on one day, but not a recall note", () => {
    const messages = [
      system(at(5, 9, 0)),
      system(at(5, 9, 1)),
      system(at(5, 9, 2)),
      message("alice", at(5, 9, 3), {
        authorKind: "system",
        recalled: { userId: "alice", username: "alice", at: at(5, 9, 3) },
      }),
    ];
    expect(chatSystemRun(messages, 0)).toBe(3);
    expect(chatSystemRun(messages, 3)).toBe(0);
  });

  it("puts a day divider before each new day and a system run on one row", () => {
    const entries = chatTimelineEntries([
      system(at(4, 9, 0)),
      system(at(4, 9, 1)),
      message("alice", at(4, 9, 2)),
      message("alice", at(5, 9, 0)),
      message("alice", at(5, 9, 1)),
    ]);
    expect(
      entries.map((entry) =>
        entry.kind === "day"
          ? `day:${entry.key}`
          : entry.kind === "system"
            ? `system:${entry.messages.length}`
            : `message:${entry.startsRun}`,
      ),
    ).toEqual([
      "day:2026-12-04",
      "system:2",
      "message:true",
      "day:2026-12-05",
      "message:true",
      "message:false",
    ]);
  });
});

describe("chatDayKey and chatDayLabel", () => {
  it("keys by the local calendar day", () => {
    expect(chatDayKey(at(5, 0, 0))).toBe("2026-12-05");
    expect(chatDayKey(at(5, 23, 59))).toBe("2026-12-05");
  });

  it("says today and yesterday, else the date, with the year only for another year", () => {
    const now = Date.parse(at(6, 8, 0));
    expect(chatDayLabel(at(6, 0, 1), now)).toBe("Today");
    expect(chatDayLabel(at(5, 23, 59), now)).toBe("Yesterday");
    expect(chatDayLabel(at(3, 12, 0), now, undefined, "en-US")).toBe("Thu, Dec 3");
    expect(chatDayLabel(new Date(2025, 11, 3, 12).toISOString(), now, undefined, "en-US")).toBe(
      "Wed, Dec 3, 2025",
    );
  });
});

describe("chatMentionSpans", () => {
  const members = [
    { userId: "u-alice", username: "alice" },
    { userId: "u-me", username: "me" },
  ];
  const bots = [{ id: "b1", name: "PR Reviewer" }];

  it("cuts the text at the message's own mentions and marks the reader", () => {
    const targets = chatMentionTargets(
      [
        { kind: "user", id: "u-alice" },
        { kind: "user", id: "u-me" },
        { kind: "bot", id: "b1" },
      ],
      members,
      bots,
    );
    expect(
      chatMentionSpans(
        "Ask @PR Reviewer, @alice and @me. mail@alice stays, so does @bob",
        targets,
        "u-me",
      ),
    ).toEqual([
      { kind: "text", text: "Ask " },
      { kind: "mention", text: "@PR Reviewer", mention: { kind: "bot", id: "b1" }, self: false },
      { kind: "text", text: ", " },
      { kind: "mention", text: "@alice", mention: { kind: "user", id: "u-alice" }, self: false },
      { kind: "text", text: " and " },
      { kind: "mention", text: "@me", mention: { kind: "user", id: "u-me" }, self: true },
      { kind: "text", text: ". mail@alice stays, so does @bob" },
    ]);
  });

  it("leaves text alone without mentions, and drops ones whose name is unknown", () => {
    expect(chatMentionTargets([{ kind: "user", id: "u-gone" }], members, bots)).toEqual([]);
    expect(chatMentionSpans("plain @alice", [], null)).toEqual([
      { kind: "text", text: "plain @alice" },
    ]);
  });
});
