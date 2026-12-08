import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ChatAuthorKind, ChatConversationId, ChatSeq } from "./chat.ts";

// fwai: keyword search over the messages a person may read. The relay matches every
// whitespace-separated term as a case-insensitive substring, so Chinese and Japanese text, which
// has no spaces between words, is found by any part of a sentence.

export const CHAT_SEARCH_QUERY_MAX_LENGTH = 100;
export const CHAT_SEARCH_PAGE_DEFAULT = 20;
const CHAT_SEARCH_PAGE_MAX = 50;
/** Terms past this many are ignored. */
const CHAT_SEARCH_TERMS_MAX = 5;

/** The query's terms as the relay matches them: split on whitespace, lower-cased, deduplicated. */
export function chatSearchTerms(query: string): ReadonlyArray<string> {
  const terms = query
    .toLowerCase()
    .split(/\s+/u)
    .filter((term) => term.length > 0);
  return [...new Set(terms)].slice(0, CHAT_SEARCH_TERMS_MAX);
}

/**
 * Whether a query is worth sending: one Latin letter matches nearly everything, while one Chinese
 * character is a word. So a query needs a term of two characters, or one outside ASCII.
 */
export function chatSearchQueryReady(query: string): boolean {
  return chatSearchTerms(query).some(
    (term) => Array.from(term).length >= 2 || /[^\u0000-\u007f]/u.test(term),
  );
}

export const RelayChatSearchQuery = Schema.Struct({
  q: TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_SEARCH_QUERY_MAX_LENGTH)),
  /** One conversation; absent searches every conversation the caller is in or was in. */
  conversationId: Schema.optional(ChatConversationId),
  /** `nextCursor` from the previous page. */
  cursor: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  limit: Schema.optional(
    Schema.FiniteFromString.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(CHAT_SEARCH_PAGE_MAX),
    ),
  ),
});
export type RelayChatSearchQuery = typeof RelayChatSearchQuery.Type;

export const ChatSearchHit = Schema.Struct({
  conversationId: ChatConversationId,
  seq: ChatSeq,
  authorKind: ChatAuthorKind,
  authorId: Schema.String,
  /** A person's username, or an AI's name. */
  authorName: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  editedAt: Schema.optional(IsoDateTime),
  /** The text around the first match, on one line, with "…" where it was cut. */
  snippet: Schema.String,
});
export type ChatSearchHit = typeof ChatSearchHit.Type;

export const RelayChatSearchResponse = Schema.Struct({
  /** Newest first. */
  hits: Schema.Array(ChatSearchHit),
  /** Pass back as `cursor` for older hits; null when there are none. */
  nextCursor: Schema.NullOr(Schema.String),
});
export type RelayChatSearchResponse = typeof RelayChatSearchResponse.Type;
