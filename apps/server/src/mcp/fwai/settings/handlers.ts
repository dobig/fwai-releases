import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Project from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { environmentAccess, underThreadLock } from "../environmentAccess.ts";
import * as AgentSettings from "./agentSettings.ts";
import { FwaiSettingsToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const requireProject = Effect.fn("FwaiSettingsToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const project = yield* (yield* Project.ProjectService)
    .getById(projectId)
    .pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

export const layer = McpToolAccess.toLayer(FwaiSettingsToolkit, {
  fwai_settings_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      yield* environmentAccess;
      if (projectId !== undefined) yield* requireProject(projectId);
      const current = yield* (yield* Settings.ServerSettingsService).getSettings.pipe(
        Effect.mapError(unavailable),
      );
      return yield* AgentSettings.read(current, projectId);
    }),
  ),
  fwai_settings_update: McpToolAccess.writesEnvironment(
    ({ projectId, settings: values = {}, reset = [] }, check) =>
      underThreadLock(
        Effect.gen(function* () {
          // The turn may have ended, or the thread's modes changed, while this waited for the lock.
          yield* check;
          yield* environmentAccess;
          if (Object.keys(values).length === 0 && reset.length === 0) {
            return yield* invalid("Give `settings` to change, or `reset` with `projectId`.");
          }
          if (projectId === undefined && reset.length > 0) {
            return yield* invalid(
              "`reset` drops a project's overrides: give `projectId`, or set the value in `settings`.",
            );
          }
          if (projectId !== undefined) yield* requireProject(projectId);
          const { patch, changed } =
            projectId === undefined
              ? {
                  patch: yield* AgentSettings.environmentPatch(values),
                  changed: AgentSettings.changedFields(Object.keys(values)),
                }
              : yield* AgentSettings.projectPatch(projectId, values, reset);
          const saved = yield* (yield* Settings.ServerSettingsService)
            .updateSettings(patch)
            .pipe(Effect.mapError(AgentSettings.saveFailure));
          return yield* AgentSettings.changedView(saved, projectId, changed);
        }),
      ),
  ),
});
