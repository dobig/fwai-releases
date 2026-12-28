// fwai: what general mode leaves out of the sidebar (dobig/fwai_code#829). The user's own row
// layout, project filter and hidden entries stay stored and return with professional mode.
import type { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { StoredSidebarRowLayout } from "@t3tools/client-runtime/thread-row-layout";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { useAssistantProjectKeys } from "./assistantProject";
import { isAssistantProject } from "./assistantProjectKeys";
import { useProfessionalMode } from "./professionalMode";

type OptionalNavigationEntry = (typeof OPTIONAL_NAVIGATION_ENTRIES)[number];

const GENERAL_ROW_LAYOUT: StoredSidebarRowLayout = {
  top: ["title:wrap", "time"],
  middle: [],
  bottom: [],
  hidden: [
    "projectIcon",
    "projectName",
    "environment",
    "branch",
    "terminals",
    "pullRequest",
    "issues",
    "agents",
    "subagents",
  ],
};

export function useSidebarStoredRowLayout(): StoredSidebarRowLayout {
  const professionalMode = useProfessionalMode();
  const stored = useClientSettings((settings) => settings.sidebarRowLayout);
  return professionalMode ? stored : GENERAL_ROW_LAYOUT;
}

/** General mode ignores the Labs sidebar grouped by project, and keeps its stored value. */
export function useBoringSidebar(): boolean {
  return useClientSettings(
    (settings) => settings.fwaiProfessionalMode && settings.boringSidebarEnabled,
  );
}

const NO_SCOPE: ReadonlyArray<string> = [];

/** General mode shows no project filter, so a stored one must not hide threads. */
export function modeProjectScopeKeys(
  keys: ReadonlyArray<string>,
  professionalMode: boolean,
): ReadonlyArray<string> {
  return professionalMode === false ? NO_SCOPE : keys;
}

const GENERAL_HIDDEN_ENTRIES: ReadonlyArray<OptionalNavigationEntry> = [
  "pullRequests",
  "issues",
  "usage",
];

export function useModeHiddenEntries(
  hidden: ReadonlyArray<OptionalNavigationEntry>,
): ReadonlyArray<OptionalNavigationEntry> {
  return useProfessionalMode() ? hidden : GENERAL_HIDDEN_ENTRIES;
}

/**
 * The sidebar's folders. The assistant's stays among them: its folder shows only while a thread is
 * active in it, and leaving it out would drop that thread from the sidebar.
 */
export const folderProjectGroups = <
  T extends { readonly archived: boolean; readonly pinned: boolean },
>(
  groups: T[],
): T[] => [...pickableProjectGroups(groups), ...groups.filter((group) => group.archived)];

/** Project groups to choose from, without the assistant's own; the same array when it is not there. */
export function useWithoutAssistantGroups<
  T extends { readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef> },
>(groups: T[]): T[] {
  const assistantKeys = useAssistantProjectKeys();
  const isAssistants = (group: T) =>
    group.memberProjectRefs.length > 0 &&
    group.memberProjectRefs.every(({ environmentId, projectId }) =>
      isAssistantProject({ environmentId, id: projectId }, assistantKeys),
    );
  return groups.some(isAssistants) ? groups.filter((group) => !isAssistants(group)) : groups;
}

/**
 * General mode has no "No project": the scratch project reads as a new chat. The assistant's
 * project is no place for a chat, so it is left out.
 */
export function useModeProjectGroups<
  T extends {
    readonly displayName: string;
    readonly isScratch?: boolean | undefined;
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  },
>(groups: T[]): T[] {
  const professionalMode = useProfessionalMode();
  const gt = useGT();
  const m = useMessages();
  const listed = useWithoutAssistantGroups(groups);
  // The sidebar's folders keep it here while it holds work, which would else leave the list.
  if (professionalMode) return groups;
  const noProject = m(msg("No project"));
  const newChat = gt`New chat`;
  return listed.map((group) =>
    group.isScratch && group.displayName === noProject ? { ...group, displayName: newChat } : group,
  );
}

/** A draft row's project line, which names the draft itself in general mode. */
export function useDraftRowProject<P, F>(project: {
  readonly project: P | null;
  readonly projectDisplayName: string | null;
  readonly projectIconFallbacks: F;
}) {
  const professionalMode = useProfessionalMode();
  const gt = useGT();
  return professionalMode
    ? { ...project, accessibleName: project.projectDisplayName }
    : {
        ...project,
        project: null,
        projectDisplayName: gt`Unsent draft`,
        // The row's status already says it is an unsent draft.
        accessibleName: null,
      };
}
