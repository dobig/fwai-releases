import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ChatContact, ChatUserId } from "./chat.ts";

// fwai: adding a contact by exact username or email. The person asked must accept; until
// then the request is a card at the top of their messages. Whoever is not found, hides from
// lookups, blocked the asker, or is out of reach across organizations reads the same: not found.

/** Lookups per account: per minute and per UTC day. */
export const CHAT_CONTACT_LOOKUPS_PER_MINUTE = 10;
export const CHAT_CONTACT_LOOKUPS_PER_DAY = 100;
/** Requests one account may have waiting for an answer at once. */
export const CHAT_CONTACT_REQUESTS_WAITING_MAX = 20;
/** After a request is ignored or withdrawn, its sender waits this long to ask the same person. */
export const CHAT_CONTACT_REQUEST_COOLDOWN_SECONDS = 24 * 60 * 60;
/** Long enough for any email address. */
const CHAT_CONTACT_QUERY_MAX_LENGTH = 320;

export const ChatContactRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(36));
export type ChatContactRequestId = typeof ChatContactRequestId.Type;

/** A query with an `@` is an email address; anything else is a username. */
export const chatContactQueryIsEmail = (query: string) => query.includes("@");

/**
 * A request as one side sees it. The sender sees an ignored or blocked request as still waiting:
 * they are never told.
 */
export const ChatContactRequest = Schema.Struct({
  id: ChatContactRequestId,
  direction: Schema.Literals(["incoming", "outgoing"]),
  /** The other person. */
  userId: ChatUserId,
  username: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type ChatContactRequest = typeof ChatContactRequest.Type;

export const RelayChatContactRequestsResponse = Schema.Struct({
  /** Waiting for the caller's answer, newest first. */
  incoming: Schema.Array(ChatContactRequest),
  /** The caller's own, waiting as far as they can tell, newest first. */
  outgoing: Schema.Array(ChatContactRequest),
});
export type RelayChatContactRequestsResponse = typeof RelayChatContactRequestsResponse.Type;

export const RelayChatAddContactRequest = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_CONTACT_QUERY_MAX_LENGTH)),
});
export type RelayChatAddContactRequest = typeof RelayChatAddContactRequest.Type;

export const ChatAddContactOutcome = Schema.Literals([
  /** A request now waits for them (also when one already did). */
  "sent",
  /** They had asked the caller too: now contacts. */
  "contact_added",
  /** Contacts or colleagues already. */
  "already_contact",
  /** No such account, or it hides from lookups, blocked the caller, or is out of reach. */
  "not_found",
  "self",
  /** The caller blocked them; unblock first. */
  "blocked",
  /** The caller has as many requests waiting as they may; withdraw one first. */
  "request_limit",
  /** The caller withdrew a request to them, or it was ignored, within the cooldown. */
  "cooldown",
  /** The relay cannot look up email addresses (yet); usernames still work. */
  "email_lookup_unavailable",
]);
export type ChatAddContactOutcome = typeof ChatAddContactOutcome.Type;

export const RelayChatAddContactResponse = Schema.Struct({
  outcome: ChatAddContactOutcome,
  /** Who the query found, for every outcome that found someone. */
  person: Schema.optional(
    Schema.Struct({ userId: ChatUserId, username: Schema.NullOr(Schema.String) }),
  ),
  requests: RelayChatContactRequestsResponse,
});
export type RelayChatAddContactResponse = typeof RelayChatAddContactResponse.Type;

export const RelayChatContactRequestAcceptResponse = Schema.Struct({
  contact: ChatContact,
  requests: RelayChatContactRequestsResponse,
});
export type RelayChatContactRequestAcceptResponse =
  typeof RelayChatContactRequestAcceptResponse.Type;
