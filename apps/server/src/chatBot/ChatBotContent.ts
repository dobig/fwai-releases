import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { isDeliveryThreadId } from "./chatBotLanes.ts";

// fwai: which threads hold group chat content. A bot's thread keeps the group's words after the
// bot is removed or unbound, and a group run's delegated children carry them too, so this reads
// history, not the live bots. Who may read or drive a thread (the personal agent, a collaborator's
// run) asks this; sharing, linking and guest links ask only about live bots, as the owner acts.

export class ChatBotContent extends Context.Service<
  ChatBotContent,
  {
    /** Those of `threadIds` that hold group chat content; all of them when it cannot tell. */
    readonly among: (threadIds: ReadonlyArray<string>) => Effect.Effect<ReadonlySet<string>>;
  }
>()("t3/chatBot/ChatBotContent") {}

/** SQLite caps bound parameters; the three lookups each bind the ids. */
const CHUNK = 250;

export const layer = Layer.effect(
  ChatBotContent,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const lookup = (ids: ReadonlyArray<string>) =>
      sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM fwai_chat_bots WHERE thread_id IN ${sql.in(ids)}
        UNION
        SELECT thread_id FROM fwai_chat_bot_deliveries WHERE thread_id IN ${sql.in(ids)}
        UNION
        SELECT thread_id FROM orchestration_v2_projection_runs
        WHERE thread_id IN ${sql.in(ids)}
          AND json_extract(payload_json, '$.originBotDeliveryId') IS NOT NULL
      `.pipe(Effect.map((rows) => rows.map((row) => row.thread_id)));
    const among = Effect.fn("ChatBotContent.among")(function* (threadIds: ReadonlyArray<string>) {
      const all = [...new Set(threadIds.map((id) => id.trim()))].filter((id) => id.length > 0);
      // A request's side chat holds group words from its fork on, before any run records them.
      const sideChats = all.filter(isDeliveryThreadId);
      const ids = all.filter((id) => !isDeliveryThreadId(id));
      if (ids.length === 0) return new Set<string>(sideChats);
      const chunks: Array<ReadonlyArray<string>> = [];
      for (let start = 0; start < ids.length; start += CHUNK) {
        chunks.push(ids.slice(start, start + CHUNK));
      }
      const found = yield* Effect.forEach(chunks, lookup).pipe(
        Effect.map((lists) => new Set(lists.flat())),
        // Unreadable counts as group content: a reader gets less, never more.
        Effect.orElseSucceed(() => new Set(ids)),
      );
      for (const id of sideChats) found.add(id);
      return found;
    });
    return ChatBotContent.of({ among });
  }),
);
