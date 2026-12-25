import { CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import * as Effect from "effect/Effect";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";

import { requestAgentNotificationPermission } from "../../features/agent-awareness/notificationPermissions";
import { refreshAgentAwarenessRegistration } from "../../features/agent-awareness/remoteRegistration";
import { getMessages } from "gt-react-native";
import { runtime } from "../../lib/runtime";
import { androidForegroundChatNotification, CHAT_NOTIFICATION_CHANNEL } from "./chatPushLinks";

/** Creates or renames the Android channel chat notifications use; the name follows the language. */
export function ensureChatNotificationChannel(name: string): void {
  if (Platform.OS !== "android") return;
  void Notifications.setNotificationChannelAsync(CHAT_NOTIFICATION_CHANNEL, {
    name,
    importance: Notifications.AndroidImportance.HIGH,
  }).catch((cause: unknown) => console.warn("[fwai-chat] notification channel failed", cause));
}

/**
 * Asks for notification permission and registers the push token with the relay, so chat
 * notifications reach a phone that never turned on agent notifications. Best effort: a refusal
 * leaves messages working without pushes.
 */
export function allowChatNotifications(): void {
  void getMessages().then((m) => ensureChatNotificationChannel(m(CHAT_COPY.messagesTab)));
  void runtime
    .runPromise(
      requestAgentNotificationPermission.pipe(
        Effect.flatMap((permission) =>
          permission.type === "granted" ? refreshAgentAwarenessRegistration() : Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Chat notifications could not be allowed", { cause }),
        ),
      ),
    )
    .catch(() => undefined);
}

/** Shows chat pushes that arrive on Android while the app is in front (see the helper). */
export function presentAndroidForegroundChatNotifications(): () => void {
  if (Platform.OS !== "android") return () => undefined;
  const subscription = Notifications.addNotificationReceivedListener((notification) => {
    const local = androidForegroundChatNotification(notification, AppState.currentState);
    if (local === null) return;
    void Notifications.scheduleNotificationAsync(local).catch((cause: unknown) =>
      console.warn("[fwai-chat] foreground notification failed", cause),
    );
  });
  return () => subscription.remove();
}
