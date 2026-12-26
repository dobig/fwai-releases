import { useAddProjectTargets as useUpstreamAddProjectTargets } from "../../hooks/useAddProjectTargets";
import { useProfessionalMode } from "./professionalMode";

/** General mode's computer picker never offers to clone a project to another computer with Git. */
export function useAddProjectTargets(
  ...[project, projectEnvironments]: Parameters<typeof useUpstreamAddProjectTargets>
): ReturnType<typeof useUpstreamAddProjectTargets> {
  const professionalMode = useProfessionalMode();
  return useUpstreamAddProjectTargets(professionalMode ? project : null, projectEnvironments);
}
