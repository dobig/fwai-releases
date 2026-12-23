// fwai: project tools over the services the UI's RPCs use: a thread's folder made a project, a
// project's layout commands read, approved or revoked, a project published.
import {
  McpProjectFromThreadInput,
  McpProjectFromThreadResult,
  McpProjectLayoutCommandsInput,
  McpProjectPublishInput,
  OrchestratorMcpFailure,
  type ProjectId,
  SourceControlPublishRepositoryResult,
  WorkspaceLayoutCommandsResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiGitActions from "../../../git/fwai/GitActions.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "../../../project/ThreadWorkspaceService.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as VcsStatusBroadcaster from "../../../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import * as LayoutCommandApprovals from "./layoutCommandApprovals.ts";
import { required } from "./required.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
] as const;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const ProjectFromThreadTool = Tool.make("fwai_project_from_thread", {
  description:
    "Make a No project thread's folder a project, in place; every thread working in that folder moves into it. Adds a project to the environment.",
  parameters: McpProjectFromThreadInput,
  success: McpProjectFromThreadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...dependencies, ThreadWorkspaceService.ThreadWorkspaceService],
})
  .annotate(Tool.Title, "Make a thread's folder a project")
  .annotate(Tool.Destructive, false);

const ProjectLayoutCommandsTool = Tool.make("fwai_project_layout_commands", {
  description:
    "A project's `t3.json` worktreeLayout commands, which the server runs when a worktree thread's folder is created or removed, for the whole project. read: each command and whether it is approved; an unapproved one does not run. approve: `kind` and its exact `command` text as read; the server runs it from now on. revoke: `kind`.",
  parameters: McpProjectLayoutCommandsInput,
  success: WorkspaceLayoutCommandsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...dependencies, TaskFolders.TaskFolders, ...LayoutCommandApprovals.dependencies],
})
  .annotate(Tool.Title, "Project layout commands")
  .annotate(Tool.Destructive, true);

const ProjectPublishTool = Tool.make("fwai_project_publish", {
  description:
    "Publish a project that has no remote yet: create `repository` on the forge (`provider`, e.g. github), add it as a remote and push the current branch.",
  parameters: McpProjectPublishInput,
  success: SourceControlPublishRepositoryResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    ...dependencies,
    ProjectService.ProjectService,
    SourceControlRepositoryService.SourceControlRepositoryService,
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    VcsStatusBroadcaster.VcsStatusBroadcaster,
  ],
})
  .annotate(Tool.Title, "Publish a project to a forge")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const ProjectToolkit = Toolkit.make(
  ProjectFromThreadTool,
  ProjectLayoutCommandsTool,
  ProjectPublishTool,
);

const layoutCommands = (projectId: ProjectId) =>
  TaskFolders.TaskFolders.pipe(
    Effect.flatMap((taskFolders) => taskFolders.layoutCommands(projectId)),
    Effect.mapError((error) => invalid(error.detail)),
  );

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  fwai_project_from_thread: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const threadId = input.threadId ?? caller?.id;
      if (threadId === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass threadId: this MCP client is not running inside a T3 thread.",
        });
      const workspaces = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      return yield* workspaces
        .promote({ threadId })
        .pipe(Effect.mapError((error) => invalid(error.message)));
    }),
  ),
  fwai_project_layout_commands: McpToolAccess.either(
    (input) => (input.action ?? "read") === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* readCaller();
        return yield* layoutCommands(input.projectId);
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const kind = yield* required(input, "kind");
        const command = input.action === "approve" ? yield* required(input, "command") : null;
        yield* LayoutCommandApprovals.setApproval({
          projectId: input.projectId,
          kind,
          command,
        }).pipe(Effect.mapError((error) => invalid(error.detail)));
        return yield* layoutCommands(input.projectId);
      }),
    ),
  ),
  fwai_project_publish: McpToolAccess.writesEnvironment(({ projectId, ...input }) =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(project)) return yield* invalid("The project was not found.");
      return yield* FwaiGitActions.publishRepository({
        ...input,
        cwd: project.value.workspaceRoot,
      }).pipe(Effect.mapError((error) => invalid(error.detail)));
    }),
  ),
});
