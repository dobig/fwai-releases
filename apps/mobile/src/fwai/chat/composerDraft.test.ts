import { describe, expect, it } from "vite-plus/test";

import {
  chatComposerTokens,
  fwaiTokensJson,
  initialChatComposerRanges,
} from "./chatComposerTokens";
import { composerDraftReducer, EMPTY_COMPOSER_DRAFT } from "./composerDraft";

describe("composerDraftReducer", () => {
  it("leaves no caret move behind after sending, so the next message types normally", () => {
    // A mention picked at the start of the draft moves the caret, then the person sends.
    const picked = composerDraftReducer(EMPTY_COMPOSER_DRAFT, {
      type: "insert",
      text: "@alice ",
      caret: 7,
    });
    expect(picked.selection).toEqual({ start: 7, end: 7 });
    const sent = composerDraftReducer(picked, { type: "clear" });
    expect(sent.selection).toBeUndefined();
    const typed = composerDraftReducer(sent, { type: "change", text: "H" });
    expect(typed).toMatchObject({ text: "H", caret: 1, selection: undefined });
  });

  it("drops a pending caret move once the person types", () => {
    const picked = composerDraftReducer(EMPTY_COMPOSER_DRAFT, {
      type: "insert",
      text: "hi @bob ",
      caret: 8,
    });
    const typed = composerDraftReducer(picked, { type: "change", text: "hi @bob o" });
    expect(typed).toMatchObject({ caret: 9, selection: undefined });
  });

  it("keeps the picker closed only for the draft it was closed at", () => {
    const open = composerDraftReducer(EMPTY_COMPOSER_DRAFT, {
      type: "insert",
      text: "@",
      caret: 1,
    });
    const closed = composerDraftReducer(open, { type: "dismiss" });
    expect(closed.dismissed).toBe("1:@");
    const reopened = composerDraftReducer(closed, { type: "insert", text: "@ @", caret: 3 });
    expect(reopened.dismissed).toBeNull();
  });
});

describe("chat composer tokens", () => {
  const group = [{ userId: "u1", username: "Alice", kind: "user" as const }];

  it("leaves the editor its own tokens only when the chat passes none", () => {
    expect(fwaiTokensJson(undefined)).toBeUndefined();
    expect(fwaiTokensJson([])).toBe("[]");
  });

  it("marks a group member's @name as one highlight without an icon, not a file chip", () => {
    const tokens = chatComposerTokens(
      initialChatComposerRanges("@Alice hi", group, false),
      "#0a84ff",
    );
    expect(tokens).toEqual([
      {
        type: "chat-mention",
        source: "@Alice",
        start: 0,
        end: 6,
        label: "@Alice",
        detail: "",
        accent: "#0a84ff",
        iconUri: null,
        tintsIcon: false,
      },
    ]);
    expect(JSON.parse(fwaiTokensJson(tokens)!)).not.toContainEqual(
      expect.objectContaining({ type: "mention" }),
    );
  });

  it("marks a name the draft ends with only for an edit of a sent message", () => {
    expect(initialChatComposerRanges("thanks @Alice", group, false)).toEqual([]);
    expect(initialChatComposerRanges("thanks @Alice", group, true)).toMatchObject([
      { start: 7, end: 13, source: "@Alice" },
    ]);
  });
});
