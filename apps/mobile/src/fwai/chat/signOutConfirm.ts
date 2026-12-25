import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_COPY,
  chatLocalHistoryShown,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import * as Effect from "effect/Effect";
import { fwaiSignInAgainNotice } from "@t3tools/client-runtime/fwai-gateway";
import { useMessages } from "gt-react-native";
import { Alert } from "react-native";

import { fwaiAccountSession } from "../../features/cloud/fwaiAccount";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";

/** Signing out from Settings, as the screen did before it asked first. */
export async function fwaiConfirmedSignOut() {
  fwaiSignInAgainNotice.clear();
  await fwaiAccountSession?.signOut();
}

/**
 * fwai: signing out asks first. When this phone holds the account's chat history, deleting it is
 * a separate choice (never the default): it is deleted first, then the account signs out.
 */
export function useFwaiSignOutConfirm(signOut: () => Promise<void>) {
  const m = useMessages();
  const preferences = useAtomValue(chat.preferencesValueAtom);
  const localHistory = useAtomValue(chat.localHistoryValueAtom);
  const deleteLocalHistory = useAtomCommand(chat.deleteLocalHistory, {
    label: m(CHAT_COPY.deleteLocalHistoryFailed),
  });
  return () =>
    Alert.alert(m(CHAT_COPY.signOutTitle), undefined, [
      { text: m(CHAT_COPY.cancel), style: "cancel" },
      ...(chatLocalHistoryShown(preferences, localHistory)
        ? [
            {
              text: m(CHAT_COPY.signOutAlsoDelete),
              style: "destructive" as const,
              onPress: () =>
                void deleteLocalHistory({
                  signOut: Effect.tryPromise({
                    try: signOut,
                    catch: (cause) => new RelayChatConversations.ChatSignOutError({ cause }),
                  }),
                }),
            },
          ]
        : []),
      { text: m(CHAT_COPY.signOutConfirm), style: "destructive", onPress: () => void signOut() },
    ]);
}
