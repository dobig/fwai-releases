import { mayContainMath, parseMarkdownWithMath } from "@t3tools/shared/markdownMath";

import { estimateTexWidthEm } from "./texWidth";

/** The parts of mdast this reads; math nodes come from remark-math. */
interface Node {
  readonly type: string;
  readonly position?: { readonly start: { offset?: number }; readonly end: { offset?: number } };
  readonly children?: ReadonlyArray<Node>;
  readonly value?: string;
  readonly ordered?: boolean | null;
  readonly start?: number | null;
}

/** Containers whose formulas can move; a table, heading or link keeps its formulas in place. */
const CONTAINERS = new Set(["root", "blockquote", "list", "listItem", "paragraph"]);
const WRAPPERS = new Set(["emphasis", "strong", "delete"]);
/** List markers and quote bars take this much width from a formula, per level. */
const INDENT_EM = 2;
/** Near the edge an estimate can be short; moving a formula that would fit costs less. */
const MARGIN = 0.9;
/** Rewritten top-level blocks, so a streaming reply redoes only the block that grew. */
const rewritten = new Map<string, string>();
const REWRITTEN_LIMIT = 200;

/**
 * enriched-markdown clips a formula in a sentence, list item or quote; only a top-level `$$` block
 * scrolls sideways. So each closed formula estimated wider than `widthEm` (ems of the text's font
 * size) moves to one, its text above and below, its list or quote continuing after it.
 */
export function markdownWithWideMathBlocks(markdown: string, widthEm: number): string {
  if (!mayContainMath(markdown) || !(widthEm > 0)) return markdown;
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const root = parseMarkdownWithMath(source) as Node;
  let output = "";
  let cursor = 0;
  for (const block of root.children ?? []) {
    if (!wideFormulaIn(source, block, [root], widthEm, 0)) continue;
    const lineStart = source.lastIndexOf("\n", start(block) - 1) + 1;
    output += source.slice(cursor, lineStart);
    const body = rewriteBlock(source.slice(lineStart, end(block)), widthEm);
    // A block that now opens with the formula leaves the paragraph above it.
    if (body.startsWith("$$") && output.trim() && !output.endsWith("\n\n")) output += "\n";
    output += body;
    cursor = end(block);
  }
  return cursor === 0 ? markdown : bom + output + source.slice(cursor);
}

/** One top-level block with its wide formulas moved out, each move read again from the rest. */
function rewriteBlock(text: string, widthEm: number): string {
  const key = `${widthEm}\u0000${text}`;
  const cached = rewritten.get(key);
  if (cached !== undefined) return cached;
  let rest = text;
  let done = "";
  for (let moved = 0; moved < 100; moved += 1) {
    const found = mayContainMath(rest)
      ? wideFormulaIn(rest, parseMarkdownWithMath(rest) as Node, [], widthEm, 0)
      : null;
    if (!found) break;
    const split = splitAround(rest, found);
    done += `${split.before}${split.before ? "\n\n" : ""}${split.block}\n\n`;
    rest = split.after;
  }
  const result = rest.trim() ? done + rest : done.trimEnd() + "\n";
  rewritten.set(key, result);
  if (rewritten.size > REWRITTEN_LIMIT) rewritten.delete(rewritten.keys().next().value!);
  return result;
}

function start(node: Node): number {
  return node.position?.start.offset ?? 0;
}

function end(node: Node): number {
  return node.position?.end.offset ?? 0;
}

/** The path to the first formula in `node` to move, from the document root. */
function wideFormulaIn(
  source: string,
  node: Node,
  path: Node[],
  widthEm: number,
  depth: number,
): Node[] | null {
  const here = [...path, node];
  if (node.type === "math" || node.type === "inlineMath") {
    return isMovable(source, here) && isWide(node.value ?? "", widthEm, depth) ? here : null;
  }
  if (!node.children || (!CONTAINERS.has(node.type) && !WRAPPERS.has(node.type))) return null;
  const inside = node.type === "blockquote" || node.type === "listItem" ? depth + 1 : depth;
  for (const child of node.children) {
    const found = wideFormulaIn(source, child, here, widthEm, inside);
    if (found) return found;
  }
  return null;
}

function isWide(tex: string, widthEm: number, depth: number): boolean {
  const available = Math.max(widthEm - depth * INDENT_EM, widthEm / 2) * MARGIN;
  return estimateTexWidthEm(tex) > available;
}

/** Whether the native parser reads this as a formula, and does not already draw it as a block. */
function isMovable(source: string, path: Node[]): boolean {
  const formula = path.at(-1);
  const parent = path.at(-2);
  if (!formula?.position || !parent) return false;
  if (formula.type === "math") return parent.type !== "root";
  const authored = source.slice(start(formula), end(formula));
  if (!/^\\[([]/.test(authored)) {
    // md4c opens `$` only after a space, punctuation or the line start, and closes it only before one.
    const run = /^\$+/.exec(authored)?.[0].length ?? 0;
    if (run > 2) return false;
    const before = source[start(formula) - 1];
    const after = source[end(formula)];
    if (before !== undefined && !/[\s\p{P}\p{S}]/u.test(before)) return false;
    if (after !== undefined && !/[\s\p{P}\p{S}]/u.test(after)) return false;
  }
  const display = /^(?:\$\$|\\\[)/.test(authored);
  if (!display || parent.type !== "paragraph" || path.at(-3)?.type !== "root") return true;
  // A top-level `$$` that starts or ends its line already stands alone as a block.
  const lineStart = source.lastIndexOf("\n", start(formula) - 1) + 1;
  const newline = source.indexOf("\n", end(formula));
  const lineEnd = newline === -1 || newline > end(parent) ? end(parent) : newline;
  const alone =
    !source.slice(Math.max(lineStart, start(parent)), start(formula)).trim() ||
    !source.slice(end(formula), lineEnd).trim();
  return !alone;
}

type Strip = (line: string) => string;

function stripQuote(line: string): string {
  return line.replace(/^ {0,3}> ?/, "");
}

/** Removes up to the item's content indent of leading spaces, as a continuation line has. */
function itemStrip(source: string, item: Node, outer: ReadonlyArray<Strip>): Strip {
  const lineStart = source.lastIndexOf("\n", start(item) - 1) + 1;
  const lead = outer.reduce((line, strip) => strip(line), source.slice(lineStart, start(item)));
  const marker = /^ *(?:[-+*]|\d{1,9}[.)])(?: {1,4}(?! )|\t)?/.exec(source.slice(start(item)));
  const width = lead.length + (marker?.[0].length ?? 2);
  return (line) => line.replace(new RegExp(`^ {0,${width}}`), "");
}

/** `text`'s first line as it is, and the rest with the prefixes of `strips` removed. */
function dedent(text: string, strips: ReadonlyArray<Strip>): string {
  if (strips.length === 0) return text;
  return text
    .split("\n")
    .map((line, index) =>
      index === 0 ? line : strips.reduce((value, strip) => strip(value), line),
    )
    .join("\n");
}

function join(first: string, second: string): string {
  if (!second.trim()) return first;
  const tail = second.replace(/^(?:[ \t]*\r?\n)+/, "");
  return first.trim() ? `${first.trimEnd()}\n\n${tail}` : tail;
}

function quote(text: string): string {
  if (!text.trim()) return "";
  return text
    .trimEnd()
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

function markerOf(source: string, wrapper: Node): string {
  const marker = source.slice(start(wrapper), start(wrapper) + 2);
  if (wrapper.type === "strong") return marker;
  if (wrapper.type === "delete") return marker === "~~" ? marker : "~";
  return marker[0] ?? "*";
}

function splitAround(source: string, path: Node[]) {
  const formula = path.at(-1)!;
  const strips: Strip[] = [];
  const stripsAt: Strip[][] = [];
  for (const node of path) {
    if (node.type === "blockquote") strips.push(stripQuote);
    if (node.type === "listItem") strips.push(itemStrip(source, node, strips));
    stripsAt.push([...strips]);
  }

  let cut = start(formula);
  const closers: string[] = [];
  for (let index = path.length - 2; index >= 0; index -= 1) {
    const node = path[index]!;
    if (!WRAPPERS.has(node.type)) break;
    const marker = markerOf(source, node);
    if (closers.length === 0 && !source.slice(start(node) + marker.length, cut).trim()) {
      cut = start(node);
    } else closers.push(marker);
  }
  const paragraph = path.find((node) => node.type === "paragraph");
  const opensParagraph = !paragraph || !source.slice(start(paragraph), cut).trim();
  const before =
    (opensParagraph
      ? withoutBareMarkers(source.slice(0, cut), start(path[1]!))
      : withoutUnderline(source.slice(0, cut).trimEnd())) + closers.join("");

  // One line, so no line of it can start a list or a heading; md4c joins lines anyway, so a TeX
  // comment would run on to the end.
  const tex = (formula.value ?? "")
    .replace(/(?<!\\)((?:\\\\)*)%[^\n]*/g, "$1")
    .replace(/\s*\n\s*/g, " ")
    .trim();
  const block = `$$ ${tex} $$`;

  let after = "";
  for (let index = path.length - 2; index >= 0; index -= 1) {
    const node = path[index]!;
    const child = path[index + 1]!;
    const strip = stripsAt[index]!;
    if (WRAPPERS.has(node.type)) {
      const marker = markerOf(source, node);
      const inner = after + dedent(source.slice(end(child), end(node) - marker.length), strip);
      after = inner.trim() ? `${marker}${inner.trimStart()}${marker}` : "";
    } else if (node.type === "paragraph") {
      after = asParagraphStart((after + dedent(source.slice(end(child), end(node)), strip)).trim());
    } else if (node.type === "list") {
      const items = renumber(dedent(source.slice(end(child), end(node)), strip), node, child);
      // An HTML comment, which draws nothing, keeps a list the item ended with from absorbing these.
      after = join(endsWithList(after) && items.trim() ? join(after, "\n<!-- -->") : after, items);
    } else if (node.type === "blockquote") {
      after = quote(join(after, dedent(source.slice(end(child), end(node)), strip)));
    } else {
      after = join(after, dedent(source.slice(end(child), end(node)), strip));
    }
  }
  if (path[0]?.type === "root") after = join(after, source.slice(end(path[0])));
  return { before, block, after };
}

/**
 * Text before a formula that opened its item or quote ends in a bare `-` or `>`. Dropped: after a
 * paragraph a bare `-` would underline it into a heading. Lines before the formula's top-level
 * block are left alone, so a `---` rule stays.
 */
function withoutBareMarkers(text: string, blockStart: number): string {
  let value = text.trimEnd();
  for (;;) {
    const lineStart = value.lastIndexOf("\n") + 1;
    if (
      lineStart < blockStart ||
      !/^[ \t]*(?:(?:>|[-+*]|\d{1,9}[.)])[ \t]*)+$/.test(value.slice(lineStart))
    )
      return value;
    value = value.slice(0, lineStart).trimEnd();
  }
}

/** A `---` or `===` line left last would underline the line above into a heading. */
function withoutUnderline(text: string): string {
  return text.replace(/(\n {0,3})([-=])(?=\2*[ \t]*$)/, "$1\\$2");
}

/** Text after a moved formula starts a paragraph: `+ c` there would start a list instead. */
function asParagraphStart(text: string): string {
  return text
    .replace(/^([-+*]|#{1,6})(?=[ \t]|$)/, "\\$1")
    .replace(/^(\d{1,9})([.)])(?=[ \t]|$)/, "$1\\$2")
    .replace(/^(>|`{3}|~{3}|[-*_](?=[ \t]*[-*_][ \t]*[-*_]))/, "\\$1");
}

function endsWithList(text: string): boolean {
  const lastBlock = text
    .split("\n")
    .filter((line) => /^\S/.test(line))
    .at(-1);
  return lastBlock !== undefined && /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(lastBlock);
}

/** The items after a moved formula's item start a new list, numbered on from the old one. */
function renumber(rest: string, list: Node, item: Node): string {
  if (!list.ordered || !rest.trim()) return rest;
  const next = (list.start ?? 1) + (list.children ?? []).indexOf(item) + 1;
  return rest.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/^( {0,3})\d{1,9}(?=[.)])/, `$1${next}`);
}
