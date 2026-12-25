import type { EnvironmentId, ModelSelection, ProjectId, ThreadId } from "@t3tools/contracts";

import { openThreadShareSheet } from "../features/sharing/threadShareSheetState";
import { useCanShareThread } from "../state/sharing";
import { getComposerDraftSnapshot } from "../state/use-composer-drafts";

/** `/ask` replies open from the thread's project; `/share` opens the thread's share sheet. */
export function useFwaiComposerMenuInputs(props: {
  readonly environmentId: EnvironmentId;
  readonly isDraft?: boolean | undefined;
  readonly selectedThread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly modelSelection: ModelSelection;
  };
}) {
  const canShareThread = useCanShareThread(props.environmentId) && !props.isDraft;
  return {
    askOrigin: {
      projectId: props.selectedThread.projectId,
      modelSelection: props.selectedThread.modelSelection,
    },
    onShare: canShareThread
      ? () =>
          openThreadShareSheet({
            environmentId: props.environmentId,
            threadId: props.selectedThread.id,
          })
      : undefined,
  };
}

/**
 * Runs `/share`, `/ask` or `/link` instead of sending the message; null when the draft is not one
 * (or carries attachments). The thread stays in flight until the command settles.
 */
export function runFwaiTeamCommand(input: {
  readonly composerMenu: { readonly runTeamCommand: (prompt: string) => Promise<boolean> | null };
  readonly draftMessage: string;
  readonly hasAttachments: boolean;
  readonly inFlight: Set<string>;
  readonly threadKey: string;
  readonly composerDraftKey: Parameters<typeof getComposerDraftSnapshot>[0];
  readonly onChangeDraftMessage: (value: string) => void;
}): Promise<void> | null {
  if (input.hasAttachments) return null;
  const command = input.composerMenu.runTeamCommand(input.draftMessage);
  if (command === null) return null;
  input.inFlight.add(input.threadKey);
  const prompt = input.draftMessage;
  return command.then((clear) => {
    input.inFlight.delete(input.threadKey);
    if (clear && getComposerDraftSnapshot(input.composerDraftKey).text === prompt) {
      input.onChangeDraftMessage("");
    }
  });
}

export function isFwaiPickerTrigger(trigger: { readonly kind: string }) {
  return trigger.kind === "ask-target" || trigger.kind === "link-target";
}
