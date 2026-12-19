import { describe, expect, it } from "@effect/vitest";

import { chatReplyTap } from "./fwaiChatReplyTap.ts";

const writable = { canSend: true };
const message = (seq: number, authorKind: "user" | "bot" | "system" = "user") => ({
  seq,
  authorKind,
  recalled: undefined,
});

describe("chatReplyTap", () => {
  it("answers A, switches to B, then stops on B", () => {
    let replyingTo: number | undefined;
    const tap = (seq: number) => {
      const action = chatReplyTap({
        summary: writable,
        message: message(seq),
        selfUserId: "me",
        replyingTo,
      });
      replyingTo = action === "reply" ? seq : action === "cancel" ? undefined : replyingTo;
      return action;
    };
    expect(tap(1)).toBe("reply");
    expect(replyingTo).toBe(1);
    expect(tap(2)).toBe("reply");
    expect(replyingTo).toBe(2);
    expect(tap(2)).toBe("cancel");
    expect(replyingTo).toBeUndefined();
  });

  it("answers people's and AIs' messages, never system notes or recalled ones", () => {
    const input = { summary: writable, selfUserId: "me", replyingTo: undefined };
    expect(chatReplyTap({ ...input, message: message(1, "bot") })).toBe("reply");
    expect(chatReplyTap({ ...input, message: message(1, "system") })).toBe("none");
    expect(
      chatReplyTap({
        ...input,
        message: {
          ...message(1),
          recalled: { userId: "me", username: null, at: "2026-12-18T00:00:00.000Z" },
        },
      }),
    ).toBe("none");
  });

  it("does nothing where one cannot write or is not signed in", () => {
    const input = { message: message(1), replyingTo: 1 };
    expect(chatReplyTap({ ...input, summary: { canSend: false }, selfUserId: "me" })).toBe("none");
    expect(chatReplyTap({ ...input, summary: writable, selfUserId: null })).toBe("none");
  });
});
