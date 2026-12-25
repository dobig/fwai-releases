import { describe, expect, it } from "vite-plus/test";

import { chatComposerInsetEstimate, chatListLanded } from "./chatLanding";

describe("chatListLanded", () => {
  const at = (distanceFromEnd: number, isFollowingEnd = true, searchWindow = false) =>
    chatListLanded({ ready: true, distanceFromEnd, isFollowingEnd, searchWindow });

  it("waits while rows measured in still leave the list short of its end", () => {
    expect(at(240)).toBe(false);
    expect(
      chatListLanded({
        ready: false,
        distanceFromEnd: 0,
        isFollowingEnd: true,
        searchWindow: false,
      }),
    ).toBe(false);
  });

  it("shows at the end, after the reader scrolls away, or for a search window", () => {
    expect(at(2)).toBe(true);
    expect(at(240, false)).toBe(true);
    expect(at(240, true, true)).toBe(true);
  });
});

describe("chatComposerInsetEstimate", () => {
  it("reserves a one-line composer, the bottom inset and the gap above it", () => {
    expect(chatComposerInsetEstimate(34)).toBe(56 + 34 + 16);
  });
});
