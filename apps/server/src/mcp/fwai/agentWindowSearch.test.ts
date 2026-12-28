import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { ThreadSearchHit } from "../../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import { familyQuery, newestMessagesQuery, searchThreads } from "./agentWindowSearch.ts";

const layerTest = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const WINDOW = ThreadId.make("personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21");
const agentProject = ProjectId.make("project:agent");
const appProject = ProjectId.make("project:app");
const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 1, 0, minute));

const thread = (input: {
  readonly id: string;
  readonly title: string;
  readonly parent?: string;
  readonly relationship?: "subagent" | "fork";
  readonly projectId?: ProjectId;
  readonly deleted?: boolean;
}): OrchestrationV2DomainEvent => {
  const id = ThreadId.make(input.id);
  return {
    id: EventId.make(`created:${id}`),
    type: "thread.created",
    threadId: id,
    providerInstanceId,
    occurredAt: at(0),
    payload: {
      createdBy: "agent",
      creationSource: "mcp",
      id,
      projectId: input.projectId ?? appProject,
      title: input.title,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "auto",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      linkedPullRequest: null,
      branchPullRequest: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: input.parent === undefined ? null : ThreadId.make(input.parent),
        relationshipToParent:
          input.parent === undefined ? null : (input.relationship ?? "subagent"),
        rootThreadId: input.parent === undefined ? id : WINDOW,
      },
      forkedFrom: null,
      createdAt: at(0),
      updatedAt: at(0),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: input.deleted === true ? at(1) : null,
    },
  };
};

const message = (
  threadId: string,
  index: number,
  text: string,
  role: "user" | "assistant" = "user",
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${threadId}:${index}`),
  type: "message.updated",
  threadId: ThreadId.make(threadId),
  occurredAt: at(index),
  payload: {
    id: MessageId.make(`message:${threadId}:${index}`),
    threadId: ThreadId.make(threadId),
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "mcp",
    createdAt: at(index),
    updatedAt: at(index),
  },
});

const upstreamHits: ReadonlyArray<ThreadSearchHit> = [
  { threadId: ThreadId.make("plain"), projectId: appProject, title: "Heron", source: "title" },
  {
    threadId: ThreadId.make("personal-agent-req-areq_1"),
    projectId: agentProject,
    title: "Heron request",
    source: "title",
  },
];
const window = { id: WINDOW, projectId: agentProject };

const search = (
  caller: { readonly id: string; readonly projectId: ProjectId } | undefined,
  input: { readonly query: string; readonly projectId?: ProjectId; readonly limit?: number },
) => {
  const asked: Array<ProjectId | undefined> = [];
  return searchThreads(
    {
      searchThreads: (upstream) =>
        Effect.sync(() => {
          asked.push(upstream.projectId);
          return { matches: upstreamHits };
        }),
    },
    caller,
    input,
  ).pipe(
    Effect.provideService(PersonalAgentService.PersonalAgentService, {
      currentWindow: Effect.succeed(WINDOW),
    } as PersonalAgentService.PersonalAgentService["Service"]),
    Effect.map(({ matches }) => ({ asked, matches, ids: matches.map((hit) => hit.threadId) })),
  );
};

it.layer(layerTest)("the agent's window searches", (it) => {
  it.effect("its own tasks by title and recent text, and every project", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* Effect.forEach(
        [
          thread({ id: WINDOW, title: "fwai Bot", projectId: agentProject }),
          thread({ id: "task", title: "Heron import", parent: WINDOW }),
          thread({ id: "subtask", title: "Heron parser", parent: "task" }),
          thread({ id: "told", title: "Nightly job", parent: WINDOW, projectId: agentProject }),
          thread({ id: "side", title: "Heron side chat", parent: WINDOW, relationship: "fork" }),
          thread({ id: "under-side", title: "Heron under side", parent: "side" }),
          thread({ id: "gone", title: "Heron deleted", parent: WINDOW, deleted: true }),
          thread({ id: "other-task", title: "Heron elsewhere" }),
          message("told", 1, "Import the heron table nightly, keep the old one"),
          message("told", 2, "Done."),
        ],
        projections.apply,
        { discard: true },
      );
      const found = yield* search(window, { query: "heron" });
      assert.deepEqual(found.asked, [undefined]);
      assert.sameMembers(found.ids, ["task", "subtask", "told", "plain"]);
      assert.deepEqual(
        found.matches
          .filter((hit) => hit.ownTask === true)
          .map((hit) => hit.threadId)
          .toSorted(),
        ["subtask", "task", "told"],
      );
      const told = found.matches.find((hit) => hit.threadId === "told");
      assert.include(told?.snippet ?? "", "heron table");

      const scoped = yield* search(window, { query: "heron", projectId: agentProject });
      assert.deepEqual(scoped.asked, [agentProject]);
      assert.deepEqual(scoped.ids, ["told", "plain"]);
      assert.lengthOf((yield* search(window, { query: "heron", limit: 2 })).ids, 2);

      // Another thread keeps upstream's search, in its own project.
      const plain = yield* search({ id: "plain", projectId: appProject }, { query: "heron" });
      assert.deepEqual(plain.asked, [appProject]);
      assert.deepEqual(plain.matches, upstreamHits);
    }),
  );

  it.effect("through indexes only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = Effect.fnUntraced(function* (query: ReturnType<typeof familyQuery>) {
        const rows = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN ${query}`;
        return rows.map((row) => row.detail).join("\n");
      });
      const family = yield* plan(familyQuery(sql, WINDOW));
      assert.include(family, "orchestration_v2_projection_threads_root_thread_idx");
      assert.notMatch(family, /SCAN orchestration_v2/u);
      const messages = yield* plan(newestMessagesQuery(sql, ["a", "b"]));
      assert.include(messages, "orchestration_v2_projection_messages_thread_created_idx");
      assert.include(messages, "SEARCH messages USING INTEGER PRIMARY KEY");
      assert.notMatch(messages, /SCAN (messages|newest)/u);
    }),
  );
});
