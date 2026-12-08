import { chatSearchTerms } from "@t3tools/contracts";
import { msg } from "gt-i18n";

/** Copy for message search, the same on every client. */
export const CHAT_SEARCH_COPY = {
  searchMessages: msg({ context: "button or field, search chat messages" })`Search messages`,
  searchConversation: msg({
    context: "button, search the messages of the open conversation",
  })`Search in conversation`,
  closeSearch: msg({ context: "button, close message search" })`Close search`,
  noResults: msg("No messages found"),
  searchFailed: msg("Could not search messages."),
  moreResults: msg({ context: "button, load more search results" })`Show more results`,
  backToLatest: msg({
    context: "button, leave older messages and show the newest ones",
  })`Back to latest`,
  newerMessages: msg({
    context: "button, load messages after the ones shown",
  })`Show newer messages`,
};

/** Debounce for search-as-you-type. */
export const CHAT_SEARCH_DEBOUNCE_MS = 300;

export interface ChatSearchSegment {
  readonly text: string;
  readonly match: boolean;
  /** Where it starts in the snippet; unique, so a key. */
  readonly start: number;
}

/** A snippet split where the query's terms appear, case-insensitively, for highlighting. */
export function chatSearchSegments(
  snippet: string,
  query: string,
): ReadonlyArray<ChatSearchSegment> {
  const lower = snippet.toLowerCase();
  const terms = chatSearchTerms(query);
  // Case folding that changes lengths would shift offsets; show the snippet plain then.
  if (terms.length === 0 || lower.length !== snippet.length) {
    return [{ text: snippet, match: false, start: 0 }];
  }
  const marked = Array.from({ length: snippet.length }, () => false);
  for (const term of terms) {
    for (let index = lower.indexOf(term); index !== -1; index = lower.indexOf(term, index + 1)) {
      marked.fill(true, index, index + term.length);
    }
  }
  const segments: Array<ChatSearchSegment> = [];
  let start = 0;
  for (let index = 1; index <= snippet.length; index++) {
    if (index === snippet.length || marked[index] !== marked[start]) {
      segments.push({ text: snippet.slice(start, index), match: marked[start] === true, start });
      start = index;
    }
  }
  return segments;
}
