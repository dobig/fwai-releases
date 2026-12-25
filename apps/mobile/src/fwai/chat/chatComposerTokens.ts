import {
  chatComposerMentionRanges,
  chatMentionRanges,
  type ChatMentionCandidate,
  type ChatMentionRange,
} from "@t3tools/client-runtime/state/chat";
import { useState } from "react";

import type { FwaiComposerToken } from "./fwaiComposerTokens";

export { fwaiTokensJson, type FwaiComposerToken } from "./fwaiComposerTokens";

export const EMPTY_CANDIDATES: ReadonlyArray<ChatMentionCandidate> = [];
const NO_RANGES: ReadonlyArray<ChatMentionRange> = [];

export function chatComposerTokens(
  ranges: ReadonlyArray<ChatMentionRange>,
  accent: string | undefined,
): ReadonlyArray<FwaiComposerToken> {
  return ranges.map((range) => ({
    type: "chat-mention",
    source: range.source,
    start: range.start,
    end: range.end,
    label: range.source,
    detail: "",
    accent,
    iconUri: null,
    tintsIcon: false,
  }));
}

/**
 * The draft's member and AI mentions as editor tokens, nothing else, so chat never shows file or
 * skill chips. A name at the very end waits for the picker's space (it becomes one atomic chip);
 * `confirmTrailingInitial` takes it at once, for an edit of a sent, trimmed message.
 */
export function initialChatComposerRanges(
  value: string,
  candidates: ReadonlyArray<ChatMentionCandidate>,
  confirmTrailingInitial: boolean,
): ReadonlyArray<ChatMentionRange> {
  return confirmTrailingInitial
    ? chatMentionRanges(value, candidates)
    : chatComposerMentionRanges(value, candidates, NO_RANGES);
}

function candidatesKey(candidates: ReadonlyArray<ChatMentionCandidate>): string {
  return candidates
    .map((candidate) => `${candidate.kind ?? "user"}:${candidate.userId}:${candidate.username}`)
    .join("\n");
}

/** Render-phase state like `useComposerModelTokens`; candidates compare by value, not identity. */
export function useChatComposerTokens(
  value: string,
  candidates: ReadonlyArray<ChatMentionCandidate>,
  accent: string | undefined,
  options?: { readonly confirmTrailingInitial?: boolean },
): ReadonlyArray<FwaiComposerToken> {
  const key = candidatesKey(candidates);
  const [confirmed, setConfirmed] = useState(() => {
    const initial = options?.confirmTrailingInitial === true;
    return { value, key, initial, ranges: initialChatComposerRanges(value, candidates, initial) };
  });
  let ranges = confirmed.ranges;
  if (confirmed.value !== value || confirmed.key !== key) {
    // Candidates can load after an edit opens; until the text changes, it is still the sent text.
    const initial = confirmed.initial && confirmed.value === value;
    ranges = initial
      ? chatMentionRanges(value, candidates)
      : chatComposerMentionRanges(value, candidates, confirmed.ranges);
    setConfirmed({ value, key, initial, ranges });
  }
  return chatComposerTokens(ranges, accent);
}
