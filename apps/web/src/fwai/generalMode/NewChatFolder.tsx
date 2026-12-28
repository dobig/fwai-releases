// fwai: general mode names a new chat's folder under the composer (dobig/fwai_code#840).
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { fileDisplayName } from "@t3tools/shared/path";
import { FolderIcon } from "lucide-react";

import { ComposerContextLabel } from "../../components/ComposerContextLabel";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useServerConfigs } from "../../state/entities";
import { textDirection } from "../../textDirection";
import { useProfessionalMode } from "./professionalMode";

interface NewChatFolderProps {
  readonly project: EnvironmentProject;
}

export function NewChatFolder(props: NewChatFolderProps) {
  return useProfessionalMode() ? null : <FolderName {...props} />;
}

function FolderName({ project }: NewChatFolderProps) {
  const scratchRoot = useServerConfigs().get(project.environmentId)?.scratchWorkspaceRoot;
  if (isScratchProject(project, scratchRoot)) return null;
  const folder = fileDisplayName(project.workspaceRoot) || project.workspaceRoot;
  return (
    <SharedTooltipTrigger
      render={
        <span
          className="inline-flex h-7 min-w-0 items-center gap-1.5 border border-transparent px-1.75 text-sm sm:h-6 sm:text-xs"
          data-composer-context-control
        />
      }
      label={project.workspaceRoot}
    >
      <FolderIcon aria-hidden className="size-3 shrink-0" />
      <ComposerContextLabel>
        <span dir={textDirection(folder)}>{folder}</span>
      </ComposerContextLabel>
    </SharedTooltipTrigger>
  );
}
