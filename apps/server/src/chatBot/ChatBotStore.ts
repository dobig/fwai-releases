import { ChatBot, ChatBotEnvelope, ChatMessageAttachment } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/**
 * A delivery as this environment holds it. `queued`: confirmed, waiting for its bot's turn.
 * `running` / `waiting`: dispatched (`waiting`: an approval or question waits for the owner).
 * `failing`: failed, but the relay has not heard yet. The rest are final; their rows stay so the
 * same delivery seen again does not run again.
 */
export type ChatBotLocalState =
  | "queued"
  | "running"
  | "waiting"
  | "failing"
  | "done"
  | "failed"
  | "cancelled";

/** Still the delivery's to run or answer. */
export const OPEN_STATES: ReadonlyArray<ChatBotLocalState> = ["queued", "running", "waiting"];
/** What `open` lists: everything a sync may still owe the relay. */
const UNFINISHED_STATES: ReadonlyArray<ChatBotLocalState> = [...OPEN_STATES, "failing"];

export interface StoredDelivery {
  readonly deliveryId: string;
  readonly botId: string;
  readonly threadId: string;
  readonly state: ChatBotLocalState;
  readonly envelope: ChatBotEnvelope;
  /** What `fwai_chat_mention` last set for this delivery; null when it never ran. */
  readonly mentionBotIds: ReadonlyArray<string> | null;
  /** The relay's uploads `fwai_chat_attach` last chose for the reply; null when it never ran. */
  readonly attachments: ReadonlyArray<ChatMessageAttachment> | null;
  /** Uploads the relay last said this delivery has left; null before the first. */
  readonly uploadsLeft: number | null;
  readonly runId: string | null;
  /** When its state last changed. */
  readonly updatedAt: string;
}

export interface DeliveryPatch {
  readonly state?: ChatBotLocalState;
  readonly runId?: string;
  readonly mentionBotIds?: ReadonlyArray<string>;
  readonly attachments?: ReadonlyArray<ChatMessageAttachment>;
  readonly uploadsLeft?: number;
}

export class ChatBotStore extends Context.Service<
  ChatBotStore,
  {
    /** The bots the last sync returned for this environment. */
    readonly bots: Effect.Effect<ReadonlyArray<ChatBot>>;
    readonly replaceBots: (bots: ReadonlyArray<ChatBot>) => Effect.Effect<void>;
    /** Every thread a group AI was ever bound to here, removed bots' included. */
    readonly botThreadIds: Effect.Effect<ReadonlyArray<string>>;
    /** Records a bot reported invalid here, before the next sync says so. */
    readonly markInvalid: (botId: string) => Effect.Effect<void>;
    /** A revision that moves after the bots or their threads changed, for clients to read again. */
    readonly changes: Stream.Stream<number>;
    /** Records a delivery once; false when it was already held, whatever became of it. */
    readonly hold: (envelope: ChatBotEnvelope) => Effect.Effect<boolean>;
    readonly get: (deliveryId: string) => Effect.Effect<StoredDelivery | undefined>;
    readonly update: (deliveryId: string, patch: DeliveryPatch) => Effect.Effect<void>;
    /** Deliveries not yet final, `failing` ones included, oldest first. */
    readonly open: Effect.Effect<ReadonlyArray<StoredDelivery>>;
  }
>()("t3/chatBot/ChatBotStore") {}

const encodeBot = Schema.encodeSync(Schema.fromJsonString(ChatBot));
const decodeBot = Schema.decodeUnknownOption(Schema.fromJsonString(ChatBot));
const encodeEnvelope = Schema.encodeSync(Schema.fromJsonString(ChatBotEnvelope));
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(ChatBotEnvelope));
const decodeIds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAttachments = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ChatMessageAttachment)),
);
const encodeAttachments = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(ChatMessageAttachment)),
);

interface DeliveryRow {
  readonly delivery_id: string;
  readonly bot_id: string;
  readonly thread_id: string;
  readonly state: string;
  readonly envelope_json: string;
  readonly mention_bot_ids_json: string | null;
  readonly attachments_json: string | null;
  readonly reply_uploads_left: number | null;
  readonly run_id: string | null;
  readonly updated_at: string;
}

const fromRow = (row: DeliveryRow): StoredDelivery | undefined => {
  const envelope = decodeEnvelope(row.envelope_json);
  if (Option.isNone(envelope)) return undefined;
  return {
    deliveryId: row.delivery_id,
    botId: row.bot_id,
    threadId: row.thread_id,
    state: row.state as ChatBotLocalState,
    envelope: envelope.value,
    mentionBotIds:
      row.mention_bot_ids_json === null
        ? null
        : Option.getOrElse(decodeIds(row.mention_bot_ids_json), () => []),
    attachments:
      row.attachments_json === null
        ? null
        : Option.getOrElse(decodeAttachments(row.attachments_json), () => []),
    uploadsLeft: row.reply_uploads_left,
    runId: row.run_id,
    updatedAt: row.updated_at,
  };
};

export const layer = Layer.effect(
  ChatBotStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const revision = yield* SubscriptionRef.make(0);
    const bump = SubscriptionRef.update(revision, (value) => value + 1);
    const payloads = sql<{
      readonly payload_json: string;
    }>`SELECT payload_json FROM fwai_chat_bots ORDER BY bot_id`;
    return ChatBotStore.of({
      bots: payloads.pipe(
        Effect.map((rows) => rows.flatMap((row) => Option.toArray(decodeBot(row.payload_json)))),
        Effect.orDie,
      ),
      replaceBots: Effect.fn("ChatBotStore.replaceBots")(function* (bots: ReadonlyArray<ChatBot>) {
        const changed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const before = (yield* payloads).map((row) => row.payload_json);
              yield* sql`DELETE FROM fwai_chat_bots`;
              let newThreads = 0;
              for (const bot of bots) {
                yield* sql`
                  INSERT INTO fwai_chat_bots (bot_id, thread_id, payload_json)
                  VALUES (${bot.id}, ${bot.threadId}, ${encodeBot(bot)})
                `;
                const recorded = yield* sql<{ readonly thread_id: string }>`
                  INSERT OR IGNORE INTO fwai_chat_bot_threads (thread_id) VALUES (${bot.threadId})
                  RETURNING thread_id
                `;
                newThreads += recorded.length;
              }
              const after = (yield* payloads).map((row) => row.payload_json);
              return newThreads > 0 || before.join("\n") !== after.join("\n");
            }),
          )
          .pipe(Effect.orDie);
        // After the commit, so a client reading on the bump sees the new rows.
        if (changed) yield* bump;
      }),
      botThreadIds: sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM fwai_chat_bot_threads
      `.pipe(
        Effect.map((rows) => rows.map((row) => row.thread_id)),
        Effect.orDie,
      ),
      markInvalid: Effect.fn("ChatBotStore.markInvalid")(function* (botId: string) {
        const rows = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM fwai_chat_bots WHERE bot_id = ${botId}
        `.pipe(Effect.orDie);
        const bot = rows[0] === undefined ? Option.none() : decodeBot(rows[0].payload_json);
        if (Option.isNone(bot) || bot.value.status === "invalid") return;
        yield* sql`
          UPDATE fwai_chat_bots SET payload_json = ${encodeBot({ ...bot.value, status: "invalid" })}
          WHERE bot_id = ${botId}
        `.pipe(Effect.orDie);
        yield* bump;
      }),
      changes: SubscriptionRef.changes(revision),
      hold: Effect.fn("ChatBotStore.hold")(function* (envelope) {
        const at = yield* now;
        const rows = yield* sql<{ readonly delivery_id: string }>`
          INSERT INTO fwai_chat_bot_deliveries
            (delivery_id, bot_id, thread_id, state, envelope_json, created_at, updated_at)
          VALUES (${envelope.deliveryId}, ${envelope.bot.id}, ${envelope.bot.threadId}, 'queued',
            ${encodeEnvelope(envelope)}, ${at}, ${at})
          ON CONFLICT (delivery_id) DO NOTHING
          RETURNING delivery_id
        `.pipe(Effect.orDie);
        return rows.length > 0;
      }),
      get: Effect.fn("ChatBotStore.get")(function* (deliveryId) {
        const rows = yield* sql<DeliveryRow>`
          SELECT * FROM fwai_chat_bot_deliveries WHERE delivery_id = ${deliveryId}
        `.pipe(Effect.orDie);
        return rows[0] === undefined ? undefined : fromRow(rows[0]);
      }),
      update: Effect.fn("ChatBotStore.update")(function* (deliveryId, patch) {
        const at = yield* now;
        yield* sql`
          UPDATE fwai_chat_bot_deliveries SET
            state = COALESCE(${patch.state ?? null}, state),
            run_id = COALESCE(${patch.runId ?? null}, run_id),
            mention_bot_ids_json = COALESCE(${
              patch.mentionBotIds === undefined ? null : encodeIds(patch.mentionBotIds)
            }, mention_bot_ids_json),
            attachments_json = COALESCE(${
              patch.attachments === undefined ? null : encodeAttachments(patch.attachments)
            }, attachments_json),
            reply_uploads_left = COALESCE(${patch.uploadsLeft ?? null}, reply_uploads_left),
            updated_at = ${at}
          WHERE delivery_id = ${deliveryId}
        `.pipe(Effect.orDie);
      }),
      open: sql<DeliveryRow>`
        SELECT * FROM fwai_chat_bot_deliveries
        WHERE state IN ${sql.in(UNFINISHED_STATES)}
        ORDER BY created_at, delivery_id
      `.pipe(
        Effect.map((rows) => rows.flatMap((row) => fromRow(row) ?? [])),
        Effect.orDie,
      ),
    });
  }),
);

/** For tests. */
export const layerMemory = Layer.effect(
  ChatBotStore,
  Effect.gen(function* () {
    const bots = yield* Ref.make<ReadonlyArray<ChatBot>>([]);
    const deliveries = yield* Ref.make<ReadonlyArray<StoredDelivery>>([]);
    const threadIds = yield* Ref.make<ReadonlySet<string>>(new Set());
    const revision = yield* SubscriptionRef.make(0);
    const bump = SubscriptionRef.update(revision, (value) => value + 1);
    return ChatBotStore.of({
      bots: Ref.get(bots),
      replaceBots: Effect.fn("ChatBotStore.replaceBots")(function* (next: ReadonlyArray<ChatBot>) {
        const before = yield* Ref.getAndSet(bots, next);
        const known = yield* Ref.get(threadIds);
        const added = next.filter((bot) => !known.has(bot.threadId));
        if (added.length > 0) {
          yield* Ref.set(threadIds, new Set([...known, ...added.map((bot) => bot.threadId)]));
        }
        const encode = (list: ReadonlyArray<ChatBot>) =>
          list
            .map((bot) => encodeBot(bot))
            .toSorted()
            .join("\n");
        if (added.length > 0 || encode(before) !== encode(next)) yield* bump;
      }),
      botThreadIds: Ref.get(threadIds).pipe(Effect.map((ids) => [...ids])),
      markInvalid: Effect.fn("ChatBotStore.markInvalid")(function* (botId: string) {
        const changed = yield* Ref.modify(bots, (list) =>
          list.some((bot) => bot.id === botId && bot.status !== "invalid")
            ? [
                true,
                list.map((bot) =>
                  bot.id === botId ? { ...bot, status: "invalid" as const } : bot,
                ),
              ]
            : [false, list],
        );
        if (changed) yield* bump;
      }),
      changes: SubscriptionRef.changes(revision),
      hold: Effect.fn("ChatBotStore.hold")(function* (envelope: ChatBotEnvelope) {
        const at = DateTime.formatIso(yield* DateTime.now);
        return yield* Ref.modify(deliveries, (current) =>
          current.some((row) => row.deliveryId === envelope.deliveryId)
            ? [false, current]
            : [
                true,
                [
                  ...current,
                  {
                    deliveryId: envelope.deliveryId,
                    botId: envelope.bot.id,
                    threadId: envelope.bot.threadId,
                    state: "queued" as const,
                    envelope,
                    mentionBotIds: null,
                    attachments: null,
                    uploadsLeft: null,
                    runId: null,
                    updatedAt: at,
                  },
                ],
              ],
        );
      }),
      get: Effect.fn("ChatBotStore.get")((deliveryId: string) =>
        Ref.get(deliveries).pipe(
          Effect.map((rows) => rows.find((row) => row.deliveryId === deliveryId)),
        ),
      ),
      update: Effect.fn("ChatBotStore.update")(function* (
        deliveryId: string,
        patch: DeliveryPatch,
      ) {
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        yield* Ref.update(deliveries, (rows) =>
          rows.map((row) =>
            row.deliveryId === deliveryId ? { ...row, ...patch, updatedAt } : row,
          ),
        );
      }),
      open: Ref.get(deliveries).pipe(
        Effect.map((rows) => rows.filter((row) => UNFINISHED_STATES.includes(row.state))),
      ),
    });
  }),
);
