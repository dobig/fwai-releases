import { describe, expect, it } from "vite-plus/test";
import { effectiveHiddenNavigationTabs, visibleNavigationTabs } from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    const off = ["focus"]; // fwai: Focus, off by default
    const hidden = effectiveHiddenNavigationTabs(
      ["usage", "pullRequests", ...off], // fwai: Focus
      "threads",
      "pullRequests",
      [],
    );
    expect(visibleNavigationTabs(undefined, hidden, [])).toEqual([
      "threads",
      "messages", // fwai: chat
      "inbox", // fwai:
      "issues",
    ]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues", ...off], "issues", "issues", []); // fwai: Focus
    expect(visibleNavigationTabs(undefined, activeHidden, [])).toEqual([
      "threads",
      "messages", // fwai: chat
      "inbox", // fwai:
      "pullRequests",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests", ...off], "threads", "issues", []), // fwai: Focus
        [],
      ),
    ).toEqual(["threads", "messages", "inbox", "usage"]); // fwai: chat, Inbox
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(off, "threads", "issues", []),
        [],
      ), // fwai: Focus
    ).toEqual(["threads", "messages", "inbox", "issues"]); // fwai: chat, Inbox, the bar holds four
  });
});
