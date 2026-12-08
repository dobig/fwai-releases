import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_COPY,
  chatLocalHistoryShown,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import * as Effect from "effect/Effect";
import { useMessages } from "gt-react";
import { useState } from "react";

import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { Checkbox } from "../../components/ui/checkbox";
import { ChatConfirmDialog } from "./FwaiChatDialogs";

/**
 * fwai: confirms signing out, with "also delete chat history on this device" when this device
 * holds the account's history (off by default). Deleting runs first and signs out only after.
 */
export function FwaiSignOutConfirm(props: {
  readonly signOut: () => Promise<void>;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const preferences = useAtomValue(chat.preferencesValueAtom);
  const localHistory = useAtomValue(chat.localHistoryValueAtom);
  const deleteLocalHistory = useAtomCommand(chat.deleteLocalHistory, {
    label: m(CHAT_COPY.deleteLocalHistoryFailed),
  });
  const [alsoDelete, setAlsoDelete] = useState(false);
  const offerDelete = chatLocalHistoryShown(preferences, localHistory);
  return (
    <ChatConfirmDialog
      title={m(CHAT_COPY.signOutTitle)}
      detail=""
      confirmLabel={m(CHAT_COPY.signOutConfirm)}
      onConfirm={() =>
        offerDelete && alsoDelete
          ? deleteLocalHistory({
              signOut: Effect.tryPromise({
                try: props.signOut,
                catch: (cause) => new RelayChatConversations.ChatSignOutError({ cause }),
              }),
            })
          : props.signOut()
      }
      onClose={props.onClose}
    >
      {offerDelete ? (
        <label className="flex cursor-pointer items-center gap-2 pt-2 text-sm">
          <Checkbox
            checked={alsoDelete}
            onCheckedChange={(checked) => setAlsoDelete(checked === true)}
          />
          <span>{m(CHAT_COPY.signOutAlsoDelete)}</span>
        </label>
      ) : null}
    </ChatConfirmDialog>
  );
}
