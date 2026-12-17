import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FolderSyncIcon } from "lucide-react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
} from "../../components/CommandPalette.logic";
import { desktopSyncBridge, openSyncDialog } from "./desktopSyncState";
import { syncTargetsAtom } from "./FwaiSyncBindDialog";

/**
 * "Choose a local folder (synced to the cloud)" among the add-project sources of a cloud environment, on the desktop
 * only: the new project is made in the cloud and the folder stays on this computer.
 */
export function useFwaiSyncPaletteSources(): (
  environmentId: EnvironmentId,
) => ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const targets = useAtomValue(syncTargetsAtom);
  const available = desktopSyncBridge() !== null;
  return (environmentId) =>
    available && targets.includes(environmentId)
      ? [
          {
            kind: "action",
            value: `action:add-project:${environmentId}:fwai-sync`,
            searchTerms: ["sync", "cloud", "local", "folder", "mutagen", "upload"],
            title: gt`Choose a local folder (synced to the cloud)`,
            description: gt`Make a cloud project from a folder on this computer and keep the two in step`,
            icon: <FolderSyncIcon className={ITEM_ICON_CLASS} />,
            run: async () => {
              openSyncDialog({ kind: "bind", environmentId });
            },
          },
        ]
      : [];
}
