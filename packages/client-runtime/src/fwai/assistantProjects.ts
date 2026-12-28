// fwai: which projects the server made for a personal agent, whether it is on or off. They hold its
// private memory, so no list offers them as a place for a thread.
import type { EnvironmentId, ProjectId, ServerConfig } from "@t3tools/contracts";

import { isPersonalAgentWindowThreadId } from "./personalAgentThreads.ts";

export interface ProjectIdentity {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
}

const projectKey = ({ environmentId, id }: ProjectIdentity) => `${environmentId}:${id}`;

/** The project its window is in, and the one the server names, which outlives the window. */
export function findAssistantProjectKeys(
  threads: ReadonlyArray<{
    readonly id: string;
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>,
  configs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "fwaiPersonalAgentProjectId">>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const { id, environmentId, projectId } of threads) {
    if (isPersonalAgentWindowThreadId(id)) keys.add(projectKey({ environmentId, id: projectId }));
  }
  for (const [environmentId, { fwaiPersonalAgentProjectId: id }] of configs) {
    if (id !== undefined) keys.add(projectKey({ environmentId, id }));
  }
  return keys;
}

export const isAssistantProject = (project: ProjectIdentity, keys: ReadonlySet<string>): boolean =>
  keys.has(projectKey(project));

/** The same array when none of them is an agent's. */
export function withoutAssistantProjects<Project extends ProjectIdentity>(
  projects: ReadonlyArray<Project>,
  keys: ReadonlySet<string>,
): ReadonlyArray<Project> {
  return projects.some((project) => isAssistantProject(project, keys))
    ? projects.filter((project) => !isAssistantProject(project, keys))
    : projects;
}
