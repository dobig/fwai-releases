import {
  RELAY_MESSAGES_MAX_ACK,
  RELAY_MESSAGES_MAX_BATCH_BYTES,
  RELAY_MESSAGES_MAX_BODY_BYTES,
  RELAY_MESSAGES_MAX_SEND,
  RELAY_MESSAGES_OUTBOX_EVENT_LIMIT,
  RELAY_MESSAGES_RECEIPT_RETENTION_DAYS,
  RelayDelivery,
  RelayMessageId,
  RelayMessageRefusal,
  relayMessageJsonBytes,
  type RelayMessagesSyncRequest,
  type RelayMessagesSyncResponse,
} from "@t3tools/contracts/fwai/relayApi";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type {
  DesktopFailedDelivery,
  DesktopMessageCallbackError,
  DesktopMessageHandling,
  DesktopSentMessage,
} from "./RelayMessageTypes.ts";

// fwai: the environment's side of the message channel as plain steps — send, begin a sync round,
// finish it with the relay's answer, handle the inbox — so the service's loop and the fault tests
// drive the same code. One round is in flight at a time; docs/fwai/relay-deploy.md has the rules.

const SEQ_BLOCK = 1_000_000;
const SEQ_STATE = "seq";
/** When the last catch-up row went: a start within a minute of it waits out that minute. */
const BACKGROUND_STATE = "background.sentAt";
const OUTBOX_SCAN = 200;
const KEY_BACKOFF_MS = 1_000;
const KEY_BACKOFF_MAX_MS = 5 * 60_000;
/** While a `prompt` message waits, neither its key nor the channel backs off longer. */
export const PROMPT_BACKOFF_MAX_MS = 60_000;
export const REQUEST_TIMEOUT_MS = 15_000;
const PROMPT_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Catch-up rows (`background`) sent in any minute, each attempt counted, a retry too: half of what
 * the relay takes from a computer, and a sixth of a group's, which every computer in the group
 * shares, so two or three of them catching up at once (as after a release) leave new messages
 * most of it.
 */
export const BACKGROUND_PER_MINUTE = 60;
export const BACKGROUND_PER_GROUP_PER_MINUTE = 5;
const BACKGROUND_WINDOW_MS = 60_000;
/** Past its timeout plus this, an answer is stale: the timer alone stops it near the timeout. */
export const STALE_GRACE_MS = 1_000;
const INBOX_ATTEMPTS = 10;
const INBOX_CONCURRENCY = 4;
const RUN_SLOTS = 4;
const RUN_RESERVED_SLOTS = 1;
const RUN_TIMEOUT = Duration.seconds(30);
const INBOX_RETENTION_MS = RELAY_MESSAGES_RECEIPT_RETENTION_DAYS * 24 * 60 * 60_000;

/** Relay address, account and credential, read together under the link-state lock. */
export interface RelayBinding {
  readonly relayUrl: string;
  readonly accountId: string;
  readonly credential: string;
}

/** The relay's address without case or trailing-slash differences, which name the same relay. */
const normalizeRelayUrl = (relayUrl: string) => {
  try {
    const url = new URL(relayUrl);
    return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
  } catch {
    return relayUrl.replace(/\/+$/u, "");
  }
};

/**
 * Rows belong to the relay and account; a new credential for the same account keeps them. Another
 * relay address is another binding, so moving an environment to a new relay domain drops what
 * waits (docs/fwai/relay-deploy.md, "Message channel").
 */
export const bindingKey = (binding: RelayBinding) =>
  JSON.stringify([normalizeRelayUrl(binding.relayUrl), binding.accountId]);

export type RelaySyncOutcome =
  | { readonly _tag: "Ok"; readonly response: RelayMessagesSyncResponse }
  | { readonly _tag: "Unauthorized" }
  | { readonly _tag: "AccountMismatch" }
  | { readonly _tag: "StaleSeq"; readonly maxSeq: number }
  /** The relay has no channel: an older relay. */
  | { readonly _tag: "NotFound" }
  /** No answer: lost, timed out, or the relay failed. */
  | { readonly _tag: "Failed" };

interface RoundRow {
  readonly id: string;
  readonly type: string;
  readonly key: string;
  readonly latest: boolean;
  /** Sent in an earlier round, or possibly so: every row is after a restart. */
  readonly wasSent: boolean;
  /** The group a catch-up row is paced under; null for a new row. */
  readonly background: string | null;
}

export interface RelaySyncRound {
  readonly binding: RelayBinding;
  readonly request: RelayMessagesSyncRequest;
  readonly rows: ReadonlyArray<RoundRow>;
  /**
   * Sendable rows were left out for the size limits, or stepped aside for a new row of their key;
   * another round should follow.
   */
  readonly full: boolean;
  /** It carries a `prompt` message: never abandoned for another, and on the shorter timeout. */
  readonly prompt: boolean;
  /** Its answer counts only within this long of `startedAt` by the system clock. */
  readonly timeoutMs: number;
  readonly startedAt: number;
  /** `prompt` writes made before it began; a key written after it never backs off on its answer. */
  readonly promptWrites: number;
}

export interface RelaySyncFinish {
  /** Sync again now: more to receive, deliveries to ack, or rows left out. */
  readonly again: boolean;
  /** No answer, or the relay refused the request as a whole: retry with backoff. */
  readonly failed: boolean;
  /** New deliveries landed in the inbox. */
  readonly received: boolean;
  /** The relay answered and the answer was taken in. */
  readonly synced: boolean;
  /** Taken in, and the relay had nothing more to hand out. */
  readonly caughtUp: boolean;
}

const settled = (again: boolean): RelaySyncFinish => ({
  again,
  failed: false,
  received: false,
  synced: false,
  caughtUp: false,
});
const failedFinish: RelaySyncFinish = { ...settled(false), failed: true };

/** An inbox row a `run` loop slot holds until its run ends. */
export interface RelayRunClaim {
  readonly row: RelayInboxRow;
  readonly reserved: boolean;
}

export interface RelayInboxRow {
  readonly seq: number;
  readonly binding: string;
  readonly type: string;
  readonly key: string;
  readonly attempts: number;
  readonly nextAttemptAt: number | null;
  readonly receivedAt: number;
  readonly deliveryJson: string;
}

export class RelayMessageOutboxFull extends Schema.TaggedError<RelayMessageOutboxFull>()(
  "RelayMessageOutboxFull",
  {},
) {}

export class RelayMessageInvalid extends Schema.TaggedError<RelayMessageInvalid>()(
  "RelayMessageInvalid",
  { reason: Schema.String },
) {}

/**
 * Where tests stop the environment as a crash or power loss would. `point` may return
 * `Effect.interrupt`; `committed` runs after each commit, `durable` when it was flushed to disk.
 */
export const RelayMessageCoreFaults = Context.Reference<{
  readonly point: (label: string) => Effect.Effect<void>;
  readonly committed: (durable: boolean) => Effect.Effect<void>;
}>("t3/fwai/relayMessages/RelayMessageCore/RelayMessageCoreFaults", {
  defaultValue: () => ({ point: () => Effect.void, committed: () => Effect.void }),
});

const StoredMessage = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  key: Schema.String,
  body: Schema.Unknown,
  ttlSeconds: Schema.optionalKey(Schema.Number),
  expiresAt: Schema.optionalKey(Schema.Number),
  createdAt: Schema.Number,
  /** A catch-up row, paced under this group; never `prompt`. */
  background: Schema.optionalKey(Schema.String),
});
type StoredMessage = typeof StoredMessage.Type;
const StoredMessageJson = Schema.fromJsonString(StoredMessage);
const encodeStored = Schema.encodeEffect(StoredMessageJson);
const decodeStored = Schema.decodeUnknownOption(StoredMessageJson);
const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const encodeUnknown = Schema.encodeEffect(UnknownJson);
const decodeUnknown = Schema.decodeUnknownOption(UnknownJson);
const decodeDelivery = Schema.decodeUnknownOption(RelayDelivery);
const isMessageId = Schema.is(RelayMessageId);

const num = (value: unknown) => (typeof value === "bigint" ? Number(value) : Number(value));

const remainingSeconds = (message: StoredMessage, now: number) => {
  if (message.ttlSeconds === undefined || message.expiresAt === undefined) return undefined;
  const left = Math.ceil((message.expiresAt - now) / 1_000);
  return Math.min(Math.max(left, 0), message.ttlSeconds);
};

const backoffMs = (attempts: number, max = KEY_BACKOFF_MAX_MS) =>
  Math.min(KEY_BACKOFF_MS * 2 ** Math.max(attempts - 1, 0), max);

const sentMessage = (message: StoredMessage): DesktopSentMessage => ({
  id: message.id,
  type: message.type,
  key: message.key,
  body: message.body,
});

const deliveryIdOf = (raw: unknown): string | null =>
  typeof raw === "object" && raw !== null && "id" in raw && isMessageId(raw.id) ? raw.id : null;
const fieldOf = (raw: unknown, field: "type" | "key"): string | null =>
  typeof raw === "object" && raw !== null && field in raw
    ? typeof (raw as Record<string, unknown>)[field] === "string"
      ? ((raw as Record<string, unknown>)[field] as string)
      : null
    : null;

export interface RelayMessageCoreOptions {
  readonly sql: SqlClient.SqlClient;
  readonly types: ReadonlyMap<string, DesktopMessageHandling<unknown>>;
  /** Under the link-state lock; `null` while unlinked or mid-change. */
  readonly readBinding: Effect.Effect<RelayBinding | null>;
  /**
   * The binding a new row is stamped with, read as it is written (default `readBinding`). The
   * server reads it without the lock, so a write never waits on linking; a read torn by an
   * account switch names no complete binding, and its rows are dropped, never sent elsewhere.
   */
  readonly stampBinding?: Effect.Effect<RelayBinding | null>;
  /** A complete binding appeared or its credential changed: owners reconcile their copies. */
  readonly onBinding?: (binding: RelayBinding) => Effect.Effect<void>;
  /**
   * In the transaction that drops other bindings' rows: owners drop what they keep under the
   * binding key of a message (`fwai_message_outbox.binding`) the same way.
   */
  readonly onBindingReplaced?: (key: string) => Effect.Effect<void, SqlError.SqlError>;
  /** After a message is written, so a round starts. */
  readonly onSend?: Effect.Effect<void>;
  /** After a `prompt` message is written, inside the writer's transaction: signal, never wait. */
  readonly onPrompt?: Effect.Effect<void>;
  /** Defaults to `RELAY_MESSAGES_OUTBOX_EVENT_LIMIT`; tests lower it. */
  readonly outboxEventLimit?: number;
  /** Acks per request, `RELAY_MESSAGES_MAX_ACK` by default; tests lower it to build a backlog. */
  readonly ackLimit?: number;
}

/**
 * One commit flushed to disk before the relay is told it is stored: `synchronous = FULL` and, on
 * macOS, `fullfsync` (plain fsync leaves it in the drive's cache) for this commit only; the
 * pragmas cannot change inside a transaction, so the writer is held for the whole of it.
 */
export const durableTransaction = <A, E, R>(
  sql: SqlClient.SqlClient,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* sql.reserve;
      const run = (statement: string) =>
        connection.executeUnprepared(statement, [], undefined).pipe(Effect.asVoid);
      yield* run("PRAGMA synchronous = FULL");
      yield* run("PRAGMA fullfsync = ON");
      yield* Effect.addFinalizer(() =>
        run("PRAGMA fullfsync = OFF").pipe(
          Effect.andThen(run("PRAGMA synchronous = NORMAL")),
          Effect.ignore,
        ),
      );
      yield* run("BEGIN IMMEDIATE");
      const exit = yield* Effect.exit(
        effect.pipe(Effect.provideService(sql.transactionService, [connection, 0] as const)),
      );
      if (Exit.isSuccess(exit)) {
        yield* run("COMMIT");
        return exit.value;
      }
      yield* run("ROLLBACK").pipe(Effect.ignore);
      return yield* Effect.failCause(exit.cause);
    }),
  );

export const makeRelayMessageCore = Effect.fn("RelayMessageCore.make")(function* (
  options: RelayMessageCoreOptions,
) {
  const { sql, types } = options;
  const ackLimit = options.ackLimit ?? RELAY_MESSAGES_MAX_ACK;
  const random = yield* SecureRandom.SecureRandom;
  const uuid = random.uuidV4().pipe(Effect.orDie);
  const now = Clock.currentTimeMillis;
  const bodyDecoders = new Map(
    [...types.values()].map((type) => [
      type.definition.type,
      Schema.decodeUnknownOption(type.definition.body),
    ]),
  );
  const accepts = [...types.values()]
    .filter((type) => type.handle !== undefined || type.run !== undefined)
    .map((type) => type.definition.type)
    .toSorted();
  const runTypes = [...types.values()]
    .filter((type) => type.run !== undefined)
    .map((type) => type.definition.type);
  const promptTypes = [...types.values()]
    .filter((type) => type.prompt === true)
    .map((type) => type.definition.type);
  const isPrompt = (type: string) => types.get(type)?.prompt === true;
  const faults = Effect.fn("RelayMessageCore.faults")(function* () {
    return yield* RelayMessageCoreFaults;
  });
  const point = Effect.fn("RelayMessageCore.point")(function* (label: string) {
    yield* (yield* faults()).point(label);
  });
  const committed = Effect.fn("RelayMessageCore.committed")(function* (durable: boolean) {
    yield* (yield* faults()).committed(durable);
  });
  /** A plain commit; the caller marks the commit point. */
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql.withTransaction(effect).pipe(Effect.tap(() => committed(false)));
  const durably = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    durableTransaction(sql, effect).pipe(Effect.tap(() => committed(true)));

  let current: { readonly key: string; readonly credential: string } | null = null;
  let paused = false;
  let nextSeq = 0;
  let reservedSeq = 0;
  // By key alone, not (type, key): order is kept per key across types, here and on the relay
  // (its `blocked`), so a later type must not overtake an open message of the same key.
  const keyBackoff = new Map<string, { readonly attempts: number; readonly until: number }>();
  // The count of `prompt` writes, and each key's latest: a round's answer leaving a key open
  // backs it off only if nothing was written to it since the round began.
  let promptWrites = 0;
  const promptedAt = new Map<string, number>();
  // Catch-up rows sent in the last minute, oldest first, by group; and when one held back for
  // that may go, as a one-shot retry rather than a poll.
  let backgroundSent: ReadonlyArray<{ readonly at: number; readonly group: string }> = [];
  let backgroundFreeAt: number | null = null;
  // Keys pacing held in the last request: their retry is `backgroundFreeAt`, never a backoff
  // that ended while they waited, which would bring the next request at once, again and again.
  let pacedKeys = new Set<string>();
  // Catch-up waits until then: the rest of the minute after the process before last sent catch-up,
  // as its counts are gone, and a group's minute once the relay left one of its rows open (its
  // limit is shared with the group's other computers).
  let quietUntil: number | null = null;
  const groupHeldUntil = new Map<string, number>();
  // `run` slots in use, and the keys they hold: a key runs one delivery at a time.
  const runningKeys = new Set<string>();
  let runningSlots = 0;
  let runningReserved = 0;

  const reserve = Effect.fn("RelayMessageCore.reserve")(function* (upTo: number) {
    yield* durably(
      sql`INSERT INTO fwai_message_channel (name, value) VALUES (${SEQ_STATE}, ${String(upTo)})
        ON CONFLICT (name) DO UPDATE SET value = excluded.value`,
    );
    reservedSeq = upTo;
  });

  const takeSeq = Effect.fn("RelayMessageCore.takeSeq")(function* () {
    if (nextSeq > reservedSeq) yield* reserve(nextSeq + SEQ_BLOCK);
    const seq = nextSeq;
    nextSeq += 1;
    return seq;
  });

  /** After a start or restart: nothing is in flight, and any row may have been sent. */
  const start = Effect.fn("RelayMessageCore.start")(function* () {
    const rows = yield* sql<{ readonly value: string }>`
      SELECT value FROM fwai_message_channel WHERE name = ${SEQ_STATE}`;
    const reserved = rows[0] === undefined ? 0 : Number(rows[0].value);
    nextSeq = Math.max(yield* now, reserved + 1);
    const [lastBackground] = yield* sql<{ readonly value: string }>`
      SELECT value FROM fwai_message_channel WHERE name = ${BACKGROUND_STATE}`;
    const sentAt = Number(lastBackground?.value);
    quietUntil = Number.isFinite(sentAt) ? sentAt + BACKGROUND_WINDOW_MS : null;
    yield* reserve(nextSeq + SEQ_BLOCK);
    yield* transaction(sql`UPDATE fwai_message_outbox SET sent = 1, in_flight = NULL`);
    yield* refreshBinding();
  });

  const refuse = Effect.fn("RelayMessageCore.refuse")(function* (
    message: StoredMessage,
    code: string,
  ) {
    const onRefused = types.get(message.type)?.onRefused;
    if (onRefused !== undefined) yield* onRefused(sentMessage(message), code);
  });

  /** Each named type's feature hears that the relay cannot carry it; in the caller's transaction. */
  const unavailable = Effect.fn("RelayMessageCore.unavailable")(function* (
    names: ReadonlyArray<string>,
  ) {
    for (const name of new Set(names)) {
      const onUnavailable = types.get(name)?.onUnavailable;
      if (onUnavailable !== undefined) yield* onUnavailable;
    }
  });

  /** Inside the caller's transaction, with its own writes. */
  const send = Effect.fn("RelayMessageCore.send")(function* (input: {
    readonly type: string;
    readonly key: string;
    readonly body: unknown;
    readonly ttlSeconds?: number;
    /** A catch-up row: paced under this group (`BACKGROUND_PER_MINUTE`), never `prompt`. */
    readonly background?: string;
  }) {
    const handling = types.get(input.type);
    if (handling === undefined) {
      return yield* Effect.die(new Error(`${input.type} is not a registered message type`));
    }
    const { definition } = handling;
    if (definition.latest && input.ttlSeconds !== undefined) {
      return yield* new RelayMessageInvalid({ reason: "a latest message never expires" });
    }
    if (relayMessageJsonBytes(input.body) > RELAY_MESSAGES_MAX_BODY_BYTES) {
      return yield* new RelayMessageInvalid({ reason: "body too large" });
    }
    const at = yield* now;
    const maxTtl = definition.maxTtlSeconds ?? 0;
    const ttlSeconds = definition.latest ? undefined : Math.min(input.ttlSeconds ?? maxTtl, maxTtl);
    const message: StoredMessage = {
      id: yield* uuid,
      type: input.type,
      key: input.key,
      body: input.body,
      ...(ttlSeconds === undefined ? {} : { ttlSeconds, expiresAt: at + ttlSeconds * 1_000 }),
      createdAt: at,
    };
    // The account the write was made under, never the one the channel saw last: an account
    // switched away and back before the next round would otherwise carry this to the wrong one.
    const stamp = yield* options.stampBinding ?? options.readBinding;
    // Unlinked, or an older relay: the feature keeps its own path.
    if (stamp === null || paused) {
      yield* refuse(message, RelayMessageRefusal.unsupported);
      return message.id;
    }
    const binding = bindingKey(stamp);
    let background = input.background;
    if (!definition.latest) {
      const [count] = yield* sql<{ readonly count: unknown }>`
        SELECT COUNT(*) AS count FROM fwai_message_outbox
        WHERE binding = ${binding} AND latest = 0`;
      if (num(count?.count) >= (options.outboxEventLimit ?? RELAY_MESSAGES_OUTBOX_EVENT_LIMIT)) {
        return yield* new RelayMessageOutboxFull();
      }
    } else {
      // A catch-up copy that replaces one not yet sent goes as that one would have.
      const replaced = yield* sql<{ readonly background: unknown }>`
        SELECT json_extract(message_json, '$.background') AS background FROM fwai_message_outbox
        WHERE binding = ${binding} AND type = ${input.type} AND key = ${input.key}
          AND in_flight IS NULL`;
      if (replaced.some((row) => row.background === null)) background = undefined;
      yield* sql`DELETE FROM fwai_message_outbox
        WHERE binding = ${binding} AND type = ${input.type} AND key = ${input.key}
          AND in_flight IS NULL`;
    }
    // A new message takes its key's waiting catch-up copies along (one per `latest` type at most),
    // so it never waits behind them; catch-up events step aside instead (`begin`).
    if (background === undefined) {
      yield* sql`UPDATE fwai_message_outbox
        SET message_json = json_remove(message_json, '$.background')
        WHERE binding = ${binding} AND key = ${input.key} AND latest = 1
          AND json_extract(message_json, '$.background') IS NOT NULL`;
    }
    const stored = background === undefined ? message : { ...message, background };
    yield* sql`INSERT INTO fwai_message_outbox (id, binding, type, key, latest, message_json)
      VALUES (${message.id}, ${binding}, ${input.type}, ${input.key},
        ${definition.latest ? 1 : 0}, ${yield* encodeStored(stored).pipe(Effect.orDie)})`;
    const prompt = handling.prompt === true && background === undefined;
    if (prompt) {
      keyBackoff.delete(input.key);
      promptWrites += 1;
      promptedAt.set(input.key, promptWrites);
    }
    if (options.onSend !== undefined) yield* options.onSend;
    if (prompt && options.onPrompt !== undefined) yield* options.onPrompt;
    return message.id;
  });

  /** Reads the binding; a new complete one drops every other binding's rows. */
  const refreshBinding = Effect.fn("RelayMessageCore.refreshBinding")(function* () {
    const binding = yield* options.readBinding;
    if (binding === null) return null;
    const key = bindingKey(binding);
    const changed = current === null || current.key !== key;
    if (changed) {
      yield* transaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM fwai_message_outbox WHERE binding != ${key}`;
          yield* sql`DELETE FROM fwai_message_inbox WHERE binding != ${key}`;
          if (options.onBindingReplaced !== undefined) yield* options.onBindingReplaced(key);
        }),
      );
      keyBackoff.clear();
      promptedAt.clear();
    }
    const fresh = changed || current?.credential !== binding.credential;
    current = { key, credential: binding.credential };
    if (fresh && options.onBinding !== undefined) yield* options.onBinding(binding);
    return binding;
  });

  /** Builds the next request and records which rows it sends, before it goes out. */
  const begin = Effect.fn("RelayMessageCore.begin")(function* () {
    if (paused) return null;
    const binding = yield* refreshBinding();
    if (binding === null) return null;
    const key = bindingKey(binding);
    const seq = yield* takeSeq();
    const at = yield* now;
    const writesBefore = promptWrites;
    type Candidate = {
      readonly seq: number;
      readonly id: string;
      readonly key: string;
      readonly latest: number;
      readonly sent: number;
      readonly messageJson: string;
      readonly background: string | null;
    };
    // Keys with a `prompt` message go first as whole keys, each still in the order written: an
    // older value of the key put after a newer one would bring a revoked share back.
    const passes = promptTypes.length === 0 ? (["all"] as const) : (["prompt", "rest"] as const);
    const candidatesAfter = (pass: (typeof passes)[number], after: number) =>
      pass === "all"
        ? sql<Candidate>`SELECT seq, id, key, latest, sent, message_json AS "messageJson",
              json_extract(message_json, '$.background') AS background
            FROM fwai_message_outbox
            WHERE binding = ${key} AND seq > ${after} ORDER BY seq LIMIT ${OUTBOX_SCAN}`
        : pass === "prompt"
          ? sql<Candidate>`SELECT seq, id, key, latest, sent, message_json AS "messageJson",
                json_extract(message_json, '$.background') AS background
              FROM fwai_message_outbox o
              WHERE binding = ${key} AND seq > ${after} AND EXISTS (
                SELECT 1 FROM fwai_message_outbox p WHERE p.binding = o.binding
                  AND p.key = o.key AND p.type IN ${sql.in(promptTypes)}
                  AND json_extract(p.message_json, '$.background') IS NULL)
              ORDER BY seq LIMIT ${OUTBOX_SCAN}`
          : sql<Candidate>`SELECT seq, id, key, latest, sent, message_json AS "messageJson",
                json_extract(message_json, '$.background') AS background
              FROM fwai_message_outbox o
              WHERE binding = ${key} AND seq > ${after} AND NOT EXISTS (
                SELECT 1 FROM fwai_message_outbox p WHERE p.binding = o.binding
                  AND p.key = o.key AND p.type IN ${sql.in(promptTypes)}
                  AND json_extract(p.message_json, '$.background') IS NULL)
              ORDER BY seq LIMIT ${OUTBOX_SCAN}`;
    // A clock set back leaves no stamp in the future to hold catch-up for as long.
    const paced = backgroundSent.filter(
      (entry) => entry.at > at - BACKGROUND_WINDOW_MS && entry.at <= at,
    );
    const perGroup = new Map<string, number>();
    for (const entry of paced) perGroup.set(entry.group, (perGroup.get(entry.group) ?? 0) + 1);
    // A clock set back ends no hold early, and leaves none longer than a minute from now.
    const hold = (until: number | null) =>
      until === null || until <= at ? null : Math.min(until, at + BACKGROUND_WINDOW_MS);
    quietUntil = hold(quietUntil);
    for (const [group, until] of groupHeldUntil) {
      const held = hold(until);
      if (held === null) groupHeldUntil.delete(group);
      else groupHeldUntil.set(group, held);
    }
    /** When a catch-up row of `group` may go, or null when it may now. */
    const pacedUntil = (group: string) => {
      if (quietUntil !== null) return quietUntil;
      const held = groupHeldUntil.get(group);
      if (held !== undefined) return held;
      if (paced.length >= BACKGROUND_PER_MINUTE) return paced[0]!.at + BACKGROUND_WINDOW_MS;
      if ((perGroup.get(group) ?? 0) < BACKGROUND_PER_GROUP_PER_MINUTE) return null;
      return paced.find((entry) => entry.group === group)!.at + BACKGROUND_WINDOW_MS;
    };
    let freeAt: number | null = null;
    const pacedNow = new Set<string>();
    const built = yield* transaction(
      Effect.gen(function* () {
        const ack = (yield* sql<{ readonly id: string }>`
          SELECT id FROM fwai_message_inbox WHERE binding = ${key} AND acked = 0
          ORDER BY seq LIMIT ${ackLimit}`).map((row) => row.id);
        // Keys where a catch-up event waits alongside a new row. The event only repeats one that
        // went before, so the new row need not follow it: it steps aside to a later request, still
        // paced, and never rides along unpaced however many there are.
        const stepAside = new Set(
          (yield* sql<{ readonly key: string }>`SELECT DISTINCT key FROM fwai_message_outbox b
            WHERE binding = ${key} AND latest = 0
              AND json_extract(message_json, '$.background') IS NOT NULL
              AND EXISTS (SELECT 1 FROM fwai_message_outbox n
                WHERE n.binding = b.binding AND n.key = b.key
                  AND json_extract(n.message_json, '$.background') IS NULL)`).map((row) => row.key),
        );
        const send: Array<unknown> = [];
        const rows: Array<RoundRow> = [];
        const held = new Set<string>();
        const waiting = new Set<string>();
        const aside = new Set<string>();
        let bytes = 0;
        let full = false;
        // Pages past keys held by backoff, so their rows never take other keys' places; the
        // request is full only when a row that could go now was left out.
        scan: for (const pass of passes) {
          let after = -1;
          for (;;) {
            const candidates = yield* candidatesAfter(pass, after);
            for (const candidate of candidates) {
              after = num(candidate.seq);
              // Held keys are skipped on the column, so a stuck key's rows are never decoded.
              if (held.has(candidate.key)) continue;
              const backoff = keyBackoff.get(candidate.key);
              if (backoff !== undefined && backoff.until > at) {
                held.add(candidate.key);
                waiting.add(candidate.key);
                continue;
              }
              if (
                candidate.background !== null &&
                candidate.latest === 0 &&
                stepAside.has(candidate.key)
              ) {
                waiting.add(candidate.key);
                aside.add(candidate.key);
                continue;
              }
              // A catch-up row past its share waits, and its key with it.
              const until = candidate.background === null ? null : pacedUntil(candidate.background);
              if (until !== null) {
                held.add(candidate.key);
                waiting.add(candidate.key);
                pacedNow.add(candidate.key);
                freeAt = freeAt === null ? until : Math.min(freeAt, until);
                continue;
              }
              const message = Option.getOrNull(decodeStored(candidate.messageJson));
              if (message === null) {
                yield* sql`DELETE FROM fwai_message_outbox WHERE id = ${candidate.id}`;
                continue;
              }
              const ttlSeconds = remainingSeconds(message, at);
              if (ttlSeconds === 0 && candidate.sent === 0) {
                yield* refuse(message, RelayMessageRefusal.expired);
                yield* sql`DELETE FROM fwai_message_outbox WHERE id = ${candidate.id}`;
                continue;
              }
              const size = relayMessageJsonBytes(message.body);
              if (
                send.length >= RELAY_MESSAGES_MAX_SEND ||
                (send.length > 0 && bytes + size > RELAY_MESSAGES_MAX_BATCH_BYTES)
              ) {
                full = true;
                break scan;
              }
              bytes += size;
              if (message.background !== undefined) {
                paced.push({ at, group: message.background });
                perGroup.set(message.background, (perGroup.get(message.background) ?? 0) + 1);
              }
              waiting.add(message.key);
              send.push({
                id: message.id,
                type: message.type,
                key: message.key,
                ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
                body: message.body,
              });
              rows.push({
                id: message.id,
                type: message.type,
                key: message.key,
                latest: candidate.latest === 1,
                wasSent: candidate.sent === 1,
                background: message.background ?? null,
              });
            }
            if (candidates.length < OUTBOX_SCAN) break;
          }
        }
        // The whole outbox was read: a key with nothing left waits for nothing.
        if (!full) {
          for (const backoffKey of keyBackoff.keys()) {
            if (!waiting.has(backoffKey)) keyBackoff.delete(backoffKey);
          }
        }
        if (rows.length > 0) {
          yield* sql`UPDATE fwai_message_outbox SET sent = 1, in_flight = ${seq}
            WHERE id IN ${sql.in(rows.map((row) => row.id))}`;
        }
        if (rows.some((row) => row.background !== null)) {
          yield* sql`INSERT INTO fwai_message_channel (name, value)
            VALUES (${BACKGROUND_STATE}, ${String(at)})
            ON CONFLICT (name) DO UPDATE SET value = excluded.value`;
        }
        yield* point("begin.beforeCommit");
        return { ack, send, rows, full, aside };
      }),
    );
    backgroundSent = paced;
    backgroundFreeAt = freeAt;
    pacedKeys = pacedNow;
    yield* point("begin.afterCommit");
    const prompt = built.rows.some((row) => isPrompt(row.type) && row.background === null);
    const round: RelaySyncRound = {
      binding,
      request: { account: binding.accountId, seq, accepts, ack: built.ack, send: built.send },
      rows: built.rows,
      full: built.full || built.ack.length >= ackLimit || built.aside.size > 0,
      prompt,
      timeoutMs: prompt ? PROMPT_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
      startedAt: yield* now,
      promptWrites: writesBefore,
    };
    return round;
  });

  /** The channel stopped waiting for this round's answer: its rows wait as if it had none. */
  const abandon = Effect.fn("RelayMessageCore.abandon")(function* (round: RelaySyncRound) {
    yield* transaction(releaseRound(round));
  });

  /** A `prompt` message waits in the outbox of the binding the channel saw last. */
  const promptWaiting = Effect.fn("RelayMessageCore.promptWaiting")(function* () {
    if (promptTypes.length === 0 || current === null) return false;
    const rows = yield* sql<{ readonly id: string }>`SELECT id FROM fwai_message_outbox
      WHERE binding = ${current.key} AND type IN ${sql.in(promptTypes)}
        AND json_extract(message_json, '$.background') IS NULL LIMIT 1`;
    return rows.length > 0;
  });

  const releaseRound = (round: RelaySyncRound) =>
    round.rows.length === 0
      ? Effect.void
      : sql`UPDATE fwai_message_outbox SET in_flight = NULL
          WHERE in_flight = ${round.request.seq}`.pipe(Effect.asVoid);

  const storedOf = Effect.fn("RelayMessageCore.storedOf")(function* (id: string) {
    const rows = yield* sql<{ readonly messageJson: string }>`
      SELECT message_json AS "messageJson" FROM fwai_message_outbox WHERE id = ${id}`;
    return rows[0] === undefined ? null : Option.getOrNull(decodeStored(rows[0].messageJson));
  });

  /**
   * An older relay: messages that never reached it go back to their features, as unsupported, and
   * every feature hears it, idle ones too.
   */
  const downgrade = Effect.fn("RelayMessageCore.downgrade")(function* (round: RelaySyncRound) {
    paused = true;
    // A resume starts over: what is left goes at once, and backoff of a key gone holds nothing.
    keyBackoff.clear();
    promptedAt.clear();
    const key = bindingKey(round.binding);
    const firstSent = new Set(round.rows.filter((row) => !row.wasSent).map((row) => row.id));
    yield* transaction(
      Effect.gen(function* () {
        const rows = yield* sql<{
          readonly id: string;
          readonly type: string;
          readonly key: string;
          readonly latest: number;
          readonly sent: number;
        }>`SELECT id, type, key, latest, sent FROM fwai_message_outbox
          WHERE binding = ${key} ORDER BY seq DESC`;
        const newestLatest = new Set<string>();
        for (const row of rows) {
          const sameKey = `${row.type}\u0000${row.key}`;
          const handBack =
            row.latest === 1 ? !newestLatest.has(sameKey) : row.sent === 0 || firstSent.has(row.id);
          if (row.latest === 1) newestLatest.add(sameKey);
          if (row.latest === 0 && !handBack) continue;
          if (handBack) {
            const message = yield* storedOf(row.id);
            if (message !== null) yield* refuse(message, RelayMessageRefusal.unsupported);
          }
          yield* sql`DELETE FROM fwai_message_outbox WHERE id = ${row.id}`;
        }
        yield* sql`UPDATE fwai_message_outbox SET in_flight = NULL
          WHERE in_flight = ${round.request.seq}`;
        yield* unavailable([...types.keys()]);
        yield* point("downgrade.beforeCommit");
      }),
    );
  });

  /** Writes deliveries to disk; an id already there is acknowledged again, not handled again. */
  const store = Effect.fn("RelayMessageCore.store")(function* (
    key: string,
    receive: ReadonlyArray<unknown>,
  ) {
    const at = yield* now;
    let added = 0;
    yield* durably(
      Effect.gen(function* () {
        for (const raw of receive) {
          const id = deliveryIdOf(raw);
          if (id === null) continue;
          const existing = yield* sql<{ readonly seq: number }>`
            SELECT seq FROM fwai_message_inbox WHERE binding = ${key} AND id = ${id}`;
          if (existing.length > 0) {
            yield* sql`UPDATE fwai_message_inbox SET acked = 0 WHERE binding = ${key} AND id = ${id}`;
            continue;
          }
          added += 1;
          yield* sql`INSERT INTO fwai_message_inbox
              (binding, id, type, key, state, received_at, delivery_json)
            VALUES (${key}, ${id}, ${fieldOf(raw, "type") ?? ""},
              ${fieldOf(raw, "key") ?? `invalid:${id}`}, ${"pending"}, ${at},
              ${yield* encodeUnknown(raw).pipe(Effect.orDie)})`;
        }
        yield* point("store.beforeCommit");
      }),
    );
    yield* point("store.afterCommit");
    return added;
  });

  const finish = Effect.fn("RelayMessageCore.finish")(function* (
    round: RelaySyncRound,
    outcome: RelaySyncOutcome,
  ) {
    const key = bindingKey(round.binding);
    const failed = failedFinish;
    const now_ = yield* now;
    // Measured on the system clock, which runs on while the computer sleeps: an answer that took
    // longer than the round's timeout may be stale, so none of it is stored or acknowledged.
    if (outcome._tag !== "Failed" && now_ - round.startedAt > round.timeoutMs + STALE_GRACE_MS) {
      yield* transaction(releaseRound(round));
      return failed;
    }
    if (outcome._tag !== "Failed") {
      // The answer belongs to the binding the request was made for, never to a newer one.
      const binding = yield* options.readBinding;
      if (
        binding === null ||
        bindingKey(binding) !== key ||
        binding.credential !== round.binding.credential
      ) {
        yield* transaction(releaseRound(round));
        return settled(true);
      }
    }
    switch (outcome._tag) {
      case "Failed":
      case "Unauthorized":
      case "AccountMismatch":
        yield* transaction(releaseRound(round));
        return failed;
      case "StaleSeq":
        nextSeq = Math.max(nextSeq, outcome.maxSeq + 1);
        yield* transaction(releaseRound(round));
        return settled(true);
      case "NotFound":
        yield* downgrade(round);
        return settled(false);
      case "Ok":
        break;
    }
    const { response } = outcome;
    const results = new Map(response.results.map((result) => [result.id, result]));
    yield* transaction(
      Effect.gen(function* () {
        if (round.request.ack.length > 0) {
          yield* sql`UPDATE fwai_message_inbox SET acked = 1
            WHERE binding = ${key} AND id IN ${sql.in(round.request.ack)}`;
          yield* sql`UPDATE fwai_message_inbox SET delivery_json = NULL
            WHERE binding = ${key} AND acked = 1 AND state != ${"pending"}
              AND delivery_json IS NOT NULL`;
        }
        const open = new Set<string>();
        for (const row of round.rows) {
          const result = open.has(row.key) ? undefined : results.get(row.id);
          if (result === undefined) {
            // Over a limit, or a mailbox that takes no more: that group's catch-up rests a minute.
            if (!open.has(row.key) && row.background !== null) {
              groupHeldUntil.set(row.background, now_ + BACKGROUND_WINDOW_MS);
            }
            open.add(row.key);
            continue;
          }
          if (result.refused !== undefined) {
            const message = yield* storedOf(row.id);
            if (message !== null) yield* refuse(message, result.refused);
          } else {
            const onAccepted = types.get(row.type)?.onAccepted;
            const message = onAccepted === undefined ? null : yield* storedOf(row.id);
            if (message !== null) yield* onAccepted!(sentMessage(message));
          }
          yield* sql`DELETE FROM fwai_message_outbox WHERE id = ${row.id}`;
        }
        const promptKeys = new Set(
          promptTypes.length === 0 || open.size === 0
            ? []
            : (yield* sql<{ readonly key: string }>`SELECT DISTINCT key FROM fwai_message_outbox
                WHERE binding = ${key} AND type IN ${sql.in(promptTypes)}
                  AND json_extract(message_json, '$.background') IS NULL
                  AND key IN ${sql.in([...open])}`).map((row) => row.key),
        );
        for (const openKey of open) {
          if ((promptedAt.get(openKey) ?? 0) > round.promptWrites) {
            keyBackoff.delete(openKey);
            continue;
          }
          const attempts = (keyBackoff.get(openKey)?.attempts ?? 0) + 1;
          const max = promptKeys.has(openKey) ? PROMPT_BACKOFF_MAX_MS : KEY_BACKOFF_MAX_MS;
          keyBackoff.set(openKey, { attempts, until: now_ + backoffMs(attempts, max) });
          pacedKeys.delete(openKey);
        }
        for (const row of round.rows) {
          if (!open.has(row.key)) keyBackoff.delete(row.key);
          if ((promptedAt.get(row.key) ?? Infinity) <= round.promptWrites) {
            promptedAt.delete(row.key);
          }
        }
        if (response.unsupported !== undefined) yield* unavailable(response.unsupported);
        yield* releaseRound(round);
        yield* point("finish.beforeCommit");
      }),
    );
    yield* point("finish.afterCommit");
    const received = response.receive.length > 0 ? yield* store(key, response.receive) : 0;
    return {
      again: response.more || response.receive.length > 0 || round.full,
      failed: false,
      received: received > 0,
      synced: true,
      caughtUp: !response.more,
    } satisfies RelaySyncFinish;
  });

  /** The earliest moment a key held back by backoff or pacing may be sent; `null` when none is. */
  const nextKeyRetry = () => {
    let earliest: number | null = backgroundFreeAt;
    for (const [key, { until }] of keyBackoff) {
      if (pacedKeys.has(key)) continue;
      if (earliest === null || until < earliest) earliest = until;
    }
    return earliest;
  };

  const markFinished = Effect.fn("RelayMessageCore.markFinished")(function* (
    seq: number,
    state: "done" | "failed",
    at: number,
  ) {
    yield* sql`UPDATE fwai_message_inbox SET state = ${state}, finished_at = ${at},
        delivery_json = CASE WHEN acked = 1 THEN NULL ELSE delivery_json END
      WHERE seq = ${seq}`;
  });

  const fail = Effect.fn("RelayMessageCore.fail")(function* (
    seq: number,
    raw: unknown,
    reason: string,
    at: number,
  ) {
    const type = fieldOf(raw, "type") ?? "";
    const onFailed = types.get(type)?.onFailed;
    const from =
      typeof raw === "object" && raw !== null && "from" in raw
        ? (raw as { readonly from: DesktopFailedDelivery["from"] }).from
        : undefined;
    if (onFailed !== undefined) {
      yield* onFailed(
        {
          id: deliveryIdOf(raw) ?? "",
          type,
          key: fieldOf(raw, "key") ?? "",
          ...(from === undefined ? {} : { from }),
          body:
            typeof raw === "object" && raw !== null && "body" in raw
              ? (raw as { readonly body: unknown }).body
              : undefined,
        },
        reason,
      );
    }
    yield* markFinished(seq, "failed", at);
  });

  type InboxRow = RelayInboxRow;

  /** What a delivery is, and why it cannot be handled (`null`: it can). */
  const judge = (row: InboxRow, at: number) => {
    const raw = Option.getOrNull(decodeUnknown(row.deliveryJson));
    const delivery = Option.getOrNull(decodeDelivery(raw));
    const handling = delivery === null ? undefined : types.get(delivery.type);
    const body =
      delivery === null || handling === undefined
        ? null
        : bodyDecoders.get(delivery.type)!(delivery.body);
    const reason =
      delivery === null || body === null || Option.isNone(body)
        ? delivery !== null && handling === undefined
          ? RelayMessageRefusal.unsupported
          : RelayMessageRefusal.invalid
        : handling?.handle === undefined && handling?.run === undefined
          ? RelayMessageRefusal.unsupported
          : delivery.ttlSeconds !== undefined && row.receivedAt + delivery.ttlSeconds * 1_000 <= at
            ? RelayMessageRefusal.expired
            : null;
    const decoded =
      reason === null
        ? {
            id: delivery!.id,
            type: delivery!.type,
            key: delivery!.key,
            ...(delivery!.from === undefined ? {} : { from: delivery!.from }),
            body: Option.getOrThrow(body!),
          }
        : null;
    return { raw, handling, reason, delivery: decoded };
  };

  /** A latest delivery that a newer one of its type and key already replaced. */
  const replaced = Effect.fn("RelayMessageCore.replaced")(function* (row: InboxRow) {
    const newer = yield* sql<{ readonly seq: number }>`
      SELECT seq FROM fwai_message_inbox WHERE binding = ${row.binding}
        AND type = ${row.type} AND key = ${row.key} AND seq > ${row.seq} LIMIT 1`;
    return newer.length > 0;
  });

  /** A failed attempt: retried with backoff, or failed for good after ten. */
  const retryLater = Effect.fn("RelayMessageCore.retryLater")(function* (
    row: InboxRow,
    raw: unknown,
    at: number,
    cause: unknown,
    /** A run's attempt may end long after the binding changed: only a live row is failed. */
    checked = false,
  ) {
    yield* Effect.logWarning("A channel delivery could not be handled", {
      type: row.type,
      attempt: row.attempts + 1,
      cause,
    });
    const attempts = row.attempts + 1;
    const record =
      attempts >= INBOX_ATTEMPTS
        ? fail(row.seq, raw, "failed", at)
        : sql`UPDATE fwai_message_inbox SET attempts = ${attempts},
              next_attempt_at = ${at + backoffMs(attempts)}
            WHERE seq = ${row.seq} AND state = ${"pending"}`.pipe(Effect.asVoid);
    yield* transaction(
      checked
        ? Effect.gen(function* () {
            if ((yield* liveBindingKey) !== row.binding) return;
            const still = yield* sql<{ readonly state: string }>`
              SELECT state FROM fwai_message_inbox WHERE seq = ${row.seq}`;
            if (still[0]?.state === "pending") yield* record;
          })
        : record,
    ).pipe(
      Effect.catchTags({
        SqlError: (cause: SqlError.SqlError) =>
          Effect.logWarning("Could not record a failed delivery", { cause }),
        DesktopMessageHandlerError: (cause) =>
          Effect.logWarning("A delivery's failure callback failed", { cause }),
      }),
    );
  });

  const handleOne = Effect.fn("RelayMessageCore.handleOne")(function* (row: InboxRow) {
    const at = yield* now;
    const { raw, handling, reason, delivery } = judge(row, at);
    const outcome = yield* transaction(
      Effect.gen(function* () {
        if ((yield* liveBindingKey) !== row.binding) return "skipped" as const;
        const still = yield* sql<{ readonly state: string }>`
          SELECT state FROM fwai_message_inbox WHERE seq = ${row.seq}`;
        if (still[0]?.state !== "pending") return "skipped" as const;
        if (reason !== null) {
          yield* fail(row.seq, raw, reason, at);
        } else if (handling!.definition.latest) {
          if (!(yield* replaced(row))) yield* handling!.handle!(delivery!);
          yield* markFinished(row.seq, "done", at);
        } else {
          yield* handling!.handle!(delivery!);
          yield* markFinished(row.seq, "done", at);
        }
        yield* point("handle.beforeCommit");
        return "finished" as const;
      }),
    ).pipe(
      Effect.catchTags({
        SqlError: (cause: SqlError.SqlError) => Effect.succeed({ retry: cause } as const),
        DesktopMessageHandlerError: (cause) => Effect.succeed({ retry: cause } as const),
      }),
    );
    if (typeof outcome === "string") return;
    yield* retryLater(row, raw, at, outcome.retry);
  });

  /** The binding as it is now, not as the last round saw it: an account may have switched since. */
  const liveBindingKey = Effect.map(options.stampBinding ?? options.readBinding, (binding) =>
    binding === null ? null : bindingKey(binding),
  );

  const pendingRows = Effect.fn("RelayMessageCore.pendingRows")(function* (
    binding: string,
    kind: "handle" | "run",
  ) {
    const rows =
      runTypes.length === 0
        ? kind === "run"
          ? []
          : yield* sql<Record<string, unknown>>`
            SELECT seq, binding, type, key, attempts, next_attempt_at AS "nextAttemptAt",
              received_at AS "receivedAt", delivery_json AS "deliveryJson"
            FROM fwai_message_inbox WHERE binding = ${binding} AND state = ${"pending"}
            ORDER BY seq`
        : kind === "run"
          ? yield* sql<Record<string, unknown>>`
            SELECT seq, binding, type, key, attempts, next_attempt_at AS "nextAttemptAt",
              received_at AS "receivedAt", delivery_json AS "deliveryJson"
            FROM fwai_message_inbox WHERE binding = ${binding} AND state = ${"pending"}
              AND type IN ${sql.in(runTypes)}
            ORDER BY seq`
          : yield* sql<Record<string, unknown>>`
            SELECT seq, binding, type, key, attempts, next_attempt_at AS "nextAttemptAt",
              received_at AS "receivedAt", delivery_json AS "deliveryJson"
            FROM fwai_message_inbox WHERE binding = ${binding} AND state = ${"pending"}
              AND type NOT IN ${sql.in(runTypes)}
            ORDER BY seq`;
    const pending = rows.map((row): InboxRow => ({
      seq: num(row.seq),
      binding: String(row.binding),
      type: String(row.type),
      key: String(row.key),
      attempts: num(row.attempts),
      nextAttemptAt: row.nextAttemptAt === null ? null : num(row.nextAttemptAt),
      receivedAt: num(row.receivedAt),
      deliveryJson: String(row.deliveryJson),
    }));
    const heads = new Map<string, InboxRow>();
    for (const row of pending) if (!heads.has(row.key)) heads.set(row.key, row);
    return heads;
  });

  /** Handles what waits for `handle`, each key in arrival order, keys side by side. When to come back. */
  const drainInbox = Effect.fn("RelayMessageCore.drainInbox")(function* () {
    const binding = yield* liveBindingKey;
    if (binding === null) return { nextAt: null };
    let nextAt: number | null = null;
    for (;;) {
      const at = yield* now;
      const heads = yield* pendingRows(binding, "handle");
      const due: Array<InboxRow> = [];
      nextAt = null;
      for (const head of heads.values()) {
        if (head.nextAttemptAt === null || head.nextAttemptAt <= at) due.push(head);
        else if (nextAt === null || head.nextAttemptAt < nextAt) nextAt = head.nextAttemptAt;
      }
      if (due.length === 0) break;
      yield* Effect.forEach(due, handleOne, { concurrency: INBOX_CONCURRENCY, discard: true });
    }
    const at = yield* now;
    yield* transaction(
      sql`DELETE FROM fwai_message_inbox WHERE binding = ${binding} AND state != ${"pending"}
        AND acked = 1 AND finished_at < ${at - INBOX_RETENTION_MS}`,
    );
    return { nextAt };
  });

  /**
   * Claims the next deliveries for `run`, one per key, as many as slots are free: four, and one
   * more for reserved types. Each claim is released when its `runOne` ends. When to come back.
   */
  const takeRuns = Effect.fn("RelayMessageCore.takeRuns")(function* () {
    const claims: Array<RelayRunClaim> = [];
    if (runTypes.length === 0) return { claims, nextAt: null };
    const binding = yield* liveBindingKey;
    if (binding === null) return { claims, nextAt: null };
    const at = yield* now;
    let nextAt: number | null = null;
    for (const head of (yield* pendingRows(binding, "run")).values()) {
      if (runningKeys.has(head.key)) continue;
      if (head.nextAttemptAt !== null && head.nextAttemptAt > at) {
        if (nextAt === null || head.nextAttemptAt < nextAt) nextAt = head.nextAttemptAt;
        continue;
      }
      const reserved = types.get(head.type)?.reserved === true;
      if (reserved ? runningReserved >= RUN_RESERVED_SLOTS : runningSlots >= RUN_SLOTS) continue;
      if (reserved) runningReserved += 1;
      else runningSlots += 1;
      runningKeys.add(head.key);
      claims.push({ row: head, reserved });
    }
    return { claims, nextAt };
  });

  const release = (claim: RelayRunClaim) =>
    Effect.sync(() => {
      runningKeys.delete(claim.row.key);
      if (claim.reserved) runningReserved -= 1;
      else runningSlots -= 1;
    });

  const markRun = Effect.fn("RelayMessageCore.markRun")(function* (
    row: InboxRow,
    act: (raw: unknown, at: number) => Effect.Effect<void, DesktopMessageCallbackError>,
    raw: unknown,
  ) {
    const at = yield* now;
    return yield* transaction(
      Effect.gen(function* () {
        if ((yield* liveBindingKey) !== row.binding) return;
        const still = yield* sql<{ readonly state: string }>`
          SELECT state FROM fwai_message_inbox WHERE seq = ${row.seq}`;
        if (still[0]?.state !== "pending") return;
        yield* act(raw, at);
        yield* point("run.beforeCommit");
      }),
    ).pipe(
      Effect.as(null),
      Effect.catchTags({
        SqlError: (cause: SqlError.SqlError) => Effect.succeed(cause),
        DesktopMessageHandlerError: (cause) => Effect.succeed(cause),
      }),
    );
  });

  /**
   * Runs one claimed delivery outside any transaction once the binding is checked, then marks it
   * in a transaction of its own; at least once, since a crash before the mark runs it again.
   */
  const runOne = Effect.fn("RelayMessageCore.runOne")(
    function* (claim: RelayRunClaim) {
      const { row } = claim;
      const at = yield* now;
      const { raw, handling, reason, delivery } = judge(row, at);
      if ((yield* liveBindingKey) !== row.binding) return;
      const still = yield* sql<{ readonly state: string }>`
      SELECT state FROM fwai_message_inbox WHERE seq = ${row.seq}`;
      if (still[0]?.state !== "pending") return;
      // A mark that could not be written counts as a failed attempt, so it backs off.
      const marked = (failure: unknown) =>
        failure === null
          ? Effect.void
          : Effect.flatMap(now, (at) => retryLater(row, raw, at, failure, true));
      if (reason !== null) {
        return yield* marked(yield* markRun(row, (raw, at) => fail(row.seq, raw, reason, at), raw));
      }
      if (handling!.definition.latest && (yield* replaced(row))) {
        return yield* marked(
          yield* markRun(row, (_, at) => markFinished(row.seq, "done", at), raw),
        );
      }
      // In a fiber of its own: an interruption inside the run is its failure, while one of this
      // fiber (shutdown, a crash in the tests) stops the wait and leaves the row to run again.
      const exit = yield* handling!.run!(delivery!, { receivedAt: row.receivedAt }).pipe(
        Effect.timeoutOption(RUN_TIMEOUT),
        Effect.forkChild,
        Effect.flatMap(Fiber.await),
      );
      yield* point("run.beforeMark");
      if (Exit.isSuccess(exit) && Option.isSome(exit.value)) {
        yield* marked(yield* markRun(row, (_, at) => markFinished(row.seq, "done", at), raw));
        yield* point("run.afterCommit");
        return;
      }
      yield* retryLater(
        row,
        raw,
        yield* now,
        Exit.isSuccess(exit) ? "timed out" : Cause.squash(exit.cause),
        true,
      );
    },
    (effect, claim) => Effect.ensuring(effect, release(claim)),
  );

  /** Pending inbox rows that match, by seq, under the live binding; `null` without one. */
  const pendingMatching = Effect.fn("RelayMessageCore.pendingMatching")(function* (
    matches: (delivery: { readonly type: string; readonly key: string }) => boolean,
    among?: ReadonlyArray<number>,
  ) {
    const binding = yield* liveBindingKey;
    if (binding === null) return null;
    const rows = yield* sql<{ readonly seq: number; readonly type: string; readonly key: string }>`
      SELECT seq, type, key FROM fwai_message_inbox
      WHERE binding = ${binding} AND state = ${"pending"} ORDER BY seq`;
    const within = among === undefined ? null : new Set(among);
    return {
      binding,
      seqs: rows
        .filter((row) => (within === null || within.has(num(row.seq))) && matches(row))
        .map((row) => num(row.seq)),
    };
  });

  return {
    start,
    send,
    begin,
    finish,
    abandon,
    promptWaiting,
    drainInbox,
    takeRuns,
    runOne,
    pendingMatching,
    nextKeyRetry,
    /** The tunnel reconnected: try the relay again after a downgrade. */
    resume: Effect.sync(() => {
      paused = false;
    }),
    hasTypes: types.size > 0,
  };
});

export type RelayMessageCore = Effect.Success<ReturnType<typeof makeRelayMessageCore>>;
