import type { FileContents } from "@pierre/diffs";
import { useState } from "react";

/**
 * The editor reloads only for a new `cacheKey`, so text from disk that equals what it was first
 * given must come back under another key. Only a change of `contents` counts, never typing.
 */
export function useFreshEditorFile(contents: string) {
  const [lastContents, setLastContents] = useState(contents);
  if (lastContents !== contents) setLastContents(contents);
  const reloaded = lastContents !== contents;
  return (next: FileContents, current: FileContents): FileContents =>
    reloaded && next.cacheKey === current.cacheKey
      ? { ...next, cacheKey: `${next.cacheKey}:reload` }
      : next;
}
