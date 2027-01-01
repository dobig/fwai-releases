// fwai: what agents wrote in a job's record as the user reads it. They write for each other, in
// Markdown; a list shows plain lines.

/** A mark next to a word or a slash is part of a name: `__init__.py`, `src/**\/*.ts`, `2**3`. */
const paired = (mark: string, inner: string) =>
  new RegExp(`(?<![\\w/\\\\*])${mark}(?!/)${inner}(?<!/)${mark}(?![\\w/\\\\*]|\\.\\w)`, "gsu");
const PAIRED = [
  paired(String.raw`\*\*`, String.raw`(\S(?:.*?\S)?)`),
  // `__init__` or `__FILE__` alone is a name too.
  paired(
    "__",
    String.raw`(?!(?:[a-z0-9]+(?:_[a-z0-9]+)*|[A-Z0-9]+(?:_[A-Z0-9]+)*)__)(\S(?:.*?\S)?)`,
  ),
  paired("~~", String.raw`(\S(?:.*?\S)?)`),
];
const CODE = /`+([^`\n]+)`+/gu;

/** The words without their Markdown marks; code, and names with `_` or `*` of their own stay whole. */
export const plainWords = (text: string): string => {
  const code: Array<string> = [];
  // Out of the way of the other marks, which can stand around it.
  const words = text
    .replaceAll("\u0000", "")
    .replaceAll(CODE, (_, inner: string) => `\u0000${code.push(inner) - 1}\u0000`)
    .replaceAll(/!?\[([^\]\n]+)\]\((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?\)/gu, "$1")
    .replaceAll(/^[ \t]*(?:#{1,6}|>)[ \t]+/gmu, "");
  return PAIRED.reduce((plain, marks) => plain.replaceAll(marks, "$1"), words).replaceAll(
    /\u0000(\d+)\u0000/gu,
    (_, index: string) => code[Number(index)]!,
  );
};
