// Kept apart from assistantProject.ts, whose state the pure sidebar grouping must not load.
import {
  isAssistantProject,
  type ProjectIdentity,
} from "@t3tools/client-runtime/fwai/assistant-projects";
import { FWAI_BOT_NAME, FWAI_BOT_OLD_TITLE } from "@t3tools/contracts";

export {
  findAssistantProjectKeys,
  isAssistantProject,
  type ProjectIdentity,
  withoutAssistantProjects,
} from "@t3tools/client-runtime/fwai/assistant-projects";

/** The agent's project by its name, also where an older server titled it. */
export function assistantProjectTitle(
  title: string,
  project: ProjectIdentity,
  assistantProjectKeys: ReadonlySet<string> | undefined,
): string {
  return title === FWAI_BOT_OLD_TITLE &&
    assistantProjectKeys !== undefined &&
    isAssistantProject(project, assistantProjectKeys)
    ? FWAI_BOT_NAME
    : title;
}
