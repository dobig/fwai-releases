import * as Schema from "effect/Schema";

import { RelaySyncReasonField } from "./relaySyncReason.ts";

// fwai: the one message channel between an environment (the desktop server) and the relay.
// Content travels only on the sync request the environment makes; the relay can only wake the
// environment, and a wake carries nothing. The wire format is hard to change once shipped: add
// optional fields, and a new type (`x.2`) for anything incompatible.

export const RELAY_MESSAGES_SYNC_PATH = "/v1/environment/messages/sync";
/** Relay → environment, through the tunnel, signed like link deliveries. Body `{}`, answers 202. */
export const RELAY_MESSAGES_WAKE_ROUTE = "/api/fwai/messages/wake";
/** The `envelopeId` a wake's delivery proof names. */
export const RELAY_MESSAGES_WAKE_ENVELOPE_ID = "messages.wake";
export const RELAY_MESSAGES_WAKE_BODY = "{}";

export const RELAY_MESSAGES_MAX_REQUEST_BYTES = 1024 * 1024;
export const RELAY_MESSAGES_MAX_ACK = 200;
export const RELAY_MESSAGES_MAX_SEND = 20;
export const RELAY_MESSAGES_MAX_RECEIVE = 20;
export const RELAY_MESSAGES_MAX_BODY_BYTES = 256 * 1024;
/** Per batch of `send` or `receive`; a batch always takes at least one message. */
export const RELAY_MESSAGES_MAX_BATCH_BYTES = 768 * 1024;
const RELAY_MESSAGES_MAX_TYPE_LENGTH = 64;
const RELAY_MESSAGES_MAX_KEY_LENGTH = 1024;
/** Forwarded keys carry the sender's prefix. */
const RELAY_MESSAGES_MAX_DELIVERY_KEY_LENGTH = 2048;
const RELAY_MESSAGES_MAX_EVENT_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Longer than any event lives, so a resend after expiry still finds its conclusion. */
export const RELAY_MESSAGES_RECEIPT_RETENTION_DAYS = 14;
export const RELAY_MESSAGES_MAILBOX_LIMIT = 1000;
export const RELAY_MESSAGES_MAILBOX_EXTERNAL_ACCOUNT_LIMIT = 200;
export const RELAY_MESSAGES_OUTBOX_EVENT_LIMIT = 5000;

/** Generic refusal codes; a type may add its own, and an unknown code is an ordinary refusal. */
export const RelayMessageRefusal = {
  denied: "denied",
  unsupported: "unsupported",
  invalid: "invalid",
  expired: "expired",
  full: "full",
} as const;

export const RelayMessageId = Schema.String.check(Schema.isUUID());
export type RelayMessageId = typeof RelayMessageId.Type;

export const RelayMessageType = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(RELAY_MESSAGES_MAX_TYPE_LENGTH),
);

const TtlSeconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** What an environment sends. `id` is the channel's, new for each write and reused only on resend. */
export const RelayMessage = Schema.Struct({
  id: RelayMessageId,
  type: RelayMessageType,
  key: Schema.String.check(Schema.isMaxLength(RELAY_MESSAGES_MAX_KEY_LENGTH)),
  /** Seconds left when sent; each side counts on its own clock. Events only. */
  ttlSeconds: Schema.optionalKey(TtlSeconds),
  body: Schema.Unknown,
});
export type RelayMessage = typeof RelayMessage.Type;

export const RelayMessageSender = Schema.Struct({
  accountId: Schema.String,
  environmentId: Schema.optionalKey(Schema.String),
});
export type RelayMessageSender = typeof RelayMessageSender.Type;

/** What the relay hands an environment. `id` is the relay's, new for each queued delivery. */
export const RelayDelivery = Schema.Struct({
  id: RelayMessageId,
  type: RelayMessageType,
  key: Schema.String.check(Schema.isMaxLength(RELAY_MESSAGES_MAX_DELIVERY_KEY_LENGTH)),
  ttlSeconds: Schema.optionalKey(TtlSeconds),
  /** Set only on a message another environment sent, for the receiver's own permission check. */
  from: Schema.optionalKey(RelayMessageSender),
  body: Schema.Unknown,
});
export type RelayDelivery = typeof RelayDelivery.Type;

const RequestSeq = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThan(Number.MAX_SAFE_INTEGER),
);

/**
 * `send` and `receive` items stay unknown on the wire so one bad message does not fail the batch;
 * each side checks them one by one.
 */
export const RelayMessagesSyncRequest = Schema.Struct({
  /** The account the environment believes it is linked to. */
  account: Schema.String,
  /** Larger than any earlier request's; the relay refuses whole requests at or below its maximum. */
  seq: RequestSeq,
  /** The types the environment handles now; replaces the stored list. */
  accepts: Schema.Array(RelayMessageType),
  /** Delivery ids written to disk. */
  ack: Schema.Array(RelayMessageId).check(Schema.isMaxLength(RELAY_MESSAGES_MAX_ACK)),
  send: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(RELAY_MESSAGES_MAX_SEND)),
  /** Why it went out (`RELAY_ENVIRONMENT_SYNC_REASONS`); dev builds only, for the relay's log. */
  reason: RelaySyncReasonField,
});
export type RelayMessagesSyncRequest = typeof RelayMessagesSyncRequest.Type;

/** No `refused` is accepted; `refused` is final. A sent id missing here has no conclusion yet. */
export const RelayMessageResult = Schema.Struct({
  id: RelayMessageId,
  refused: Schema.optionalKey(Schema.String),
});
export type RelayMessageResult = typeof RelayMessageResult.Type;

export const RelayMessagesSyncResponse = Schema.Struct({
  results: Schema.Array(RelayMessageResult),
  receive: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(RELAY_MESSAGES_MAX_RECEIVE)),
  more: Schema.Boolean,
  /**
   * The request's `accepts` this relay does not deliver, such as a feature whose switch is closed
   * here; absent when it delivers them all. An environment older than this field ignores it.
   */
  unsupported: Schema.optionalKey(Schema.Array(RelayMessageType)),
});
export type RelayMessagesSyncResponse = typeof RelayMessagesSyncResponse.Type;

/** 409: nothing in the request was done. */
export class RelayMessagesConflictError extends Schema.TaggedError<RelayMessagesConflictError>()(
  "RelayMessagesConflictError",
  {
    reason: Schema.Literals(["account_mismatch", "stale_seq"]),
    /** For `stale_seq`: the largest `seq` the relay has seen; retry from one above it. */
    maxSeq: Schema.optionalKey(Schema.Int),
  },
  { httpApiStatus: 409 },
) {}

/**
 * A message type both sides know. `latest` types care only for the newest value of a
 * (type, key): an undelivered older one may be replaced. Other types are events, each handled.
 */
export interface RelayMessageTypeDefinition<A = unknown> {
  readonly type: string;
  readonly body: Schema.Codec<A, unknown>;
  readonly latest: boolean;
  /** Events only: the longest `ttlSeconds` a sender may give, at most seven days. */
  readonly maxTtlSeconds?: number;
  /**
   * The phased feature (`FWAI_FEATURE_STAGES`) the type belongs to. Each side's registry must
   * leave the type out where that feature is closed, so it is refused `unsupported`.
   */
  readonly feature?: string;
}

export const defineRelayMessageType = <A>(
  definition: RelayMessageTypeDefinition<A>,
): RelayMessageTypeDefinition<A> => {
  if (definition.latest && definition.maxTtlSeconds !== undefined) {
    throw new Error(`${definition.type}: a latest type never expires`);
  }
  if (
    !definition.latest &&
    (definition.maxTtlSeconds === undefined ||
      definition.maxTtlSeconds > RELAY_MESSAGES_MAX_EVENT_TTL_SECONDS)
  ) {
    throw new Error(`${definition.type}: an event needs a maxTtlSeconds of at most seven days`);
  }
  return definition;
};

/** The relay's notice that an event the environment sent could not be delivered. */
export const RelayUndeliveredBody = Schema.Struct({
  /** The id the environment sent the event with. */
  id: RelayMessageId,
  type: RelayMessageType,
  key: Schema.String,
  reason: Schema.String,
});
export type RelayUndeliveredBody = typeof RelayUndeliveredBody.Type;

export const RelayUndeliveredMessage = defineRelayMessageType({
  type: "relay.undelivered",
  body: RelayUndeliveredBody,
  latest: false,
  maxTtlSeconds: RELAY_MESSAGES_MAX_EVENT_TTL_SECONDS,
});

/** UTF-8 size of a JSON value as sent. */
export const relayMessageJsonBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value) ?? "null").length;
