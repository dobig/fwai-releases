// fwai: read aloud's hook for a reply's ```options blocks. One in the format with questions is
// shown as a card, not code, so it is read as its question and choices even when code is skipped.
import type { Code } from "mdast";

import { inlineOptionsBlockSpeech } from "./fwaiInlineOptionsBlock.ts";

type Speak = (run: { text: string; sources: number[] }, node: Code) => void;

/**
 * The markdown offset of each line of the block's code, or -1 for a line not found as written,
 * such as one whose tab is read as spaces. Words on such a line are read but not placed. Each
 * line of a fence's code is the end of one line of the reply, after any quote marks and indent.
 */
function lineOffsets(markdown: string, node: Code, lines: ReadonlyArray<string>) {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return lines.map(() => -1);
  let cursor = markdown.indexOf("\n", start) + 1;
  return lines.map((line) => {
    if (cursor === 0 || cursor >= end) return -1;
    const lineStart = cursor;
    cursor = markdown.indexOf("\n", lineStart) + 1;
    if (line.length === 0) return -1;
    const latest = (cursor === 0 ? markdown.length : cursor - 1) - line.length;
    const at = markdown.lastIndexOf(line, latest);
    return at < lineStart ? -1 : at;
  });
}

/** Speaks the block and returns true when it is an options card read aloud; false otherwise. */
export function speakFwaiOptionsBlock(markdown: string, node: Code, speak: Speak): boolean {
  if (node.lang !== "options") return false;
  const speech = inlineOptionsBlockSpeech(node.value);
  if (speech === null) return false;
  const lines = node.value.split("\n");
  const offsets = lineOffsets(markdown, node, lines);
  const lineStarts: number[] = [];
  let at = 0;
  for (const line of lines) {
    lineStarts.push(at);
    at += line.length + 1;
  }
  const place = (offset: number) => {
    if (offset < 0) return -1;
    let line = lineStarts.length - 1;
    while (line > 0 && lineStarts[line]! > offset) line--;
    const base = offsets[line]!;
    return base === -1 ? -1 : base + offset - lineStarts[line]!;
  };
  speak({ text: speech.text, sources: speech.sources.map(place) }, node);
  return true;
}
