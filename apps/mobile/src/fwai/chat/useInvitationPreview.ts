import { useAtomValue } from "@effect/atom-react";
import type { RelayChat } from "@t3tools/client-runtime/state/chat";
import type { RelayChatInvitationPreview } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useEffect, useEffectEvent, useState } from "react";

import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";

export type InvitationPreviewState =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly preview: RelayChatInvitationPreview };

/**
 * Read the preview only once the relay answered for the account (its session is ready): a tap
 * that starts the app opens the sheet earlier, and that read would show the invitation as gone.
 * A failed read (offline) tries anyway; the key changes when the session is ready.
 */
export function invitationPreviewReadKey(
  preferences: Pick<RelayChat.RelayChatPreferencesState, "loaded" | "error">,
): "session" | "unconfirmed" | null {
  if (preferences.loaded) return "session";
  return Option.isSome(preferences.error) ? "unconfirmed" : null;
}

/** A received group invitation's preview, read once the relay session is ready. */
export function useInvitationPreview(invitationId: string): InvitationPreviewState {
  const preferences = useAtomValue(chat.preferencesValueAtom);
  const previewInvitation = useAtomCommand(chat.previewInvitation, { reportFailure: false });
  const [state, setState] = useState<InvitationPreviewState>({ status: "loading" });
  const readKey = invitationPreviewReadKey(preferences);
  const load = useEffectEvent((id: string, isActive: () => boolean) => {
    void previewInvitation(id).then((result) => {
      if (!isActive()) return;
      setState(
        result._tag === "Success"
          ? { status: "ready", preview: result.value }
          : { status: "failed" },
      );
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the invitation's group from the relay when the sheet opens, again once the relay session is ready
  useEffect(() => {
    if (readKey === null) return;
    let active = true;
    load(invitationId, () => active);
    return () => {
      active = false;
    };
  }, [readKey, invitationId]);
  return state;
}
