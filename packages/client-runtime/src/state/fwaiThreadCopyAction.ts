// fwai: a tool's thread copy, carried by the client whose message started the run, as its Copy to
// environment dialog carries one: the same targets, project rules and steps.
import type {
  EnvironmentId,
  FwaiClientThreadCopyTarget,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";

import type { Atom, AtomRegistry } from "effect/reactivity";

import type { FwaiClientActionOutcome } from "./fwaiClientActions.ts";
import {
  type ThreadCopyRequest,
  type ThreadCopyResult,
  toThreadCopyFailure,
} from "./fwaiThreadCopy.ts";
import type { EnvironmentProject } from "./models.ts";
import { type AtomCommand, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";

export interface FwaiThreadCopyClient {
  /** The environments the dialog offers for a thread of `source`. */
  readonly targets: (source: EnvironmentId) => ReadonlyArray<EnvironmentId>;
  readonly label: (environmentId: EnvironmentId) => string | null;
  readonly projects: () => ReadonlyArray<EnvironmentProject>;
  readonly canCopyCode: (source: EnvironmentId, target: EnvironmentId) => boolean;
  /** Runs the copy; rejects with the failure the dialog would show. */
  readonly copy: (request: ThreadCopyRequest) => Promise<ThreadCopyResult>;
}

const repositoryOf = (projects: ReadonlyArray<EnvironmentProject>, ref: ProjectRef) =>
  projects.find(
    (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
  )?.repositoryIdentity?.canonicalKey ?? null;

interface ProjectRef {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}

/** Where a thread of `source` in `sourceProjectId` can go, with each project's code rule. */
export function fwaiThreadCopyTargets(
  client: FwaiThreadCopyClient,
  source: EnvironmentId,
  sourceProjectId: ProjectId | null,
): ReadonlyArray<FwaiClientThreadCopyTarget> {
  const projects = client.projects();
  const sourceKey = repositoryOf(projects, { environmentId: source, projectId: sourceProjectId });
  return client.targets(source).map((environmentId) => {
    const canCopyCode = client.canCopyCode(source, environmentId);
    return {
      environmentId,
      label: client.label(environmentId) ?? environmentId,
      projects: projects
        .filter(
          (project) =>
            project.environmentId === environmentId &&
            project.isScratch !== true &&
            project.archivedAt == null,
        )
        .map((project) => ({
          projectId: project.id,
          title: project.title,
          // As the dialog: code goes only into a checkout of the same repository.
          withCode:
            canCopyCode &&
            sourceKey !== null &&
            project.repositoryIdentity?.canonicalKey === sourceKey,
        })),
    };
  });
}

const refused = (message: string): FwaiClientActionOutcome => ({ type: "error", message });

export async function runFwaiThreadCopyClientAction(
  client: FwaiThreadCopyClient,
  source: EnvironmentId,
  request: {
    readonly threadId: ThreadId;
    readonly sourceProjectId: ProjectId | null;
    readonly targetEnvironmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly withCode: boolean;
    readonly copyId: string;
  },
): Promise<FwaiClientActionOutcome> {
  const target = fwaiThreadCopyTargets(client, source, request.sourceProjectId).find(
    (candidate) => candidate.environmentId === request.targetEnvironmentId,
  );
  if (target === undefined) {
    return refused(
      "This app cannot copy the thread there: the environment is not one of the account's own live ones, or this app may not create threads in it. Read `targets`.",
    );
  }
  const project = target.projects.find((candidate) => candidate.projectId === request.projectId);
  if (project === undefined) {
    return refused("That project is not one the thread can be copied into there. Read `targets`.");
  }
  if (request.withCode && !project.withCode) {
    return refused(
      "Code can be copied only into a checkout of the same repository, by an app allowed to move it. Copy the conversation only, or pick a project with `withCode` true.",
    );
  }
  try {
    const copied = await client.copy({
      source: { environmentId: source, threadId: request.threadId },
      targetEnvironmentId: request.targetEnvironmentId,
      projectId: request.projectId,
      withCode: request.withCode,
      copyId: request.copyId,
    });
    return {
      type: "ok",
      result: {
        action: "thread_copy",
        threadId: copied.threadId,
        ...(copied.codeSkipped ? { codeSkipped: true } : {}),
      },
    };
  } catch (error) {
    return refused(toThreadCopyFailure(error).message);
  }
}

/** The copy client over an app's own thread copy atoms, catalog and projects. */
export function fwaiThreadCopyClientFor(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly targetsAtom: (source: EnvironmentId) => Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly label: (environmentId: EnvironmentId) => string | null;
  readonly projectsAtom: Atom.Atom<ReadonlyArray<EnvironmentProject>>;
  readonly canCopyCodeAtom: (
    source: EnvironmentId,
  ) => (target: EnvironmentId | null) => Atom.Atom<boolean>;
  readonly copy: AtomCommand<ThreadCopyRequest, ThreadCopyResult, unknown>;
}): FwaiThreadCopyClient {
  const { registry } = input;
  return {
    targets: (source) => registry.get(input.targetsAtom(source)),
    label: input.label,
    projects: () => registry.get(input.projectsAtom),
    canCopyCode: (source, target) => registry.get(input.canCopyCodeAtom(source)(target)),
    copy: async (request) => {
      const result = await runAtomCommand(registry, input.copy, request, {
        reportFailure: false,
        reportDefect: false,
      });
      if (result._tag === "Success") return result.value;
      throw squashAtomCommandFailure(result);
    },
  };
}
