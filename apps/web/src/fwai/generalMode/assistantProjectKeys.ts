// Which projects the server made for an assistant, whether it is on or off.
import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import type { EnvironmentId, ProjectId, ServerConfig } from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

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

/** The title the server gives the project; one the owner chose is kept. */
const STORED_TITLE = "Personal agent";

export function assistantProjectTitle(
  title: string,
  project: ProjectIdentity,
  assistantProjectKeys: ReadonlySet<string> | undefined,
  m: MessageResolver,
): string {
  return title === STORED_TITLE &&
    assistantProjectKeys !== undefined &&
    isAssistantProject(project, assistantProjectKeys)
    ? m(msg("Personal agent"))
    : title;
}
