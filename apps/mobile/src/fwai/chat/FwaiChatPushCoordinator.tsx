import { useAtomValue } from "@effect/atom-react";
import { CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import { useLocale, useMessages } from "gt-react-native";
import { useEffect, useRef } from "react";

import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { chatNotificationsToAllow, pushLocaleToReport } from "./chatPushLocale";
import {
  allowChatNotifications,
  ensureChatNotificationChannel,
  presentAndroidForegroundChatNotifications,
} from "./chatPushSetup";
import { signedInFwaiUserId, useFwaiAccount } from "../../features/cloud/fwaiAccount";

/**
 * Tells the relay which language this phone shows, so the chat notifications it writes (it
 * writes them itself, the phone may be asleep) match the app; and keeps the Android channel's
 * name in that language.
 */
export function FwaiChatPushCoordinator() {
  const m = useMessages();
  const locale = useLocale();
  const preferences = useAtomValue(chat.preferencesValueAtom);
  const userId = signedInFwaiUserId(useFwaiAccount());
  const updatePreferences = useAtomCommand(chat.updatePreferences, { reportFailure: false });
  const asked = useRef<string | null>(null);
  const channelName = m(CHAT_COPY.messagesTab);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the relay stores the language push notifications are written in; it follows the app's
  useEffect(() => {
    const report = pushLocaleToReport({ preferences, locale, alreadyAsked: asked.current });
    if (report === null) return;
    asked.current = report;
    void updatePreferences({ pushLocale: report });
  }, [preferences, locale, updatePreferences]);

  // Once per account with messages on, wherever they were turned on (another device, the web):
  // the OS asks only while the permission is undecided, then registers the push token.
  const allowedFor = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notification permission and the push token belong to the OS and the relay
  useEffect(() => {
    const allow = chatNotificationsToAllow({
      preferences,
      userId,
      alreadyAllowedFor: allowedFor.current,
    });
    if (allow === null) return;
    allowedFor.current = allow;
    allowChatNotifications();
  }, [preferences, userId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android shows nothing for a data push in the foreground; this listens for them
  useEffect(() => presentAndroidForegroundChatNotifications(), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android keeps the channel name from the last call, so a language switch renames it
  useEffect(() => {
    if (preferences.enabled) ensureChatNotificationChannel(channelName);
  }, [preferences.enabled, channelName]);

  return null;
}
