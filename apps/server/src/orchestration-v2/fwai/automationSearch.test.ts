import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ThreadSearch from "../ThreadSearch.ts";

// fwai: search finds older settled threads by each lane's own cut, so automation runs a snapshot
// left out are found even when they settled after Settled's cut.

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));
const projectId = ProjectId.make("project:heron");
const task = ScheduledTaskId.make("task:heron-nightly");

const createProject = Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
  projects.apply({
    sequence: 0,
    eventId: EventId.make(`created:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: DateTime.formatIso(at(0)),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: projectId,
      workspaceRoot: `/work/${projectId}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(at(0)),
      updatedAt: DateTime.formatIso(at(0)),
    },
  }),
);

const settledThread = (
  threadId: ThreadId,
  settledAt: DateTime.Utc,
  automation: boolean,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Heron report",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: "settled",
    settledAt,
    lastVisitedAt: null,
    deletedAt: null,
    ...(automation ? { fwaiScheduledTaskId: task } : {}),
  },
});

it.layer(layerTest)("searchOlderSettled with the Automations lane", (it) => {
  it.effect("matches automation threads below the lane's cut, and others below Settled's", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      yield* createProject;
      const id = (name: string) => ThreadId.make(`thread:heron-${name}`);
      yield* Effect.forEach(
        [
          settledThread(id("user-old"), at(10), false),
          settledThread(id("user-kept"), at(40), false),
          // Settled after Settled's cut, but below the lane's: the snapshot left it out.
          settledThread(id("run-trimmed"), at(40), true),
          // Below Settled's cut, but at or above the lane's: the snapshot holds it.
          settledThread(id("run-kept"), at(20), true),
        ],
        projections.apply,
        { discard: true },
      );
      const query = {
        query: "heron",
        before: DateTime.formatIso(at(30)),
        messageThreadIds: [id("run-trimmed"), id("run-kept")],
      };
      assert.sameMembers(
        [
          ...(yield* search.searchOlderSettled({
            ...query,
            fwaiOlderAutomationsBefore: DateTime.formatIso(at(50)),
          })),
        ],
        [id("user-old"), id("run-trimmed"), id("run-kept")],
      );
      const lowerCut = yield* search.searchOlderSettled({
        ...query,
        fwaiOlderAutomationsBefore: DateTime.formatIso(at(15)),
      });
      assert.sameMembers([...lowerCut], [id("user-old")]);
      // Without the lane's cut, older clients keep Settled's single cut.
      assert.notInclude(yield* search.searchOlderSettled(query), id("run-trimmed"));
    }),
  );
});
