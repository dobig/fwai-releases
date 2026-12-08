import { assert, it } from "@effect/vitest";
import {
  EMPTY_PERSONAL_AGENT_PERMISSIONS,
  type PersonalAgentPermissions,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ChatBotContent from "../chatBot/ChatBotContent.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PersonalAgentScope from "./PersonalAgentScope.ts";

// A colleague's request reads and sends work only into threads the owner's grants cover. A thread
// holding group chat content never is one: a group AI's, live or removed or unbound, and a
// group run's delegated children. Subagent threads are their parent's, never a target either.

const project = { projectId: "project-1", title: "fwai_code", workspaceRoot: "/repo" };

const permissions: PersonalAgentPermissions = {
  ...EMPTY_PERSONAL_AGENT_PERMISSIONS,
  allProjects: { readFolder: "deny", readThreads: "auto", send: "auto", start: "deny" },
};

const layer = PersonalAgentScope.layer.pipe(
  Layer.provide(
    Layer.mock(ProjectStore.ProjectStoreV2)({
      list: () => Effect.succeed([project] as never),
    }),
  ),
  Layer.provide(ChatBotContent.layer),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
    updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE orchestration_v2_projection_runs (
    run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE fwai_chat_bots (bot_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL)`;
  yield* sql`CREATE TABLE fwai_chat_bot_deliveries (
    delivery_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL
  )`;
  const threads: ReadonlyArray<readonly [string, string, string]> = [
    ["thread-plain", "Fix relay reconnect", "{}"],
    ["thread-bot", "Group AI · Reviewer", "{}"],
    ["thread-unbound", "Was a group AI", "{}"],
    [
      "thread-child",
      "Delegated by the group AI",
      '{"lineage":{"relationshipToParent":"subagent"}}',
    ],
    ["thread-own-child", "A subagent's thread", '{"lineage":{"relationshipToParent":"subagent"}}'],
  ];
  for (const [id, title, payload] of threads) {
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      (${id}, ${project.projectId}, ${title}, '2026-12-05T10:00:00.000Z', NULL, NULL, ${payload})`;
  }
  // A live bot; a bot removed since (only its deliveries remain); a group run's child.
  yield* sql`INSERT INTO fwai_chat_bots VALUES ('bot-1', 'thread-bot')`;
  yield* sql`INSERT INTO fwai_chat_bot_deliveries VALUES ('delivery-old', 'thread-unbound')`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES
    ('run-child', 'thread-child', '{"originBotDeliveryId":"delivery-1"}')`;
});

it.effect("keeps every thread with group chat content, and subagents, out of reach", () =>
  Effect.gen(function* () {
    yield* seed;
    const scope = yield* PersonalAgentScope.PersonalAgentScope;
    assert.deepEqual(
      (yield* scope.listThreads([project.projectId])).map((thread) => thread.id),
      ["thread-plain"],
    );
    const view = yield* scope.view(permissions);
    assert.deepEqual(
      view.projects.flatMap((row) => row.threads.map((thread) => thread.id)),
      ["thread-plain"],
    );
    // No project: reads, proposals and sends to them are refused as not permitted.
    for (const threadId of [
      "thread-bot",
      "thread-unbound",
      "thread-child",
      "thread-own-child",
      " thread-bot ",
    ]) {
      assert.isNull(yield* scope.projectOfThread(threadId), threadId);
    }
    assert.equal(yield* scope.projectOfThread("thread-plain"), project.projectId);
  }).pipe(Effect.provide(layer)),
);
