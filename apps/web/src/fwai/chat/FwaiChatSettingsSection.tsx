import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_CONTACT_REQUEST_COPY,
  CHAT_COPY,
  chatLocalHistoryShown,
} from "@t3tools/client-runtime/state/chat";
import { useMessages } from "gt-react";
import { useState } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { reportChatOperationNotice } from "./chatPeople";
import { ChatConfirmDialog } from "./FwaiChatDialogs";

/**
 * Settings → General: the account's "messages and group chats" switch. Shown wherever the relay
 * is configured, like its search row (`cloudOnly`), so a search never lands on nothing.
 */
export function FwaiChatSettingsSection(props: { readonly cloudConfigured?: boolean }) {
  const m = useMessages();
  const setting = useSearchableSetting();
  const preferences = useAtomValue(chat.preferencesValueAtom);
  const setEnabled = useAtomCommand(chat.setEnabled, { label: m(CHAT_COPY.saveFailed) });
  const updatePreferences = useAtomCommand(chat.updatePreferences, {
    label: m(CHAT_COPY.saveFailed),
  });
  const localHistory = useAtomValue(chat.localHistoryValueAtom);
  const deleteLocalHistory = useAtomCommand(chat.deleteLocalHistory, {
    label: m(CHAT_COPY.deleteLocalHistoryFailed),
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  if (!(props.cloudConfigured ?? hasCloudPublicConfig())) return null;
  const row = setting("messages-and-group-chats");
  return (
    <SettingsSection id={row.id} title={m(CHAT_COPY.messagesTab)}>
      <SettingsRow
        title={row.title}
        description={m(preferences.signedIn ? CHAT_COPY.switchDescription : CHAT_COPY.signInFirst)}
        control={
          <Switch
            checked={preferences.enabled}
            disabled={preferences.saving || !preferences.signedIn}
            onCheckedChange={(checked) => void setEnabled(checked).then(reportChatOperationNotice)}
            aria-label={row.title}
          />
        }
      />
      {preferences.signedIn && preferences.enabled ? (
        <SettingsRow
          title={m(CHAT_CONTACT_REQUEST_COPY.discoverableTitle)}
          control={
            <Switch
              checked={preferences.discoverable}
              disabled={preferences.saving}
              onCheckedChange={(checked) =>
                void updatePreferences({ discoverable: checked }).then(reportChatOperationNotice)
              }
              aria-label={m(CHAT_CONTACT_REQUEST_COPY.discoverableTitle)}
            />
          }
        />
      ) : null}
      {/* Shown whether or not messages are on: the history stays here when they are off. */}
      {chatLocalHistoryShown(preferences, localHistory) ? (
        <SettingsRow
          title={m(CHAT_COPY.deleteLocalHistory)}
          control={
            <Button variant="outline" size="sm" onClick={() => setConfirmDelete(true)}>
              {m(CHAT_COPY.deleteLocalHistoryConfirm)}
            </Button>
          }
        />
      ) : null}
      {confirmDelete ? (
        <ChatConfirmDialog
          title={m(CHAT_COPY.deleteLocalHistory)}
          detail={m(CHAT_COPY.deleteLocalHistoryDetail)}
          confirmLabel={m(CHAT_COPY.deleteLocalHistoryConfirm)}
          onConfirm={() => deleteLocalHistory({})}
          onClose={() => setConfirmDelete(false)}
        />
      ) : null}
    </SettingsSection>
  );
}
