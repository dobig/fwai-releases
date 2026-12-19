import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { topicThreadIdFor } from "./chatBotLanes.ts";

// fwai: a group AI's topics (dobig/fwai_code#599). One side chat per topic takes its requests turn
// by turn; a message a topic's request answered or replied with leads a reply to it back there.

/** A recent line of a topic, as triage reads it: who said it, and what, cut short. */
export interface TopicLine {
  readonly who: string;
  readonly text: string;
}

export interface ChatBotTopic {
  readonly topicId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly boundThreadId: string;
  /** Its side chat, `chat-bot-topic-<topicId>`, made when its first request runs. */
  readonly threadId: ThreadId;
  readonly title: string;
  /** Set for a scheduled task's topic, which every fire of the task reuses. */
  readonly scheduleId: string | null;
  /** Oldest first, at most `TOPIC_RECENT_MAX`. */
  readonly recent: ReadonlyArray<TopicLine>;
  readonly lastActiveAt: string;
}

export interface NewTopic {
  readonly topicId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly boundThreadId: string;
  readonly title: string;
  readonly scheduleId: string | null;
}

export interface TopicAssignment {
  readonly deliveryId: string;
  /** An existing topic's id, or the topic to open. */
  readonly topic: { readonly topicId: string } | NewTopic;
  /** Group messages that now lead to this topic: the request's trigger. */
  readonly seqs: ReadonlyArray<number>;
  readonly line: TopicLine;
}

export const TOPIC_RECENT_MAX = 4;
export const TOPIC_LINE_MAX = 280;

export const topicLine = (who: string, text: string): TopicLine => {
  const words = text.replaceAll(/\s+/gu, " ").trim();
  return {
    who: who.trim().slice(0, 80),
    text:
      words.length > TOPIC_LINE_MAX ? `${words.slice(0, TOPIC_LINE_MAX - 1).trimEnd()}…` : words,
  };
};

const withLine = (recent: ReadonlyArray<TopicLine>, line: TopicLine) =>
  line.text.length === 0 ? recent : [...recent, line].slice(-TOPIC_RECENT_MAX);

export class ChatBotTopicStore extends Context.Service<
  ChatBotTopicStore,
  {
    readonly get: (topicId: string) => Effect.Effect<ChatBotTopic | undefined>;
    readonly ofDelivery: (deliveryId: string) => Effect.Effect<ChatBotTopic | undefined>;
    readonly ofMessage: (botId: string, seq: number) => Effect.Effect<ChatBotTopic | undefined>;
    readonly ofSchedule: (
      botId: string,
      scheduleId: string,
    ) => Effect.Effect<ChatBotTopic | undefined>;
    /** The bound thread's topics, the latest active first. */
    readonly ofBoundThread: (boundThreadId: string) => Effect.Effect<ReadonlyArray<ChatBotTopic>>;
    /**
     * Puts the delivery in its topic, opening a new one, and makes the topic the latest active.
     * A delivery already placed keeps its topic, which is returned.
     */
    readonly assign: (assignment: TopicAssignment) => Effect.Effect<ChatBotTopic>;
    /** The task's next fire opens a new topic: this one's side chat is gone. */
    readonly detachSchedule: (topicId: string) => Effect.Effect<void>;
    /** The delivery's reply was posted as `seq`: a reply to it leads back to the topic. */
    readonly noteReply: (
      deliveryId: string,
      seq: number | null,
      line: TopicLine,
    ) => Effect.Effect<void>;
  }
>()("t3/chatBot/ChatBotTopicStore") {}

const Lines = Schema.Array(Schema.Struct({ who: Schema.String, text: Schema.String }));
const decodeLines = Schema.decodeUnknownOption(Schema.fromJsonString(Lines));
const encodeLines = Schema.encodeSync(Schema.fromJsonString(Lines));

interface TopicRow {
  readonly topic_id: string;
  readonly bot_id: string;
  readonly conversation_id: string;
  readonly bound_thread_id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly schedule_id: string | null;
  readonly recent_json: string;
  readonly last_active_at: string;
}

const fromRow = (row: TopicRow): ChatBotTopic => ({
  topicId: row.topic_id,
  botId: row.bot_id,
  conversationId: row.conversation_id,
  boundThreadId: row.bound_thread_id,
  threadId: ThreadId.make(row.thread_id),
  title: row.title,
  scheduleId: row.schedule_id,
  recent: Option.getOrElse(decodeLines(row.recent_json), () => []),
  lastActiveAt: row.last_active_at,
});

const isNew = (topic: TopicAssignment["topic"]): topic is NewTopic => "botId" in topic;

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export const layer = Layer.effect(
  ChatBotTopicStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const one = (rows: ReadonlyArray<TopicRow>) =>
      rows[0] === undefined ? undefined : fromRow(rows[0]);
    const get = (topicId: string) =>
      sql<TopicRow>`SELECT * FROM fwai_chat_bot_topics WHERE topic_id = ${topicId}`.pipe(
        Effect.map(one),
      );
    const ofDelivery = (deliveryId: string) =>
      sql<TopicRow>`
        SELECT t.* FROM fwai_chat_bot_topic_deliveries d
        JOIN fwai_chat_bot_topics t ON t.topic_id = d.topic_id
        WHERE d.delivery_id = ${deliveryId}
      `.pipe(Effect.map(one));
    const touch = Effect.fn("ChatBotTopicStore.touch")(function* (
      topicId: string,
      line: TopicLine,
      at: string,
    ) {
      const current = yield* get(topicId);
      if (current === undefined) return;
      yield* sql`
        UPDATE fwai_chat_bot_topics
        SET last_active_at = ${at}, recent_json = ${encodeLines(withLine(current.recent, line))}
        WHERE topic_id = ${topicId}
      `;
    });
    return ChatBotTopicStore.of({
      get: Effect.fn("ChatBotTopicStore.get")(function* (topicId) {
        return yield* get(topicId).pipe(Effect.orDie);
      }),
      ofDelivery: Effect.fn("ChatBotTopicStore.ofDelivery")(function* (deliveryId) {
        return yield* ofDelivery(deliveryId).pipe(Effect.orDie);
      }),
      ofMessage: Effect.fn("ChatBotTopicStore.ofMessage")(function* (botId, seq) {
        const rows = yield* sql<TopicRow>`
          SELECT t.* FROM fwai_chat_bot_topic_messages m
          JOIN fwai_chat_bot_topics t ON t.topic_id = m.topic_id
          WHERE m.bot_id = ${botId} AND m.seq = ${seq}
        `.pipe(Effect.orDie);
        return one(rows);
      }),
      ofSchedule: Effect.fn("ChatBotTopicStore.ofSchedule")(function* (botId, scheduleId) {
        const rows = yield* sql<TopicRow>`
          SELECT * FROM fwai_chat_bot_topics WHERE bot_id = ${botId} AND schedule_id = ${scheduleId}
        `.pipe(Effect.orDie);
        return one(rows);
      }),
      ofBoundThread: Effect.fn("ChatBotTopicStore.ofBoundThread")(function* (boundThreadId) {
        const rows = yield* sql<TopicRow>`
          SELECT * FROM fwai_chat_bot_topics WHERE bound_thread_id = ${boundThreadId}
          ORDER BY last_active_at DESC, topic_id
        `.pipe(Effect.orDie);
        return rows.map(fromRow);
      }),
      assign: Effect.fn("ChatBotTopicStore.assign")(function* (assignment) {
        const at = yield* nowIso;
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const placed = yield* ofDelivery(assignment.deliveryId);
              if (placed !== undefined) return placed;
              const topic = assignment.topic;
              if (isNew(topic)) {
                yield* sql`
                  INSERT INTO fwai_chat_bot_topics (topic_id, bot_id, conversation_id,
                    bound_thread_id, thread_id, title, schedule_id, recent_json, created_at,
                    last_active_at)
                  VALUES (${topic.topicId}, ${topic.botId}, ${topic.conversationId},
                    ${topic.boundThreadId}, ${topicThreadIdFor(topic.topicId)}, ${topic.title},
                    ${topic.scheduleId}, '[]', ${at}, ${at})
                  ON CONFLICT (topic_id) DO NOTHING
                `;
              }
              const current = yield* get(topic.topicId);
              if (current === undefined) return yield* Effect.die("topic not found");
              yield* sql`
                INSERT INTO fwai_chat_bot_topic_deliveries (delivery_id, topic_id)
                VALUES (${assignment.deliveryId}, ${current.topicId})
              `;
              for (const seq of assignment.seqs) {
                yield* sql`
                  INSERT OR IGNORE INTO fwai_chat_bot_topic_messages (bot_id, seq, topic_id)
                  VALUES (${current.botId}, ${seq}, ${current.topicId})
                `;
              }
              yield* touch(current.topicId, assignment.line, at);
              return (yield* get(current.topicId)) ?? current;
            }),
          )
          .pipe(Effect.orDie);
      }),
      detachSchedule: Effect.fn("ChatBotTopicStore.detachSchedule")(function* (topicId) {
        yield* sql`UPDATE fwai_chat_bot_topics SET schedule_id = NULL WHERE topic_id = ${topicId}`.pipe(
          Effect.orDie,
        );
      }),
      noteReply: Effect.fn("ChatBotTopicStore.noteReply")(function* (deliveryId, seq, line) {
        const at = yield* nowIso;
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const topic = yield* ofDelivery(deliveryId);
              if (topic === undefined) return;
              if (seq !== null) {
                yield* sql`
                  INSERT OR IGNORE INTO fwai_chat_bot_topic_messages (bot_id, seq, topic_id)
                  VALUES (${topic.botId}, ${seq}, ${topic.topicId})
                `;
              }
              yield* touch(topic.topicId, line, at);
            }),
          )
          .pipe(Effect.orDie);
      }),
    });
  }),
);

/** For tests. */
export const layerMemory = Layer.effect(
  ChatBotTopicStore,
  Effect.gen(function* () {
    const topics = yield* Ref.make<ReadonlyMap<string, ChatBotTopic>>(new Map());
    const deliveries = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
    const messages = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
    const messageKey = (botId: string, seq: number) => `${botId}:${seq}`;
    const get = (topicId: string) => Ref.get(topics).pipe(Effect.map((all) => all.get(topicId)));
    const ofDelivery = (deliveryId: string) =>
      Ref.get(deliveries).pipe(
        Effect.flatMap((all) => {
          const topicId = all.get(deliveryId);
          return topicId === undefined ? Effect.undefined : get(topicId);
        }),
      );
    const touch = (topicId: string, line: TopicLine, at: string) =>
      Ref.update(topics, (all) => {
        const current = all.get(topicId);
        if (current === undefined) return all;
        return new Map(all).set(topicId, {
          ...current,
          lastActiveAt: at,
          recent: withLine(current.recent, line),
        });
      });
    const mapSeq = (botId: string, seq: number, topicId: string) =>
      Ref.update(messages, (all) =>
        all.has(messageKey(botId, seq)) ? all : new Map(all).set(messageKey(botId, seq), topicId),
      );
    // Strictly later each time, as a wall clock would be across separate requests.
    let lastMillis = 0;
    const later = Effect.map(DateTime.now, (now) => {
      lastMillis = Math.max(DateTime.toEpochMillis(now), lastMillis + 1);
      return DateTime.formatIso(DateTime.makeUnsafe(lastMillis));
    });
    return ChatBotTopicStore.of({
      get,
      ofDelivery,
      ofMessage: Effect.fn("ChatBotTopicStore.ofMessage")(function* (botId, seq) {
        const topicId = (yield* Ref.get(messages)).get(messageKey(botId, seq));
        return topicId === undefined ? undefined : yield* get(topicId);
      }),
      ofSchedule: Effect.fn("ChatBotTopicStore.ofSchedule")(function* (botId, scheduleId) {
        return [...(yield* Ref.get(topics)).values()].find(
          (topic) => topic.botId === botId && topic.scheduleId === scheduleId,
        );
      }),
      ofBoundThread: Effect.fn("ChatBotTopicStore.ofBoundThread")(function* (boundThreadId) {
        return [...(yield* Ref.get(topics)).values()]
          .filter((topic) => topic.boundThreadId === boundThreadId)
          .toSorted(
            (left, right) =>
              right.lastActiveAt.localeCompare(left.lastActiveAt) ||
              left.topicId.localeCompare(right.topicId),
          );
      }),
      assign: Effect.fn("ChatBotTopicStore.assign")(function* (assignment) {
        const placed = yield* ofDelivery(assignment.deliveryId);
        if (placed !== undefined) return placed;
        const at = yield* later;
        const topic = assignment.topic;
        if (isNew(topic) && (yield* get(topic.topicId)) === undefined) {
          yield* Ref.update(topics, (all) =>
            new Map(all).set(topic.topicId, {
              ...topic,
              threadId: topicThreadIdFor(topic.topicId),
              recent: [],
              lastActiveAt: at,
            }),
          );
        }
        const current = yield* get(topic.topicId);
        if (current === undefined) return yield* Effect.die("topic not found");
        yield* Ref.update(deliveries, (all) =>
          new Map(all).set(assignment.deliveryId, current.topicId),
        );
        for (const seq of assignment.seqs) yield* mapSeq(current.botId, seq, current.topicId);
        yield* touch(current.topicId, assignment.line, at);
        return (yield* get(current.topicId)) ?? current;
      }),
      detachSchedule: Effect.fn("ChatBotTopicStore.detachSchedule")(function* (topicId) {
        yield* Ref.update(topics, (all) => {
          const current = all.get(topicId);
          return current === undefined
            ? all
            : new Map(all).set(topicId, { ...current, scheduleId: null });
        });
      }),
      noteReply: Effect.fn("ChatBotTopicStore.noteReply")(function* (deliveryId, seq, line) {
        const topic = yield* ofDelivery(deliveryId);
        if (topic === undefined) return;
        if (seq !== null) yield* mapSeq(topic.botId, seq, topic.topicId);
        yield* touch(topic.topicId, line, yield* later);
      }),
    });
  }),
);
