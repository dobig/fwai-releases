import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// fwai: threads a scheduled task's run opened before thread.create recorded the task. Such
// a thread's first user message carries the task's id; a bound thread's first message is the
// user's own, so it stays where it was. Messages written in the same millisecond keep write order.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(
      payload_json,
      '$.fwaiScheduledTaskId',
      (
        SELECT json_extract(message.payload_json, '$.scheduledTaskId')
        FROM orchestration_v2_projection_messages AS message
        WHERE message.thread_id = orchestration_v2_projection_threads.thread_id
          AND message.role = 'user'
        ORDER BY message.created_at, message.rowid
        LIMIT 1
      )
    )
    WHERE json_valid(payload_json)
      AND json_type(payload_json, '$.fwaiScheduledTaskId') IS NULL
      AND (
        SELECT json_type(message.payload_json, '$.scheduledTaskId')
        FROM orchestration_v2_projection_messages AS message
        WHERE message.thread_id = orchestration_v2_projection_threads.thread_id
          AND message.role = 'user'
        ORDER BY message.created_at, message.rowid
        LIMIT 1
      ) = 'text'
  `;
});
