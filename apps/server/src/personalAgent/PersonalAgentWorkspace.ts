import {
  CommandId,
  FWAI_BOT_NAME,
  FWAI_BOT_OLD_TITLE,
  PersonalAgentError,
  ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { readColleagueNotes, upgradeAgentFiles, writeAgentFiles } from "./personalAgentFiles.ts";
import { PersonalAgentWorkspace } from "./PersonalAgentService.ts";

/** The agent's own project: a managed folder holding its instructions, memory and notes. */
export const layer = Layer.effect(
  PersonalAgentWorkspace,
  Effect.gen(function* () {
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectService = yield* ProjectService.ProjectService;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const files = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    return PersonalAgentWorkspace.of({
      createProject: Effect.gen(function* () {
        const created = yield* folders.createNamedProject({ name: FWAI_BOT_NAME });
        yield* writeAgentFiles(created.workspaceRoot).pipe(files);
        return { projectId: created.projectId, directory: created.workspaceRoot };
      }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("personal agent project create failed", cause),
        ),
        Effect.mapError(
          () =>
            new PersonalAgentError({
              reason: "failed",
              detail: "Could not create the agent's project.",
            }),
        ),
        Effect.withSpan("PersonalAgentWorkspace.createProject"),
      ),
      upgradeFiles: Effect.fn("PersonalAgentWorkspace.upgradeFiles")((directory) =>
        upgradeAgentFiles(directory).pipe(
          files,
          Effect.catchCause((cause) =>
            Effect.logWarning("personal agent folder upgrade failed", { cause }),
          ),
        ),
      ),
      colleagueNotes: Effect.fn("PersonalAgentWorkspace.colleagueNotes")((directory) =>
        readColleagueNotes(directory).pipe(
          files,
          Effect.orElseSucceed(() => null),
        ),
      ),
      projectExists: Effect.fn("PersonalAgentWorkspace.projectExists")((projectId) =>
        projects.get(ProjectId.make(projectId)).pipe(
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => false),
        ),
      ),
      nameProject: Effect.fn("PersonalAgentWorkspace.nameProject")((projectId) =>
        Effect.gen(function* () {
          const project = Option.getOrUndefined(yield* projects.get(projectId));
          if (project?.title !== FWAI_BOT_OLD_TITLE) return;
          yield* projectService.update({
            commandId: CommandId.make(`personal-agent:project-title:${projectId}`),
            projectId,
            title: FWAI_BOT_NAME,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("personal agent project not renamed", { cause }),
          ),
        ),
      ),
    });
  }),
);
