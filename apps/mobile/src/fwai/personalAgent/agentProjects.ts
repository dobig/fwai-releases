// fwai: the personal agent's folder holds its private memory, so no picker offers it as a project
// and no new task starts there. Its window opens from its own row.
import { useAtomValue } from "@effect/atom-react";
import {
  findAssistantProjectKeys,
  isAssistantProject,
  type ProjectIdentity,
  withoutAssistantProjects,
} from "@t3tools/client-runtime/fwai/assistant-projects";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";

/** Kept as it was when a thread's own change leaves the projects the same. */
const agentProjectKeysAtom = Atom.make((get) =>
  findAssistantProjectKeys(
    get(environmentThreadShells.threadShellsAtom),
    get(environmentServerConfigsAtom),
  ),
).pipe(
  Atom.withEquality<ReadonlySet<string>>(
    (left, right) => left.size === right.size && [...left].every((key) => right.has(key)),
  ),
  Atom.withLabel("fwai-agent-project-keys"),
);

/** `keptId` stays, as the project a scheduled task already has. */
export function useWithoutAgentProjects<Project extends ProjectIdentity>(
  projects: ReadonlyArray<Project>,
  keptId?: string | null,
): ReadonlyArray<Project> {
  const keys = useAtomValue(agentProjectKeysAtom);
  return projects.some((project) => project.id === keptId)
    ? projects.filter((project) => project.id === keptId || !isAssistantProject(project, keys))
    : withoutAssistantProjects(projects, keys);
}

/** Whether a group of projects is one to choose; the agent's is not. */
export function useIsChoosableScope() {
  const keys = useAtomValue(agentProjectKeysAtom);
  return (scope: { readonly projectRefs: ReadonlyArray<ScopedProjectRef> }) =>
    !scope.projectRefs.every(({ environmentId, projectId }) =>
      isAssistantProject({ environmentId, id: projectId }, keys),
    );
}

/** `useWithoutAgentProjects` outside React. */
export const readWithoutAgentProjects = <Project extends ProjectIdentity>(
  projects: ReadonlyArray<Project>,
): ReadonlyArray<Project> =>
  withoutAssistantProjects(projects, appAtomRegistry.get(agentProjectKeysAtom));
