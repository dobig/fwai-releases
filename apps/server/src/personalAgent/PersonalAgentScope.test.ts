import { assert, it } from "@effect/vitest";
import {
  EMPTY_PERSONAL_AGENT_PERMISSIONS,
  ProjectId,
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
const agentProject = {
  projectId: "agent-project",
  title: "Personal agent",
  workspaceRoot: "/home/alice/agent",
};

const permissions: PersonalAgentPermissions = {
  ...EMPTY_PERSONAL_AGENT_PERMISSIONS,
  allProjects: { readFolder: "deny", readThreads: "auto", send: "auto", start: "deny" },
};

const layer = PersonalAgentScope.layer.pipe(
  Layer.provide(
    Layer.mock(ProjectStore.ProjectStoreV2)({
      list: () => Effect.succeed([project, agentProject] as never),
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
      (yield* scope.listThreads([project.projectId], agentProject.projectId)).map(
        (thread) => thread.id,
      ),
      ["thread-plain"],
    );
    const view = yield* scope.view(permissions, agentProject.projectId);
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
      assert.isNull(yield* scope.projectOfThread(threadId, agentProject.projectId), threadId);
    }
    assert.equal(
      yield* scope.projectOfThread("thread-plain", agentProject.projectId),
      project.projectId,
    );
  }).pipe(Effect.provide(layer)),
);

// The agent's own project holds its private MEMORY.md, and a thread there runs with the owner's
// authority. Settings hides it from the per-project table, so All projects must not reach it.
it.effect("keeps the agent's own project out of every grant, with All projects on auto", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    const rows: ReadonlyArray<readonly [string, string, string]> = [
      ["thread-worktree", project.projectId, '{"worktreePath":"/worktrees/fwai_code-fix"}'],
      ["personal-agent-work-areq_9", agentProject.projectId, '{"worktreePath":"/worktrees/agent"}'],
      ["agent-notes", agentProject.projectId, '{"worktreePath":"/home/alice/agent-wt"}'],
    ];
    for (const [id, projectId, payload] of rows) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
        (${id}, ${projectId}, ${id}, '2026-12-05T10:00:00.000Z', NULL, NULL, ${payload})`;
    }
    const scope = yield* PersonalAgentScope.PersonalAgentScope;
    const open: PersonalAgentPermissions = {
      ...EMPTY_PERSONAL_AGENT_PERMISSIONS,
      allProjects: { readFolder: "auto", readThreads: "auto", send: "auto", start: "auto" },
    };
    const view = yield* scope.view(open, agentProject.projectId);
    assert.deepEqual(
      view.projects.map((row) => row.id),
      [project.projectId],
    );
    const roots = yield* scope.readableRoots(
      open,
      [
        { kind: "read_folder", projectId: ProjectId.make(project.projectId) },
        { kind: "read_folder", projectId: ProjectId.make(agentProject.projectId) },
      ],
      agentProject.projectId,
    );
    assert.deepEqual(roots.toSorted(), ["/repo", "/worktrees/fwai_code-fix"]);
    const listed = yield* scope.listThreads(
      [project.projectId, agentProject.projectId],
      agentProject.projectId,
    );
    assert.deepEqual(listed.map((thread) => thread.id).toSorted(), [
      "thread-plain",
      "thread-worktree",
    ]);
    for (const threadId of ["personal-agent-work-areq_9", "agent-notes"]) {
      assert.isNull(yield* scope.projectOfThread(threadId, agentProject.projectId), threadId);
    }
  }).pipe(Effect.provide(layer)),
);

// The agent window's tasks can run in a granted project, with the window's private brief.
// Like the window, they are no colleague's to list, read, send work to or read the checkout of.
it.effect("keeps the agent window's tasks in a granted project out of reach", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    const window = "personal-agent-00000000-0000-4000-8000-000000000001";
    const rows: ReadonlyArray<readonly [string, string]> = [
      [
        "thread-window-task",
        JSON.stringify({
          worktreePath: "/worktrees/window-task",
          lineage: {
            rootThreadId: window,
            parentThreadId: window,
            relationshipToParent: "subagent",
          },
        }),
      ],
      [
        "thread-window-subtask",
        JSON.stringify({
          worktreePath: "/worktrees/window-subtask",
          lineage: {
            rootThreadId: window,
            parentThreadId: "thread-window-task",
            relationshipToParent: "subagent",
          },
        }),
      ],
      [
        "thread-work-task",
        JSON.stringify({
          worktreePath: "/worktrees/work-task",
          lineage: {
            rootThreadId: "personal-agent-work-areq_1",
            parentThreadId: "personal-agent-work-areq_1",
            relationshipToParent: "subagent",
          },
        }),
      ],
      [
        "thread-plain-worktree",
        JSON.stringify({
          worktreePath: "/worktrees/plain",
          lineage: { rootThreadId: "thread-plain-worktree", relationshipToParent: null },
        }),
      ],
    ];
    for (const [id, payload] of rows) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
        (${id}, ${project.projectId}, ${id}, '2026-12-05T10:00:00.000Z', NULL, NULL, ${payload})`;
    }
    const scope = yield* PersonalAgentScope.PersonalAgentScope;
    const open: PersonalAgentPermissions = {
      ...EMPTY_PERSONAL_AGENT_PERMISSIONS,
      allProjects: { readFolder: "auto", readThreads: "auto", send: "auto", start: "auto" },
    };
    const roots = yield* scope.readableRoots(
      open,
      [{ kind: "read_folder", projectId: ProjectId.make(project.projectId) }],
      agentProject.projectId,
    );
    assert.deepEqual(roots.toSorted(), ["/repo", "/worktrees/plain", "/worktrees/work-task"]);
    const listed = yield* scope.listThreads([project.projectId], agentProject.projectId);
    assert.deepEqual(listed.map((thread) => thread.id).toSorted(), [
      "thread-plain",
      "thread-plain-worktree",
    ]);
    const view = yield* scope.view(open, agentProject.projectId);
    assert.notInclude(
      view.projects.flatMap((row) => row.threads.map((thread) => thread.id)),
      "thread-window-task",
    );
    for (const threadId of ["thread-window-task", "thread-window-subtask"]) {
      assert.isNull(yield* scope.projectOfThread(threadId, agentProject.projectId), threadId);
    }
  }).pipe(Effect.provide(layer)),
);
