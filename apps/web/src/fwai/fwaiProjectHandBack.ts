// fwai: the command palette's add-project flow, opened for a caller that wants the project back
// (adding a group AI) instead of a new thread in it. Every way the flow ends (a new folder, one
// that is already a project, a clone, a new repository) hands the project to that caller.
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useState } from "react";

import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import type { CommandPaletteOpenIntent } from "../components/CommandPalette.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import type { MessageResolver } from "../i18n/messages";
import {
  type FwaiProjectHandBack,
  releaseProjectHandBack,
  servedProjectHandBack,
  startProjectHandBack,
} from "./fwaiProjectHandBack.logic";

export {
  fwaiHandBackCancel,
  fwaiHandBackEnvironmentOptions,
  fwaiHandBackExisting,
  fwaiHandBackProject,
  handBackClone,
  releaseProjectHandBack,
} from "./fwaiProjectHandBack.logic";

/**
 * Opens "Add project" on this environment, skipping the environment choice. Returns the palette
 * session it opened, which `releaseProjectHandBack` ends, or null when no palette is on screen.
 */
export function openAddProjectForHandBack(
  environmentId: EnvironmentId,
  onProject: (ref: ScopedProjectRef) => void,
): number | null {
  // Set first: the palette reads it while mounting, and opening adds one to the session.
  const session = useCommandPaletteStore.getState().session + 1;
  startProjectHandBack(session, environmentId, onProject);
  openCommandPalette({ open: "add-project" });
  const state = useCommandPaletteStore.getState();
  if (!state.open || state.session !== session || state.openIntent?.kind !== "add-project") {
    releaseProjectHandBack(session);
    return null;
  }
  return session;
}

/** The hand-back this palette session serves, read once as it opens. */
export function useFwaiProjectHandBack(
  openIntent: CommandPaletteOpenIntent | null,
): FwaiProjectHandBack | null {
  const [handBack] = useState(() =>
    openIntent?.kind === "add-project"
      ? servedProjectHandBack(useCommandPaletteStore.getState().session)
      : null,
  );
  return handBack;
}

/** A folder on another environment (a WSL path the native picker resolved) is refused. */
export function fwaiHandBackRejects(
  handBack: FwaiProjectHandBack | null,
  environmentId: EnvironmentId,
  resolve: MessageResolver,
): boolean {
  if (handBack === null || environmentId === handBack.environmentId) return false;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: resolve(msg("Failed to add project")),
      description: resolve(msg("Choose a folder in the environment the AI runs in.")),
    }),
  );
  return true;
}
