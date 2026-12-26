// fwai: general mode keeps chats out of the assistant's folder, which holds its private memory.
import { useProjects } from "../../state/entities";
import { useAssistantProjectKeys } from "./assistantProject";
import { isAssistantProject } from "./assistantProjectKeys";
import { useProfessionalMode } from "./professionalMode";

/** The projects a chat may start in, move to or be copied to; `keptId` stays, as a task's own. */
export function useChatProjects(keptId?: string): ReturnType<typeof useProjects> {
  const projects = useProjects();
  const professionalMode = useProfessionalMode();
  const assistantKeys = useAssistantProjectKeys();
  return professionalMode
    ? projects
    : projects.filter(
        (project) => project.id === keptId || !isAssistantProject(project, assistantKeys),
      );
}
