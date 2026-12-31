import * as Schema from "effect/Schema";

import {
  RelayMessageResult,
  RelayMessageType,
  type RelayMessageTypeDefinition,
} from "./relayMessages.ts";
import { RelaySyncReasonField } from "./relaySyncReason.ts";

// fwai: the clients' entry to the message channel: phones, the web and desktop windows send
// the same `RelayMessage`s an environment does and read topics, under their account sign-in. The
// desktop channel (relayMessages.ts) keeps its own wire format; this entry only reuses its message
// and result shapes. Add optional fields; anything incompatible is a new topic or type.

/** Bodies are capped like the desktop channel's (`RELAY_MESSAGES_MAX_REQUEST_BYTES`). */
export const RELAY_CLIENT_SYNC_PATH = "/v1/client/messages/sync";
export const RELAY_CLIENT_SYNC_MAX_SEND = 20;
export const RELAY_CLIENT_SYNC_MAX_HAVE = 500;
/** `data` on a result carries ids and counters, never content. */
export const RELAY_CLIENT_SYNC_MAX_DATA_BYTES = 2 * 1024;
/** What the relay aims to return per response; a single larger item still goes alone. */
export const RELAY_CLIENT_SYNC_RESPONSE_BYTES = 1024 * 1024;
/** Kept longer than any client operation lives, so a late resend still finds its conclusion. */
export const RELAY_CLIENT_SYNC_RECEIPT_RETENTION_DAYS = 14;
/** The ttl an online operation starts with; a queued chat message has its own. */
export const RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS = 60;
const RELAY_CLIENT_SYNC_MAX_TOPIC_LENGTH = 64;
const RELAY_CLIENT_SYNC_MAX_KEY_LENGTH = 1024;

export const RelayClientTopic = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(RELAY_CLIENT_SYNC_MAX_TOPIC_LENGTH),
);
const isRelayClientTopic = Schema.is(RelayClientTopic);
const isRelayMessageType = Schema.is(RelayMessageType);
const RelayClientTopicKey = Schema.String.check(
  Schema.isMaxLength(RELAY_CLIENT_SYNC_MAX_KEY_LENGTH),
);

/** What the client wants and how far it has seen; no `pos` asks for the whole current value. */
export const RelayClientHave = Schema.Struct({
  topic: RelayClientTopic,
  key: RelayClientTopicKey,
  pos: Schema.optionalKey(Schema.Unknown),
});
export type RelayClientHave = typeof RelayClientHave.Type;

/** `send` items stay unknown on the wire so one bad message does not fail the request. */
export const RelayClientSyncRequest = Schema.Struct({
  /** The account the client believes it is signed in to; another one changes nothing (409). */
  account: Schema.String,
  send: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(RELAY_CLIENT_SYNC_MAX_SEND)),
  have: Schema.Array(RelayClientHave).check(Schema.isMaxLength(RELAY_CLIENT_SYNC_MAX_HAVE)),
  /** Why it went out (`RELAY_CLIENT_SYNC_REASONS`); dev builds only, for the relay's log. */
  reason: RelaySyncReasonField,
});
export type RelayClientSyncRequest = typeof RelayClientSyncRequest.Type;

/** The desktop channel's result, plus short values such as a new id or seq. */
export const RelayClientMessageResult = Schema.Struct({
  ...RelayMessageResult.fields,
  data: Schema.optionalKey(Schema.Unknown),
});
export type RelayClientMessageResult = typeof RelayClientMessageResult.Type;

/**
 * One topic value. `gone`: no access or no longer there, which stops syncing it and never deletes
 * local history. A whole topic's `pos` is the relay's digest; an incremental one's is explicit.
 */
export const RelayClientReceive = Schema.Struct({
  topic: RelayClientTopic,
  key: RelayClientTopicKey,
  pos: Schema.optionalKey(Schema.Unknown),
  body: Schema.optionalKey(Schema.Unknown),
  gone: Schema.optionalKey(Schema.Literal(true)),
});
export type RelayClientReceive = typeof RelayClientReceive.Type;

/** Not read this time, or (`failed`) not read successfully: ask for these again, failed ones later. */
export const RelayClientPending = Schema.Struct({
  topic: RelayClientTopic,
  key: RelayClientTopicKey,
  failed: Schema.optionalKey(Schema.Literal(true)),
});
export type RelayClientPending = typeof RelayClientPending.Type;

/** A `have` item in none of `receive`, `unsupported` and `pending` did not change. */
export const RelayClientSyncResponse = Schema.Struct({
  results: Schema.Array(RelayClientMessageResult),
  receive: Schema.Array(Schema.Unknown),
  /** Topics this relay does not know or has not opened. */
  unsupported: Schema.Array(RelayClientTopic),
  pending: Schema.Array(RelayClientPending),
  /** Seconds; set when an operation was rate limited and has no conclusion yet. */
  retryAfter: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type RelayClientSyncResponse = typeof RelayClientSyncResponse.Type;

/** 409: the request names another account than its sign-in; nothing was done. */
export class RelayClientSyncConflictError extends Schema.TaggedError<RelayClientSyncConflictError>()(
  "RelayClientSyncConflictError",
  { reason: Schema.Literal("account_mismatch") },
  { httpApiStatus: 409 },
) {}

/** 404, as an older relay answers: this relay has not opened the entry; use the old endpoints. */
export class RelayClientSyncClosedError extends Schema.TaggedError<RelayClientSyncClosedError>()(
  "RelayClientSyncClosedError",
  {},
  { httpApiStatus: 404 },
) {}

/** An incremental topic's position, as the client's own store keeps it. */
export const RelayClientIncrementalPos = Schema.Struct({
  after: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changedAfter: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type RelayClientIncrementalPos = typeof RelayClientIncrementalPos.Type;

/**
 * A topic both sides know. `whole`: the body is the full current value and `pos` an opaque digest
 * the client only stores and returns. `incremental`: `pos` is the explicit position.
 */
export interface RelayClientTopicDefinition<B = unknown, P = unknown> {
  readonly topic: string;
  readonly kind: "whole" | "incremental";
  readonly body: Schema.Codec<B, unknown>;
  /** Incremental topics only. */
  readonly pos?: Schema.Codec<P, unknown>;
  /** Account-wide topics (shares, agent) are never `gone`; only a full list removes an entry. */
  readonly neverGone?: boolean;
}

export const defineRelayClientTopic = <B, P = unknown>(
  definition: RelayClientTopicDefinition<B, P>,
): RelayClientTopicDefinition<B, P> => {
  if (!isRelayClientTopic(definition.topic)) {
    throw new Error(`${definition.topic}: not a topic name`);
  }
  if ((definition.kind === "incremental") !== (definition.pos !== undefined)) {
    throw new Error(`${definition.topic}: an incremental topic, and only one, has a pos schema`);
  }
  return definition;
};

/** Client operations are always events with a ttl; a latest type is refused at registration. */
export const assertClientOperationType = (definition: RelayMessageTypeDefinition<unknown>) => {
  if (definition.latest || !isRelayMessageType(definition.type)) {
    throw new Error(`${definition.type}: a client operation is an event`);
  }
};
