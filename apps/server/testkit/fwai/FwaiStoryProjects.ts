// fwai: projects a story's threads can name besides its default one, seeded before its steps.
import { EventId, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../../src/orchestration-v2/ProjectStore.ts";

export interface FwaiStoryProject {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly deleted?: boolean;
}

declare module "../story/Runner.ts" {
  interface StoryOptions {
    readonly fwaiProjects?: ReadonlyArray<FwaiStoryProject>;
  }
}

/** Written through a project store over the story's own database, which its orchestrator reads. */
export const seed = (
  sql: SqlClient.SqlClient,
  projects: ReadonlyArray<FwaiStoryProject> | undefined,
) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore.ProjectStoreV2;
    const at = "2026-12-24T00:00:00.000Z";
    const base = (projectId: ProjectId, id: string) => ({
      sequence: 0,
      eventId: EventId.make(`fwai-story:${id}:${projectId}`),
      aggregateKind: "project" as const,
      aggregateId: projectId,
      occurredAt: at,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
    });
    return yield* Effect.forEach(projects ?? [], (project) =>
      store
        .apply({
          ...base(project.projectId, "created"),
          type: "project.created",
          payload: {
            projectId: project.projectId,
            title: project.projectId,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        })
        .pipe(
          Effect.andThen(
            project.deleted === true
              ? store.apply({
                  ...base(project.projectId, "deleted"),
                  type: "project.deleted",
                  payload: { projectId: project.projectId, deletedAt: at },
                })
              : Effect.void,
          ),
          Effect.orDie,
        ),
    ).pipe(Effect.asVoid);
  }).pipe(
    Effect.provide(ProjectStore.layer),
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.orDie,
  );
