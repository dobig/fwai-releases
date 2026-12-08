import {
  chatEscapeMedia,
  chatMarkdownMayHaveMedia,
  chatMarkdownWithoutMedia,
} from "@t3tools/client-runtime/state/chat";
import type { Element, Root, RootContent } from "hast";

import { type WordsHastOptions, wordsHast } from "../../markdown/wordsHast";

const MEDIA_TAGS = new Set([
  "img",
  "image",
  "video",
  "audio",
  "source",
  "track",
  "picture",
  "iframe",
  "embed",
  "object",
]);
const LOADING_PROPERTIES = ["src", "srcSet", "poster", "data", "href"] as const;

/** The options `ChatMarkdown` parses with for `<ChatMarkdown parseRawHtml={false} />`. */
function chatMarkdownOptions(math: boolean): WordsHastOptions {
  return { math, breaks: false, escapeHtml: true, insights: false, extensions: {} };
}

function loads(element: Element): boolean {
  if (MEDIA_TAGS.has(element.tagName)) return true;
  // An `a` only navigates; anything else with a source would fetch it.
  return (
    element.tagName !== "a" &&
    LOADING_PROPERTIES.some((name) => element.properties[name] !== undefined)
  );
}

function hasMedia(node: Root | RootContent): boolean {
  if (node.type === "element" && loads(node)) return true;
  return "children" in node && node.children.some(hasMedia);
}

/** Whether `ChatMarkdown`'s own parser would put anything that loads into this text. */
export function chatMarkdownLoadsMedia(text: string, math: boolean): boolean {
  return hasMedia(wordsHast(text, chatMarkdownOptions(math)));
}

export type SafeChatMarkdown =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "plain"; readonly text: string };

/**
 * A group AI's reply ready for `ChatMarkdown`, with nothing in it that loads. The shared rewrite
 * follows CommonMark, and ChatMarkdown's parser adds directives, `$$`/`\[` math and indented-code
 * recovery, so anything that may still hold media is checked with that parser itself: escaped,
 * then broken apart, and as a last resort shown as plain text.
 */
export function safeChatMarkdown(text: string, math: boolean): SafeChatMarkdown {
  if (!chatMarkdownMayHaveMedia(text)) return { kind: "markdown", text };
  const rewritten = chatMarkdownWithoutMedia(text);
  if (!chatMarkdownMayHaveMedia(rewritten) || !chatMarkdownLoadsMedia(rewritten, math)) {
    return { kind: "markdown", text: rewritten };
  }
  // Every `![` is now behind an odd run of backslashes: no parser reads an image there.
  const escaped = chatEscapeMedia(rewritten);
  if (!chatMarkdownMayHaveMedia(escaped) || !chatMarkdownLoadsMedia(escaped, math)) {
    return { kind: "markdown", text: escaped };
  }
  const broken = escaped.replaceAll("![", "! [");
  if (!chatMarkdownMayHaveMedia(broken) || !chatMarkdownLoadsMedia(broken, math)) {
    return { kind: "markdown", text: broken };
  }
  return { kind: "plain", text };
}
