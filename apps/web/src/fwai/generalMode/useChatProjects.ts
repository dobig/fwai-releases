// fwai: no thread starts in, moves to or is copied into the assistant's folder, which holds its
// private memory.
import { useProjects } from "../../state/entities";
import { useAssistantProjectKeys } from "./assistantProject";
import { isAssistantProject } from "./assistantProjectKeys";

/** The projects a chat may start in, move to or be copied to; `keptId` stays, as a task's own. */
export function useChatProjects(keptId?: string): ReturnType<typeof useProjects> {
  const projects = useProjects();
  const assistantKeys = useAssistantProjectKeys();
  return projects.filter(
    (project) => project.id === keptId || !isAssistantProject(project, assistantKeys),
  );
}
