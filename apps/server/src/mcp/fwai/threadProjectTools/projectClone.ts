// fwai: `t3_project_clone`: a clone as upstream's tool makes it, and
// status, cancel and retry of the clones a project added from a repository runs in the
// background, through the same ProjectCloneTracker as the UI.
import { type McpProjectCloneInput, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { required } from "./required.ts";

const failed = (error: { readonly detail: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail });

export const dependencies = [ProjectCloneTracker.ProjectCloneTracker] as const;

export const handler = McpToolAccess.writesEnvironment(
  ({ action = "clone", projectId, destinationPath, ...clone }: McpProjectCloneInput) =>
    Effect.gen(function* () {
      if (action === "clone") {
        const repositories = yield* Repositories.SourceControlRepositoryService;
        // Agents' MCP calls have their own long budget, and an aborted call interrupts git.
        return yield* repositories
          .cloneRepository(
            {
              ...clone,
              destinationPath: yield* required({ action, destinationPath }, "destinationPath"),
            },
            { timeoutMs: null },
          )
          .pipe(Effect.mapError(failed));
      }
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      if (action === "status") {
        if (projectId !== undefined) {
          const snapshot = yield* clones.get(projectId);
          return { clones: snapshot === null ? [] : [snapshot] };
        }
        const listed = yield* Stream.runHead(clones.stream);
        return { clones: Option.getOrElse(listed, () => []) };
      }
      const target = yield* required({ action, projectId }, "projectId");
      return {
        applied:
          action === "cancel"
            ? yield* clones.cancel(target)
            : yield* clones.retry(target).pipe(Effect.mapError(failed)),
      };
    }),
  // An existing destination is never adopted.
  { linkedCallers: "allowed" },
);
