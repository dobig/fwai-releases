import { chatMarkdownWithoutMedia } from "@t3tools/client-runtime/state/chat";
import { describe, expect, it, vi } from "vite-plus/test";

const parses = vi.hoisted(() => ({ count: 0 }));
vi.mock(import("../../markdown/wordsHast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    wordsHast: (...args: Parameters<typeof actual.wordsHast>) => {
      parses.count += 1;
      return actual.wordsHast(...args);
    },
  };
});

const { chatMarkdownLoadsMedia, safeChatMarkdown } = await import("./fwaiChatMarkdownSafety");

/** Texts ChatMarkdown's parser reads differently from CommonMark, each hiding a live image. */
const BYPASSES = {
  directive: ':codex-followup[hi]{prompt="`"} ![leak](https://evil.test/dir1.png) `',
  mathFence: "$$\n```\n$$\n![leak](https://evil.test/mathfence.png)\n```",
  texFence: "\\[\n```\n\\]\n![leak](https://evil.test/texfence.png)\n```",
  // Six spaces after the marker: indented code to CommonMark, recovered to inline by words.
  listIndent: "-      ![leak](https://evil.test/list5.png)",
};

describe("safeChatMarkdown", () => {
  it.each(Object.entries(BYPASSES))(
    "V8: %s gets past the CommonMark rewrite but not past ChatMarkdown's own parser",
    (_name, text) => {
      // The shared rewrite alone leaves media ChatMarkdown would load.
      expect(chatMarkdownLoadsMedia(chatMarkdownWithoutMedia(text), true)).toBe(true);
      const safe = safeChatMarkdown(text, true);
      expect(safe.kind).toBe("markdown");
      expect(chatMarkdownLoadsMedia(safe.text, true)).toBe(false);
      expect(chatMarkdownLoadsMedia(safe.text, false)).toBe(false);
      expect(safe.text).toContain("evil.test");
    },
  );

  it("V8: the five-space list from review loads nothing either", () => {
    const text = "-     ![leak](https://evil.test/list5.png)";
    expect(chatMarkdownLoadsMedia(safeChatMarkdown(text, true).text, true)).toBe(false);
  });

  it("leaves ordinary replies, links and code untouched, and skips the parse", () => {
    const text = "**Done.** See [the PR](https://x.test/1) and `![not an image](u)`.";
    expect(safeChatMarkdown("Plain **reply** [link](https://x.test)", true)).toEqual({
      kind: "markdown",
      text: "Plain **reply** [link](https://x.test)",
    });
    expect(safeChatMarkdown(text, true)).toEqual({ kind: "markdown", text });
  });

  it("V9: parses with ChatMarkdown's parser only when something unescaped could still load", () => {
    parses.count = 0;
    safeChatMarkdown("Plain **reply** [link](https://x.test) `code`", true);
    safeChatMarkdown(`${"[".repeat(8000)}![a](https://e.test/1.png)${"]".repeat(8000)}`, true);
    safeChatMarkdown("Look: ![chart](https://e.test/c.png)", true);
    expect(parses.count).toBe(0);
    // CommonMark keeps this `![` as code, so ChatMarkdown's parser is asked once; the escape
    // that follows needs no second parse.
    const safe = safeChatMarkdown(BYPASSES.listIndent, true);
    expect(parses.count).toBe(1);
    expect(chatMarkdownLoadsMedia(safe.text, true)).toBe(false);
  });
});
