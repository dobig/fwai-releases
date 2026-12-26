// fwai: one project's archived threads in Settings (dobig/fwai_code#844). General mode has no
// "No project", so chats without one stand under no name, as in the command palette.
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { SCRATCH_PROJECT_TITLE } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import type { ComponentProps, ReactNode } from "react";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { SettingsSection } from "../../components/settings/settingsLayout";
import { useServerConfigs } from "../../state/entities";
import { useProfessionalMode } from "./professionalMode";

export function ArchivedSection(props: {
  readonly title: string;
  readonly project: ComponentProps<typeof ProjectFavicon>["project"] &
    Parameters<typeof isScratchProject>[0] & {
      readonly environmentId: EnvironmentId;
      readonly title: string;
    };
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const professionalMode = useProfessionalMode();
  const { title, project, children } = props;
  // An archived snapshot's projects are not marked as scratch, and `title` may be translated.
  const scratchRoot = useServerConfigs().get(project.environmentId)?.scratchWorkspaceRoot;
  const unnamed =
    !professionalMode &&
    project.title === SCRATCH_PROJECT_TITLE &&
    isScratchProject(project, scratchRoot);
  return (
    <SettingsSection
      title={unnamed ? m(msg("Archived threads")) : title}
      hideTitle={unnamed}
      icon={<ProjectFavicon project={project} />}
    >
      {children}
    </SettingsSection>
  );
}
