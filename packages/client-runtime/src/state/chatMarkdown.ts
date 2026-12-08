import type { Image, ImageReference, Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

/** Raw HTML that can load something: these become text. */
const MEDIA_HTML = /<\s*\/?\s*(?:img|image|video|audio|source|picture|iframe|embed|object|svg)\b/iu;

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Text that reads the same in Markdown: every punctuation mark escaped, lines joined. */
function escapeText(text: string): string {
  return text.replace(/\s+/gu, " ").replace(/[\\`*_{}[\]()<>#+\-.!|~&$:]/gu, "\\$&");
}

/** A link destination that cannot end early or break the line. */
function escapeDestination(url: string): string {
  return `<${url.replace(/[\\<>]/gu, "\\$&").replace(/[\r\n]/gu, "")}>`;
}

function readable(text: string | null | undefined, fallback: string): string {
  const trimmed = (text ?? "").trim();
  return trimmed === "" ? fallback : trimmed;
}

function imageText(node: Image): string {
  const label = escapeText(readable(node.alt, readable(node.url, "image")));
  return node.url.trim() === "" ? label : `[${label}](${escapeDestination(node.url)})`;
}

function referenceText(node: ImageReference): string {
  const label = escapeText(readable(node.alt, readable(node.label, "image")));
  // A full reference keeps its definition, so the link still goes where the image pointed.
  return `[${label}][${node.label ?? node.identifier}]`;
}

function collect(node: Nodes, edits: Array<Edit>): void {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== undefined && end !== undefined) {
    if (node.type === "image") return void edits.push({ start, end, text: imageText(node) });
    if (node.type === "imageReference") {
      return void edits.push({ start, end, text: referenceText(node) });
    }
    if (node.type === "html" && MEDIA_HTML.test(node.value)) {
      return void edits.push({ start, end, text: node.value.replace(/</gu, "&lt;") });
    }
  }
  if ("children" in node) for (const child of node.children) collect(child, edits);
}

function rewrite(markdown: string): { readonly text: string; readonly changed: boolean } {
  const edits: Array<Edit> = [];
  collect(parser.parse(markdown) as Root, edits);
  if (edits.length === 0) return { text: markdown, changed: false };
  let text = markdown;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return { text, changed: true };
}

/** Past this many `[`, a parse can take seconds; the text gets the linear fallback instead. */
const MAX_BRACKETS = 256;
const MAX_PARSED_LENGTH = 40_000;
const MAX_PASSES = 3;
const MEDIA_HTML_ALL = new RegExp(MEDIA_HTML.source, "giu");

/** A `![` no odd run of backslashes escapes. */
const IMAGE_OPEN = /(?:^|[^\\])(?:\\\\)*!\[/u;

/**
 * Whether text could hold an image or media HTML at all: an unescaped `![` or a media tag. False
 * for nearly every message, found in one linear scan.
 */
export function chatMarkdownMayHaveMedia(markdown: string): boolean {
  return IMAGE_OPEN.test(markdown) || MEDIA_HTML.test(markdown);
}

/**
 * Every `![` that a parser could read as an image, escaped: one already escaped by an odd run of
 * backslashes stays, an even run gets one more. Media HTML opens as text. Linear, and blind to
 * code, where it adds visible backslashes: a fallback, not the usual path.
 */
export function chatEscapeMedia(markdown: string): string {
  return markdown
    .replace(/(\\*)!(?=\[)/gu, (_match, slashes: string) =>
      slashes.length % 2 === 1 ? `${slashes}!` : `${slashes}\\!`,
    )
    .replace(MEDIA_HTML_ALL, (tag) => tag.replace("<", "&lt;"));
}

function countBrackets(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) if (text[index] === "[") count += 1;
  return count;
}

/**
 * How `chatMarkdownWithoutMedia` treats a text: as it is when nothing could load, escaped in one
 * linear pass when a parse could take seconds, else parsed.
 */
export function chatMarkdownMediaPlan(markdown: string): "unchanged" | "escape" | "parse" {
  if (!chatMarkdownMayHaveMedia(markdown)) return "unchanged";
  if (markdown.length > MAX_PARSED_LENGTH || countBrackets(markdown) > MAX_BRACKETS) {
    return "escape";
  }
  return "parse";
}

/**
 * Markdown whose images and media HTML are links or text that load nothing until clicked: a
 * group AI's reply comes from someone else's computer. Follows a CommonMark + GFM parse, so code
 * and escapes count as the renderer counts them; text too large to parse quickly is escaped.
 */
export function chatMarkdownWithoutMedia(markdown: string): string {
  const plan = chatMarkdownMediaPlan(markdown);
  if (plan === "unchanged") return markdown;
  if (plan === "escape") return chatEscapeMedia(markdown);
  let text = markdown;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const next = rewrite(text);
    if (!next.changed) return text;
    text = next.text;
  }
  return chatEscapeMedia(text);
}
