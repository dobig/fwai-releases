import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_CONTACT_REQUEST_COPY,
  CHAT_COPY,
  chatLocalHistoryShown,
} from "@t3tools/client-runtime/state/chat";
import { useMessages } from "gt-react-native";
import { Alert } from "react-native";

import { SettingsActionRow } from "../../features/settings/components/SettingsActionRow";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../features/settings/components/SettingsSwitchRow";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { reportChatOperationNotice } from "./chatPeople";

/**
 * Settings → General: the account's "messages and group chats" switch. Always shown, signed out
 * too, so the settings search never lands on a page without it. With messages on, whether push
 * notifications show the message text.
 */
export function FwaiChatSettingsSection() {
  const m = useMessages();
  const preferences = useAtomValue(chat.preferencesValueAtom);
  const setEnabled = useAtomCommand(chat.setEnabled, { label: m(CHAT_COPY.saveFailed) });
  const updatePreferences = useAtomCommand(chat.updatePreferences, {
    label: m(CHAT_COPY.saveFailed),
  });
  const localHistory = useAtomValue(chat.localHistoryValueAtom);
  const deleteLocalHistory = useAtomCommand(chat.deleteLocalHistory, {
    label: m(CHAT_COPY.deleteLocalHistoryFailed),
  });
  const confirmDelete = () =>
    Alert.alert(m(CHAT_COPY.deleteLocalHistory), m(CHAT_COPY.deleteLocalHistoryDetail), [
      { text: m(CHAT_COPY.cancel), style: "cancel" },
      {
        text: m(CHAT_COPY.deleteLocalHistoryConfirm),
        style: "destructive",
        onPress: () => void deleteLocalHistory({}),
      },
    ]);
  return (
    <SettingsSection title={m(CHAT_COPY.messagesTab)}>
      <SettingsSwitchRow
        icon="bubble.left.and.bubble.right"
        label={m(CHAT_COPY.switchTitle)}
        subtitle={m(preferences.signedIn ? CHAT_COPY.switchDescription : CHAT_COPY.signInFirst)}
        value={preferences.enabled}
        disabled={preferences.saving || !preferences.signedIn}
        onValueChange={(value) => void setEnabled(value).then(reportChatOperationNotice)}
      />
      {preferences.signedIn && preferences.enabled ? (
        <SettingsSwitchRow
          icon="bell.badge"
          label={m(CHAT_COPY.pushPreviewTitle)}
          value={preferences.pushPreview}
          disabled={preferences.saving}
          onValueChange={(value) =>
            void updatePreferences({ pushPreview: value }).then(reportChatOperationNotice)
          }
        />
      ) : null}
      {preferences.signedIn && preferences.enabled ? (
        <SettingsSwitchRow
          icon="magnifyingglass"
          label={m(CHAT_CONTACT_REQUEST_COPY.discoverableTitle)}
          value={preferences.discoverable}
          disabled={preferences.saving}
          onValueChange={(value) =>
            void updatePreferences({ discoverable: value }).then(reportChatOperationNotice)
          }
        />
      ) : null}
      {/* Shown whether or not messages are on: the history stays here when they are off. */}
      {chatLocalHistoryShown(preferences, localHistory) ? (
        <SettingsActionRow
          icon="trash"
          label={m(CHAT_COPY.deleteLocalHistory)}
          tone="danger"
          onPress={confirmDelete}
        />
      ) : null}
    </SettingsSection>
  );
}
