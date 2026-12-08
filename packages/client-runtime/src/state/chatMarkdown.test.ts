import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import {
  chatEscapeMedia,
  chatMarkdownMayHaveMedia,
  chatMarkdownMediaPlan,
  chatMarkdownWithoutMedia,
} from "./chatMarkdown.ts";

const parser = unified().use(remarkParse).use(remarkGfm);

/** What a CommonMark + GFM renderer would load or link, and the text it would show. */
function rendered(markdown: string) {
  const images: Array<string> = [];
  const links: Array<{ readonly url: string; readonly text: string }> = [];
  const html: Array<string> = [];
  const textOf = (node: Nodes): string =>
    "value" in node ? node.value : "children" in node ? node.children.map(textOf).join("") : "";
  const walk = (node: Nodes) => {
    if (node.type === "image" || node.type === "imageReference") images.push(node.type);
    if (node.type === "html") html.push(node.value);
    if (node.type === "link") links.push({ url: node.url, text: textOf(node) });
    if ("children" in node) node.children.forEach(walk);
  };
  walk(parser.parse(markdown) as Nodes);
  return { images, links, html, text: textOf(parser.parse(markdown) as Nodes) };
}

const safe = (markdown: string) => rendered(chatMarkdownWithoutMedia(markdown));

describe("chatMarkdownWithoutMedia", () => {
  it("turns images into links named by their alt text", () => {
    const out = safe('See ![chart](https://x.test/a.png) and ![clip](https://x.test/b.mp4 "t")');
    expect(out.images).toEqual([]);
    expect(out.links).toEqual([
      { url: "https://x.test/a.png", text: "chart" },
      { url: "https://x.test/b.mp4", text: "clip" },
    ]);
  });

  it("V1: an even run of backslashes does not escape the image", () => {
    const out = safe("\\\\![a](https://evil.test/1.png)");
    expect(out.images).toEqual([]);
    expect(out.links).toEqual([{ url: "https://evil.test/1.png", text: "a" }]);
    // An odd run escapes the bang: what is left is a plain link, as written.
    expect(chatMarkdownWithoutMedia("\\![a](https://x.test/2.png)")).toBe(
      "\\![a](https://x.test/2.png)",
    );
  });

  it("V1: backtick runs pair only with runs of the same length", () => {
    // Two backticks before, one after: no code span, so the image is live.
    expect(safe("``![a](https://evil.test/1.png)`").images).toEqual([]);
    // A real code span with a lone backtick inside keeps its text as written.
    const code = "`` a ` ![b](https://x.test/b.png) ``";
    expect(chatMarkdownWithoutMedia(code)).toBe(code);
    expect(chatMarkdownWithoutMedia(`${code} ![c](https://evil.test/c.png)`)).toContain(
      "[c](<https://evil.test/c.png>)",
    );
  });

  it("V1: a line of inline code is not a fence that hides the rest", () => {
    const out = safe("```inline```\n![a](https://evil.test/1.png)");
    expect(out.images).toEqual([]);
    const fenced = "```md\n![kept](https://x.test/k.png)\n```\n![after](https://evil.test/2.png)";
    expect(chatMarkdownWithoutMedia(fenced)).toContain("![kept](https://x.test/k.png)");
    expect(safe(fenced).images).toEqual([]);
  });

  it("V1: empty alt, parentheses, line breaks and references keep readable text", () => {
    expect(safe("![](https://x.test/a.png)").links).toEqual([
      { url: "https://x.test/a.png", text: "https://x.test/a.png" },
    ]);
    expect(safe("![p](<https://x.test/a(1).png>)").links).toEqual([
      { url: "https://x.test/a(1).png", text: "p" },
    ]);
    expect(safe("![two\nlines](https://x.test/a.png)").links).toEqual([
      { url: "https://x.test/a.png", text: "two lines" },
    ]);
    const reference = safe("![][ref]\n\n[ref]: https://evil.test/r.png");
    expect(reference.images).toEqual([]);
    // A reference link to the same definition, named by its label.
    expect(chatMarkdownWithoutMedia("![][ref]\n\n[ref]: https://evil.test/r.png")).toBe(
      "[ref][ref]\n\n[ref]: https://evil.test/r.png",
    );
    expect(reference.text.trim()).toBe("ref");
    expect(safe("![]()").text.trim()).toBe("image");
  });

  it("turns raw media HTML into text and leaves code and links alone", () => {
    const out = safe('<img src="https://evil.test/i.png">\n\nhi <video src=x></video>');
    expect(out.html).toEqual([]);
    const plain = "`![inline](https://x.test/a.png)` [link](https://x.test) **bold**";
    expect(chatMarkdownWithoutMedia(plain)).toBe(plain);
  });

  it("V8: the linear fallback escapes by backslash parity, never un-escaping a bang", () => {
    expect(chatEscapeMedia("![a](https://e.test/1.png)")).toBe("\\![a](https://e.test/1.png)");
    // Already escaped: left alone, where adding one more would make a live image.
    expect(chatEscapeMedia("\\![a](https://e.test/1.png)")).toBe("\\![a](https://e.test/1.png)");
    expect(chatEscapeMedia("\\\\![a](https://e.test/1.png)")).toBe(
      "\\\\\\![a](https://e.test/1.png)",
    );
    for (const text of ["![a](u)", "\\![a](u)", "\\\\![a](u)"]) {
      expect(rendered(chatEscapeMedia(text)).images).toEqual([]);
    }
    expect(chatEscapeMedia('<img src="https://e.test/i.png">')).toBe(
      '&lt;img src="https://e.test/i.png">',
    );
  });

  it("V9: passes text with nothing that could load through without parsing it", () => {
    const plain = "word [link](https://x.test) `code` \\![escaped](u) ".repeat(30_000);
    expect(chatMarkdownMediaPlan(plain)).toBe("unchanged");
    expect(chatMarkdownWithoutMedia(plain)).toBe(plain);
    expect(chatMarkdownMediaPlan("hi ![a](u)")).toBe("parse");
    expect(chatMarkdownMediaPlan('<video src="u">')).toBe("parse");
  });

  it("V9: escapes deeply bracketed or very long text in one pass instead of parsing it", () => {
    // One remark parse of this took 4.5 s.
    const text = `${"[".repeat(8000)}![a](https://e.test/1.png)${"]".repeat(8000)}`;
    expect(chatMarkdownMediaPlan(text)).toBe("escape");
    const out = chatMarkdownWithoutMedia(text);
    expect(chatMarkdownMayHaveMedia(out)).toBe(false);
    expect(out).toContain("\\![a](https://e.test/1.png)");
    expect(chatMarkdownMediaPlan(`${"x".repeat(50_000)} ![a](u)`)).toBe("escape");
  });
});
