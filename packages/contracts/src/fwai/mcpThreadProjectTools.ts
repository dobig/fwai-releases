// fwai: inputs and results of fwai's thread and project MCP tools (link groups, projects, other
// CLIs' sessions, workflow definitions) and of the actions fwai adds to upstream's.
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { OrchestratorMcpEnvironmentTarget } from "../orchestratorMcp.ts";
import { ProjectCloneSnapshot } from "../projectClone.ts";
import {
  SourceControlCloneProtocol,
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlProviderKind,
  SourceControlRepositoryVisibility,
} from "../sourceControl.ts";
import { WorkflowDefinitionProblem } from "../workflow.ts";
import { TaskFolder, WorktreeLayoutCommandKind } from "../workspaceFolders.ts";
import { WorktreeMcpStatusResult } from "../worktreeMcp.ts";
import { FwaiClientThreadCopyTarget } from "./clientActions.ts";
import {
  LINK_MAX_MEMBERS,
  LinkChain,
  LinkChainId,
  LinkGroup,
  LinkGroupId,
  LinkMemberInput,
  LinkName,
  LinkPurpose,
} from "./linkGroups.ts";

export const McpLinkGroupAction = Schema.Literals([
  "list",
  "create",
  "set_member",
  "remove_member",
  "pause",
  "resume",
  "end",
  "stop_task",
  "chain",
]);
export type McpLinkGroupAction = typeof McpLinkGroupAction.Type;

export const McpLinkGroupInput = Schema.Struct({
  action: McpLinkGroupAction,
  linkId: Schema.optional(LinkGroupId),
  name: Schema.optional(LinkName),
  members: Schema.optional(
    Schema.Array(LinkMemberInput).check(
      Schema.isMinLength(2),
      Schema.isMaxLength(LINK_MAX_MEMBERS),
    ),
  ),
  threadId: Schema.optional(ThreadId),
  purpose: Schema.optional(LinkPurpose),
  environmentId: Schema.optional(
    EnvironmentId.annotate({ description: "A member's environment, when it is not this one." }),
  ),
  taskId: Schema.optional(NodeId),
  chainId: Schema.optional(LinkChainId),
});
export type McpLinkGroupInput = typeof McpLinkGroupInput.Type;

export const McpLinkGroupResult = Schema.Struct({
  groups: Schema.optional(Schema.Array(LinkGroup)),
  linkId: Schema.optional(LinkGroupId),
  chain: Schema.optional(LinkChain),
});
export type McpLinkGroupResult = typeof McpLinkGroupResult.Type;

export const McpProjectFromThreadInput = Schema.Struct({
  threadId: Schema.optional(ThreadId.annotate({ description: "Default: this thread." })),
});
export type McpProjectFromThreadInput = typeof McpProjectFromThreadInput.Type;

export const McpProjectFromThreadResult = Schema.Struct({ projectId: ProjectId });

export const McpProjectLayoutCommandsInput = Schema.Struct({
  projectId: ProjectId,
  action: Schema.optional(
    Schema.Literals(["read", "approve", "revoke"]).annotate({ description: "Default read." }),
  ),
  kind: Schema.optional(WorktreeLayoutCommandKind),
  command: Schema.optional(
    Schema.String.check(Schema.isMaxLength(4096)).annotate({
      description: "approve: the command's exact text, as read.",
    }),
  ),
});
export type McpProjectLayoutCommandsInput = typeof McpProjectLayoutCommandsInput.Type;

export const McpProjectPublishInput = Schema.Struct({
  projectId: ProjectId,
  provider: SourceControlProviderKind,
  repository: TrimmedNonEmptyString.annotate({ description: "New repository, as owner/name." }),
  visibility: SourceControlRepositoryVisibility,
  remoteName: Schema.optional(TrimmedNonEmptyString.annotate({ description: "Default: origin." })),
  protocol: Schema.optional(SourceControlCloneProtocol),
});
export type McpProjectPublishInput = typeof McpProjectPublishInput.Type;

export const McpAgentSessionsInput = Schema.Struct({
  action: Schema.Literals(["scan", "import"]),
  projectId: Schema.optional(ProjectId),
});
export type McpAgentSessionsInput = typeof McpAgentSessionsInput.Type;

export const McpWorkflowDefinitionsInput = Schema.Struct({
  action: Schema.Literals(["read", "save", "delete"]),
  name: Schema.optional(
    Schema.String.annotate({ description: "File name. read: also returns its source." }),
  ),
  source: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000_000))),
});
export type McpWorkflowDefinitionsInput = typeof McpWorkflowDefinitionsInput.Type;

const McpWorkflowDefinitionFileSummary = Schema.Struct({
  name: Schema.String,
  workflows: Schema.Array(Schema.String),
  problems: Schema.Array(WorkflowDefinitionProblem),
  source: Schema.optional(Schema.String),
});

export const McpWorkflowDefinitionsResult = Schema.Struct({
  directory: Schema.optional(Schema.String),
  single: Schema.optional(Schema.Boolean),
  files: Schema.optional(Schema.Array(McpWorkflowDefinitionFileSummary)),
  problem: Schema.optional(Schema.NullOr(Schema.String)),
  changed: Schema.optional(Schema.Boolean),
  problems: Schema.optional(Schema.Array(WorkflowDefinitionProblem)),
});
export type McpWorkflowDefinitionsResult = typeof McpWorkflowDefinitionsResult.Type;

/** `t3_thread_launch` on a pull request: its head checked out as the thread's workspace. */
export const McpThreadLaunchPullRequestStrategy = Schema.Struct({
  type: Schema.Literal("pull_request"),
  reference: TrimmedNonEmptyString.annotate({ description: "PR number or URL." }),
  mode: Schema.optional(
    Schema.Literals(["worktree", "local"]).annotate({
      description: "Default worktree: a new checkout. local: switch the project checkout.",
    }),
  ),
});
export type McpThreadLaunchPullRequestStrategy = typeof McpThreadLaunchPullRequestStrategy.Type;

/** `t3_project_clone`'s parameters: a clone as before, or an action on a clone in progress. */
export const McpProjectCloneInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  action: Schema.optional(
    Schema.Literals(["clone", "status", "cancel", "retry"]).annotate({
      description:
        "Default clone. status/cancel/retry act on clones started when a project was added from a repository: `projectId`; status without it lists them all.",
    }),
  ),
  ...SourceControlCloneRepositoryInput.fields,
  destinationPath: Schema.optional(SourceControlCloneRepositoryInput.fields.destinationPath),
  projectId: Schema.optional(ProjectId),
});
export type McpProjectCloneInput = typeof McpProjectCloneInput.Type;

export const McpProjectCloneResult = Schema.Struct({
  cwd: Schema.optional(SourceControlCloneRepositoryResult.fields.cwd),
  remoteUrl: Schema.optional(SourceControlCloneRepositoryResult.fields.remoteUrl),
  repository: Schema.optional(SourceControlCloneRepositoryResult.fields.repository),
  applied: Schema.optional(Schema.Boolean),
  clones: Schema.optional(Schema.Array(ProjectCloneSnapshot)),
});
export type McpProjectCloneResult = typeof McpProjectCloneResult.Type;

/** `t3_worktree_status`'s parameters: report, or change the repositories of this thread's folder. */
export const McpWorktreeStatusInput = Schema.Struct({
  action: Schema.optional(
    Schema.Literals(["status", "add_repository"]).annotate({
      description:
        "Default status. add_repository: give a tracked Git folder of the project a worktree in this thread's task folder, on its branch.",
    }),
  ),
  repositoryPath: Schema.optional(
    TrimmedNonEmptyString.annotate({ description: "One of the project's tracked Git folders." }),
  ),
  startFromOrigin: Schema.optional(Schema.Boolean),
});
export type McpWorktreeStatusInput = typeof McpWorktreeStatusInput.Type;

export const McpWorktreeStatusResult = Schema.Struct({
  ...WorktreeMcpStatusResult.fields,
  taskFolder: Schema.optional(Schema.NullOr(TaskFolder)),
});
export type McpWorktreeStatusResult = typeof McpWorktreeStatusResult.Type;

export const McpThreadCopyInput = Schema.Struct({
  action: Schema.Literals(["targets", "copy"]),
  targetEnvironmentId: Schema.optional(
    EnvironmentId.annotate({
      description:
        "copy: another environment of this account, from targets (as in its thread links, t3-thread://v2/<environmentId>/...).",
    }),
  ),
  threadId: Schema.optional(
    ThreadId.annotate({ description: "Default this thread; targets reads where it can go." }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({ description: "copy: the target's project, from targets." }),
  ),
  withCode: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "copy: also the branch and uncommitted work, into a project of the same repository. Default false.",
    }),
  ),
});
export type McpThreadCopyInput = typeof McpThreadCopyInput.Type;

export const McpThreadCopyResult = Schema.Struct({
  /** targets: where the thread can go, with each project and whether code can come too. */
  targets: Schema.optional(Schema.Array(FwaiClientThreadCopyTarget)),
  threadId: Schema.optional(ThreadId),
  link: Schema.optional(Schema.String),
  /** Code was asked for, but the thread is not in a git checkout: only the conversation came. */
  codeSkipped: Schema.optional(Schema.Boolean),
});
export type McpThreadCopyResult = typeof McpThreadCopyResult.Type;
