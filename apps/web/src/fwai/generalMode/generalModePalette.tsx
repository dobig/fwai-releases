// fwai: general mode's command palette and new-chat picker (dobig/fwai_code#829).
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FolderPlusIcon } from "lucide-react";
import { useLayoutEffect, useState } from "react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteSubmenuItem,
  type resolveAddProjectEntry,
} from "../../components/CommandPalette.logic";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { botJobs } from "../botJobs/botJobsState";
import { useAssistantProjectKeys } from "./assistantProject";
import { isAssistantProject } from "./assistantProjectKeys";
import { useProfessionalMode } from "./professionalMode";

const NEW_CHAT_ROW = "new-thread-in:no-project";
const OPEN_FOLDER_ROW = "new-thread-in:open-folder";

/** The picker's rows that are not projects, which take no jump number. */
export function isFixedNewThreadRow(value: string): boolean {
  return value === NEW_CHAT_ROW || value === OPEN_FOLDER_ROW;
}

/** The new-thread picker's rows. General mode leads with New chat, when offered, and Open folder…. */
export function useNewThreadRows(
  items: ReadonlyArray<CommandPaletteActionItem>,
  key: (item: CommandPaletteActionItem) => string,
  open: boolean,
  openFolder: () => Promise<void>,
): CommandPaletteActionItem[] {
  const ordered = useOrderWhileOpen(items, key, open);
  const professionalMode = useProfessionalMode();
  const gt = useGT();
  if (professionalMode) return ordered;
  const newChat = ordered.find((item) => item.value === NEW_CHAT_ROW);
  return [
    ...(newChat ? [{ ...newChat, searchTerms: ["new chat"], title: gt`New chat` }] : []),
    {
      kind: "action",
      value: OPEN_FOLDER_ROW,
      searchTerms: ["open folder", "local folder", "directory", "add project"],
      title: gt`Open folder…`,
      icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
      keepOpen: true,
      run: openFolder,
    },
    ...ordered.filter((item) => item.value !== NEW_CHAT_ROW),
  ];
}

/** The computers Open folder… asks about when there are several. */
export const OPEN_FOLDER_COMPUTERS = "open-folder-computers";

/** A pushed view keeps the rows it was opened with; this one follows connections and pins. */
export function withLiveOpenFolderGroups(
  groups: ReadonlyArray<CommandPaletteGroup>,
  computers: ReadonlyArray<CommandPaletteGroup>,
): ReadonlyArray<CommandPaletteGroup> {
  return groups[0]?.value === OPEN_FOLDER_COMPUTERS ? computers : groups;
}

interface OpenFolderHandler {
  /** The folder is on the desktop app's own computer, so its system dialog can pick it. */
  readonly ownComputer: boolean;
  readonly entry: ReturnType<typeof resolveAddProjectEntry>;
  readonly pickNative: () => Promise<void>;
  readonly browse: (environmentId: EnvironmentId) => Promise<void>;
  readonly chooseEnvironment: () => void;
  readonly connectEnvironment: () => void;
}

/**
 * Open folder… runs upstream's own add-project flow, and remembers that a folder which already is
 * a project gets a new chat instead of its latest thread.
 */
export function createOpenFolderFlow() {
  let handler: OpenFolderHandler | null = null;
  let startsNewChat = false;
  let picking = false;
  const browse = (environmentId: EnvironmentId) => {
    // Every browse resets the flow first, so mark it after the browse has begun.
    const browsing = handler?.browse(environmentId) ?? Promise.resolve();
    startsNewChat = true;
    return browsing;
  };
  return {
    browse,
    setHandler: (next: OpenFolderHandler) => {
      handler = next;
    },
    /** Ends the flow, and says whether it was in the folder browser. */
    reset: (): boolean => {
      const browsing = startsNewChat && !picking;
      startsNewChat = picking;
      return browsing;
    },
    /** Upstream opens an added folder's latest unsettled thread, except for Open folder…. */
    opensLatestThread: <T extends { readonly settledOverride: string | null }>(
      thread: T | null,
    ): thread is T => !startsNewChat && thread !== null && thread.settledOverride !== "settled",
    open: async (): Promise<void> => {
      if (handler === null) return;
      if (handler.ownComputer) {
        // The row stays clickable until the system dialog takes over.
        if (picking) return;
        picking = true;
        startsNewChat = true;
        try {
          await handler.pickNative();
        } finally {
          picking = false;
          startsNewChat = false;
        }
        return;
      }
      switch (handler.entry.kind) {
        case "connect-environment":
          return handler.connectEnvironment();
        case "choose-environment":
          return handler.chooseEnvironment();
        case "choose-source":
          return browse(handler.entry.environmentId);
      }
    },
  };
}

type OpenFolderFlow = ReturnType<typeof createOpenFolderFlow>;

/** The picker's row is built before the functions it needs, so they arrive with the handler. */
export function useOpenFolderFlow(): OpenFolderFlow {
  return useState(createOpenFolderFlow)[0];
}

export function useOpenFolderHandler(flow: OpenFolderFlow, handler: OpenFolderHandler): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands this render's functions to the flow, as useStableCallback does
  useLayoutEffect(() => flow.setHandler(handler));
}

// `removeFwaiHiddenPaletteActions` drops Project settings.
const HIDDEN_ACTIONS: ReadonlySet<string> = new Set([
  "action:pull-requests",
  "action:issues",
  "action:usage",
  "action:link-threads",
  "action:link-pull-request",
  "action:open-thread-pull-requests",
  "action:open-thread-subagents",
  "action:new-project",
  // General mode ignores the setting it switches.
  "action:toggle-boring-sidebar",
]);

const CODE_ACTIONS = ["action:link-pull-request", "action:open-thread-pull-requests"];

/** "New project" among Add project's sources, whose value names the computer. */
const NEW_PROJECT_SOURCE = /^action:add-project:.+:new$/;

/** Trims the palette's actions in the assistant's window, and renames them for general mode, in place like fwai's other hooks. */
export function useGeneralModePaletteActions() {
  const professionalMode = useProfessionalMode();
  const gt = useGT();
  const newChat = gt`New chat`;
  const assistantKeys = useAssistantProjectKeys();
  return (
    items: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem>,
    inScratchProject: boolean,
    currentProject: ScopedProjectRef | null = null,
  ): void => {
    const inAssistantProject =
      currentProject !== null &&
      isAssistantProject(
        { environmentId: currentProject.environmentId, id: currentProject.projectId },
        assistantKeys,
      );
    if (professionalMode) {
      if (!inAssistantProject) return;
      const { environmentId } = currentProject;
      for (const value of [
        // Both would act on the assistant's folder, or on whichever project comes first.
        "action:new-thread",
        "action:project-settings",
        // Where fwai Bot keeps jobs, its window has nothing to do with code.
        ...(appAtomRegistry.get(botJobs.availableAtom(environmentId)) ? CODE_ACTIONS : []),
      ]) {
        const index = items.findIndex((item) => item.value === value);
        if (index >= 0) items.splice(index, 1);
      }
      return;
    }
    const offersNewChat = items.some((item) => item.value === "action:new-thread-without-project");
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      if (
        HIDDEN_ACTIONS.has(item.value) ||
        NEW_PROJECT_SOURCE.test(item.value) ||
        // "New thread in New chat" is New chat again.
        (item.value === "action:new-thread" &&
          (inAssistantProject || (inScratchProject && offersNewChat)))
      ) {
        items.splice(index, 1);
      } else if (item.value === "action:new-thread-without-project") {
        items[index] = { ...item, searchTerms: ["new chat", "new thread"], title: newChat };
      }
    }
  };
}
