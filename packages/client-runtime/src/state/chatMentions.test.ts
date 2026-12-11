import { CHAT_MENTIONS_MAX } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chatComposerMentionRanges,
  chatInsertMention,
  chatMentionMatches,
  chatMentionRanges,
  chatMentionQueryAt,
  chatMentionsIn,
} from "./chatMentions.ts";

const people = [
  { userId: "u1", username: "al" },
  { userId: "u2", username: "alice" },
];

describe("chatMentionQueryAt", () => {
  it("finds the @word ending at the caret, also right after CJK text", () => {
    expect(chatMentionQueryAt("hi @al", 6)).toEqual({ start: 3, text: "al" });
    expect(chatMentionQueryAt("@", 1)).toEqual({ start: 0, text: "" });
    expect(chatMentionQueryAt("请@al", 4)).toEqual({ start: 1, text: "al" });
  });

  it("ignores an email-like @ and a word already finished", () => {
    expect(chatMentionQueryAt("mail me@x", 9)).toBeNull();
    expect(chatMentionQueryAt("@al done", 8)).toBeNull();
    expect(chatMentionQueryAt("@alice，", 7)).toBeNull();
  });
});

describe("chatMentionMatches and chatInsertMention", () => {
  it("filters by prefix and replaces the typed query", () => {
    expect(chatMentionMatches(people, "ali").map((it) => it.userId)).toEqual(["u2"]);
    const query = chatMentionQueryAt("请@ali帮忙", 5)!;
    expect(chatInsertMention("请@ali帮忙", 5, query, "alice")).toEqual({
      text: "请@alice 帮忙",
      caret: 8,
    });
  });
});

describe("chatMentionsIn", () => {
  it("finds typed names before Latin or Chinese punctuation", () => {
    expect(chatMentionsIn("@alice, can you look?", people)).toEqual([{ kind: "user", id: "u2" }]);
    expect(chatMentionsIn("@alice，帮我看下", people)).toEqual([{ kind: "user", id: "u2" }]);
    expect(chatMentionsIn("thanks @alice.", people)).toEqual([{ kind: "user", id: "u2" }]);
    expect(chatMentionsIn("@al and @alice", people)).toEqual([
      { kind: "user", id: "u1" },
      { kind: "user", id: "u2" },
    ]);
  });

  it("ignores case, as a capitalized @Alice at the start of a sentence", () => {
    expect(chatMentionsIn("@Alice please look", people)).toEqual([{ kind: "user", id: "u2" }]);
  });

  it("stops at what one message may carry", () => {
    const many = Array.from({ length: CHAT_MENTIONS_MAX + 5 }, (_, index) => ({
      userId: `u${index}`,
      username: `p${index}`,
    }));
    const body = many.map((person) => `@${person.username}`).join(" ");
    expect(chatMentionsIn(body, many)).toHaveLength(CHAT_MENTIONS_MAX);
  });

  it("finds a name without a space before it, never inside an email", () => {
    expect(chatMentionsIn("请@alice看下", people)).toEqual([{ kind: "user", id: "u2" }]);
    expect(chatMentionsIn("email al@alice.dev", people)).toEqual([]);
    expect(chatMentionsIn("@alicex", people)).toEqual([]);
  });
});

describe("chatMentionsIn with AIs", () => {
  const candidates = [
    { userId: "b1", username: "Reviewer", kind: "bot" as const },
    { userId: "b2", username: "Builder", kind: "bot" as const, disabled: true },
    { userId: "u2", username: "alice", kind: "user" as const },
  ];

  it("turns a typed @name into an AI mention, ignoring case, paused ones included", () => {
    expect(chatMentionsIn("@reviewer and @BUILDER, ask @alice", candidates)).toEqual([
      { kind: "bot", id: "b1" },
      { kind: "bot", id: "b2" },
      { kind: "user", id: "u2" },
    ]);
  });

  it("keeps an AI and a person apart even when their ids match", () => {
    expect(
      chatMentionsIn("@Reviewer @rev", [
        { userId: "x", username: "Reviewer", kind: "bot" },
        { userId: "x", username: "rev", kind: "user" },
      ]),
    ).toEqual([
      { kind: "bot", id: "x" },
      { kind: "user", id: "x" },
    ]);
  });
});

describe("chatMentionsIn with overlapping names", () => {
  it("lets the longest name take its text, so @PR Reviewer does not also wake PR", () => {
    const candidates = [
      { userId: "b1", username: "PR", kind: "bot" as const },
      { userId: "b2", username: "PR Reviewer", kind: "bot" as const },
    ];
    expect(chatMentionsIn("@PR Reviewer look", candidates)).toEqual([{ kind: "bot", id: "b2" }]);
    expect(chatMentionsIn("@PR Reviewer and @PR", candidates)).toEqual([
      { kind: "bot", id: "b1" },
      { kind: "bot", id: "b2" },
    ]);
  });
});

describe("chatMentionRanges", () => {
  const offsets = (ranges: ReadonlyArray<{ start: number; end: number; source: string }>) =>
    ranges.map(({ start, end, source }) => ({ start, end, source }));

  it("finds where each mention stands, with its text as typed", () => {
    expect(offsets(chatMentionRanges("hi @Alice and @al", people))).toEqual([
      { start: 3, end: 9, source: "@Alice" },
      { start: 14, end: 17, source: "@al" },
    ]);
  });

  it("marks only as many people as one message may carry", () => {
    const many = Array.from({ length: CHAT_MENTIONS_MAX + 5 }, (_, index) => ({
      userId: `u${index}`,
      username: `p${index}`,
    }));
    const body = many.map((person) => `@${person.username}`).join(" ");
    const ranges = chatMentionRanges(body, many);
    expect(ranges).toHaveLength(CHAT_MENTIONS_MAX);
    expect(ranges.map((range) => range.candidate.userId)).toEqual(
      chatMentionsIn(body, many).map((mention) => mention.id),
    );
  });
});

describe("chatComposerMentionRanges", () => {
  it("waits for a name at the very end until it is confirmed", () => {
    expect(chatComposerMentionRanges("hi @alice", people, [])).toEqual([]);
    const confirmed = chatComposerMentionRanges("hi @alice ", people, []);
    expect(offsets(confirmed)).toEqual([{ start: 3, end: 9, source: "@alice" }]);
    expect(offsets(chatComposerMentionRanges("hi @alice", people, confirmed))).toEqual([
      { start: 3, end: 9, source: "@alice" },
    ]);
    expect(chatComposerMentionRanges("hi @alicex", people, confirmed)).toEqual([]);
  });

  it("leaves anything that is not a member or AI of the group as text", () => {
    for (const body of ["@bob ", "@src/a.ts ", "[a.md](a.md) ", "$skill ", "mail@alice "]) {
      expect(chatComposerMentionRanges(body, people, [])).toEqual([]);
    }
    expect(chatComposerMentionRanges("@alice ", [], [])).toEqual([]);
  });

  function offsets(ranges: ReadonlyArray<{ start: number; end: number; source: string }>) {
    return ranges.map(({ start, end, source }) => ({ start, end, source }));
  }
});
